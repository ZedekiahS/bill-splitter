-- Run offline against the restored database, in a single transaction.
TRUNCATE public.bs_sessions, public.bs_statement_links, public.bs_email_tokens;

-- bs_invites maps tokens to ledgers. As with an ordinary revocation, the
-- ledger status closes both new claims and approval of earlier pending claims.
UPDATE public.bs_ledgers AS ledger
SET body = jsonb_set(ledger.body, '{invites}', (ledger.body->'invites') || revoked.invites),
    revision = ledger.revision + 1
FROM (
    SELECT source.id, jsonb_object_agg(token, invite || '{"status":"revoked"}'::jsonb) AS invites
    FROM public.bs_ledgers AS source
    CROSS JOIN LATERAL jsonb_each(source.body->'invites') AS entry(token, invite)
    WHERE invite->>'status' = 'open'
    GROUP BY source.id
) AS revoked
WHERE ledger.id = revoked.id;
