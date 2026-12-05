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
  origin = 'http://127.0.0.1:2801',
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
  app = await buildApp({ pool, origins: [origin], mailer, registerLimit: 25 });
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
const me = async (user) => (await request('GET', '/api/auth/me', undefined, user)).json().user;
const command = (user, ledger, type, args) =>
  good('POST', `/api/ledgers/${ledger}/commands`, { type, args }, user);
const lastLink = (param) =>
  new URL(outbox.at(-1).text.match(/https?:\/\/\S+/)[0]).searchParams.get(param);

test('profile name and password changes; password change signs out other devices', async () => {
  const alice = await register('Alice');
  const second = { cookie: cookieOf(await login(alice.email)) };
  const renamed = await good('POST', '/api/account/profile', { displayName: ' Ally ' }, alice);
  assert.equal(renamed.user.displayName, 'Ally');
  assert.equal((await me(second)).displayName, 'Ally');
  assert.equal(
    (await request('POST', '/api/account/profile', { displayName: '' }, alice)).statusCode,
    400,
  );
  const wrong = await request(
    'POST',
    '/api/account/password',
    { currentPassword: 'Wrong-password-123', newPassword: 'Another-strong-456!' },
    alice,
  );
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.json().error.code, 'wrong_password');
  const changed = await request(
    'POST',
    '/api/account/password',
    { currentPassword: PASSWORD, newPassword: 'Another-strong-456!' },
    alice,
  );
  assert.equal(changed.statusCode, 200, changed.body);
  const current = { cookie: cookieOf(changed) };
  assert.equal((await me(current)).uid, alice.uid);
  assert.equal(await me(second), null);
  assert.equal((await login(alice.email)).statusCode, 401);
  assert.equal((await login(alice.email, 'Another-strong-456!')).statusCode, 200);
});

test('sign out everywhere revokes every session', async () => {
  const bob = await register('Bob');
  const other = { cookie: cookieOf(await login(bob.email)) };
  await pool.query(
    "INSERT INTO bs_push_subscriptions(endpoint,user_id,p256dh,auth) VALUES($1,$2,'key','auth')",
    ['https://example.test/push/' + randomUUID(), bob.uid],
  );
  await good('POST', '/api/account/sign-out-everywhere', {}, bob);
  assert.equal(await me(bob), null);
  assert.equal(await me(other), null);
  assert.equal(
    (await pool.query('SELECT 1 FROM bs_push_subscriptions WHERE user_id=$1', [bob.uid])).rowCount,
    0,
  );
});

test('email verification and password reset use single-use emailed links', async () => {
  const cara = await register('Cara');
  assert.equal((await good('GET', '/api/auth/config')).mail, true);
  assert.equal((await me(cara)).emailVerified, false);
  await good('POST', '/api/account/verification-email', {}, cara);
  assert.equal(outbox.at(-1).to, cara.email);
  const verify = lastLink('verify-email');
  await good('POST', '/api/auth/verify-email', { token: verify });
  assert.equal((await me(cara)).emailVerified, true);
  assert.equal(
    (await request('POST', '/api/auth/verify-email', { token: verify })).statusCode,
    400,
  );

  const { code } = await good('POST', '/api/auth/recovery-code', { password: PASSWORD }, cara);
  const sent = outbox.length;
  await good('POST', '/api/auth/reset-request', { email: `nobody-${randomUUID()}@example.test` });
  assert.equal(outbox.length, sent, 'unknown addresses get the same answer and no mail');
  await good('POST', '/api/auth/reset-request', { email: cara.email });
  const reset = lastLink('reset-password');
  await good('POST', '/api/auth/reset-password', { token: reset, password: 'Reset-strong-789!' });
  assert.equal(await me(cara), null, 'reset signs out every session');
  assert.equal(
    (
      await request('POST', '/api/auth/recover', {
        email: cara.email,
        code,
        password: 'Another-strong-456!',
      })
    ).statusCode,
    401,
  );
  assert.equal((await login(cara.email, 'Reset-strong-789!')).statusCode, 200);
  assert.equal(
    (
      await request('POST', '/api/auth/reset-password', {
        token: reset,
        password: 'Again-strong-1!',
      })
    ).statusCode,
    400,
  );
});

test('account deletion requires handing over shared ledgers, then leaves and removes data', async () => {
  const owner = await register('Owner'),
    friend = await register('Friend');
  const shared = await good(
    'POST',
    '/api/ledgers',
    { title: 'Shared flat', currency: 'CNY', ownerUid: owner.uid },
    owner,
  );
  const solo = await good(
    'POST',
    '/api/ledgers',
    { title: 'Solo', currency: 'CNY', ownerUid: owner.uid },
    owner,
  );
  const memberId = await command(owner, shared, 'addMember', ['Friend']);
  const token = await command(owner, shared, 'createInvite', [memberId]);
  await good('POST', `/api/invites/${token}/commands`, { type: 'claim' }, friend);
  await good('POST', `/api/invites/${token}/commands`, { type: 'approve', uid: friend.uid }, owner);

  const plan = await good('GET', '/api/account/deletion-plan', undefined, owner);
  assert.deepEqual(
    plan.blocked.map((l) => l.title),
    ['Shared flat'],
  );
  assert.deepEqual(
    plan.remove.map((l) => l.title),
    ['Solo'],
  );
  const blocked = await request(
    'POST',
    '/api/account/delete',
    { password: PASSWORD, confirm: true },
    owner,
  );
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error.code, 'ownership_required');
  assert.equal((await request('GET', `/api/ledgers/${solo}`, undefined, owner)).statusCode, 200);

  await command(owner, shared, 'transferOwnership', [
    (await good('GET', `/api/ledgers/${shared}`, undefined, owner)).members.find(
      (m) => m.uid === friend.uid,
    ).id,
  ]);
  assert.equal(
    (
      await request(
        'POST',
        '/api/account/delete',
        { password: 'wrong-password-1', confirm: true },
        owner,
      )
    ).statusCode,
    401,
  );
  const deleted = await good(
    'POST',
    '/api/account/delete',
    { password: PASSWORD, confirm: true },
    owner,
  );
  assert.deepEqual([deleted.removed, deleted.left], [1, 1]);
  assert.equal(await me(owner), null);
  assert.equal((await login(owner.email)).statusCode, 401);
  const after = await good('GET', `/api/ledgers/${shared}`, undefined, friend);
  assert.equal(after.ledger.ownerUid, friend.uid);
  assert.deepEqual(after.ledger.memberUids, [friend.uid]);
  const { rows } = await pool.query('SELECT 1 FROM bs_ledgers WHERE id=$1', [solo]);
  assert.equal(rows.length, 0);
  const user = await pool.query('SELECT display_name,deleted_at FROM bs_users WHERE id=$1', [
    owner.uid,
  ]);
  assert.equal(user.rows[0].display_name, '已注销用户');
  assert.ok(user.rows[0].deleted_at);
  // The address can be registered again as a new account.
  const again = await request('POST', '/api/auth/register', {
    email: owner.email,
    displayName: 'New owner',
    password: PASSWORD,
  });
  assert.equal(again.statusCode, 200, again.body);
});

test('account export lists ledgers and private budgets without other secrets', async () => {
  const dana = await register('Dana');
  await good('POST', '/api/ledgers', { title: 'Trip', currency: 'CNY', ownerUid: dana.uid }, dana);
  const data = await good('GET', '/api/account/export', undefined, dana);
  assert.equal(data.format, 'bill-splitter-account');
  assert.equal(data.account.email, dana.email);
  assert.deepEqual(
    data.ledgers.map((l) => [l.title, l.role]),
    [['Trip', 'owner']],
  );
  assert.ok(!JSON.stringify(data).includes('password'));
});

test('deletion preserves the former member’s private statement and requires settlement first', async () => {
  const owner = await register('FinalOwner'),
    former = await register('Former');
  const ledger = await good(
    'POST',
    '/api/ledgers',
    { title: 'Final trip', currency: 'CNY' },
    owner,
  );
  const guest = await command(owner, ledger, 'addMember', ['Former']);
  const invite = await command(owner, ledger, 'createInvite', [guest]);
  await good('POST', `/api/invites/${invite}/commands`, { type: 'claim' }, former);
  await good(
    'POST',
    `/api/invites/${invite}/commands`,
    { type: 'approve', uid: former.uid },
    owner,
  );
  const expenseId = await command(owner, ledger, 'addExpense', [
    {
      title: 'Meal',
      date: '2026-12-01',
      payerMemberId: guest,
      amountCents: 5000,
      shares: { owner: 5000 },
    },
  ]);
  await command(former, ledger, 'leaveLedger', [[]]);
  const close = () =>
    request('POST', '/api/account/delete', { confirm: true, password: PASSWORD }, owner);
  assert.equal((await close()).json().error.code, 'departed_balance');
  const statements = () => good('GET', '/api/departed-statements', undefined, former);
  assert.equal((await statements())[0].receive[0].amountCents, 5000);
  await command(owner, ledger, 'recordPayment', [
    {
      expenseId,
      fromMemberId: 'owner',
      toMemberId: guest,
      expectedVersion: 1,
      expectedRemaining: 5000,
      amountCents: 5000,
      date: '2026-12-02',
    },
  ]);
  const settled = await statements();
  assert.deepEqual(settled[0].receive, []);
  assert.equal((await close()).statusCode, 200);
  assert.deepEqual(await statements(), settled);
});
test('deleting a pending claimant frees the member for a new claim', async () => {
  const owner = await register('ClaimOwner'),
    pending = await register('Pending');
  const ledger = await good('POST', '/api/ledgers', { title: 'Claim', currency: 'CNY' }, owner);
  const member = await command(owner, ledger, 'addMember', ['Pending']);
  const token = await command(owner, ledger, 'createInvite', [member]);
  const route = `/api/invites/${token}/commands`;
  await good('POST', route, { type: 'claim' }, pending);
  await good('POST', '/api/account/delete', { confirm: true, password: PASSWORD }, pending);
  assert.equal(
    (await request('POST', route, { type: 'approve', uid: pending.uid }, owner)).statusCode,
    409,
  );
  assert.equal((await good('GET', `/api/ledgers/${ledger}`, undefined, owner)).claims.length, 0);
  const replacement = await register('Replacement');
  await good('POST', route, { type: 'claim' }, replacement);
  await good('POST', route, { type: 'approve', uid: replacement.uid }, owner);
});
