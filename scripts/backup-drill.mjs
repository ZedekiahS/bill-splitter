// Backup restore drill: dump the live database, restore the dump into a new
// scratch database with scripts/restore-database.mjs, and check that users,
// ledgers, receipts and every ledger's member balances match. The scratch
// database is dropped afterwards unless --keep is given.
//
//   DATABASE_URL=… PGHOST=… PGUSER=… node scripts/backup-drill.mjs [--keep]
//
// pg_dump, pg_restore, createdb, dropdb and psql must be on PATH, and the
// libpq account (PGHOST/PGUSER/password file) must be allowed to create databases.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createStateStore } from '../public/scripts/ledger-domain.mjs';
import { memberBalances } from '../public/scripts/ledger-core.mjs';

const source = process.env.DATABASE_URL;
if (!source) throw new Error('DATABASE_URL is required.');
const keep = process.argv.includes('--keep');
const scratch = `bill_splitter_drill_${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
const run = (tool, args) => execFileSync(tool, args, { stdio: 'inherit', windowsHide: true });

async function fingerprint(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const count = async (table) =>
      (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
    const result = {
      users: await count('bs_users'),
      emailTokens: await count('bs_email_tokens'),
      sessions: await count('bs_sessions'),
      statementLinks: await count('bs_statement_links'),
      ledgers: await count('bs_ledgers'),
      receipts: await count('bs_receipts'),
      receiptBytes: (
        await client.query(
          'SELECT coalesce(sum(octet_length(bytes)),0)::bigint::text AS n FROM bs_receipts',
        )
      ).rows[0].n,
      balances: {},
    };
    const { rows } = await client.query('SELECT id,owner_id,body FROM bs_ledgers ORDER BY id');
    for (const { id, owner_id: ownerId, body } of rows) {
      const viewer = body.ledgers[id].memberUids[0] || ownerId;
      const snapshot = await createStateStore({
        user: { uid: viewer },
        read: () => body,
        mutate: () => {
          throw new Error('read only');
        },
      }).loadLedger(id);
      result.balances[id] = memberBalances(snapshot).map((m) => [m.memberId, m.balanceCents]);
    }
    return result;
  } finally {
    await client.end();
  }
}

const directory = await mkdtemp(join(tmpdir(), 'bill-splitter-drill-'));
const dump = join(directory, 'backup.dump');
let restored = false;
try {
  console.log('1/4 Dumping the live database…');
  run('pg_dump', ['--format=custom', '--no-password', `--file=${dump}`, `--dbname=${source}`]);
  console.log(`2/4 Restoring into ${scratch}…`);
  run(process.execPath, [
    fileURLToPath(new URL('./restore-database.mjs', import.meta.url)),
    dump,
    scratch,
  ]);
  restored = true;
  console.log('3/4 Comparing users, ledgers, receipts and balances…');
  const target = new URL(source);
  target.pathname = '/' + scratch;
  const [before, after] = [await fingerprint(source), await fingerprint(target.href)];
  const problems = [];
  for (const key of ['emailTokens', 'sessions', 'statementLinks'])
    if (after[key] !== 0) problems.push(`restored ${key} should be empty`);
  for (const key of ['users', 'ledgers', 'receipts', 'receiptBytes'])
    if (before[key] !== after[key])
      problems.push(`${key}: live ${before[key]}, restored ${after[key]}`);
  for (const [id, balances] of Object.entries(before.balances))
    if (JSON.stringify(balances) !== JSON.stringify(after.balances[id]))
      problems.push(`ledger ${id}: balances differ`);
  if (problems.length) {
    console.error('Drill FAILED:\n- ' + problems.join('\n- '));
    process.exitCode = 1;
  } else
    console.log(
      `Drill passed: ${after.users} users, ${after.ledgers} ledgers, ${after.receipts} receipts, balances identical.`,
    );
} finally {
  await rm(directory, { recursive: true, force: true });
  if (restored && !keep) {
    console.log(`4/4 Dropping ${scratch}…`);
    run('dropdb', ['--no-password', scratch]);
  } else if (restored) console.log(`4/4 Kept ${scratch} for inspection.`);
}
