import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError, fail } from '../public/scripts/domain-error.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Every module the server loads, including shared browser modules.
function serverModules() {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(/from\s+['"](\.[^'"]+)['"]/g))
      walk(resolve(dirname(file), spec));
  };
  for (const name of readdirSync(resolve(root, 'server')))
    if (name.endsWith('.mjs')) walk(resolve(root, 'server', name));
  return [...seen];
}

test('server-side user-facing errors declare their status instead of relying on wording', () => {
  const offenders = [];
  for (const file of serverModules()) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\bError\(\s*['`][^'`]*[一-鿿]/g)) {
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`${relative(root, file)}:${line}`);
    }
  }
  assert.deepEqual(offenders, [], 'Use fail(message, status) from domain-error.mjs');
});

test('domain errors carry a stable code for each status', () => {
  const error = fail('只有账本管理员可以进行此操作。', 403);
  assert.ok(error instanceof DomainError);
  assert.equal(error.statusCode, 403);
  assert.equal(error.code, 'forbidden');
  assert.equal(fail('x').code, 'invalid');
  assert.equal(fail('x', 409).code, 'conflict');
});
