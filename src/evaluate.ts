/**
 * Concurrency and fault evaluation. Each configuration gets a fresh database and the same seeded
 * workload: 40 funded wallets, 32 concurrent clients, 4,000 payment attempts with random amounts (many
 * would overdraw), 10% of payments sent twice at once (a retry storm), and 2% of transactions crashing
 * just before COMMIT, after which the client retries with the same idempotency key.
 */
import { performance } from "node:perf_hooks";
import { createPool, freshDatabase, migrate } from "./db.js";
import { Ledger, LedgerError, type LedgerOptions } from "./ledger.js";
import { type Violations, verify } from "./verify.js";

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Workload {
  wallets: number;
  funding: number;
  payments: number;
  concurrency: number;
  maxAmount: number;
  duplicateRate: number;
  crashRate: number;
  seed: number;
  hotAccount?: boolean; // every payment goes to one merchant account
}

export const DEFAULT_WORKLOAD: Workload = {
  wallets: 40,
  funding: 10_000,
  payments: 4_000,
  concurrency: 32,
  maxAmount: 6_000,
  duplicateRate: 0.1,
  crashRate: 0.02,
  seed: 7,
};

export interface Config {
  name: string;
  ledger: LedgerOptions;
  disableEntryCheck?: boolean;
}

export const CONFIGS: Config[] = [
  { name: "full design", ledger: {} },
  { name: "without row locks (read, check, write back)", ledger: { rowLocks: false } },
  { name: "without idempotency keys", ledger: { idempotency: false } },
  { name: "app bug drops a leg in 1% of entries, database check on", ledger: { faults: { dropLegRate: 0.01 } } },
  {
    name: "same app bug, database check off",
    ledger: { faults: { dropLegRate: 0.01 } },
    disableEntryCheck: true,
  },
];

export interface RunResult {
  config: string;
  violations: Violations;
  duplicatePayments: number;
  accepted: number;
  rejectedInsufficientFunds: number;
  failed: number;
  throughputPerSec: number;
  p50ms: number;
  p95ms: number;
}

export async function run(config: Config, w: Workload = DEFAULT_WORKLOAD, dbName = "ledger_eval"): Promise<RunResult> {
  const url = await freshDatabase(dbName);
  const pool = createPool(url, w.concurrency + 4);
  try {
    await migrate(pool);
    if (config.disableEntryCheck) await pool.query(`ALTER TABLE postings DISABLE TRIGGER entry_balanced`);
    const rng = mulberry32(w.seed);
    const faultRng = mulberry32(w.seed + 1);
    const setup = new Ledger(pool);
    await setup.createAccount({ id: "bank", name: "Bank (cash)", type: "asset", currency: "USD" });
    await setup.createAccount({ id: "merchant", name: "Merchant", type: "liability", currency: "USD" });
    for (let i = 0; i < w.wallets; i++) {
      await setup.createAccount({ id: `w${i}`, name: `Wallet ${i}`, type: "liability", currency: "USD" });
      await setup.post({
        kind: "funding",
        legs: [
          { account: "bank", amount: w.funding },
          { account: `w${i}`, amount: -w.funding },
        ],
      });
    }
    const ledger = new Ledger(pool, {
      ...config.ledger,
      faults: { crashBeforeCommitRate: w.crashRate, ...config.ledger.faults, rng: faultRng },
    });

    const plan = Array.from({ length: w.payments }, (_, i) => {
      const from = Math.floor(rng() * w.wallets);
      let to = Math.floor(rng() * (w.wallets - 1));
      if (to >= from) to++;
      return {
        id: `pay-${i}`,
        from: `w${from}`,
        to: w.hotAccount ? "merchant" : `w${to}`,
        amount: 1 + Math.floor(rng() * w.maxAmount),
        duplicate: rng() < w.duplicateRate,
      };
    });

    let accepted = 0;
    let rejected = 0;
    let failed = 0;
    const latencies: number[] = [];
    const attempt = async (p: (typeof plan)[number]) => {
      for (let tries = 0; tries < 4; tries++) {
        try {
          return await ledger.move(p.from, p.to, p.amount, p.id, p.id);
        } catch (err) {
          if ((err as Error).message === "injected crash before commit") continue; // rolled back: retry, same key
          throw err;
        }
      }
      throw new Error("gave up after retries");
    };
    const pay = async (p: (typeof plan)[number]) => {
      const t0 = performance.now();
      const sends = p.duplicate ? [attempt(p), attempt(p)] : [attempt(p)];
      const results = await Promise.allSettled(sends);
      latencies.push(performance.now() - t0);
      if (results.some((r) => r.status === "fulfilled")) accepted++;
      else if (
        results.some(
          (r) => r.status === "rejected" && r.reason instanceof LedgerError && r.reason.code === "insufficient_funds",
        )
      )
        rejected++;
      else failed++;
    };

    const started = performance.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: w.concurrency }, async () => {
        while (next < plan.length) await pay(plan[next++]!);
      }),
    );
    const seconds = (performance.now() - started) / 1000;

    const dupes = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT description FROM entries WHERE kind = 'transfer'
        GROUP BY description HAVING count(*) > 1) x`,
    );
    latencies.sort((a, b) => a - b);
    return {
      config: config.name,
      violations: await verify(pool),
      duplicatePayments: dupes.rows[0]?.n ?? 0,
      accepted,
      rejectedInsufficientFunds: rejected,
      failed,
      throughputPerSec: Math.round(w.payments / seconds),
      p50ms: round(latencies[Math.floor(latencies.length * 0.5)] ?? 0),
      p95ms: round(latencies[Math.floor(latencies.length * 0.95)] ?? 0),
    };
  } finally {
    await pool.end();
  }
}

function round(x: number): number {
  return Math.round(x * 10) / 10;
}
