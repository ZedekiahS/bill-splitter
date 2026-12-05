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
  origin = 'http://127.0.0.1:2803',
  outbox = [];
const mailer = {
  enabled: true,
  async send(message) {
    outbox.push(message);
  },
};
const pushed = [];
const push = {
  enabled: true,
  publicKey: 'BTestPublicKey',
  gone: new Set(),
  async send(subscription, payload) {
    if (this.gone.has(subscription.endpoint)) return 'gone';
    pushed.push({ endpoint: subscription.endpoint, ...payload });
    return 'sent';
  },
};
let app;
before(async () => {
  await migrate(pool);
  await pool.query('DELETE FROM bs_auth_limits');
  // Earlier runs leave opted-in people behind; the job would remind them too.
  await pool.query('DELETE FROM bs_push_subscriptions');
  await pool.query('DELETE FROM bs_reminder_prefs');
  app = await buildApp({ pool, origins: [origin], mailer, push });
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
async function register(name) {
  const email = `${name.toLowerCase()}-${randomUUID()}@example.test`;
  const response = await request('POST', '/api/auth/register', {
    email,
    displayName: name,
    password: PASSWORD,
  });
  assert.equal(response.statusCode, 200, response.body);
  const cookie = response.headers['set-cookie'].split(';')[0];
  return { ...response.json().user, email, cookie };
}
const command = (user, ledger, type, args) =>
  good('POST', `/api/ledgers/${ledger}/commands`, { type, args }, user);
const device = (name) => ({
  endpoint: `https://push.example.test/${name}-${randomUUID()}`,
  keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
});
const noonShanghai = new Date('2026-12-05T04:00:00Z'),
  midnightShanghai = new Date('2026-12-05T16:30:00Z');

test('subscriptions and settings are validated and reported', async () => {
  const user = await register('Settings');
  let config = await good('GET', '/api/reminders', undefined, user);
  assert.deepEqual(config, {
    push: true,
    publicKey: 'BTestPublicKey',
    mail: true,
    emailVerified: false,
    devices: 0,
    prefs: { email: false, overdueDays: 7 },
  });
  const bad = await request(
    'POST',
    '/api/reminders/subscribe',
    { subscription: { endpoint: 'http://insecure.test/x', keys: device('x').keys } },
    user,
  );
  assert.equal(bad.statusCode, 400);
  const phone = device('phone');
  config = await good(
    'POST',
    '/api/reminders/subscribe',
    { subscription: phone, language: 'en', timeZone: 'Europe/London' },
    user,
  );
  assert.equal(config.devices, 1);
  assert.equal(
    (await request('POST', '/api/reminders/settings', { email: false, overdueDays: 5 }, user))
      .statusCode,
    400,
  );
  assert.equal(
    (await request('POST', '/api/reminders/settings', { email: true, overdueDays: 7 }, user))
      .statusCode,
    400,
    'email reminders need a verified address',
  );
  config = await good('POST', '/api/reminders/settings', { email: false, overdueDays: 3 }, user);
  assert.deepEqual(config.prefs, { email: false, overdueDays: 3 });

  pushed.length = 0;
  await good('POST', '/api/reminders/test', {}, user);
  assert.equal(pushed.length, 1);
  assert.match(pushed[0].body, /Reminders are on/);
  config = await good('POST', '/api/reminders/unsubscribe', { endpoint: phone.endpoint }, user);
  assert.equal(config.devices, 0);
  assert.equal((await request('POST', '/api/reminders/test', {}, user)).statusCode, 409);
});

test('the job reminds debtors and owners once, outside quiet hours', async () => {
  const owner = await register('Lender'),
    friend = await register('Debtor'),
    newcomer = await register('Newcomer');
  const ledger = await good(
    'POST',
    '/api/ledgers',
    { title: '周末', currency: 'CNY', ownerUid: owner.uid },
    owner,
  );
  const friendId = await command(owner, ledger, 'addMember', ['Debtor']);
  const token = await command(owner, ledger, 'createInvite', [friendId]);
  await good('POST', `/api/invites/${token}/commands`, { type: 'claim' }, friend);
  await good('POST', `/api/invites/${token}/commands`, { type: 'approve', uid: friend.uid }, owner);
  await command(owner, ledger, 'addExpense', [
    {
      title: '烧烤',
      date: '2026-11-20',
      amountCents: 8000,
      payerMemberId: 'owner',
      shares: { owner: 4000, [friendId]: 4000 },
    },
  ]);
  const laterId = await command(owner, ledger, 'addMember', ['Newcomer']);
  const laterToken = await command(owner, ledger, 'createInvite', [laterId]);
  await good('POST', `/api/invites/${laterToken}/commands`, { type: 'claim' }, newcomer);

  const friendPhone = device('friend'),
    ownerPhone = device('owner'),
    stalePhone = device('stale');
  await good('POST', '/api/reminders/subscribe', { subscription: friendPhone }, friend);
  await good('POST', '/api/reminders/subscribe', { subscription: ownerPhone }, owner);
  await good('POST', '/api/reminders/subscribe', { subscription: stalePhone }, owner);
  push.gone.add(stalePhone.endpoint);

  pushed.length = 0;
  assert.deepEqual(await app.reminders.run({ now: midnightShanghai }), {
    people: 2,
    notified: 0,
  });
  assert.equal(pushed.length, 0);

  await app.reminders.run({ now: noonShanghai });
  const toFriend = pushed.filter((p) => p.endpoint === friendPhone.endpoint),
    toOwner = pushed.filter((p) => p.endpoint === ownerPhone.endpoint);
  assert.equal(toFriend.length, 1);
  assert.equal(toFriend[0].body, '「周末」：你还欠 Lender ¥40.00，已经 15 天');
  assert.equal(toFriend[0].url, `/app.html?ledger=${ledger}`);
  assert.equal(toOwner.length, 1);
  assert.match(toOwner[0].body, /Newcomer 申请认领成员/);
  const { rows } = await pool.query('SELECT 1 FROM bs_push_subscriptions WHERE endpoint=$1', [
    stalePhone.endpoint,
  ]);
  assert.equal(rows.length, 0, 'a subscription the browser dropped is removed');

  pushed.length = 0;
  await app.reminders.run({ now: noonShanghai });
  assert.equal(pushed.length, 0, 'the same items are not sent twice');
  await app.reminders.run({ now: new Date('2026-12-14T04:00:00Z') });
  assert.equal(pushed.filter((p) => p.endpoint === friendPhone.endpoint).length, 1);
  assert.equal(pushed.filter((p) => p.endpoint === ownerPhone.endpoint).length, 0);

  await good('POST', '/api/reminders/settings', { email: false, overdueDays: 0 }, friend);
  pushed.length = 0;
  await app.reminders.run({ now: new Date('2026-12-21T04:00:00Z') });
  assert.equal(pushed.filter((p) => p.endpoint === friendPhone.endpoint).length, 0);
});

test('verified addresses can also get reminder emails', async () => {
  const owner = await register('Mailer'),
    friend = await register('Reader');
  const ledger = await good(
    'POST',
    '/api/ledgers',
    { title: 'Flat', currency: 'CNY', ownerUid: owner.uid },
    owner,
  );
  const friendId = await command(owner, ledger, 'addMember', ['Reader']);
  const token = await command(owner, ledger, 'createInvite', [friendId]);
  await good('POST', `/api/invites/${token}/commands`, { type: 'claim' }, friend);
  await good('POST', `/api/invites/${token}/commands`, { type: 'approve', uid: friend.uid }, owner);
  await command(owner, ledger, 'addExpense', [
    {
      title: 'Rent',
      date: '2026-11-01',
      amountCents: 200000,
      payerMemberId: 'owner',
      shares: { owner: 100000, [friendId]: 100000 },
    },
  ]);
  await pool.query("UPDATE bs_identities SET verified=true WHERE provider='email' AND subject=$1", [
    friend.email,
  ]);
  await good(
    'POST',
    '/api/reminders/settings',
    { email: true, overdueDays: 7, language: 'en', timeZone: 'UTC' },
    friend,
  );
  outbox.length = 0;
  await app.reminders.run({ now: new Date('2026-12-05T12:00:00Z') });
  const mail = outbox.find((m) => m.to === friend.email);
  assert.ok(mail);
  assert.equal(mail.subject, 'Bill reminder');
  assert.match(mail.text, /Flat: you still owe Mailer ¥1000\.00 \(34 days\)/);
  assert.match(mail.text, /\/app\.html/);
});
