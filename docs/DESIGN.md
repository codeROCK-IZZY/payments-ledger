# Design

## Invariants

1. Every entry's postings sum to zero in each currency.
2. An account's cached balance equals the sum of its postings.
3. No account that disallows it goes below zero on its normal side, counting funds on hold.
4. An idempotency key produces at most one entry, and a replay returns that entry.
5. History is never edited.

`src/verify.ts` recomputes all of them from the postings. The evaluation and the property test call it
after every run.

## Concurrency: pessimistic row locks in a fixed order

| option                                           | for                                                          | against                                                          |
| ------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------- |
| `SERIALIZABLE` isolation and retry               | no explicit locks                                            | retry storms under contention; every caller must retry correctly |
| optimistic version column                        | no blocking                                                  | many retries on busy accounts; same retry burden                 |
| **`SELECT ... FOR UPDATE ORDER BY id`** (chosen) | simple, predictable; the funds check sees the latest balance | busy accounts serialize (see "hot accounts")                     |

Ordering the locks by account id means two transfers between the same pair of accounts in opposite
directions always lock in the same order, so they cannot deadlock. Balance changes are relative
(`balance = balance + $delta`), written while the lock is held.

The evaluation's "without row locks" row removes the lock and writes back an absolute balance computed
from an earlier read, which is how most ORM code does it. It causes 13 overdrafts and 40 wrong balances
in the committed run.

## Idempotency inside the same transaction

The entry row carries the idempotency key and a hash of the request. Inserting it is the first statement
of the transaction (`ON CONFLICT DO NOTHING`):

- if the key is new, the transfer continues and the key commits or rolls back with it, so a failed
  payment can be retried with the same key;
- if a concurrent transaction holds the same key, Postgres makes this insert wait on the unique index
  and then reports the conflict, and the request returns the committed entry;
- if the stored hash differs, the key was reused for a different request: `409`.

No separate idempotency table can disagree with the ledger, because the key is the entry.

## Why the database checks too

Application checks prevent normal mistakes; database constraints catch bugs, migrations, scripts and
manual fixes. The entry-balance check is a deferred constraint trigger, because an entry's postings are
inserted inside one transaction and only need to balance at COMMIT.

## Holds

`held` is a cached sum of active holds on the account, and the overdraft constraint subtracts it. A
capture releases the whole hold and posts the captured amount in one transaction. The release must come
first: posting first briefly counts the money twice, so the overdraft constraint rejects a legitimate
capture. The model-based test found this.

## Money representation

Integers in minor units, JavaScript `number` restricted to safe integers (up to about $90 trillion in
cents); Postgres `bigint` values are parsed with a guard that throws outside that range. Currencies are
never mixed inside an account; a multi-currency entry balances in each currency separately (FX would go
through explicit FX accounts).
