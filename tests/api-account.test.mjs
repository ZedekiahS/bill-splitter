import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { encode, hash } from '../server/auth.mjs';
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
const lastCode = () => outbox.at(-1).text.match(/^\d{6}$/m)[0];
const wrongCode = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
// The one-minute pause between codes, without waiting for it.
const skipCooldown = () =>
  pool.query("UPDATE bs_auth_limits SET expires_at=now()-interval '1 second' WHERE count<=2");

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

test('registration rejects address lists and display-address syntax', async () => {
  const address = `${randomUUID()}@example.test`;
  for (const email of [`${address},other@example.test`, `<${address}>`]) {
    const response = await request('POST', '/api/auth/register', {
      email,
      displayName: 'Invalid',
      password: PASSWORD,
    });
    assert.equal(response.statusCode, 400);
  }
});

test('a legacy address list keeps its account and ledger but cannot send or redeem mail codes', async () => {
  const owner = await register('Legacy');
  const ledger = await good('POST', '/api/ledgers', { title: 'Trip', currency: 'CNY' }, owner);
  const guest = await command(owner, ledger, 'addMember', ['Guest']);
  await command(owner, ledger, 'addExpense', [
    {
      title: 'Lunch',
      date: '2026-12-01',
      payerMemberId: 'owner',
      amountCents: 1501,
      shares: { owner: 751, [guest]: 750 },
    },
  ]);
  const readLedger = (user) => good('GET', `/api/ledgers/${ledger}`, undefined, user);
  const original = await readLedger(owner);
  const { code: recovery } = await good(
    'POST',
    '/api/auth/recovery-code',
    { password: PASSWORD },
    owner,
  );
  // Simulate an identity registered before single-recipient validation.
  const email = `${owner.email},other@example.test`;
  await pool.query("UPDATE bs_identities SET subject=$2 WHERE provider='email' AND user_id=$1", [
    owner.uid,
    email,
  ]);
  const signedIn = await login(email);
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  const user = { cookie: cookieOf(signedIn) };
  assert.equal((await me(user)).uid, owner.uid);
  const sent = outbox.length;
  assert.equal(
    (await request('POST', '/api/account/verification-email', {}, user)).statusCode,
    400,
  );
  assert.equal((await request('POST', '/api/auth/reset-request', { email })).statusCode, 400);
  assert.equal(outbox.length, sent);
  assert.equal(
    (await pool.query('SELECT 1 FROM bs_email_tokens WHERE user_id=$1', [owner.uid])).rowCount,
    0,
  );

  // Even unexpired codes issued before the upgrade must no longer authorize changes.
  const code = '234567';
  for (const purpose of ['verify', 'reset'])
    await pool.query(
      `INSERT INTO bs_email_tokens(token_hash,user_id,purpose,email,expires_at)
       VALUES($1,$2,$3,$4,now()+interval '10 minutes')`,
      [await encode(code), owner.uid, purpose, email],
    );
  assert.equal(
    (await request('POST', '/api/account/verify-email', { code }, user)).statusCode,
    400,
  );
  const password = 'Recovered-strong-789!';
  assert.equal(
    (await request('POST', '/api/auth/reset-password', { email, code, password })).statusCode,
    400,
  );
  assert.equal((await me(user)).emailVerified, false);
  await good('POST', '/api/auth/recover', { email, code: recovery, password });
  const recovered = await login(email, password);
  assert.equal(recovered.statusCode, 200, recovered.body);
  assert.deepEqual(await readLedger({ cookie: cookieOf(recovered) }), original);
});

test('an emailed code verifies the address once', async () => {
  const cara = await register('Cara');
  assert.equal((await good('GET', '/api/auth/config')).mail, true);
  assert.equal((await me(cara)).emailVerified, false);
  assert.equal(
    (await request('POST', '/api/account/verify-email', { code: '123456' })).statusCode,
    401,
  );
  await good('POST', '/api/account/verification-email', { language: 'en' }, cara);
  assert.equal(outbox.at(-1).to, cara.email);
  assert.match(outbox.at(-1).subject, /verification code/);
  const code = lastCode();
  const again = await request('POST', '/api/account/verification-email', {}, cara);
  assert.equal(again.statusCode, 429, 'a second code needs a one-minute pause');
  // Another account cannot use the code, and it is no password reset code either.
  const other = await register('Other');
  assert.equal(
    (await request('POST', '/api/account/verify-email', { code }, other)).statusCode,
    400,
  );
  assert.equal(
    (
      await request('POST', '/api/auth/reset-password', {
        email: cara.email,
        code,
        password: 'Reset-strong-789!',
      })
    ).statusCode,
    400,
  );
  const wrong = await request('POST', '/api/account/verify-email', { code: wrongCode(code) }, cara);
  assert.equal(wrong.json().error.code, 'bad_code');
  await good('POST', '/api/account/verify-email', { code: ` ${code} ` }, cara);
  assert.equal((await me(cara)).emailVerified, true);
  const { rows } = await pool.query('SELECT 1 FROM bs_email_tokens WHERE user_id=$1', [cara.uid]);
  assert.equal(rows.length, 0);
});

test('an emailed code resets the password once and signs out every device', async () => {
  const cleo = await register('Cleo');
  const next = 'Reset-strong-789!';
  const reset = (code, password = next, email = cleo.email) =>
    request('POST', '/api/auth/reset-password', { email, code, password });
  const { code: recovery } = await good(
    'POST',
    '/api/auth/recovery-code',
    { password: PASSWORD },
    cleo,
  );
  const sent = outbox.length,
    nobody = `nobody-${randomUUID()}@example.test`;
  await good('POST', '/api/auth/reset-request', { email: nobody });
  assert.equal(outbox.length, sent, 'unknown addresses get the same answer and no mail');
  assert.equal(
    (await request('POST', '/api/auth/reset-request', { email: nobody })).statusCode,
    429,
    'the pause does not reveal whether the address has an account',
  );
  await good('POST', '/api/auth/reset-request', { email: cleo.email.toUpperCase() });
  assert.equal(outbox.at(-1).to, cleo.email);
  const first = lastCode();
  const { rows } = await pool.query('SELECT token_hash FROM bs_email_tokens WHERE user_id=$1', [
    cleo.uid,
  ]);
  assert.ok(rows.length === 1 && !rows[0].token_hash.includes(first));

  // Five wrong tries use the code up, even when they arrive together.
  await Promise.all(Array.from({ length: 5 }, () => reset(wrongCode(first))));
  assert.equal((await reset(first)).statusCode, 400);
  assert.equal((await me(cleo)).uid, cleo.uid, 'failed tries change nothing');

  await skipCooldown();
  await good('POST', '/api/auth/reset-request', { email: cleo.email });
  const expired = lastCode();
  await pool.query("UPDATE bs_email_tokens SET expires_at=now()-interval '1 second'");
  assert.equal((await reset(expired)).statusCode, 400);

  await skipCooldown();
  await good('POST', '/api/auth/reset-request', { email: cleo.email });
  const code = lastCode();
  assert.equal((await reset(code, 'short')).statusCode, 400);
  assert.equal((await reset(code, next, nobody)).statusCode, 400);
  const raced = await Promise.all([reset(code), reset(code)]);
  assert.deepEqual(raced.map((r) => r.statusCode).sort(), [200, 400], 'a code works once');
  assert.equal(await me(cleo), null, 'reset signs out every session');
  assert.equal(
    (
      await request('POST', '/api/auth/recover', {
        email: cleo.email,
        code: recovery,
        password: 'Another-strong-456!',
      })
    ).statusCode,
    401,
  );
  assert.equal((await login(cleo.email)).statusCode, 401);
  const signedIn = await login(cleo.email, next);
  assert.equal(signedIn.statusCode, 200);
  assert.equal((await me({ cookie: cookieOf(signedIn) })).emailVerified, true);
});

test('one address receives at most ten codes a day', async () => {
  const cody = await register('Cody');
  await pool.query('DELETE FROM bs_auth_limits');
  const sent = outbox.length;
  for (let i = 0; i < 11; i++) {
    const { statusCode } = await request('POST', '/api/auth/reset-request', { email: cody.email });
    assert.equal(statusCode, i < 10 ? 200 : 429);
    await skipCooldown();
    // skipCooldown() also expires the daily counter while it is small; restore it.
    await pool.query("UPDATE bs_auth_limits SET expires_at=now()+interval '1 day' WHERE key=$1", [
      hash('reset-daily:' + cody.email),
    ]);
  }
  assert.equal(outbox.length, sent + 10);
});

test('a failed delivery is reported for verification but not for a reset request', async () => {
  const cole = await register('Cole');
  const send = mailer.send;
  mailer.send = async () => {
    throw Object.assign(new Error('550 rejected ' + cole.email), { code: 'EENVELOPE' });
  };
  try {
    const failed = await request('POST', '/api/account/verification-email', {}, cole);
    assert.equal(failed.statusCode, 502);
    assert.equal(failed.json().error.code, 'mail_failed');
    await good('POST', '/api/auth/reset-request', { email: cole.email });
  } finally {
    mailer.send = send;
  }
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
test('an invitation tells a signed-out visitor who sent it and nothing more', async () => {
  const owner = await register('Host');
  const ledger = await good('POST', '/api/ledgers', { title: 'Trip', currency: 'CNY' }, owner);
  const member = await command(owner, ledger, 'addMember', ['Guest']);
  const token = await command(owner, ledger, 'createInvite', [member]);
  assert.deepEqual(await good('GET', `/api/invites/${token}/preview`), {
    ledgerTitle: 'Trip',
    memberName: 'Guest',
    inviterName: 'Host',
  });
  assert.equal((await request('GET', `/api/invites/${token}`)).statusCode, 401);
  assert.equal((await good('GET', `/api/invites/${token}`, undefined, owner)).inviterName, 'Host');
  await command(owner, ledger, 'revokeInvite', [token]);
  assert.notEqual((await request('GET', `/api/invites/${token}/preview`)).statusCode, 200);
  assert.notEqual(
    (await request('GET', `/api/invites/${crypto.randomUUID()}/preview`)).statusCode,
    200,
  );
});
test('a new display name reaches current ledgers only when asked', async () => {
  const owner = await register('OldName'),
    names = async (id) =>
      (await good('GET', `/api/ledgers/${id}`, undefined, owner)).members.map((m) => m.name);
  const create = (title) => good('POST', '/api/ledgers', { title, currency: 'CNY' }, owner);
  const current = await create('Current'),
    archived = await create('Archived');
  await command(owner, current, 'addMember', ['OldName']);
  await command(owner, archived, 'setLedgerStatus', ['archived']);
  await good('POST', '/api/account/profile', { displayName: 'Mid' }, owner);
  assert.deepEqual(await names(current), ['OldName', 'OldName']);
  const synced = await good(
    'POST',
    '/api/account/profile',
    { displayName: 'NewName', syncLedgers: true },
    owner,
  );
  assert.equal(synced.updatedLedgers, 1);
  assert.deepEqual((await names(current)).sort(), ['NewName', 'OldName']);
  assert.deepEqual(await names(archived), ['OldName']);
});
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
test('only the owner can delete a ledger, and only while no other account uses it', async () => {
  const owner = await register('DeleteOwner'),
    friend = await register('DeleteFriend'),
    ledger = await good('POST', '/api/ledgers', { title: 'Old', currency: 'CNY' }, owner),
    route = `/api/ledgers/${ledger}/delete`;
  const guest = await command(owner, ledger, 'addMember', ['Friend']);
  const invite = await command(owner, ledger, 'createInvite', [guest]);
  await good('POST', `/api/invites/${invite}/commands`, { type: 'claim' }, friend);
  assert.equal((await request('POST', route, { confirm: true }, friend)).statusCode, 403);
  await good(
    'POST',
    `/api/invites/${invite}/commands`,
    { type: 'approve', uid: friend.uid },
    owner,
  );
  const expenseId = await command(owner, ledger, 'addExpense', [
    {
      title: 'Meal',
      date: '2026-12-01',
      payerMemberId: guest,
      amountCents: 5000,
      shares: { owner: 5000 },
      receipts: [
        {
          name: 'r.png',
          type: 'image/png',
          size: Buffer.from(PNG_BASE64, 'base64').length,
          dataUrl: 'data:image/png;base64,' + PNG_BASE64,
        },
      ],
    },
  ]);
  assert.equal((await request('POST', route, { confirm: true }, friend)).statusCode, 403);
  assert.equal((await request('POST', route, { confirm: true }, owner)).statusCode, 409);
  await command(friend, ledger, 'leaveLedger', [[]]);
  assert.equal(
    (await request('POST', route, { confirm: true }, owner)).json().error.code,
    'departed_balance',
  );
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
  assert.equal((await request('POST', route, {}, owner)).statusCode, 400);
  const statements = await good('GET', '/api/departed-statements', undefined, friend);
  await good('POST', route, { confirm: true }, owner);
  assert.equal((await request('GET', `/api/ledgers/${ledger}`, undefined, owner)).statusCode, 403);
  assert.deepEqual(await good('GET', '/api/ledgers', undefined, owner), []);
  assert.deepEqual(await good('GET', '/api/departed-statements', undefined, friend), statements);
  for (const table of ['bs_receipts', 'bs_invites', 'bs_memberships'])
    assert.equal(
      (await pool.query(`SELECT 1 FROM ${table} WHERE ledger_id=$1`, [ledger])).rowCount,
      0,
    );
});
