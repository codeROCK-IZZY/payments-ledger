import type pg from "pg";
import { createPool, freshDatabase, migrate } from "../src/db.js";
import { Ledger } from "../src/ledger.js";

export async function setup(name: string): Promise<{ pool: pg.Pool; ledger: Ledger }> {
  const url = await freshDatabase(`ledger_test_${name}`);
  const pool = createPool(url, 40);
  await migrate(pool);
  return { pool, ledger: new Ledger(pool) };
}

/** A bank (asset) plus funded customer wallets (liabilities). */
export async function wallets(ledger: Ledger, prefix: string, n: number, funding: number): Promise<string[]> {
  const bank = `${prefix}bank`;
  await ledger.createAccount({ id: bank, name: "Bank", type: "asset", currency: "USD" });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `${prefix}w${i}`;
    await ledger.createAccount({ id, name: `Wallet ${i}`, type: "liability", currency: "USD" });
    if (funding > 0)
      await ledger.post({
        kind: "funding",
        legs: [
          { account: bank, amount: funding },
          { account: id, amount: -funding },
        ],
      });
    ids.push(id);
  }
  return ids;
}
