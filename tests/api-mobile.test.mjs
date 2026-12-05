import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { database, migrate } from '../server/database.mjs';
import { buildApp } from '../server/app.mjs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required; use the dedicated local test database.');
const target = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !target.pathname.endsWith('_test'))
  throw new Error('Tests require a loopback database ending in _test.');
const pool = database(url),
  web = 'http://127.0.0.1:2801',
  shell = 'capacitor://localhost';
let app;
before(async () => {
  await migrate(pool);
  // Registration is rate limited per address; start from a clean window.
  await pool.query('DELETE FROM bs_auth_limits');
  app = await buildApp({ pool, origins: [web], appOrigins: [shell] });
});
after(async () => {
  await app.close();
  await pool.end();
});
const PASSWORD = 'Strong-local-test-123!';
const call = (method, path, { body, token, origin = shell, headers = {} } = {}) =>
  app.inject({
    method,
    url: path,
    payload: body,
    headers: {
      ...(origin ? { origin } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(method === 'POST' ? { 'x-bill-splitter': '1', 'idempotency-key': randomUUID() } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });

test('preflight allows only configured app origins', async () => {
  const ok = await call('OPTIONS', '/api/ledgers', {
    headers: { 'access-control-request-method': 'POST' },
  });
  assert.equal(ok.statusCode, 204);
  assert.equal(ok.headers['access-control-allow-origin'], shell);
  assert.match(ok.headers['access-control-allow-headers'], /Authorization/);
  assert.equal(ok.headers['access-control-allow-credentials'], undefined);
  const denied = await call('OPTIONS', '/api/ledgers', { origin: 'https://evil.example' });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.headers['access-control-allow-origin'], undefined);
});

test('an app shell signs in with a bearer token and never receives a cookie', async () => {
  const email = `shell-${randomUUID()}@example.test`;
  const registered = await call('POST', '/api/auth/register', {
    body: { email, displayName: 'Shell', password: PASSWORD },
    headers: { 'x-bill-splitter-session': 'token' },
  });
  assert.equal(registered.statusCode, 200, registered.body);
  assert.equal(registered.headers['set-cookie'], undefined);
  const { sessionToken: first } = registered.json();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  const login = await call('POST', '/api/auth/login', {
    body: { email, password: PASSWORD },
    headers: { 'x-bill-splitter-session': 'token' },
  });
  assert.equal(login.headers['set-cookie'], undefined);
  const token = login.json().sessionToken;
  assert.equal((await call('GET', '/api/auth/me', { token })).json().user.email, email);

  const created = await call('POST', '/api/ledgers', {
    token,
    body: { title: 'Trip', currency: 'CNY', ownerUid: 'ignored' },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.headers['access-control-allow-origin'], shell);
  // Native HTTP clients may omit Origin; the bearer token still authenticates.
  const list = await call('GET', '/api/ledgers', { token, origin: null });
  assert.equal(list.json().length, 1);

  const changed = await call('POST', '/api/account/password', {
    token,
    body: { currentPassword: PASSWORD, newPassword: 'Another-strong-456!' },
  });
  assert.equal(changed.statusCode, 200, changed.body);
  const next = changed.json().sessionToken;
  assert.ok(next && next !== token);
  assert.equal((await call('GET', '/api/auth/me', { token })).json().user, null);
  await call('POST', '/api/auth/logout', { token: next, body: {} });
  assert.equal((await call('GET', '/api/auth/me', { token: next })).json().user, null);
});

test('cookie requests from an app origin or unknown origin are still rejected', async () => {
  const email = `web-${randomUUID()}@example.test`;
  const registered = await call('POST', '/api/auth/register', {
    origin: web,
    body: { email, displayName: 'Web', password: PASSWORD },
  });
  const cookie = registered.headers['set-cookie'].split(';')[0];
  const forged = await call('POST', '/api/ledgers', {
    origin: 'https://evil.example',
    body: { title: 'X', currency: 'CNY' },
    headers: { cookie },
  });
  assert.equal(forged.statusCode, 403);
  const fromShell = await call('POST', '/api/ledgers', {
    body: { title: 'X', currency: 'CNY' },
    headers: { cookie },
  });
  assert.equal(fromShell.statusCode, 403);
  const tokenless = await call('POST', '/api/ledgers', {
    origin: null,
    body: { title: 'X', currency: 'CNY' },
    headers: { cookie },
  });
  assert.equal(tokenless.statusCode, 403);
});

test('app origins must be well-formed and distinct from web origins', async () => {
  await assert.rejects(buildApp({ pool, origins: [web], appOrigins: ['not an origin'] }));
  await assert.rejects(buildApp({ pool, origins: [web], appOrigins: [web] }));
});
