CREATE TABLE IF NOT EXISTS bs_schema (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS bs_users (
  id uuid PRIMARY KEY, display_name text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
-- Provider identities are separate from the permanent user ID used by ledgers.
CREATE TABLE IF NOT EXISTS bs_identities (
  provider text NOT NULL, subject text NOT NULL, user_id uuid NOT NULL REFERENCES bs_users(id),
  password_hash text, verified boolean NOT NULL DEFAULT false,
  PRIMARY KEY(provider,subject), UNIQUE(user_id,provider)
);
CREATE TABLE IF NOT EXISTS bs_sessions (
  token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES bs_users(id),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE bs_identities ADD COLUMN IF NOT EXISTS recovery_hash text;
CREATE INDEX IF NOT EXISTS bs_session_expiry ON bs_sessions(expires_at);
CREATE TABLE IF NOT EXISTS bs_auth_limits (
  key text PRIMARY KEY, count integer NOT NULL, expires_at timestamptz NOT NULL
);
-- A ledger is a transaction aggregate: locking its row serializes related writes
-- without locking other ledgers. Receipts are kept out of the JSON document.
CREATE TABLE IF NOT EXISTS bs_ledgers (
  id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES bs_users(id), body jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE bs_ledgers ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS bs_memberships (
  ledger_id uuid NOT NULL REFERENCES bs_ledgers(id), user_id uuid NOT NULL REFERENCES bs_users(id),
  PRIMARY KEY(ledger_id,user_id)
);
CREATE INDEX IF NOT EXISTS bs_membership_user ON bs_memberships(user_id);
CREATE TABLE IF NOT EXISTS bs_invites (
  id uuid PRIMARY KEY, ledger_id uuid NOT NULL REFERENCES bs_ledgers(id)
);
CREATE TABLE IF NOT EXISTS bs_receipts (
  id uuid PRIMARY KEY, ledger_id uuid NOT NULL REFERENCES bs_ledgers(id), expense_id uuid NOT NULL,
  name text NOT NULL, mime text NOT NULL, bytes bytea NOT NULL,
  CHECK (octet_length(bytes) BETWEEN 1 AND 2097152)
);
ALTER TABLE bs_receipts DROP CONSTRAINT IF EXISTS bs_receipts_bytes_check;
ALTER TABLE bs_receipts ADD CONSTRAINT bs_receipts_bytes_check CHECK (octet_length(bytes) BETWEEN 1 AND 2097152);
-- Retain request results for as long as the account can retry a saved draft.
CREATE TABLE IF NOT EXISTS bs_requests (
  user_id uuid NOT NULL REFERENCES bs_users(id), key uuid NOT NULL, fingerprint text NOT NULL,
  result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,key)
);
INSERT INTO bs_schema(version) VALUES (1) ON CONFLICT DO NOTHING;

-- Account-private monthly plans, excluded from shared ledger exports.
CREATE TABLE IF NOT EXISTS bs_personal_budgets (
 user_id uuid NOT NULL REFERENCES bs_users(id), month text NOT NULL, currency text NOT NULL,
 amount_cents bigint CHECK (amount_cents BETWEEN 0 AND 9007199254740991),
 version integer NOT NULL CHECK (version > 0), PRIMARY KEY(user_id,month,currency)
);

CREATE TABLE IF NOT EXISTS bs_statement_links (
  ledger_id uuid NOT NULL REFERENCES bs_ledgers(id) ON DELETE CASCADE,
  member_id text NOT NULL, link_id uuid NOT NULL, token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL, PRIMARY KEY(ledger_id, member_id)
);

CREATE INDEX IF NOT EXISTS bs_auth_limits_expiry ON bs_auth_limits(expires_at);
CREATE INDEX IF NOT EXISTS bs_statement_links_expiry ON bs_statement_links(expires_at);

-- Preserve the private closing balance of former members when the last owner deletes a ledger.
CREATE TABLE IF NOT EXISTS bs_closed_statements (
  user_id uuid NOT NULL REFERENCES bs_users(id), ledger_id uuid NOT NULL,
  statements jsonb NOT NULL, PRIMARY KEY(user_id,ledger_id)
);
ALTER TABLE bs_statement_links ADD COLUMN IF NOT EXISTS can_reply boolean NOT NULL DEFAULT false;
ALTER TABLE bs_statement_links ADD COLUMN IF NOT EXISTS include_details boolean NOT NULL DEFAULT false;

-- One-time 6-digit codes sent by email (verification, password reset). Only salted
-- scrypt hashes are stored; attempts counts wrong tries.
CREATE TABLE IF NOT EXISTS bs_email_tokens (
  token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES bs_users(id),
  purpose text NOT NULL CHECK (purpose IN ('verify','reset')), email text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS bs_email_tokens_user ON bs_email_tokens(user_id, purpose);
CREATE INDEX IF NOT EXISTS bs_email_tokens_email ON bs_email_tokens(email, purpose);
ALTER TABLE bs_email_tokens ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
-- Rows from the earlier emailed links have no salt and cannot be used as codes.
DELETE FROM bs_email_tokens WHERE position(':' in token_hash) = 0;
ALTER TABLE bs_users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- Receipts may live in S3-compatible object storage (server/receipt-storage.mjs);
-- then bytes is NULL and object_key names the stored file.
ALTER TABLE bs_receipts ALTER COLUMN bytes DROP NOT NULL;
ALTER TABLE bs_receipts ADD COLUMN IF NOT EXISTS object_key text;
ALTER TABLE bs_receipts DROP CONSTRAINT IF EXISTS bs_receipts_location_check;
ALTER TABLE bs_receipts ADD CONSTRAINT bs_receipts_location_check
  CHECK ((bytes IS NULL) <> (object_key IS NULL));

-- Payment QR codes shown to members of shared ledgers on the settlement page.
CREATE TABLE IF NOT EXISTS bs_payment_codes (
  user_id uuid NOT NULL REFERENCES bs_users(id),
  kind text NOT NULL CHECK (kind IN ('wechat','alipay','other')),
  mime text NOT NULL, bytes bytea NOT NULL, note text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id, kind)
);

-- Reminders (server/reminders.mjs): Web Push devices, per-person settings and
-- the keys of reminders already sent so each is sent once.
CREATE TABLE IF NOT EXISTS bs_push_subscriptions (
  endpoint text PRIMARY KEY, user_id uuid NOT NULL REFERENCES bs_users(id),
  p256dh text NOT NULL, auth text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bs_push_subscriptions_user ON bs_push_subscriptions(user_id);
CREATE TABLE IF NOT EXISTS bs_reminder_prefs (
  user_id uuid PRIMARY KEY REFERENCES bs_users(id), email boolean NOT NULL DEFAULT false,
  overdue_days integer NOT NULL DEFAULT 7 CHECK (overdue_days BETWEEN 0 AND 30),
  language text NOT NULL DEFAULT 'zh', time_zone text NOT NULL DEFAULT 'Asia/Shanghai'
);
CREATE TABLE IF NOT EXISTS bs_reminders_sent (
  user_id uuid NOT NULL REFERENCES bs_users(id), key text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id, key)
);
CREATE INDEX IF NOT EXISTS bs_reminders_sent_age ON bs_reminders_sent(sent_at);

-- Replies sent through a personal statement link without signing in: "I agree
-- with this statement" or "I have paid X". They never change balances; the
-- receiver records the payment in the app as before.
CREATE TABLE IF NOT EXISTS bs_statement_responses (
  id uuid PRIMARY KEY, ledger_id uuid NOT NULL REFERENCES bs_ledgers(id) ON DELETE CASCADE,
  member_id text NOT NULL, link_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('confirm','paid')), to_member_id text,
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0), note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(), handled_at timestamptz
);
-- Signed-in members report a payment inside the app; those rows have no link.
ALTER TABLE bs_statement_responses ALTER COLUMN link_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS bs_statement_responses_open ON bs_statement_responses(ledger_id) WHERE status='open';
