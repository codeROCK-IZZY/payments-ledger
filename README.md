# Payments Ledger

A double-entry payments ledger on PostgreSQL that **stays correct under concurrency, client retries and
crashes**. No money is created or lost, no account is overdrawn, and a retried payment is charged once.
The tests prove it with thousands of concurrent payments and randomized operation sequences checked
against a model.

[![CI](https://github.com/codeROCK-IZZY/payments-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/codeROCK-IZZY/payments-ledger/actions/workflows/ci.yml)

**Stack:** TypeScript 6 (strict) · Node.js 22 · PostgreSQL 17 · Fastify 5 · Zod · node-postgres ·
Vitest · fast-check (model-based property tests) · ESLint · Prettier · GitHub Actions

## The problem

Every product that moves money (wallets, marketplaces, payouts, billing credits) needs a ledger. The
usual first version is a `balance` column updated by application code. It breaks in predictable ways:

- **Lost updates.** Two requests read the same balance, both pass the funds check, both write. The
  customer spends money they do not have, and the balance no longer matches history.
- **Double charges.** A mobile client times out and retries; the server processed the first request too.
- **Partial writes.** A crash between "debit A" and "credit B" leaves money missing.
- **Silent corruption.** A bug writes one side of a transfer, and nothing notices until reconciliation.

## How it works

- **Double entry.** Every change is an entry of two or more postings that sum to zero per currency.
  Balances are a cache of the postings, the source of truth.
- **The database enforces the rules, not just the code:**
  - a deferred constraint trigger rejects any entry that does not balance at COMMIT, even one written
    with raw SQL;
  - `CHECK (allow_negative OR balance * normal - held >= 0)` makes overdrafts impossible;
  - triggers make entries and postings append-only: mistakes are fixed with reversing entries.
- **Row locks in a fixed order.** A transfer locks its accounts with `SELECT ... FOR UPDATE ORDER BY id`
  before checking funds, so concurrent payments from one wallet are serialized and cannot deadlock.
- **Idempotency keys.** Every money-moving API call requires `Idempotency-Key`. A retry returns the
  original result (`200` + `Idempotent-Replayed: true`); reusing a key for a different request is a
  `409`. Two simultaneous requests with the same key resolve through the unique index.
- **Holds (authorize, then capture).** Like card payments: a hold reserves funds (`available =
balance - held`), then is captured in full or in part, released, or expires.
- **Integer minor units only.** No floating-point money.

## Results

From `npm run eval` ([full report](eval/reports/evaluation.md)). Each configuration starts from a fresh
database. 40 wallets of $100 each, 32 concurrent clients, 4,000 payments of up to $60 (so many would
overdraw), 10% of payments sent twice at the same moment, and 2% of transactions crashing just before
COMMIT and then retried. Invariants are recomputed from the postings afterwards.

| configuration                                              | overdrawn accounts | wrong cached balances | duplicate payments | unbalanced entries | money created |
| ---------------------------------------------------------- | ------------------ | --------------------- | ------------------ | ------------------ | ------------- |
| **full design**                                            | **0**              | **0**                 | **0**              | **0**              | **$0**        |
| without row locks (read, check, write back)                | 13                 | 40                    | 0                  | 0                  | $0            |
| without idempotency keys                                   | 0                  | 0                     | 250                | 0                  | $0            |
| an app bug drops a leg in 1% of entries, database check on | 0                  | 0                     | 0                  | 0                  | $0            |
| the same bug, database check off                           | 5                  | 19                    | 0                  | 28                 | $655.96       |

Each row removes one safeguard, and each safeguard prevents a different failure. The last two rows show
why the check belongs in the database: the same application bug is either refused at COMMIT or
silently creates $656 out of nothing. The counts in the broken rows change from run to run because
they depend on timing; the full design is zero in every run, and CI fails if it is not.

**Model-based property test.** fast-check generates random sequences of transfers (with repeated and
conflicting idempotency keys), holds, releases, captures and reversals, runs them against the real
ledger and against a few-line in-memory model, and requires identical balances and zero invariant
violations: 60 sequences per run. It found a real ordering bug during development: capturing a hold
updated the balance before releasing the hold, so the overdraft check briefly saw the money twice.

**Throughput** on a laptop (PostgreSQL in Docker), full design: 130-200 payments/s with 32 clients when
payments are spread over many accounts. With every payment going to one merchant account, throughput
stays around 50/s, because one row is locked by every transaction. See
[known limitations](docs/known-limitations.md) for the standard fix.

## API

| method | path                      |                                                                          |
| ------ | ------------------------- | ------------------------------------------------------------------------ |
| POST   | `/accounts`               | create an account (`asset`, `liability`, `equity`, `revenue`, `expense`) |
| GET    | `/accounts/:id`           | balance, held, available                                                 |
| GET    | `/accounts/:id/statement` | postings with running balance                                            |
| POST   | `/transfers`              | `{from, to, amount}` or `{legs: [...]}`; requires `Idempotency-Key`      |
| POST   | `/holds`                  | reserve funds; requires `Idempotency-Key`                                |
| POST   | `/holds/:id/capture`      | capture all or part of a hold                                            |
| POST   | `/holds/:id/release`      | release a hold                                                           |
| POST   | `/entries/:id/reverse`    | reverse an entry (once); requires `Idempotency-Key`                      |

Errors use stable codes: `insufficient_funds` (422), `idempotency_conflict` (409), `already_reversed`
(409), `not_found` (404), `invalid` (400).

## Run it

```bash
docker run -d --name ledger-pg -e POSTGRES_USER=ledger -e POSTGRES_PASSWORD=ledger -e POSTGRES_DB=ledger \
  -p 55432:5432 postgres:17-alpine
npm ci
npm test            # 16 tests incl. the model-based property test
npm run eval        # concurrency and fault evaluation, writes eval/reports/
npm start           # API on http://127.0.0.1:3000
```

`DATABASE_URL` overrides the connection string.

## Repository map

| path                                     | what it is                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| [sql/001_schema.sql](sql/001_schema.sql) | tables, the balance trigger, the overdraft check, append-only triggers |
| [src/ledger.ts](src/ledger.ts)           | transfers, holds, captures, reversals, statements                      |
| [src/verify.ts](src/verify.ts)           | recomputes every invariant from the postings                           |
| [src/evaluate.ts](src/evaluate.ts)       | the concurrency and fault workload                                     |
| [test/model.test.ts](test/model.test.ts) | the model-based property test                                          |
| [docs/DESIGN.md](docs/DESIGN.md)         | decisions and alternatives                                             |

## License

MIT
