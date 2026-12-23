import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { buildApp } from '../server/app.mjs';

const root = new URL('../', import.meta.url);
const blueprint = readFileSync(new URL('render.yaml', root), 'utf8');

test('the Render proxy list resolves the visitor IP and ignores forged entries', async (t) => {
  const app = await buildApp({
    pool: { query: async () => ({ rows: [] }) },
    origins: ['https://ledger.example'],
    production: true,
    trustProxy: blueprint.match(/key: TRUST_PROXY\s+value: (\S+)/)[1],
  });
  t.after(() => app.close());
  app.get('/ip', (request) => ({ ip: request.ip }));
  const ip = async (forwarded) =>
    (
      await app.inject({
        url: '/ip',
        remoteAddress: '10.1.2.3',
        headers: { 'x-forwarded-for': forwarded },
      })
    ).json().ip;
  assert.equal(await ip('203.0.113.7, 172.68.1.1, 10.9.8.7'), '203.0.113.7');
  assert.equal(await ip('1.1.1.1, 203.0.113.7, 172.68.1.1, 10.9.8.7'), '203.0.113.7');
  assert.equal(await ip('2001:db8::7, 2606:4700::1'), '2001:db8::7');
});

test('migration refuses a pooled Neon address before connecting', () => {
  const { status, stderr } = spawnSync(process.execPath, ['server/migrate.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      DATABASE_URL: 'postgresql://user:secret@ep-a-1-pooler.us-west-2.aws.neon.tech/neondb',
    },
  });
  assert.equal(status, 1);
  assert.match(stderr, /Connection pooling/);
  assert.doesNotMatch(stderr, /secret/);
});
