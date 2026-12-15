import { createHash } from "node:crypto";
import type pg from "pg";
import { withTx } from "./db.js";

export type AccountType = "asset" | "liability" | "equity" | "revenue" | "expense";
const NORMAL: Record<AccountType, 1 | -1> = { asset: 1, expense: 1, liability: -1, equity: -1, revenue: -1 };

/** A posting. Positive amounts are debits, negative are credits, in minor units (cents). */
export interface Leg {
  account: string;
  amount: number;
}

export type ErrorCode =
  | "insufficient_funds"
  | "not_found"
  | "currency_mismatch"
  | "idempotency_conflict"
  | "invalid"
  | "hold_not_active"
  | "already_reversed";

export class LedgerError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Options exist for the evaluation's ablations; production uses the defaults.
 * - rowLocks: lock the touched accounts (in id order, so concurrent transfers cannot deadlock) before
 *   checking funds. Off = the common read-check-write bug.
 * - idempotency: honour idempotency keys. Off = client retries create duplicate payments.
 * - faults: injected failures, to prove atomicity and the database's own checks.
 */
export interface LedgerOptions {
  rowLocks?: boolean;
  idempotency?: boolean;
  faults?: { dropLegRate?: number; crashBeforeCommitRate?: number; rng?: () => number };
}

export interface TransferInput {
  idempotencyKey?: string;
  legs: Leg[];
  kind?: "transfer" | "funding" | "capture" | "reversal";
  description?: string;
  reverses?: string;
}

export interface TransferResult {
  entryId: string;
  replayed: boolean;
}

interface AccountRow {
  id: string;
  currency: string;
  normal: number;
  allow_negative: boolean;
  balance: number;
  held: number;
}

export class Ledger {
  private readonly rowLocks: boolean;
  private readonly idempotency: boolean;
  private readonly faults: Required<NonNullable<LedgerOptions["faults"]>>;

  constructor(
    private readonly pool: pg.Pool,
    opts: LedgerOptions = {},
  ) {
    this.rowLocks = opts.rowLocks ?? true;
    this.idempotency = opts.idempotency ?? true;
    this.faults = { dropLegRate: 0, crashBeforeCommitRate: 0, rng: Math.random, ...opts.faults };
  }

  async createAccount(a: {
    id: string;
    name: string;
    type: AccountType;
    currency: string;
    allowNegative?: boolean;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO accounts (id, name, type, currency, normal, allow_negative) VALUES ($1, $2, $3, $4, $5, $6)`,
      [a.id, a.name, a.type, a.currency, NORMAL[a.type], a.allowNegative ?? false],
    );
  }

  /** Move money between two accounts: debit `from`, credit `to`. */
  move(from: string, to: string, amount: number, idempotencyKey?: string, description = ""): Promise<TransferResult> {
    return this.post({
      idempotencyKey,
      description,
      legs: [
        { account: from, amount },
        { account: to, amount: -amount },
      ],
    });
  }

  /** Post a balanced entry. Atomic: either every posting and balance change happens, or none. */
  async post(input: TransferInput): Promise<TransferResult> {
    validateLegs(input.legs);
    const hash = requestHash(input);
    return withTx(this.pool, async (c) => {
      const key = this.idempotency ? input.idempotencyKey : undefined;
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO entries (idempotency_key, request_hash, kind, description, reverses)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
        [key ?? null, hash, input.kind ?? "transfer", input.description ?? "", input.reverses ?? null],
      );
      if (inserted.rowCount === 0) {
        // Same key already committed (or committed while we waited on its index entry): replay it.
        const prior = await c.query<{ id: string; request_hash: string }>(
          `SELECT id, request_hash FROM entries WHERE idempotency_key = $1`,
          [key],
        );
        const row = prior.rows[0];
        if (!row) throw new LedgerError("invalid", "idempotency key conflict could not be resolved");
        if (row.request_hash !== hash) {
          throw new LedgerError("idempotency_conflict", "this idempotency key was used for a different request");
        }
        return { entryId: row.id, replayed: true };
      }
      const entryId = inserted.rows[0]!.id;
      await this.apply(c, entryId, input.legs);
      return { entryId, replayed: false };
    });
  }

  private async apply(c: pg.PoolClient, entryId: string, legs: Leg[]) {
    const ids = [...new Set(legs.map((l) => l.account))].sort();
    const rows = await c.query<AccountRow>(
      `SELECT id, currency, normal, allow_negative, balance, held FROM accounts
        WHERE id = ANY($1) ORDER BY id ${this.rowLocks ? "FOR UPDATE" : ""}`,
      [ids],
    );
    const accounts = new Map(rows.rows.map((r) => [r.id, r]));
    for (const id of ids) if (!accounts.has(id)) throw new LedgerError("not_found", `account ${id} does not exist`);

    const totals = new Map<string, number>();
    const delta = new Map<string, number>();
    for (const leg of legs) {
      const acct = accounts.get(leg.account)!;
      totals.set(acct.currency, (totals.get(acct.currency) ?? 0) + leg.amount);
      delta.set(leg.account, (delta.get(leg.account) ?? 0) + leg.amount);
    }
    for (const [currency, total] of totals) {
      if (total !== 0)
        throw new LedgerError("currency_mismatch", `legs in ${currency} do not balance (off by ${total})`);
    }
    for (const [id, d] of delta) {
      const a = accounts.get(id)!;
      if (!a.allow_negative && (a.balance + d) * a.normal - a.held < 0) {
        throw new LedgerError("insufficient_funds", `account ${id} has insufficient funds`);
      }
    }

    let toInsert = legs;
    if (this.faults.dropLegRate > 0 && this.faults.rng() < this.faults.dropLegRate) toInsert = legs.slice(0, -1); // injected bug
    const values: unknown[] = [];
    const tuples = toInsert.map((l, i) => {
      values.push(entryId, l.account, l.amount, accounts.get(l.account)!.currency);
      return `($${i * 4 + 1}, $${i * 4 + 2}, $${i * 4 + 3}, $${i * 4 + 4})`;
    });
    await c.query(`INSERT INTO postings (entry_id, account_id, amount, currency) VALUES ${tuples.join(", ")}`, values);

    for (const [id, d] of delta) {
      if (this.rowLocks) {
        await c.query(`UPDATE accounts SET balance = balance + $2, version = version + 1 WHERE id = $1`, [id, d]);
      } else {
        // The classic bug: write back a value computed from a stale read.
        await c.query(`UPDATE accounts SET balance = $2, version = version + 1 WHERE id = $1`, [
          id,
          accounts.get(id)!.balance + d,
        ]);
      }
    }
    if (this.faults.crashBeforeCommitRate > 0 && this.faults.rng() < this.faults.crashBeforeCommitRate) {
      throw new Error("injected crash before commit");
    }
  }

  /** Reserve funds (card authorisation). Captured or released later; expires otherwise. */
  async hold(input: { idempotencyKey?: string; account: string; amount: number; ttlSeconds?: number }) {
    if (!Number.isSafeInteger(input.amount) || input.amount <= 0)
      throw new LedgerError("invalid", "amount must be > 0");
    return withTx(this.pool, async (c) => {
      if (input.idempotencyKey) {
        const prior = await c.query<{ id: string }>(`SELECT id FROM holds WHERE idempotency_key = $1`, [
          input.idempotencyKey,
        ]);
        if (prior.rows[0]) return { holdId: prior.rows[0].id, replayed: true };
      }
      const r = await c.query<AccountRow>(
        `SELECT id, currency, normal, allow_negative, balance, held FROM accounts WHERE id = $1 FOR UPDATE`,
        [input.account],
      );
      const a = r.rows[0];
      if (!a) throw new LedgerError("not_found", `account ${input.account} does not exist`);
      if (!a.allow_negative && a.balance * a.normal - a.held - input.amount < 0) {
        throw new LedgerError("insufficient_funds", `account ${a.id} has insufficient available funds`);
      }
      const h = await c.query<{ id: string }>(
        `INSERT INTO holds (idempotency_key, account_id, amount, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(secs => $4)) RETURNING id`,
        [input.idempotencyKey ?? null, a.id, input.amount, input.ttlSeconds ?? 7 * 24 * 3600],
      );
      await c.query(`UPDATE accounts SET held = held + $2 WHERE id = $1`, [a.id, input.amount]);
      return { holdId: h.rows[0]!.id, replayed: false };
    });
  }

  /** Capture all or part of a hold into `to`. The rest of the hold is released. */
  async capture(holdId: string, to: string, amount?: number, description = "capture"): Promise<TransferResult> {
    return withTx(this.pool, async (c) => {
      const h = await c.query<{ account_id: string; amount: number; status: string; entry_id: string | null }>(
        `SELECT account_id, amount, status, entry_id FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      const hold = h.rows[0];
      if (!hold) throw new LedgerError("not_found", "hold not found");
      if (hold.status === "captured" && hold.entry_id) return { entryId: hold.entry_id, replayed: true };
      if (hold.status !== "active") throw new LedgerError("hold_not_active", `hold is ${hold.status}`);
      const take = amount ?? hold.amount;
      if (!Number.isSafeInteger(take) || take <= 0 || take > hold.amount) {
        throw new LedgerError("invalid", "capture amount must be between 1 and the held amount");
      }
      const e = await c.query<{ id: string }>(
        `INSERT INTO entries (kind, description, request_hash) VALUES ('capture', $1, $2) RETURNING id`,
        [description, `hold:${holdId}`],
      );
      const entryId = e.rows[0]!.id;
      // Release the whole hold first (same transaction), then post the captured amount against the
      // freed funds. The other order briefly counts the money twice and trips the overdraft check.
      await c.query(`UPDATE accounts SET held = held - $2 WHERE id = $1`, [hold.account_id, hold.amount]);
      await this.apply(c, entryId, [
        { account: hold.account_id, amount: take },
        { account: to, amount: -take },
      ]);
      await c.query(`UPDATE holds SET status = 'captured', entry_id = $2 WHERE id = $1`, [holdId, entryId]);
      return { entryId, replayed: false };
    });
  }

  async release(holdId: string): Promise<void> {
    await withTx(this.pool, async (c) => {
      const h = await c.query<{ account_id: string; amount: number; status: string }>(
        `SELECT account_id, amount, status FROM holds WHERE id = $1 FOR UPDATE`,
        [holdId],
      );
      const hold = h.rows[0];
      if (!hold) throw new LedgerError("not_found", "hold not found");
      if (hold.status === "released") return;
      if (hold.status !== "active") throw new LedgerError("hold_not_active", `hold is ${hold.status}`);
      await c.query(`UPDATE accounts SET held = held - $2 WHERE id = $1`, [hold.account_id, hold.amount]);
      await c.query(`UPDATE holds SET status = 'released' WHERE id = $1`, [holdId]);
    });
  }

  /** Release every active hold past its expiry. Returns how many were released. */
  async releaseExpired(): Promise<number> {
    const r = await this.pool.query<{ id: string }>(
      `SELECT id FROM holds WHERE status = 'active' AND expires_at <= now()`,
    );
    for (const row of r.rows) await this.release(row.id);
    return r.rows.length;
  }

  /** Undo an entry with an equal and opposite one. Each entry can be reversed once. */
  async reverse(entryId: string, idempotencyKey?: string): Promise<TransferResult> {
    const legs = await this.pool.query<{ account_id: string; amount: number }>(
      `SELECT account_id, amount FROM postings WHERE entry_id = $1 ORDER BY id`,
      [entryId],
    );
    if (legs.rowCount === 0) throw new LedgerError("not_found", "entry not found");
    const already = await this.pool.query(`SELECT 1 FROM entries WHERE reverses = $1`, [entryId]);
    if (already.rowCount) throw new LedgerError("already_reversed", "entry was already reversed");
    try {
      return await this.post({
        idempotencyKey,
        kind: "reversal",
        reverses: entryId,
        description: `reversal of ${entryId}`,
        legs: legs.rows.map((l) => ({ account: l.account_id, amount: -l.amount })),
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505")
        throw new LedgerError("already_reversed", "entry was already reversed");
      throw err;
    }
  }

  async account(id: string) {
    const r = await this.pool.query<AccountRow & { name: string; type: AccountType }>(
      `SELECT id, name, type, currency, normal, allow_negative, balance, held FROM accounts WHERE id = $1`,
      [id],
    );
    const a = r.rows[0];
    if (!a) throw new LedgerError("not_found", `account ${id} does not exist`);
    const balance = a.balance * a.normal; // on the account's normal side
    return {
      id: a.id,
      name: a.name,
      type: a.type,
      currency: a.currency,
      balance,
      held: a.held,
      available: balance - a.held,
    };
  }

  /** Postings for an account, newest first, with the running balance on the account's normal side. */
  async statement(id: string, limit = 50) {
    const r = await this.pool.query(
      `SELECT p.id, p.entry_id, e.kind, e.description, e.created_at, p.amount * a.normal AS amount,
              (sum(p.amount * a.normal) OVER (ORDER BY p.id))::bigint AS running_balance
         FROM postings p JOIN entries e ON e.id = p.entry_id JOIN accounts a ON a.id = p.account_id
        WHERE p.account_id = $1 ORDER BY p.id DESC LIMIT $2`,
      [id, limit],
    );
    return r.rows;
  }
}

export function validateLegs(legs: Leg[]): void {
  if (!Array.isArray(legs) || legs.length < 2) throw new LedgerError("invalid", "an entry needs at least two legs");
  for (const l of legs) {
    if (typeof l.account !== "string" || !l.account) throw new LedgerError("invalid", "every leg needs an account");
    if (!Number.isSafeInteger(l.amount) || l.amount === 0) {
      throw new LedgerError("invalid", "amounts must be non-zero integers in minor units");
    }
  }
}

function requestHash(input: TransferInput): string {
  const canonical = JSON.stringify({
    legs: input.legs.map((l) => [l.account, l.amount]),
    kind: input.kind ?? "transfer",
    reverses: input.reverses ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}
