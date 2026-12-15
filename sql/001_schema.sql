-- Double-entry ledger. Amounts are integers in minor units (cents). A posting's amount is signed:
-- positive = debit, negative = credit. Every entry's postings sum to zero per currency.

CREATE TABLE IF NOT EXISTS accounts (
    id             text PRIMARY KEY CHECK (id ~ '^[a-z0-9:_-]{1,64}$'),
    name           text NOT NULL,
    type           text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
    currency       char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    -- +1 for debit-normal accounts (asset, expense), -1 for credit-normal ones (liability, equity, revenue)
    normal         smallint NOT NULL CHECK (normal IN (1, -1)),
    allow_negative boolean NOT NULL DEFAULT false,
    balance        bigint NOT NULL DEFAULT 0,   -- cached sum of postings (debit-positive)
    held           bigint NOT NULL DEFAULT 0 CHECK (held >= 0),
    version        bigint NOT NULL DEFAULT 0,
    created_at     timestamptz NOT NULL DEFAULT now(),
    -- The last line of defence against overdrafts: the balance on the account's normal side, minus
    -- funds on hold, may not go below zero unless the account explicitly allows it.
    CONSTRAINT no_overdraft CHECK (allow_negative OR balance * normal - held >= 0)
);

CREATE TABLE IF NOT EXISTS entries (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key text UNIQUE,
    request_hash    text,
    kind            text NOT NULL CHECK (kind IN ('transfer', 'capture', 'reversal', 'funding')),
    description     text NOT NULL DEFAULT '',
    reverses        uuid REFERENCES entries (id) UNIQUE,  -- an entry can be reversed at most once
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS postings (
    id         bigserial PRIMARY KEY,
    entry_id   uuid NOT NULL REFERENCES entries (id),
    account_id text NOT NULL REFERENCES accounts (id),
    amount     bigint NOT NULL CHECK (amount <> 0),
    currency   char(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS postings_account ON postings (account_id, id);
CREATE INDEX IF NOT EXISTS postings_entry ON postings (entry_id);

CREATE TABLE IF NOT EXISTS holds (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key text UNIQUE,
    account_id      text NOT NULL REFERENCES accounts (id),
    amount          bigint NOT NULL CHECK (amount > 0),
    status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'captured', 'released')),
    entry_id        uuid REFERENCES entries (id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz NOT NULL
);

-- Every entry must balance per currency, and each posting's currency must match its account.
-- Deferred to COMMIT so an entry's postings can be inserted one by one inside the transaction.
CREATE OR REPLACE FUNCTION check_entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    bad record;
BEGIN
    SELECT currency, sum(amount) AS total INTO bad
      FROM postings WHERE entry_id = NEW.entry_id
     GROUP BY currency HAVING sum(amount) <> 0 LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'entry % does not balance in %: off by %', NEW.entry_id, bad.currency, bad.total
            USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM postings p JOIN accounts a ON a.id = p.account_id
                WHERE p.entry_id = NEW.entry_id AND p.currency <> a.currency) THEN
        RAISE EXCEPTION 'entry % posts a currency that does not match its account', NEW.entry_id
            USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM postings WHERE entry_id = NEW.entry_id) < 2 THEN
        RAISE EXCEPTION 'entry % needs at least two postings', NEW.entry_id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS entry_balanced ON postings;
CREATE CONSTRAINT TRIGGER entry_balanced
    AFTER INSERT ON postings DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_entry_balanced();

-- The ledger is append-only: history is corrected with reversing entries, never edited.
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;

DROP TRIGGER IF EXISTS postings_append_only ON postings;
CREATE TRIGGER postings_append_only BEFORE UPDATE OR DELETE ON postings
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
DROP TRIGGER IF EXISTS entries_append_only ON entries;
CREATE TRIGGER entries_append_only BEFORE UPDATE OR DELETE ON entries
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
