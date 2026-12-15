import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Ledger, LedgerError } from "../src/ledger.js";
import { verify } from "../src/verify.js";
import { setup, wallets } from "./helpers.js";

let pool: pg.Pool;
let ledger: Ledger;

beforeAll(async () => {
  ({ pool, ledger } = await setup("unit"));
});
afterAll(async () => {
  await pool.end();
});

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof LedgerError ? e.code : ((e as { code?: string }).code ?? (e as Error).message);
  }
};

describe("transfers", () => {
  it("moves money and keeps every invariant", async () => {
    const [a, b] = await wallets(ledger, "t1:", 2, 10_000);
    await ledger.move(a!, b!, 2_500, "t1-pay-1");
    expect((await ledger.account(a!)).balance).toBe(7_500);
    expect((await ledger.account(b!)).balance).toBe(12_500);
    expect(Object.values(await verify(pool)).every((v) => v === 0)).toBe(true);
  });

  it("refuses to overdraw and writes nothing", async () => {
    const [a, b] = await wallets(ledger, "t2:", 2, 1_000);
    expect(await code(ledger.move(a!, b!, 1_001, "t2-pay"))).toBe("insufficient_funds");
    expect((await ledger.account(a!)).balance).toBe(1_000);
    expect(await ledger.statement(a!)).toHaveLength(1); // only the funding
  });

  it("replays a retried request instead of paying twice", async () => {
    const [a, b] = await wallets(ledger, "t3:", 2, 10_000);
    const first = await ledger.move(a!, b!, 1_000, "t3-pay");
    const again = await ledger.move(a!, b!, 1_000, "t3-pay");
    expect(again).toEqual({ entryId: first.entryId, replayed: true });
    expect((await ledger.account(a!)).balance).toBe(9_000);
  });

  it("rejects reusing a key for a different request", async () => {
    const [a, b] = await wallets(ledger, "t4:", 2, 10_000);
    await ledger.move(a!, b!, 1_000, "t4-pay");
    expect(await code(ledger.move(a!, b!, 2_000, "t4-pay"))).toBe("idempotency_conflict");
  });

  it("validates legs before touching the database", async () => {
    expect(await code(ledger.post({ legs: [{ account: "x", amount: 5 }] }))).toBe("invalid");
    expect(
      await code(
        ledger.post({
          legs: [
            { account: "x", amount: 0.5 },
            { account: "y", amount: -0.5 },
          ],
        }),
      ),
    ).toBe("invalid");
    const [a, b] = await wallets(ledger, "t5:", 2, 100);
    expect(
      await code(
        ledger.post({
          legs: [
            { account: a!, amount: 50 },
            { account: b!, amount: -40 },
          ],
        }),
      ),
    ).toBe("currency_mismatch");
    expect(await code(ledger.move(a!, "t5:nope", 10))).toBe("not_found");
  });

  it("does not mix currencies", async () => {
    await ledger.createAccount({ id: "t6:eur", name: "EUR wallet", type: "liability", currency: "EUR" });
    const [a] = await wallets(ledger, "t6:", 1, 1_000);
    expect(await code(ledger.move(a!, "t6:eur", 100))).toBe("currency_mismatch");
  });

  it("serialises concurrent spends from one wallet: never overdrawn", async () => {
    const [a, b] = await wallets(ledger, "t7:", 2, 10_000);
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => code(ledger.move(a!, b!, 700, `t7-${i}`))));
    expect(results.filter((r) => r === "ok")).toHaveLength(14); // floor(10000 / 700)
    expect((await ledger.account(a!)).balance).toBe(10_000 - 14 * 700);
    expect((await verify(pool)).overdrafts).toBe(0);
  });
});

describe("holds", () => {
  it("reserve, partially capture, and release the rest", async () => {
    const [a, merchant] = await wallets(ledger, "h1:", 2, 10_000);
    const { holdId } = await ledger.hold({ account: a!, amount: 6_000, idempotencyKey: "h1-auth" });
    expect((await ledger.account(a!)).available).toBe(4_000);
    expect(await code(ledger.move(a!, merchant!, 5_000, "h1-other"))).toBe("insufficient_funds");
    await ledger.capture(holdId, merchant!, 4_500);
    const acct = await ledger.account(a!);
    expect([acct.balance, acct.held, acct.available]).toEqual([5_500, 0, 5_500]);
    expect(await code(ledger.capture(holdId, merchant!))).toBe("ok"); // replay of a captured hold
    expect((await verify(pool)).heldDrift).toBe(0);
  });

  it("release frees the funds; holds expire", async () => {
    const [a] = await wallets(ledger, "h2:", 1, 1_000);
    const { holdId } = await ledger.hold({ account: a!, amount: 800 });
    expect(await code(ledger.hold({ account: a!, amount: 300 }))).toBe("insufficient_funds");
    await ledger.release(holdId);
    expect((await ledger.account(a!)).available).toBe(1_000);
    await ledger.hold({ account: a!, amount: 900, ttlSeconds: 0.001 });
    await new Promise((r) => setTimeout(r, 20));
    expect(await ledger.releaseExpired()).toBeGreaterThanOrEqual(1);
    expect((await ledger.account(a!)).held).toBe(0);
  });
});

describe("history", () => {
  it("reverses an entry exactly once", async () => {
    const [a, b] = await wallets(ledger, "r1:", 2, 5_000);
    const { entryId } = await ledger.move(a!, b!, 1_200, "r1-pay");
    await ledger.reverse(entryId, "r1-rev");
    expect((await ledger.account(a!)).balance).toBe(5_000);
    expect(await code(ledger.reverse(entryId, "r1-rev-2"))).toBe("already_reversed");
  });

  it("is append-only and refuses unbalanced entries even from raw SQL", async () => {
    const [a, b] = await wallets(ledger, "r2:", 2, 5_000);
    const { entryId } = await ledger.move(a!, b!, 100, "r2-pay");
    expect(await code(pool.query(`UPDATE postings SET amount = 1 WHERE entry_id = $1`, [entryId]))).toBe("42501");
    expect(await code(pool.query(`DELETE FROM entries WHERE id = $1`, [entryId]))).toBe("42501");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const e = await client.query<{ id: string }>(`INSERT INTO entries (kind) VALUES ('transfer') RETURNING id`);
      await client.query(
        `INSERT INTO postings (entry_id, account_id, amount, currency) VALUES ($1, $2, 100, 'USD'), ($1, $3, -99, 'USD')`,
        [e.rows[0]!.id, a, b],
      );
      expect(await code(client.query("COMMIT"))).toBe("23514");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
