import type pg from "pg";

export interface Violations {
  unbalancedEntries: number; // entries whose postings do not sum to zero per currency
  balanceDrift: number; // accounts whose cached balance differs from the sum of their postings
  overdrafts: number; // accounts below zero (on their normal side) that do not allow it
  heldDrift: number; // accounts whose held amount differs from their active holds
  duplicateKeys: number; // idempotency keys that produced more than one entry (impossible with the unique index)
  moneyCreated: number; // sum of all postings per currency (must be 0)
}

/** Recompute every invariant from the postings, the source of truth. */
export async function verify(pool: pg.Pool): Promise<Violations> {
  const q = async (sql: string) => Number((await pool.query<{ n: number }>(sql)).rows[0]?.n ?? 0);
  return {
    unbalancedEntries: await q(`
      SELECT count(*) AS n FROM (SELECT entry_id FROM postings GROUP BY entry_id, currency HAVING sum(amount) <> 0) x`),
    balanceDrift: await q(`
      SELECT count(*) AS n FROM accounts a
       WHERE a.balance <> COALESCE((SELECT sum(amount) FROM postings p WHERE p.account_id = a.id), 0)`),
    overdrafts: await q(`
      SELECT count(*) AS n FROM accounts a
       WHERE NOT a.allow_negative
         AND COALESCE((SELECT sum(amount) FROM postings p WHERE p.account_id = a.id), 0) * a.normal < 0`),
    heldDrift: await q(`
      SELECT count(*) AS n FROM accounts a
       WHERE a.held <> COALESCE((SELECT sum(amount) FROM holds h WHERE h.account_id = a.id AND h.status = 'active'), 0)`),
    duplicateKeys: await q(`
      SELECT count(*) AS n FROM (SELECT idempotency_key FROM entries WHERE idempotency_key IS NOT NULL
                                 GROUP BY idempotency_key HAVING count(*) > 1) x`),
    moneyCreated: Math.abs(await q(`SELECT COALESCE(sum(amount), 0) AS n FROM postings`)),
  };
}

export function total(v: Violations): number {
  return Object.values(v).reduce((a, b) => a + (b > 0 ? 1 : 0), 0);
}
