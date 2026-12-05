// Discovers tests/*.test.mjs. Suites that read TEST_DATABASE_URL need PostgreSQL
// and run only with --db (sequentially, since they share one fixture database).
// The archived Firestore rule suites need the Firebase emulator and are skipped.
// New test files are picked up automatically; one failing file hides no others.
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const dir = new URL('../tests/', import.meta.url);
const db = process.argv.includes('--db');
const args = process.argv.slice(2).filter((arg) => arg !== '--db');
const files = readdirSync(dir)
  .filter((name) => name.endsWith('.test.mjs') && !/^(firestore|ledger)-rules\./.test(name))
  .filter((name) => readFileSync(new URL(name, dir), 'utf8').includes('TEST_DATABASE_URL') === db)
  .sort()
  .map((name) => `tests/${name}`);
const { status } = spawnSync(
  process.execPath,
  [
    ...(db ? ['--env-file-if-exists=.env.test'] : []),
    '--test',
    ...(db ? ['--test-concurrency=1'] : []),
    ...args,
    ...files,
  ],
  { stdio: 'inherit' },
);
process.exit(status ?? 1);
