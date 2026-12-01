import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const fullCommit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function readRevision() {
  // Prefer the checkout. A build may provide its commit when Git is unavailable.
  if (existsSync(new URL('../.git', import.meta.url))) {
    const git = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    const commit = git.stdout?.trim();
    if (git.status === 0 && fullCommit.test(commit)) return commit.toLowerCase();
  }
  const commit = process.env.APP_REVISION?.trim();
  return fullCommit.test(commit) ? commit.toLowerCase() : null;
}

// Capture once so updating the checkout cannot relabel an already-running process.
export const revision = readRevision();

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (revision) console.log(revision);
  else process.exitCode = 1;
}
