import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { database, migrate } from '../server/database.mjs';
import { buildApp } from '../server/app.mjs';
import { repaymentPlan, settlementGroups } from '../public/scripts/settlement-plans.mjs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required; use the dedicated local test database.');
const target = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !target.pathname.endsWith('_test'))
  throw new Error('Tests require a loopback database ending in _test.');
const pool = database(url),
  origin = 'http://127.0.0.1:2805',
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

async function anonymous(path, body) {
  return app.inject({
    method: 'POST',
    url: path,
    payload: body,
    headers: { origin, 'x-bill-splitter': '1', 'content-type': 'application/json' },
  });
}

async function setup(canReply = true, includeDetails = false) {
  const owner = await register('Host'),
    friend = await register('Roomie');
  const ledger = await good(
    'POST',
    '/api/ledgers',
    { title: '合租', currency: 'CNY', ownerUid: owner.uid },
    owner,
  );
  const guest = await command(owner, ledger, 'addMember', ['访客']);
  const roomie = await command(owner, ledger, 'addMember', ['Roomie']);
  const token = await command(owner, ledger, 'createInvite', [roomie]);
  await good('POST', `/api/invites/${token}/commands`, { type: 'claim' }, friend);
  await good('POST', `/api/invites/${token}/commands`, { type: 'approve', uid: friend.uid }, owner);
  // The guest owes the owner 50 and the roomie 30.
  await command(owner, ledger, 'addExpense', [
    {
      title: '晚饭',
      date: '2026-12-01',
      amountCents: 10000,
      payerMemberId: 'owner',
      shares: { owner: 5000, [guest]: 5000 },
    },
  ]);
  await command(friend, ledger, 'addExpense', [
    {
      title: '水果',
      date: '2026-12-02',
      amountCents: 6000,
      payerMemberId: roomie,
      shares: { [roomie]: 3000, [guest]: 3000 },
    },
  ]);
  const { token: link } = await good(
    'POST',
    `/api/ledgers/${ledger}/statement-links/${guest}`,
    { canReply, includeDetails },
    owner,
  );
  return { owner, friend, ledger, guest, roomie, link };
}

test('a statement link holder can confirm and report payments without an account', async () => {
  const { owner, friend, ledger, guest, roomie, link } = await setup();
  await good(
    'POST',
    '/api/account/payment-codes',
    { kind: 'alipay', data: PNG.toString('base64') },
    friend,
  );

  let view = (await anonymous('/api/statement/view', { token: link })).json();
  assert.equal(view.ledger, '合租');
  assert.deepEqual(
    view.pay.map((p) => [p.memberId, p.amountCents]).sort((a, b) => b[1] - a[1]),
    [
      ['owner', 5000],
      [roomie, 3000],
    ],
  );
  const code = await anonymous('/api/statement/payment-code', {
    token: link,
    memberId: roomie,
    kind: 'alipay',
  });
  assert.ok([401, 404].includes(code.statusCode));
  assert.equal(
    view.pay.some((p) => 'paymentCodes' in p),
    false,
  );

  assert.equal(
    (await anonymous('/api/statement/respond', { token: link, kind: 'confirm' })).statusCode,
    200,
  );
  for (const bad of [
    { toMemberId: roomie, amountCents: 3001 },
    { toMemberId: roomie, amountCents: 0 },
    { toMemberId: guest, amountCents: 100 },
  ])
    assert.equal(
      (await anonymous('/api/statement/respond', { token: link, kind: 'paid', ...bad })).statusCode,
      400,
    );
  assert.equal(
    (
      await anonymous('/api/statement/respond', {
        token: link,
        kind: 'paid',
        toMemberId: roomie,
        amountCents: 3000,
        note: '支付宝转的',
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (await anonymous('/api/statement/respond', { token: 'x'.repeat(43), kind: 'confirm' }))
      .statusCode,
    404,
  );

  view = (await anonymous('/api/statement/view', { token: link })).json();
  assert.deepEqual(
    view.responses.map((r) => [r.kind, r.toName, r.amountCents, r.status]),
    [
      ['paid', 'Roomie', 3000, 'open'],
      ['confirm', '', 8000, 'open'],
    ],
  );

  // The roomie sees only the payment addressed to them; the owner sees both.
  const forFriend = await good(
    'GET',
    `/api/ledgers/${ledger}/statement-responses`,
    undefined,
    friend,
  );
  assert.deepEqual(
    forFriend.responses.map((r) => [r.kind, r.fromMemberId, r.toMemberId, r.amountCents, r.note]),
    [['paid', guest, roomie, 3000, '支付宝转的']],
  );
  const forOwner = await good(
    'GET',
    `/api/ledgers/${ledger}/statement-responses`,
    undefined,
    owner,
  );
  assert.equal(forOwner.responses.length, 2);

  // Balances are untouched until the receiver records the payment.
  const before = await good('GET', `/api/ledgers/${ledger}`, undefined, friend);
  const fruit = before.expenses.find((e) => e.title === '水果');
  assert.equal(fruit.repaid[guest], 0);
  await command(friend, ledger, 'recordPayment', [
    {
      expenseId: fruit.id,
      fromMemberId: guest,
      toMemberId: roomie,
      amountCents: 3000,
      expectedVersion: fruit.version || 1,
      expectedRemaining: 3000,
    },
  ]);
  const after = await good('GET', `/api/ledgers/${ledger}/statement-responses`, undefined, friend);
  assert.deepEqual(after.responses, [], 'a settled payment notice closes itself');

  const confirm = (
    await good('GET', `/api/ledgers/${ledger}/statement-responses`, undefined, owner)
  ).responses[0];
  assert.equal(
    (
      await request(
        'POST',
        `/api/ledgers/${ledger}/statement-responses/${confirm.id}/close`,
        {},
        friend,
      )
    ).statusCode,
    404,
  );
  await good('POST', `/api/ledgers/${ledger}/statement-responses/${confirm.id}/close`, {}, owner);
  assert.deepEqual(
    (await good('GET', `/api/ledgers/${ledger}/statement-responses`, undefined, owner)).responses,
    [],
  );
});

test('a read-only link cannot submit feedback, even if the visitor requests reply rights', async () => {
  const { link } = await setup(false);
  const summary = (await anonymous('/api/statement/view', { token: link })).json();
  assert.ok(!summary.canReply);
  assert.ok(summary.pay.every((p) => !p.memberId));
  assert.equal(
    (await anonymous('/api/statement/respond', { token: link, canReply: true, kind: 'confirm' }))
      .statusCode,
    403,
  );
});

test('a partial notice settles once and leaves the unpaid balance open', async () => {
  const { owner, ledger, guest, link } = await setup();
  const amountCents = 2000,
    toMemberId = 'owner';
  await good('POST', '/api/statement/respond', {
    token: link,
    kind: 'paid',
    toMemberId,
    amountCents,
  });
  const route = `/api/ledgers/${ledger}/statement-responses`;
  const [notice] = (await good('GET', route, undefined, owner)).responses;
  const snapshot = await good('GET', `/api/ledgers/${ledger}`, undefined, owner);
  const payload = {
    fromMemberId: guest,
    toMemberId,
    amountCents,
    date: '2026-12-05',
    statementResponseId: notice.id,
  };
  payload.allocations = repaymentPlan(snapshot.expenses, payload);
  const post = (p) =>
    request(
      'POST',
      `/api/ledgers/${ledger}/commands`,
      { type: 'recordPaymentBatch', args: [p] },
      owner,
    );
  assert.equal((await post({ ...payload, amountCents: 5000 })).statusCode, 409);
  assert.equal((await post(payload)).statusCode, 200);
  assert.equal((await post(payload)).statusCode, 409);
  assert.deepEqual((await good('GET', route, undefined, owner)).responses, []);
  assert.equal(
    (await good('POST', '/api/statement/view', { token: link })).pay.find(
      (p) => p.memberId === toMemberId,
    ).amountCents,
    3000,
  );
});

test('detailed links disclose only their member’s open rows, independently of reply permission', async () => {
  const { owner, ledger, guest, link } = await setup(false, true);
  await command(owner, ledger, 'addExpense', [
    {
      title: 'Private taxi',
      date: '2026-12-03',
      amountCents: 500,
      payerMemberId: 'owner',
      shares: { owner: 500 },
      note: 'private note',
    },
  ]);
  const before = (await anonymous('/api/statement/view', { token: link })).json();
  assert.equal(before.canReply, undefined);
  const view = await good('GET', '/api/ledgers/' + ledger, undefined, owner);
  const bill = view.expenses.find((e) => e.title === '晚饭');
  await command(owner, ledger, 'recordPaymentBatch', [
    {
      fromMemberId: guest,
      toMemberId: 'owner',
      amountCents: 2000,
      date: '2026-12-05',
      allocations: [
        {
          expenseId: bill.id,
          amountCents: 2000,
          expectedVersion: bill.version,
          expectedRemaining: 5000,
        },
      ],
    },
  ]);
  const result = (await anonymous('/api/statement/view', { token: link })).json();
  const row = result.pay.find((r) => r.details.some((e) => e.title === '晚饭'));
  assert.equal(row.amountCents, 3000);
  assert.deepEqual(row.details, [
    {
      title: '晚饭',
      date: '2026-12-01',
      shareCents: 5000,
      paidCents: 2000,
      remainingCents: 3000,
      refundDue: false,
    },
  ]);
  assert.ok(!JSON.stringify(result).includes('Private taxi'));
  assert.equal(
    (await anonymous('/api/statement/respond', { token: link, kind: 'confirm' })).statusCode,
    403,
  );
  const latest = await good('GET', '/api/ledgers/' + ledger, undefined, owner);
  await command(owner, ledger, 'recordRefund', [
    {
      expenseId: bill.id,
      expectedVersion: latest.expenses.find((e) => e.id === bill.id).version,
      date: '2026-12-06',
      amountCents: 4000,
      toMemberId: 'owner',
      benefits: { [guest]: 4000 },
      note: 'refund',
    },
  ]);
  const refunded = (await anonymous('/api/statement/view', { token: link })).json();
  const returned = refunded.receive.find((r) => r.details.some((e) => e.title === '晚饭'));
  assert.equal(returned.amountCents, 1000);
  assert.deepEqual(returned.details, [
    {
      title: '晚饭',
      date: '2026-12-01',
      shareCents: 1000,
      paidCents: 2000,
      remainingCents: 1000,
      refundDue: true,
    },
  ]);
  const plain = await setup();
  const plainView = (
    await anonymous('/api/statement/view', { token: plain.link, includeDetails: true })
  ).json();
  assert.ok(plainView.pay.every((r) => !Object.hasOwn(r, 'details')));
});

test('a signed-in debtor reports a payment, withdraws it, and the receiver confirms it', async () => {
  await pool.query('DELETE FROM bs_auth_limits');
  const { owner, friend, ledger, guest, roomie } = await setup();
  const outsider = await register('Outsider');
  const route = `/api/ledgers/${ledger}/statement-responses`;
  await command(owner, ledger, 'addExpense', [
    {
      title: '电费',
      date: '2026-12-03',
      amountCents: 8000,
      payerMemberId: 'owner',
      shares: { owner: 4000, [roomie]: 4000 },
    },
  ]);
  const report = { toMemberId: 'owner', amountCents: 4000, note: '微信' };
  for (const [body, user, code] of [
    [{ ...report, amountCents: 4001 }, friend, 400],
    [{ ...report, amountCents: 0 }, friend, 400],
    [{ ...report, toMemberId: guest }, friend, 400],
    [{ ...report, note: 'x'.repeat(201) }, friend, 400],
    [report, outsider, 403],
  ])
    assert.equal((await request('POST', route, body, user)).statusCode, code);
  const updates = async () =>
    JSON.stringify(await good('GET', '/api/ledger-updates', undefined, owner));
  const quiet = await updates();
  await good('POST', route, report, friend);
  assert.notEqual(await updates(), quiet, 'an open page learns about the report');
  assert.equal((await request('POST', route, report, friend)).statusCode, 409);

  let [sent] = (await good('GET', route, undefined, friend)).sent;
  assert.deepEqual(
    [sent.fromMemberId, sent.toMemberId, sent.amountCents, sent.note, sent.viaLink],
    [roomie, 'owner', 4000, '微信', false],
  );
  assert.deepEqual((await good('GET', route, undefined, owner)).sent, []);
  await good('POST', `${route}/${sent.id}/close`, {}, friend);
  assert.equal(await updates(), quiet, 'and about its withdrawal');
  assert.deepEqual((await good('GET', route, undefined, owner)).responses, []);

  await good('POST', route, report, friend);
  const [notice] = (await good('GET', route, undefined, owner)).responses;
  const snapshot = await good('GET', `/api/ledgers/${ledger}`, undefined, owner);
  const payment = {
    fromMemberId: roomie,
    toMemberId: 'owner',
    amountCents: 4000,
    date: '2026-12-05',
    statementResponseId: notice.id,
  };
  payment.allocations = repaymentPlan(snapshot.expenses, payment);
  await command(owner, ledger, 'recordPaymentBatch', [payment]);
  assert.deepEqual((await good('GET', route, undefined, friend)).sent, []);
  assert.equal((await request('POST', route, report, friend)).statusCode, 400);
  await command(owner, ledger, 'setLedgerStatus', ['archived']);
  assert.equal((await request('POST', route, report, friend)).statusCode, 409);
});

test('manual batch receipt matches a signed-in report once, including a stale confirmation after refresh', async () => {
  await pool.query('DELETE FROM bs_auth_limits');
  const { owner, friend, ledger, roomie } = await setup();
  const path = `/api/ledgers/${ledger}`,
    route = path + '/statement-responses',
    read = () => good('GET', path, undefined, owner),
    reports = () => good('GET', route, undefined, friend);
  for (const [date, amountCents] of [
    ['2026-12-02', 2000],
    ['2026-12-03', 8000],
  ])
    await command(owner, ledger, 'addExpense', [
      {
        title: '车票',
        date,
        payerMemberId: 'owner',
        amountCents,
        shares: { [roomie]: amountCents },
      },
    ]);
  const report = { toMemberId: 'owner', amountCents: 3000 };
  await good('POST', route, report, friend);
  const [notice] = (await reports()).sent;
  const payment = { ...report, fromMemberId: roomie, date: '2026-12-04' };
  const plan = async () => ({
    ...payment,
    allocations: repaymentPlan((await read()).expenses, payment),
  });
  const manual = await plan();
  assert.equal(manual.allocations.length, 2);
  const post = (payload) =>
    request('POST', path + '/commands', { type: 'recordPaymentBatch', args: [payload] }, owner);
  const stale = structuredClone(manual);
  stale.allocations[0].expectedRemaining++;
  assert.equal((await post(stale)).statusCode, 409);
  assert.equal((await reports()).sent[0].id, notice.id);
  assert.equal((await post(manual)).statusCode, 200);
  assert.deepEqual((await reports()).sent, []);
  assert.deepEqual((await good('GET', route, undefined, owner)).responses, []);
  assert.equal((await post({ ...(await plan()), statementResponseId: notice.id })).statusCode, 409);
  const after = await read();
  assert.equal(
    after.payments.reduce((sum, row) => sum + row.amountCents, 0),
    3000,
  );
  assert.equal(
    settlementGroups(after.expenses).find((g) => g.fromMemberId === roomie).totalCents,
    7000,
  );
  // A later, genuinely separate transfer of the same amount is still allowed.
  await good('POST', route, report, friend);
  assert.notEqual((await reports()).sent[0].id, notice.id);
});

test('a single receipt matches only its own link report, leaving other payees and amounts alone', async () => {
  const { owner, ledger, guest, roomie, link } = await setup();
  const path = `/api/ledgers/${ledger}`;
  const notify = (toMemberId) =>
    anonymous('/api/statement/respond', {
      token: link,
      kind: 'paid',
      amountCents: 1000,
      toMemberId,
    });
  for (const payee of [roomie, 'owner']) assert.equal((await notify(payee)).statusCode, 200);
  const open = async () =>
    (await good('GET', path + '/statement-responses', undefined, owner)).responses.map(
      (r) => r.toMemberId,
    );
  const record = async (amountCents, expectedRemaining) => {
    const bill = (await good('GET', path, undefined, owner)).expenses.find(
      (e) => e.title === '晚饭',
    );
    await command(owner, ledger, 'recordPayment', [
      {
        expenseId: bill.id,
        fromMemberId: guest,
        toMemberId: 'owner',
        expectedVersion: bill.version || 1,
        expectedRemaining,
        amountCents,
      },
    ]);
  };
  await record(500, 5000);
  assert.equal((await open()).length, 2);
  await record(1000, 4500);
  assert.deepEqual(await open(), [roomie]);
  const view = (await anonymous('/api/statement/view', { token: link })).json();
  assert.equal(view.pay.find((r) => r.memberId === 'owner').amountCents, 3500);
  assert.deepEqual(view.responses.map((r) => r.status).sort(), ['done', 'open']);
});

test('a reply link and a signed-in member cannot file duplicate open reports for the same pair', async () => {
  await pool.query('DELETE FROM bs_auth_limits');
  const { owner, friend, ledger, roomie } = await setup();
  const path = `/api/ledgers/${ledger}`;
  await command(owner, ledger, 'addExpense', [
    {
      title: '住宿',
      date: '2026-12-03',
      payerMemberId: 'owner',
      amountCents: 10000,
      shares: { [roomie]: 10000 },
    },
  ]);
  const { token } = await good(
    'POST',
    path + '/statement-links/' + roomie,
    { canReply: true },
    owner,
  );
  const report = { toMemberId: 'owner', amountCents: 3000 };
  const byLink = () => anonymous('/api/statement/respond', { token, kind: 'paid', ...report });
  const route = path + '/statement-responses';
  await good('POST', route, report, friend);
  assert.equal((await byLink()).statusCode, 409);
  const [notice] = (await good('GET', route, undefined, friend)).sent;
  await good('POST', route + '/' + notice.id + '/close', {}, friend);
  assert.equal((await byLink()).statusCode, 200);
  assert.equal((await byLink()).statusCode, 409);
  assert.equal((await request('POST', route, report, friend)).statusCode, 409);
  assert.equal((await good('GET', route, undefined, owner)).responses.length, 1);
});
