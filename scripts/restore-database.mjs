import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [archive, target, ...extra] = process.argv.slice(2);
if (!archive || !/^[a-z_][a-z0-9_]{0,62}$/.test(target ?? '') || extra.length) {
  console.error('Usage: node scripts/restore-database.mjs <backup.dump> <new_database_name>');
  process.exitCode = 1;
} else {
  try {
    await restore(resolve(archive), target);
    console.log(`Restored ${target}. Sign in again and reissue statement links and invitations.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function restore(file, database) {
  const run = (tool, args) => execFileSync(tool, args, { stdio: 'inherit', windowsHide: true });
  const list = (...options) =>
    execFileSync('pg_restore', ['--list', ...options, file], {
      encoding: 'utf8',
      windowsHide: true,
    }).split(/\r?\n/);
  const entries = list();
  if (!entries.some((line) => /^\d+; \d+ \d+ TABLE DATA public bs_ledgers /.test(line))) {
    throw new Error('Expected a full Bill Splitter archive with public.bs_ledgers data.');
  }
  // PostgreSQL selects the table-data entries by name. Keep their schema and
  // constraints, but never replay the old grants, even from a pre-change dump.
  const grants = new Set(
    list(
      '--data-only',
      '--schema=public',
      '--table=bs_sessions',
      '--table=bs_email_tokens',
      '--table=bs_statement_links',
    ).filter((line) => /^\d+; \d+ \d+ TABLE DATA /.test(line)),
  );
  const directory = await mkdtemp(join(tmpdir(), 'bill-splitter-restore-'));
  const contents = join(directory, 'archive.list');
  let created = false;
  try {
    await writeFile(contents, entries.filter((line) => !grants.has(line)).join('\n'), {
      mode: 0o600,
    });
    // createdb refuses an existing target; do not use --clean or reconnect to
    // the source named in the archive. Keep libpq credentials out of arguments.
    run('createdb', ['--no-password', '--template=template0', database]);
    created = true;
    run('pg_restore', [
      '--no-password',
      '--single-transaction',
      '--no-owner',
      '--no-privileges',
      '--dbname',
      database,
      '--use-list',
      contents,
      file,
    ]);
    // Older archives may predate the sharing table. Run the same SQL as
    // db:migrate, then expire access before allowing cutover.
    run('psql', [
      '--no-password',
      '--no-psqlrc',
      '--quiet',
      '--set=ON_ERROR_STOP=1',
      '--single-transaction',
      '--dbname',
      database,
      '--file',
      fileURLToPath(new URL('../server/schema.sql', import.meta.url)),
      '--file',
      fileURLToPath(new URL('./expire-restored-access.sql', import.meta.url)),
    ]);
  } catch (error) {
    if (!created) throw error;
    throw new Error(
      `${error.message}\nRestore incomplete: keep ${database} offline. Fix the error and retry with a new database name.`,
      { cause: error },
    );
  } finally {
    await rm(contents, { force: true });
    await rmdir(directory);
  }
}
