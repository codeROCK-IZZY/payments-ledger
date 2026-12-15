/**
 * Model-based property test: random sequences of operations run against the real ledger and against a
 * ten-line in-memory model of what should happen. After every sequence the balances must match the model
 * and every invariant must hold.
 */
import fc from "fast-check";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Ledger, LedgerError } from "../src/ledger.js";
import { verify } from "../src/verify.js";
import { setup, wallets } from "./helpers.js";

let pool: pg.Pool;
let ledger: Ledger;
let run = 0;

beforeAll(async () => {
  ({ pool, ledger } = await setup("model"));
});
afterAll(async () => {
  await pool.end();
});

type Op =
  | { kind: "move"; from: number; to: number; amount: number; key: number }
  | { kind: "hold"; account: number; amount: number }
  | { kind: "release"; hold: number }
  | { kind: "capture"; hold: number; to: number }
  | { kind: "reverse"; entry: number };

const N = 4;
const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      from: fc.nat(N - 1),
      to: fc.nat(N - 1),
      amount: fc.integer({ min: 1, max: 1500 }),
      key: fc.nat(30),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("hold" as const),
      account: fc.nat(N - 1),
      amount: fc.integer({ min: 1, max: 1500 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("release" as const), hold: fc.nat(10) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("capture" as const), hold: fc.nat(10), to: fc.nat(N - 1) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reverse" as const), entry: fc.nat(10) }) },
);

it("matches a simple model for any sequence of operations", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 25 }), async (ops) => {
      const prefix = `m${run++}:`;
      const ids = await wallets(ledger, prefix, N, 2_000);
      const balance = ids.map(() => 2_000);
      const held = ids.map(() => 0);
      const holds: { id: string; account: number; amount: number; active: boolean }[] = [];
      const entries: { id: string; from: number; to: number; amount: number; reversed: boolean }[] = [];
      const keys = new Map<string, string>(); // idempotency key -> request signature

      for (const o of ops) {
        if (o.kind === "move") {
          if (o.from === o.to) continue;
          const key = `${prefix}k${o.key}`;
          const sig = `${o.from}>${o.to}:${o.amount}`;
          const expectOk = keys.has(key) ? keys.get(key) === sig : balance[o.from]! - held[o.from]! >= o.amount;
          try {
            const r = await ledger.move(ids[o.from]!, ids[o.to]!, o.amount, key);
            expect(expectOk).toBe(true);
            if (!r.replayed) {
              keys.set(key, sig);
              balance[o.from]! -= o.amount;
              balance[o.to]! += o.amount;
              entries.push({ id: r.entryId, from: o.from, to: o.to, amount: o.amount, reversed: false });
            }
          } catch (e) {
            expect(e).toBeInstanceOf(LedgerError);
            expect(expectOk).toBe(false);
          }
        } else if (o.kind === "hold") {
          const ok = balance[o.account]! - held[o.account]! >= o.amount;
          try {
            const r = await ledger.hold({ account: ids[o.account]!, amount: o.amount });
            expect(ok).toBe(true);
            held[o.account]! += o.amount;
            holds.push({ id: r.holdId, account: o.account, amount: o.amount, active: true });
          } catch {
            expect(ok).toBe(false);
          }
        } else if (o.kind === "release") {
          const h = holds[o.hold];
          if (!h?.active) continue;
          await ledger.release(h.id);
          h.active = false;
          held[h.account]! -= h.amount;
        } else if (o.kind === "capture") {
          const h = holds[o.hold];
          if (!h?.active || h.account === o.to) continue;
          const r = await ledger.capture(h.id, ids[o.to]!);
          h.active = false;
          held[h.account]! -= h.amount;
          balance[h.account]! -= h.amount;
          balance[o.to]! += h.amount;
          entries.push({ id: r.entryId, from: h.account, to: o.to, amount: h.amount, reversed: false });
        } else {
          const e = entries[o.entry];
          if (!e || e.reversed) continue;
          const ok = balance[e.to]! - held[e.to]! >= e.amount;
          try {
            await ledger.reverse(e.id);
            expect(ok).toBe(true);
            e.reversed = true;
            balance[e.to]! -= e.amount;
            balance[e.from]! += e.amount;
          } catch {
            expect(ok).toBe(false);
          }
        }
      }
      for (let i = 0; i < N; i++) {
        const a = await ledger.account(ids[i]!);
        expect([a.balance, a.held]).toEqual([balance[i], held[i]]);
      }
      const v = await verify(pool);
      expect(v).toEqual({
        unbalancedEntries: 0,
        balanceDrift: 0,
        overdrafts: 0,
        heldDrift: 0,
        duplicateKeys: 0,
        moneyCreated: 0,
      });
    }),
    { numRuns: 60, seed: 42 },
  );
}, 300_000);
