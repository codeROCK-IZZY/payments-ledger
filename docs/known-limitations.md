# Known limitations

- **Hot accounts.** Every payment to one merchant locks the same row, so throughput on that account is
  bounded by one transaction at a time (about 50 payments/s in the benchmark). The standard fix is to
  split the hot account into N sub-accounts and pick one per payment (summing them for the balance), or
  to post to the merchant asynchronously from a queue. Not implemented here.
- **Failed attempts are not stored under their idempotency key.** A payment refused for insufficient
  funds can be retried with the same key and succeed later. Some APIs (for example Stripe's) store and
  replay the error instead. That is a product choice; storing errors needs a separate table.
- **Single database.** No sharding or cross-region replication. The design assumes one primary.
- **No authentication.** The API has no auth or per-client authorization; put it behind a gateway.
- **Benchmarks are from one laptop** with PostgreSQL in Docker; treat them as relative, not absolute.
- **Hold expiry is a sweep** (`releaseExpired`), not a timer. Run it from a scheduler.
- **No FX.** Accounts have a single currency; converting needs FX accounts and rates, which are out of
  scope.
