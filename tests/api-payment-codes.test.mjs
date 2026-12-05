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
  origin = 'http://127.0.0.1:2802',
  outbox = [];
const mailer = {
  enabled: true,
  async send(message) {
    outbox.push(message);
  },
};
let app;
before(async () => {
  await migrate(pool);
  // Registration is rate limited per address; start from a clean window.
  await pool.query('DELETE FROM bs_auth_limits');
  app = await buildApp({ pool, origins: [origin], mailer });
});
after(async () => {
  await app.close();
  await pool.end();
});
const PASSWORD = 'Strong-local-test-123!';
async function request(method, path, body, user) {
  return app.inject({
    method,
    url: path,
    payload: body,
    headers: {
      origin,
      'x-bill-splitter': '1',
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      ...(user ? { cookie: user.cookie } : {}),
    },
  });
}
async function good(method, path, body, user) {
  const response = await request(method, path, body, user);
  assert.ok(response.statusCode < 300, response.body);
  const data = response.json();
  return Object.hasOwn(data, 'result') ? data.result : data;
}
const cookieOf = (response) => response.headers['set-cookie'].split(';')[0];
async function register(name) {
  const email = `${name.toLowerCase()}-${randomUUID()}@example.test`;
  const response = await request('POST', '/api/auth/register', {
    email,
    displayName: name,
    password: PASSWORD,
  });
  assert.equal(response.statusCode, 200, response.body);
  return { ...response.json().user, email, cookie: cookieOf(response) };
}
async function login(email, password = PASSWORD) {
  return request('POST', '/api/auth/login', { email, password });
}
const command = (user, ledger, type, args) =>
  good('POST', `/api/ledgers/${ledger}/commands`, { type, args }, user);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function sharedLedger() {
  const owner = await register('Payee'),
    friend = await register('Payer'),
    stranger = await register('Stranger');
  const ledger = await good(
    'POST',
    '/api/ledgers',
    { title: 'Trip', currency: 'CNY', ownerUid: owner.uid },
    owner,
  );
  const memberId = await command(owner, ledger, 'addMember', ['Payer']);
  const token = await command(owner, ledger, 'createInvite', [memberId]);
  await good('POST', `/api/invites/${token}/commands`, { type: 'claim' }, friend);
  await good('POST', `/api/invites/${token}/commands`, { type: 'approve', uid: friend.uid }, owner);
  return { owner, friend, stranger, ledger, friendMemberId: memberId };
}

test('payment codes are validated, listed, replaced and removed', async () => {
  const user = await register('Coder');
  const save = (body) => request('POST', '/api/account/payment-codes', body, user);
  assert.equal((await save({ kind: 'bank', data: PNG.toString('base64') })).statusCode, 400);
  assert.equal(
    (await save({ kind: 'wechat', data: Buffer.from('<svg/>').toString('base64') })).statusCode,
    400,
  );
  const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
  assert.equal((await save({ kind: 'wechat', data: big.toString('base64') })).statusCode, 413);
  assert.equal((await save({ kind: 'wechat', data: 'not base64!' })).statusCode, 400);

  let saved = await good(
    'POST',
    '/api/account/payment-codes',
    { kind: 'alipay', data: PNG.toString('base64'), note: ' 支付宝 138****0000 ' },
    user,
  );
  saved = await good(
    'POST',
    '/api/account/payment-codes',
    { kind: 'wechat', data: PNG.toString('base64') },
    user,
  );
  assert.deepEqual(
    saved.codes.map((c) => [c.kind, c.note]),
    [
      ['wechat', ''],
      ['alipay', '支付宝 138****0000'],
    ],
  );
  const image = await request('GET', '/api/account/payment-codes/wechat', undefined, user);
  assert.equal(image.statusCode, 200);
  assert.equal(image.headers['content-type'], 'image/png');
  assert.deepEqual(image.rawPayload, PNG);

  const exported = await good('GET', '/api/account/export', undefined, user);
  assert.deepEqual(
    exported.paymentCodes.map((c) => [c.kind, c.data]),
    [
      ['alipay', PNG.toString('base64')],
      ['wechat', PNG.toString('base64')],
    ],
  );

  const removed = await good('POST', '/api/account/payment-codes/remove', { kind: 'wechat' }, user);
  assert.deepEqual(
    removed.codes.map((c) => c.kind),
    ['alipay'],
  );
  assert.equal(
    (await request('GET', '/api/account/payment-codes/wechat', undefined, user)).statusCode,
    404,
  );
});

test('only members of a shared ledger see each other’s payment codes', async () => {
  const { owner, friend, stranger, ledger, friendMemberId } = await sharedLedger();
  await good(
    'POST',
    '/api/account/payment-codes',
    { kind: 'wechat', data: PNG.toString('base64') },
    owner,
  );
  const listed = await good('GET', `/api/ledgers/${ledger}/payment-codes`, undefined, friend);
  const [ownerMemberId] = Object.keys(listed.members);
  assert.ok(ownerMemberId && ownerMemberId !== friendMemberId);
  assert.deepEqual(
    listed.members[ownerMemberId].map((c) => c.kind),
    ['wechat'],
  );
  const path = `/api/ledgers/${ledger}/members/${ownerMemberId}/payment-codes/wechat`;
  const image = await request('GET', path, undefined, friend);
  assert.equal(image.statusCode, 200);
  assert.deepEqual(image.rawPayload, PNG);

  assert.equal((await request('GET', path, undefined, stranger)).statusCode, 403);
  assert.equal(
    (await request('GET', `/api/ledgers/${ledger}/payment-codes`, undefined, stranger)).statusCode,
    403,
  );
  assert.equal(
    (
      await request(
        'GET',
        `/api/ledgers/${ledger}/members/${friendMemberId}/payment-codes/wechat`,
        undefined,
        owner,
      )
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await request(
        'GET',
        `/api/ledgers/${ledger}/members/..%2F/payment-codes/wechat`,
        undefined,
        friend,
      )
    ).statusCode,
    404,
  );
});

test('deleting an account removes its payment codes', async () => {
  const user = await register('Leaver');
  await good(
    'POST',
    '/api/account/payment-codes',
    { kind: 'other', data: PNG.toString('base64') },
    user,
  );
  await good('POST', '/api/account/delete', { password: PASSWORD, confirm: true }, user);
  const { rows } = await pool.query('SELECT 1 FROM bs_payment_codes WHERE user_id=$1', [user.uid]);
  assert.equal(rows.length, 0);
});
