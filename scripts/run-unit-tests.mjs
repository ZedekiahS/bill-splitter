// Runs every tests/*.test.mjs except suites that need PostgreSQL (api*) or the
// archived Firebase emulator (firestore-rules, ledger-rules). New unit test files
// are picked up automatically; a failure in one file does not hide the others.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const excluded = /^(api|api-scenarios|firestore-rules|ledger-rules)\.test\.mjs$/;
const files = readdirSync(new URL('../tests/', import.meta.url))
  .filter((name) => name.endsWith('.test.mjs') && !excluded.test(name))
  .sort()
  .map((name) => `tests/${name}`);
const { status } = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  stdio: 'inherit',
});
process.exit(status ?? 1);
