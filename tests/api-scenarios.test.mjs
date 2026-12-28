import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { database, migrate } from '../server/database.mjs';
import { buildApp } from '../server/app.mjs';
import { competingWrites } from './lock-wait-helper.mjs';
import {
  splitShares,
  memberBalances,
  settlementText,
  remainingFor,
} from '../public/scripts/ledger-core.mjs';
import { itemizedShares, dueOccurrences } from '../public/scripts/expense-features.mjs';
import { unzip } from './zip-helper.mjs';
import { repaymentPlan } from '../public/scripts/settlement-plans.mjs';
import { netSettlementPlan } from '../public/scripts/net-settlement.mjs';
import { ledgerExport } from '../public/scripts/ledger-export.mjs';
import { calendarDate } from '../public/scripts/ledger-time.mjs';
import { createApiStore } from '../public/scripts/api-store.mjs';
import { paymentSubmission } from '../public/scripts/payment-submission.mjs';
import {
  expenseDebts,
  consumptionShares,
  expensePieces,
  remainingBetween,
  netExpenseAmount,
} from '../public/scripts/ledger-core.mjs';
import { refundCapacity, allocateRefund } from '../public/scripts/expense-refunds.mjs';
import { batchPaymentUI } from './payment-ui-helper.mjs';
import { JSDOM } from 'jsdom';
import { readCsvLedger, csvBackup } from '../public/scripts/csv-import.mjs';
import { openRefundEditor } from '../public/scripts/refund-entry.mjs';
import { mountConsumption } from '../public/scripts/consumption-view.mjs';

const target = new URL(process.env.TEST_DATABASE_URL || 'http://missing');
if (
  !['postgres:', 'postgresql:'].includes(target.protocol) ||
  !['127.0.0.1', 'localhost'].includes(target.hostname) ||
  !target.pathname.endsWith('_test')
)
  throw new Error('Use a disposable loopback PostgreSQL database ending _test.');
const pool = database(target.href),
  origin = 'http://127.0.0.1';
let app, base, alice, bob, chen, outsider;
const password = 'Scenario-only-password-2026!';
async function request(user, method, path, body, key = randomUUID()) {
  const response = await fetch(base + path, {
    method,
    headers: {
      origin,
      'content-type': 'application/json',
      'x-bill-splitter': '1',
      'idempotency-key': key,
      ...(user?.cookie ? { cookie: user.cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const content = await response.text();
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    data = content;
  }
  return {
    status: response.status,
    headers: response.headers,
    data,
    result: data && typeof data === 'object' && Object.hasOwn(data, 'result') ? data.result : data,
  };
}
async function good(user, method, path, body, key) {
  const r = await request(user, method, path, body, key);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.result;
}
async function register(name) {
  const email = `scenario-${randomUUID()}@example.test`,
    r = await request(null, 'POST', '/api/auth/register', { displayName: name, email, password });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { ...r.data.user, cookie: r.headers.get('set-cookie').split(';')[0] };
}
async function login(user, previous) {
  const r = await request(previous, 'POST', '/api/auth/login', { email: user.email, password });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { ...user, cookie: r.headers.get('set-cookie').split(';')[0] };
}
const command = async (user, ledger, type, args, key) => {
  if (type === 'recordPayment' && args[0].expectedVersion === undefined) {
    const e = (await snapshot(user, ledger)).expenses.find((e) => e.id === args[0].expenseId);
    args = [
      {
        toMemberId: e.payerMemberId,
        expectedVersion: e.version || 1,
        expectedRemaining: remainingFor(e, args[0].fromMemberId),
        ...args[0],
      },
    ];
  }
  return good(user, 'POST', `/api/ledgers/${ledger}/commands`, { type, args }, key);
};
const snapshot = (user, ledger) => good(user, 'GET', `/api/ledgers/${ledger}`);
const post = (user, ledger, type, args, key) =>
  request(user, 'POST', `/api/ledgers/${ledger}/commands`, { type, args }, key);
const expense = (payer, shares, amountCents = 12000, extra = {}) => ({
  title: '共同开销',
  date: '2026-10-30',
  amountCents,
  payerMemberId: payer,
  shares,
  ...extra,
});
async function ledger(owner = alice, currency = 'CNY') {
  return good(owner, 'POST', '/api/ledgers', { title: '三人周末', currency });
}
async function invite(id, owner, user, name = user.displayName) {
  const member = await command(owner, id, 'addMember', [name]),
    token = await command(owner, id, 'createInvite', [member]);
  await good(user, 'POST', `/api/invites/${token}/commands`, { type: 'claim', displayName: name });
  await good(owner, 'POST', `/api/invites/${token}/commands`, { type: 'approve', uid: user.uid });
  return member;
}
async function trio() {
  const id = await ledger(),
    b = await invite(id, alice, bob),
    c = await invite(id, alice, chen);
  return { id, b, c };
}
const financial = (s) => ({
  ledger: s.ledger,
  members: s.members,
  expenses: s.expenses,
  payments: s.payments,
  templates: s.templates,
  occurrences: s.occurrences,
  participantGroups: s.participantGroups,
});
async function consistent(f) {
  const views = await Promise.all([alice, bob, chen].map((u) => snapshot(u, f.id)));
  assert.deepEqual(financial(views[0]), financial(views[1]));
  assert.deepEqual(financial(views[0]), financial(views[2]));
  assert.equal(
    memberBalances(views[0]).reduce((n, m) => n + m.balanceCents, 0),
    0,
  );
  return views[0];
}
const pdf = () => {
  const bytes = Buffer.from('%PDF-1.4\nSynthetic scenario receipt\n%%EOF');
  return {
    name: 'receipt.pdf',
    type: 'application/pdf',
    size: bytes.length,
    dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
  };
};

test('a former member can reconcile a later bank posting on an old expense after an owner handoff', async () => {
  const title = 'Bank posting after departure';
  const id = await good(alice, 'POST', '/api/ledgers', { title, currency: 'CNY' });
  const bobId = await invite(id, alice, bob);
  const chenId = await invite(id, alice, chen);
  const fx = {
    currency: 'USD',
    originalAmountCents: 10000,
    rate: '7',
    rateDate: '2026-10-30',
    source: 'manual',
  };
  const purchase = await command(alice, id, 'addExpense', [
    expense('owner', { owner: 35000, [bobId]: 35000 }, 70000, { fx }),
  ]);
  await command(alice, id, 'recordPayment', [
    { expenseId: purchase, fromMemberId: bobId, amountCents: 35000 },
  ]);
  await command(alice, id, 'transferOwnership', [chenId]);
  await command(bob, id, 'leaveLedger', []);
  const statement = async () =>
    (await good(bob, 'GET', '/api/departed-statements')).find((row) => row.title === title);
  assert.deepEqual((await statement()).pay, []);

  const bill = (await snapshot(chen, id)).expenses.find((row) => row.id === purchase);
  await command(chen, id, 'postFxCharge', [
    {
      expenseId: purchase,
      expectedVersion: bill.version,
      amountCents: 71200,
      reason: 'Bank charge posted',
    },
  ]);
  await command(chen, id, 'addExpense', [
    expense(chenId, { owner: 2500 }, 2500, { title: 'After move-out' }),
  ]);
  const updated = await statement();
  assert.deepEqual(updated.pay, [{ name: alice.displayName, amountCents: 600 }]);
  assert.deepEqual(updated.receive, []);
  assert.equal((await request(bob, 'GET', `/api/ledgers/${id}`)).status, 403);
  await command(chen, id, 'recordPayment', [
    { expenseId: purchase, fromMemberId: bobId, amountCents: 600 },
  ]);
  assert.deepEqual((await statement()).pay, []);
  const finalBill = (await snapshot(chen, id)).expenses.find((row) => row.id === purchase);
  assert.equal(finalBill.repaid[bobId], 35600);
  assert.equal(finalBill.fx.originalAmountCents, 10000);
});

before(async () => {
  await migrate(pool);
  await pool.query(
    'TRUNCATE bs_closed_statements,bs_statement_responses,bs_reminders_sent,bs_reminder_prefs,bs_push_subscriptions,bs_payment_codes,bs_email_tokens,bs_statement_links,bs_personal_budgets,bs_requests,bs_receipts,bs_invites,bs_memberships,bs_ledgers,bs_sessions,bs_identities,bs_users,bs_auth_limits',
  );
  app = await buildApp({ pool, origins: [origin] });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
  alice = await register('小周');
  bob = await register('小林');
  chen = await register('安安');
  outsider = await register('小林');
});
after(async () => {
  if (app) await app.close();
  await pool.end();
});

test('an itemized FX charge stays consistent across settlement, refunds, personal link and backup', async () => {
  const f = await trio(),
    { id, b } = f,
    date = '2026-12-09';
  const send = (type, ...args) => command(alice, id, type, args);
  const bill = expense('owner', { owner: 7000, [b]: 3000 }, 10000, {
    date,
    title: 'Dinner',
    items: [
      { title: 'A', memberIds: ['owner'], amountCents: 7000 },
      { title: 'B', memberIds: [b], amountCents: 3000 },
    ],
    adjustments: [
      { kind: 'discount', mode: 'proportional', amountCents: 1000 },
      { kind: 'tip', mode: 'proportional', amountCents: 1000 },
    ],
    fx: { currency: 'USD', originalAmountCents: 1250, rate: '8', rateDate: date, source: 'manual' },
  });
  const expenseId = await send('addExpense', bill);
  const read = async () => (await consistent(f)).expenses.find((e) => e.id === expenseId);
  const url = `/api/ledgers/${id}/statement-links/${b}`;
  const { token, link } = await good(alice, 'POST', url, { includeDetails: true });
  const view = () => good(null, 'POST', '/api/statement/view', { token });
  await send('recordPayment', { expenseId, fromMemberId: b, date, amountCents: 3000 });
  const check = async (total, delta) => {
    const e = await read(),
      share = 3000 + delta;
    assert.equal(netExpenseAmount(e), total);
    assert.deepEqual(consumptionShares(e), { owner: total - share, [b]: share });
    const s = await view();
    assert.equal(s.pay.length, Number(delta > 0));
    assert.equal(s.receive.length, Number(delta < 0));
    if (delta) {
      const group = (delta > 0 ? s.pay : s.receive)[0];
      assert.equal(group.amountCents, Math.abs(delta));
      assert.deepEqual(group.details, [
        {
          title: bill.title,
          date,
          shareCents: share,
          paidCents: 3000,
          remainingCents: Math.abs(delta),
          refundDue: delta < 0,
        },
      ]);
    }
  };
  await check(10000, 0);
  for (const [amountCents, delta] of [
    [11200, 360],
    [10001, 0],
    [8800, -360],
  ]) {
    await send('postFxCharge', {
      expenseId,
      amountCents,
      expectedVersion: (await read()).version,
      reason: 'Bank posting',
    });
    await check(amountCents, delta);
  }
  const refundId = await send('recordRefund', {
    expenseId,
    expectedVersion: (await read()).version,
    date,
    amountCents: 100,
    itemIndex: 1,
    toMemberId: 'owner',
    benefits: { [b]: 100 },
    note: '',
  });
  await check(8700, -460);
  await send('reverseRefund', expenseId, {
    refundId,
    expectedVersion: (await read()).version,
    reason: 'Duplicate',
  });
  await check(8800, -360);
  const corrected = await read();
  await send('updateExpense', expenseId, {
    ...corrected,
    note: 'Verified',
    changeReason: 'Note only',
    expectedVersion: corrected.version,
  });
  await check(8800, -360);
  await send('addExpense', expense('owner', { [b]: 1000 }, 1000, { title: 'Train' }));
  const plan = netSettlementPlan((await consistent(f)).expenses, b, 'owner');
  assert.deepEqual([plan.cashCents, plan.offsetCents], [640, 360]);
  assert.equal((await post(bob, id, 'recordNetSettlement', [plan])).status, 403);
  const settled = await send('recordNetSettlement', plan);
  assert.ok(memberBalances(await consistent(f)).every((row) => row.balanceCents === 0));
  assert.deepEqual((await view()).pay, []);
  assert.deepEqual((await view()).receive, []);
  await send('reverseNetSettlement', { batchId: settled.id });
  const restored = await view();
  assert.equal(restored.receive[0].amountCents, 360);
  assert.equal(restored.pay[0].amountCents, 1000);
  await good(alice, 'POST', url + '/revoke', { linkId: link.id });
  assert.equal((await request(null, 'POST', '/api/statement/view', { token })).status, 404);
  const original = await consistent(f),
    copyId = await good(alice, 'POST', '/api/ledger-import', {
      format: 'json',
      content: JSON.stringify(ledgerExport(original).data),
      memberId: 'owner',
    });
  const balances = (s) =>
    memberBalances(s)
      .map(({ memberId, ...row }) => row)
      .sort((x, y) => x.name.localeCompare(y.name));
  assert.deepEqual(balances(await snapshot(alice, copyId)), balances(original));
});

test('new and pre-change item rounding survive a refund, metadata edit, history and reimport', async () => {
  const { id, b } = await trio();
  const bill = expense('owner', { owner: 1001, [b]: 1001 }, 2002, {
    items: ['Soup', 'Tea'].map((title) => ({ title, amountCents: 1001, memberIds: ['owner', b] })),
  });
  await command(alice, id, 'addExpense', [bill]);
  await command(alice, id, 'saveTemplate', [{ ...bill, frequency: 'none' }]);
  const backup = ledgerExport(await snapshot(alice, id)).data;
  const restore = async (data) =>
    good(alice, 'POST', '/api/ledger-import', {
      format: 'json',
      content: JSON.stringify(data),
      memberId: data.expenses[0].payerMemberId,
    });
  for (const legacy of [true, false]) {
    const data = structuredClone(backup);
    if (legacy) {
      // Pre-change backups assigned the extra cent on both rows to the first diner.
      for (const r of [data.expenses[0], data.expenses[0].history[0].after, data.templates[0]]) {
        delete r.itemRounding;
        r.shares = { owner: 1002, [b]: 1000 };
      }
    }
    const ledgerId = await restore(data);
    const current = async () => (await snapshot(alice, ledgerId)).expenses[0];
    const original = await current(),
      [payer, friend] = original.items[0].memberIds;
    const beneficiary = legacy ? payer : friend;
    assert.equal(expensePieces(original)[1].shares[beneficiary], 501);
    await command(alice, ledgerId, 'recordRefund', [
      {
        expenseId: original.id,
        expectedVersion: original.version,
        date: bill.date,
        amountCents: 501,
        itemIndex: 1,
        toMemberId: payer,
        benefits: { [beneficiary]: 501 },
        note: '',
      },
    ]);
    const refunded = await current();
    const changedItems = [...refunded.items].reverse();
    const rejected = await post(alice, ledgerId, 'updateExpense', [
      original.id,
      {
        ...refunded,
        items: changedItems,
        expectedVersion: refunded.version,
        changeReason: 'Swap refunded items',
      },
    ]);
    assert.equal(rejected.status, 400);
    assert.match(rejected.data.error.message, /已有退款记录/);
    await command(alice, ledgerId, 'updateExpense', [
      original.id,
      {
        ...refunded,
        note: 'Receipt checked',
        expectedVersion: refunded.version,
        changeReason: 'Note only',
      },
    ]);
    const changed = await snapshot(alice, ledgerId);
    const copy = await snapshot(alice, await restore(ledgerExport(changed).data));
    for (const s of [changed, copy]) {
      const e = s.expenses[0],
        [a, c] = e.items[0].memberIds;
      assert.deepEqual(e.shares, { [a]: legacy ? 1002 : 1001, [c]: legacy ? 1000 : 1001 });
      assert.deepEqual(consumptionShares(e), {
        [a]: legacy ? 501 : 1001,
        [c]: legacy ? 1000 : 500,
      });
      assert.equal(expensePieces(e)[1].shares[legacy ? a : c], 0);
      assert.deepEqual(e.history[0].after.shares, e.shares);
      assert.equal(expensePieces(e.history[0].after)[1].shares[legacy ? a : c], 501);
      assert.equal(e.note, 'Receipt checked');
      assert.equal(expensePieces(s.templates[0])[1].shares[legacy ? a : c], 501);
    }
  }
});

test('a posted foreign charge adjusts settled debts, is idempotent and survives ZIP export and import', async () => {
  const { id, b } = await trio();
  const fx = {
    currency: 'USD',
    originalAmountCents: 10000,
    rate: '7',
    rateDate: '2026-10-30',
    source: 'manual',
  };
  const original = expense('owner', { owner: 35000, [b]: 35000 }, 70000, { fx });
  const expenseId = await command(alice, id, 'addExpense', [original]);
  const read = async () => (await snapshot(alice, id)).expenses.find((e) => e.id === expenseId);
  const send = (amountCents, expectedVersion) => ({
    expenseId,
    amountCents,
    expectedVersion,
    reason: 'Final card statement',
  });
  await command(alice, id, 'recordPayment', [
    {
      expenseId,
      toMemberId: 'owner',
      fromMemberId: b,
      date: original.date,
      amountCents: 35000,
      expectedVersion: 1,
      expectedRemaining: 35000,
    },
  ]);
  const initial = await read(),
    adjust = send(71200, initial.version),
    key = randomUUID();
  assert.equal((await post(bob, id, 'postFxCharge', [adjust])).status, 403);
  assert.equal((await post(outsider, id, 'postFxCharge', [adjust])).status, 403);
  assert.equal(await command(alice, id, 'postFxCharge', [adjust], key), expenseId);
  assert.equal(await command(alice, id, 'postFxCharge', [adjust], key), expenseId);
  let posted = await read();
  assert.deepEqual(posted.fx, fx);
  assert.deepEqual(posted.repaid, initial.repaid);
  assert.equal(posted.amountCents, 70000);
  assert.equal(remainingBetween(posted, b, 'owner'), 600);
  assert.equal(posted.history.filter((h) => h.type === 'fx-posted').length, 1);
  assert.equal((await post(alice, id, 'postFxCharge', [send(70001, initial.version)])).status, 409);
  assert.equal((await post(alice, id, 'postFxCharge', [send(71200, posted.version)])).status, 400);
  await command(alice, id, 'postFxCharge', [send(68800, posted.version)]);
  posted = await read();
  assert.equal(remainingBetween(posted, 'owner', b), 600);
  await command(bob, id, 'recordPayment', [
    {
      expenseId,
      fromMemberId: 'owner',
      toMemberId: b,
      date: original.date,
      amountCents: 600,
      expectedVersion: posted.version,
      expectedRemaining: 600,
    },
  ]);
  posted = await read();
  assert.deepEqual(expenseDebts(posted), []);
  await command(alice, id, 'recordRefund', [
    {
      expenseId,
      expectedVersion: posted.version,
      date: original.date,
      amountCents: 100,
      toMemberId: 'owner',
      benefits: { [b]: 100 },
      note: '',
    },
  ]);
  posted = await read();
  assert.equal(netExpenseAmount(posted), 68700);
  assert.equal(remainingBetween(posted, 'owner', b), 100);
  const { data } = ledgerExport(await snapshot(alice, id));
  const corrupt = structuredClone(data);
  corrupt.expenses[0].fxPosting.amountCents++;
  assert.equal(
    (
      await request(alice, 'POST', '/api/ledger-import/preview', {
        format: 'json',
        content: JSON.stringify(corrupt),
      })
    ).status,
    400,
  );
  const response = await fetch(base + `/api/ledgers/${id}/export`, {
    headers: { cookie: alice.cookie },
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const imported = await good(alice, 'POST', '/api/ledger-import', {
    format: 'zip',
    content: bytes.toString('base64'),
    memberId: 'owner',
  });
  const copy = await snapshot(alice, imported),
    e = copy.expenses[0],
    other = copy.members.find((m) => m.name === bob.displayName);
  assert.equal(e.fxPosting.amountCents, 68800);
  assert.deepEqual(e.fx, fx);
  assert.equal(netExpenseAmount(e), 68700);
  assert.equal(remainingBetween(e, e.payerMemberId, other.id), 100);
  assert.equal(e.history.filter((h) => h.type === 'fx-posted').length, 2);
});

test('unusual posted charges require confirmation of the exact amount before balances change', async () => {
  const id = await ledger(),
    fx = {
      currency: 'USD',
      originalAmountCents: 10000,
      rate: '7',
      rateDate: '2026-10-30',
      source: 'manual',
    };
  const expenseId = await command(alice, id, 'addExpense', [
    expense('owner', { owner: 70000 }, 70000, { fx }),
  ]);
  const submit = (amountCents, confirmation = {}) =>
    post(alice, id, 'postFxCharge', [
      { expenseId, expectedVersion: 1, amountCents, reason: 'Bank statement', ...confirmation },
    ]);
  for (const amount of [84000, 56000, 700000, 0]) {
    assert.equal((await submit(amount)).status, 400);
    assert.equal((await submit(amount, { confirmedAmountCents: amount + 1 })).status, 400);
  }
  const unchanged = (await snapshot(alice, id)).expenses[0];
  assert.equal(unchanged.version, 1);
  assert.equal(unchanged.fxPosting, undefined);
  assert.equal((await submit(0, { confirmedAmountCents: 0 })).status, 200);
  const posted = (await snapshot(alice, id)).expenses[0];
  assert.equal(posted.fxPosting.amountCents, 0);
  assert.equal(posted.amountCents, 70000);
});

test('one transfer settles multiple bills atomically with concurrency checks and whole-transfer reversal', async () => {
  const f = await trio();
  const first = await command(alice, f.id, 'addExpense', [
    expense('owner', { [f.b]: 3000 }, 3000, { date: '2026-11-01' }),
  ]);
  const second = await command(alice, f.id, 'addExpense', [
    expense('owner', { [f.b]: 6000 }, 6000, { date: '2026-11-02' }),
  ]);
  const opposite = await command(bob, f.id, 'addExpense', [expense(f.b, { owner: 2000 }, 2000)]);
  const s = await consistent(f),
    payload = { fromMemberId: f.b, toMemberId: 'owner', amountCents: 5001, date: '2026-11-06' };
  payload.allocations = repaymentPlan(s.expenses, payload);
  assert.equal((await post(bob, f.id, 'recordPaymentBatch', [payload])).status, 403);
  assert.equal((await post(outsider, f.id, 'recordPaymentBatch', [payload])).status, 403);
  assert.equal(
    (
      await post(alice, f.id, 'recordPaymentBatch', [
        { ...payload, allocations: payload.allocations.slice(1) },
      ])
    ).status,
    409,
  );
  assert.equal((await snapshot(alice, f.id)).payments.length, 0);
  const key = randomUUID(),
    batch = await command(alice, f.id, 'recordPaymentBatch', [payload], key);
  assert.equal(await command(alice, f.id, 'recordPaymentBatch', [payload], key), batch);
  const updated = await consistent(f);
  assert.equal(updated.payments.length, 2);
  assert.equal(
    remainingFor(
      updated.expenses.find((e) => e.id === first),
      f.b,
    ),
    0,
  );
  assert.equal(
    remainingFor(
      updated.expenses.find((e) => e.id === second),
      f.b,
    ),
    3999,
  );
  assert.equal(
    remainingFor(
      updated.expenses.find((e) => e.id === opposite),
      'owner',
    ),
    2000,
  );
  assert.equal((await post(alice, f.id, 'recordPaymentBatch', [payload])).status, 409);
  assert.equal((await post(alice, f.id, 'reversePayment', [updated.payments[0].id])).status, 400);
  assert.equal((await post(bob, f.id, 'reversePaymentBatch', [batch])).status, 403);
  await command(alice, f.id, 'reversePaymentBatch', [batch]);
  assert.equal((await post(alice, f.id, 'reversePaymentBatch', [batch])).status, 400);
  const restored = await consistent(f);
  assert.equal(restored.payments.length, 4);
  assert.equal(
    remainingFor(
      restored.expenses.find((e) => e.id === first),
      f.b,
    ),
    3000,
  );
  assert.equal(
    remainingFor(
      restored.expenses.find((e) => e.id === second),
      f.b,
    ),
    6000,
  );
  assert.equal(
    restored.expenses.find((e) => e.id === first).history.at(-1).type,
    'payment-reversed',
  );
  const stale = { ...payload, amountCents: 1000 };
  stale.allocations = repaymentPlan(restored.expenses, stale);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: first, fromMemberId: f.b, amountCents: 100 },
  ]);
  assert.equal((await post(alice, f.id, 'recordPaymentBatch', [stale])).status, 409);
});

test('bilateral net cash enforces receiver permissions, serializes replay, and restores both debts on reversal', async () => {
  const f = await trio();
  await command(chen, f.id, 'addExpense', [expense(f.c, { [f.b]: 3000 }, 3000)]);
  await command(bob, f.id, 'addExpense', [expense(f.b, { [f.c]: 1000 }, 1000)]);
  const plan = netSettlementPlan((await consistent(f)).expenses, f.c, f.b);
  assert.deepEqual(
    [plan.fromMemberId, plan.toMemberId, plan.cashCents, plan.offsetCents],
    [f.b, f.c, 2000, 1000],
  );
  assert.equal((await post(bob, f.id, 'recordNetSettlement', [plan])).status, 403);
  assert.equal((await post(outsider, f.id, 'recordNetSettlement', [plan])).status, 403);
  const key = randomUUID();
  const [first, replay] = await Promise.all(
    [1, 2].map(() => command(chen, f.id, 'recordNetSettlement', [plan], key)),
  );
  assert.deepEqual(first, replay);
  assert.equal(first.status, 'completed');
  assert.equal((await post(alice, f.id, 'recordNetSettlement', [plan])).status, 409);
  const s = await consistent(f);
  assert.equal(s.payments.length, 2);
  assert.ok(memberBalances(s).every((row) => row.balanceCents === 0));
  assert.equal(
    (await post(bob, f.id, 'reverseNetSettlement', [{ batchId: first.id }])).status,
    403,
  );
  assert.equal((await post(alice, f.id, 'reversePaymentBatch', [first.id])).status, 400);
  await command(chen, f.id, 'reverseNetSettlement', [{ batchId: first.id }]);
  const restored = await consistent(f);
  assert.equal(netSettlementPlan(restored.expenses, f.b, f.c).cashCents, 2000);
});

test('equal offsets serialize two distinct approvals and never count simultaneous duplicate clicks as consent', async () => {
  const f = await trio();
  await command(chen, f.id, 'addExpense', [expense(f.c, { [f.b]: 2000 }, 2000)]);
  await command(bob, f.id, 'addExpense', [expense(f.b, { [f.c]: 2000 }, 2000)]);
  const plan = netSettlementPlan((await consistent(f)).expenses, f.b, f.c);
  const pending = await Promise.all(
    [1, 2].map(() => command(bob, f.id, 'recordNetSettlement', [plan])),
  );
  assert.deepEqual(pending[0], pending[1]);
  assert.equal(pending[0].status, 'pending');
  assert.equal((await consistent(f)).payments.length, 0);
  assert.equal(
    (await post(chen, f.id, 'withdrawNetSettlement', [{ approvalId: pending[0].id }])).status,
    403,
  );
  await command(bob, f.id, 'withdrawNetSettlement', [{ approvalId: pending[0].id }]);
  const results = await Promise.all(
    [bob, chen].map((user) => command(user, f.id, 'recordNetSettlement', [plan])),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), ['completed', 'pending']);
  const completed = results.find((r) => r.status === 'completed'),
    s = await consistent(f);
  assert.equal(s.payments.length, 2);
  assert.ok(s.payments.every((p) => p.cashCents === 0 && p.confirmedByUids.length === 2));
  const reversals = await Promise.all(
    [bob, chen].map((user) =>
      command(user, f.id, 'reverseNetSettlement', [{ batchId: completed.id }]),
    ),
  );
  assert.deepEqual(reversals.map((r) => r.status).sort(), ['completed', 'pending']);
  assert.equal(netSettlementPlan((await consistent(f)).expenses, f.b, f.c).offsetCents, 2000);
});

test('ownership moves to a linked active member and the former owner loses owner privileges atomically', async () => {
  const f = await trio();
  const temporary = await command(alice, f.id, 'addMember', ['Guest']);
  for (const member of [temporary, 'owner'])
    assert.equal((await post(alice, f.id, 'transferOwnership', [member])).status, 400);
  assert.equal((await post(bob, f.id, 'transferOwnership', [f.c])).status, 403);
  await command(alice, f.id, 'setMemberStatus', [f.b, 'inactive']);
  assert.equal((await post(alice, f.id, 'transferOwnership', [f.b])).status, 400);
  await command(alice, f.id, 'setMemberStatus', [f.b, 'active']);
  const ownerLink = `/api/ledgers/${f.id}/statement-links/${temporary}`;
  const inviteToken = await command(alice, f.id, 'createInvite', [temporary]);
  const key = randomUUID();
  await command(alice, f.id, 'transferOwnership', [f.b], key);
  await command(alice, f.id, 'transferOwnership', [f.b], key);
  assert.equal((await snapshot(alice, f.id)).ledger.ownerUid, bob.uid);
  assert.equal((await request(alice, 'POST', ownerLink, {})).status, 403);
  assert.equal((await request(bob, 'POST', ownerLink, {})).status, 200);
  await good(outsider, 'POST', `/api/invites/${inviteToken}/commands`, { type: 'claim' });
  assert.equal(
    (
      await request(alice, 'POST', `/api/invites/${inviteToken}/commands`, {
        type: 'approve',
        uid: outsider.uid,
      })
    ).status,
    403,
  );
  await good(bob, 'POST', `/api/invites/${inviteToken}/commands`, {
    type: 'approve',
    uid: outsider.uid,
  });
  assert.equal((await post(bob, f.id, 'leaveLedger', [])).status, 400);
});

test('a departing account retains only the current personal balance on its previous expenses', async () => {
  const title = 'Departure with open household expenses';
  const id = await good(alice, 'POST', '/api/ledgers', { title, currency: 'CNY' });
  const f = { id, b: await invite(id, alice, bob), c: await invite(id, alice, chen) };
  const bill = await command(alice, f.id, 'addExpense', [
    expense('owner', { [f.b]: 5000 }, 5000, { receipts: [pdf()] }),
  ]);
  const receipt = (await snapshot(bob, f.id)).expenses.find((e) => e.id === bill).receipts[0];
  const link = `/api/ledgers/${f.id}/statement-links/${f.b}`;
  const { token } = await good(bob, 'POST', link, {});
  const claimToken = (await snapshot(alice, f.id)).members.find((m) => m.id === f.b).claimInviteId;
  const template = await command(alice, f.id, 'saveTemplate', [
    { ...expense('owner', { [f.b]: 500 }, 500), frequency: 'monthly', startDate: '2026-01-01' },
  ]);
  assert.equal((await post(bob, f.id, 'leaveLedger', [])).status, 409);
  const before = (await snapshot(bob, f.id)).templates.find((t) => t.id === template);
  assert.equal(before.status, 'active');
  const reviewed = [{ id: before.id, title: before.title, updatedAt: before.updatedAt }];
  const key = randomUUID();
  assert.equal(await command(bob, f.id, 'leaveLedger', [reviewed], key), f.b);
  assert.equal(await command(bob, f.id, 'leaveLedger', [reviewed], key), f.b);
  const paused = (await snapshot(alice, f.id)).templates.find((t) => t.id === template);
  assert.deepEqual(paused, { ...before, status: 'paused', updatedAt: paused.updatedAt });
  for (const path of [`/api/ledgers/${f.id}`, `/api/ledgers/${f.id}/export`, receipt.url, link]) {
    assert.equal((await request(bob, 'GET', path)).status, 403, path);
  }
  for (const path of ['/api/ledgers', '/api/ledger-updates']) {
    assert.ok(!(await good(bob, 'GET', path)).some((row) => row.id === f.id), path);
  }
  assert.equal((await request(bob, 'GET', '/api/personal-consumption')).status, 200);
  assert.equal((await request(null, 'POST', '/api/statement/view', { token })).status, 404);
  assert.equal((await request(alice, 'POST', link, {})).status, 403);
  assert.ok((await request(bob, 'GET', `/api/invites/${claimToken}`)).status >= 400);
  assert.equal((await post(alice, f.id, 'setMemberStatus', [f.b, 'active'])).status, 400);
  assert.equal(
    (await post(alice, f.id, 'addExpense', [expense('owner', { [f.b]: 100 }, 100)])).status,
    400,
  );
  await command(alice, f.id, 'recordPayment', [
    {
      expenseId: bill,
      fromMemberId: f.b,
      toMemberId: 'owner',
      amountCents: 1200,
      date: '2026-11-01',
      expectedVersion: 1,
      expectedRemaining: 5000,
    },
  ]);
  await command(alice, f.id, 'addExpense', [
    expense('owner', { [f.c]: 777 }, 777, { title: 'Later private expense' }),
  ]);
  const mine = await good(bob, 'GET', '/api/departed-statements');
  const statement = mine.find((s) => s.title === title);
  assert.ok(Number.isFinite(Date.parse(statement.leftAt)));
  assert.deepEqual(statement, {
    title,
    currency: 'CNY',
    leftAt: statement.leftAt,
    pay: [{ name: alice.displayName, amountCents: 3800 }],
    receive: [],
  });
  assert.ok(!(await good(chen, 'GET', '/api/departed-statements')).some((s) => s.title === title));
});

test('leaving an archived ledger pauses only reviewed recurring templates that include the departing member', async () => {
  const f = await trio(),
    create = async (payer, shares, title) =>
      command(alice, f.id, 'saveTemplate', [
        {
          ...expense(payer, shares, 500, { title }),
          frequency: 'monthly',
          startDate: '2026-01-01',
        },
      ]);
  const one = await create('owner', { [f.b]: 500 }, 'Shared utilities');
  const readReview = async () =>
    (await snapshot(bob, f.id)).templates
      .filter((t) => t.payerMemberId === f.b || Object.hasOwn(t.shares, f.b))
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const oldReview = await readReview(),
    two = await create(f.b, { [f.c]: 500 }, 'Travel pass');
  const unrelated = await create('owner', { [f.c]: 500 }, 'Room fees');
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  assert.equal((await post(bob, f.id, 'leaveLedger', [oldReview])).status, 409);
  assert.ok((await snapshot(bob, f.id)).templates.every((t) => t.status === 'active'));
  const review = await readReview();
  assert.equal(
    (await post(bob, f.id, 'leaveLedger', [[...review, { id: unrelated, title: 'Room fees' }]]))
      .status,
    409,
  );
  await command(bob, f.id, 'leaveLedger', [review]);
  const templates = (await snapshot(alice, f.id)).templates;
  assert.equal(templates.find((t) => t.id === one).status, 'paused');
  assert.equal(templates.find((t) => t.id === two).status, 'paused');
  assert.equal(templates.find((t) => t.id === unrelated).status, 'active');
  assert.equal((await request(bob, 'GET', `/api/ledgers/${f.id}`)).status, 403);
});

test('inactive members retain old balances and access but cannot enter new expenses or active templates', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [expense('owner', { [f.b]: 500 }, 500)]);
  assert.equal((await post(bob, f.id, 'setMemberStatus', [f.c, 'inactive'])).status, 403);
  await command(alice, f.id, 'setMemberStatus', [f.b, 'inactive']);
  assert.equal((await snapshot(bob, f.id)).members.find((m) => m.id === f.b).status, 'inactive');
  assert.equal(
    (await post(alice, f.id, 'addExpense', [expense('owner', { [f.b]: 100 }, 100)])).status,
    400,
  );
  assert.equal(
    (await post(bob, f.id, 'addExpense', [expense(f.b, { owner: 100 }, 100)])).status,
    400,
  );
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.b, amountCents: 100 },
  ]);
  const old = (await snapshot(alice, f.id)).expenses[0];
  await command(alice, f.id, 'updateExpense', [
    bill,
    { ...old, note: '仍可补充', expectedVersion: old.version, changeReason: '补充' },
  ]);
  await command(alice, f.id, 'setMemberStatus', [f.b, 'active']);
  const tpl = await command(alice, f.id, 'saveTemplate', [
    { ...expense('owner', { [f.b]: 500 }, 500), frequency: 'monthly', startDate: '2026-01-01' },
  ]);
  assert.equal((await post(alice, f.id, 'setMemberStatus', [f.b, 'inactive'])).status, 400);
  await command(alice, f.id, 'setTemplateStatus', [tpl, 'paused']);
  await command(alice, f.id, 'setMemberStatus', [f.b, 'inactive']);
  assert.equal((await post(alice, f.id, 'setTemplateStatus', [tpl, 'active'])).status, 400);
  await consistent(f);
});

test('invites revoke old links, persist request outcomes and cannot bind rejected or expired requests', async () => {
  const id = await ledger(),
    m = await command(alice, id, 'addMember', ['小林']);
  const old = await command(alice, id, 'createInvite', [m]),
    token = await command(alice, id, 'createInvite', [m]);
  assert.equal((await request(bob, 'GET', `/api/invites/${old}`)).status, 400);
  await good(bob, 'POST', `/api/invites/${token}/commands`, { type: 'claim' });
  assert.equal((await good(bob, 'GET', `/api/invites/${token}`)).claimStatus, 'pending');
  await command(alice, id, 'rejectClaim', [token, bob.uid]);
  assert.equal((await good(bob, 'GET', `/api/invites/${token}`)).claimStatus, 'rejected');
  assert.equal(
    (
      await request(alice, 'POST', `/api/invites/${token}/commands`, {
        type: 'approve',
        uid: bob.uid,
      })
    ).status,
    400,
  );
  await command(alice, id, 'revokeInvite', [token]);
  assert.equal((await request(bob, 'GET', `/api/invites/${token}`)).status, 400);
  const fresh = await command(alice, id, 'createInvite', [m]);
  await good(bob, 'POST', `/api/invites/${fresh}/commands`, { type: 'claim' });
  await good(alice, 'POST', `/api/invites/${fresh}/commands`, { type: 'approve', uid: bob.uid });
  assert.equal((await good(bob, 'GET', `/api/invites/${fresh}`)).alreadyMember, true);
});

test('ledger timezone is validated, shared and used for recurrence dates without changing saved dates', async () => {
  assert.equal(calendarDate('America/New_York', new Date('2026-11-06T02:00:00Z')), '2026-11-05');
  assert.equal(calendarDate('Asia/Shanghai', new Date('2026-11-06T02:00:00Z')), '2026-11-06');
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [expense('owner', { [f.b]: 100 }, 100)]);
  assert.equal((await post(bob, f.id, 'setLedgerTimeZone', ['UTC'])).status, 403);
  assert.equal((await post(alice, f.id, 'setLedgerTimeZone', ['not/a/zone'])).status, 400);
  await command(alice, f.id, 'setLedgerTimeZone', ['America/New_York']);
  const s = await consistent(f);
  assert.equal(s.ledger.timeZone, 'America/New_York');
  assert.equal(s.expenses.find((e) => e.id === bill).date, '2026-10-30');
});

test('backup round trip restores private attachments, payment batches, history and balances into an independent ledger', async () => {
  const f = await trio(),
    file = pdf();
  const first = await command(alice, f.id, 'addExpense', [
    expense('owner', { [f.b]: 3000 }, 3000, { receipts: [file] }),
  ]);
  await command(alice, f.id, 'addExpense', [expense('owner', { [f.b]: 4000 }, 4000)]);
  let s = await snapshot(alice, f.id),
    old = s.expenses.find((e) => e.id === first);
  await command(alice, f.id, 'updateExpense', [
    first,
    {
      ...old,
      receipts: [],
      expectedVersion: old.version,
      changeReason: '保留历史收据',
      note: '更正后的备注',
    },
  ]);
  s = await snapshot(alice, f.id);
  const payload = { fromMemberId: f.b, toMemberId: 'owner', amountCents: 5000, date: '2026-11-06' };
  payload.allocations = repaymentPlan(s.expenses, payload);
  await command(alice, f.id, 'recordPaymentBatch', [payload]);
  s = await snapshot(alice, f.id);
  const response = await fetch(base + `/api/ledgers/${f.id}/export`, {
    headers: { cookie: alice.cookie },
  });
  assert.equal(response.status, 200);
  const content = Buffer.from(await response.arrayBuffer()).toString('base64'),
    body = { format: 'zip', content };
  const preview = await good(bob, 'POST', '/api/ledger-import/preview', body);
  assert.equal(preview.attachmentCount, 1);
  assert.equal(preview.expenseCount, 2);
  const key = randomUUID(),
    importBody = { ...body, memberId: f.b, title: '恢复的账本' };
  const imported = await good(bob, 'POST', '/api/ledger-import', importBody, key);
  assert.equal(await good(bob, 'POST', '/api/ledger-import', importBody, key), imported);
  const restored = await snapshot(bob, imported);
  assert.equal(restored.ledger.ownerUid, bob.uid);
  assert.deepEqual(restored.ledger.memberUids, [bob.uid]);
  assert.equal((await request(alice, 'GET', `/api/ledgers/${imported}`)).status, 403);
  const balances = (s) =>
    Object.fromEntries(memberBalances(s).map((m) => [m.name, m.balanceCents]));
  assert.deepEqual(balances(restored), balances(s));
  const historical = restored.expenses.flatMap((e) =>
    e.history.flatMap((h) => h.after?.receipts || []),
  )[0];
  assert.ok(historical.url.startsWith(`/api/ledgers/${imported}/`));
  const receipt = await fetch(base + historical.url, { headers: { cookie: bob.cookie } });
  assert.equal(receipt.status, 200);
  assert.equal((await receipt.arrayBuffer()).byteLength, file.size);
  await command(bob, imported, 'reversePaymentBatch', [restored.payments[0].batchId]);
  assert.equal((await snapshot(bob, imported)).payments.length, 4);
  assert.equal((await snapshot(alice, f.id)).payments.length, 2);
  const json = ledgerExport(s).tables['ledger.json'];
  assert.equal(
    (await request(bob, 'POST', '/api/ledger-import/preview', { format: 'json', content: json }))
      .status,
    400,
  );
  const plain = await ledger(),
    plainSnapshot = await snapshot(alice, plain),
    plainData = ledgerExport(plainSnapshot).data;
  assert.equal(
    (
      await request(bob, 'POST', '/api/ledger-import', {
        format: 'json',
        content: JSON.stringify(plainData),
        memberId: 'missing',
      })
    ).status,
    400,
  );
  const jsonId = await good(bob, 'POST', '/api/ledger-import', {
    format: 'json',
    content: JSON.stringify(plainData),
    memberId: 'owner',
  });
  assert.equal((await snapshot(bob, jsonId)).expenses.length, 0);
  const tampered = ledgerExport({
    ...s,
    expenses: s.expenses.map((e) => ({ ...e, receipts: [], history: [] })),
  }).data;
  tampered.expenses[0].repaid[f.b] = 1;
  assert.equal(
    (
      await request(bob, 'POST', '/api/ledger-import', {
        format: 'json',
        content: JSON.stringify(tampered),
        memberId: f.b,
      })
    ).status,
    400,
  );
  assert.equal(
    (await request(bob, 'POST', '/api/ledger-import/preview', { format: 'zip', content: 'AAAA' }))
      .status,
    400,
  );
});

test('recovery code requires the current password, rotates, is single use and revokes every session', async () => {
  const user = await register('恢复账号'),
    second = await login(user);
  assert.equal((await request(null, 'POST', '/api/auth/recovery-code', { password })).status, 401);
  assert.equal(
    (await request(user, 'POST', '/api/auth/recovery-code', { password: 'incorrect-password' }))
      .status,
    401,
  );
  const first = await good(user, 'POST', '/api/auth/recovery-code', { password }),
    next = await good(user, 'POST', '/api/auth/recovery-code', { password });
  assert.notEqual(first.code, next.code);
  const body = { email: user.email, password: 'New-synthetic-password-2026!', code: first.code };
  assert.equal((await request(null, 'POST', '/api/auth/recover', body)).status, 401);
  await good(null, 'POST', '/api/auth/recover', { ...body, code: next.code });
  assert.equal(
    (await request(null, 'POST', '/api/auth/recover', { ...body, code: next.code })).status,
    401,
  );
  assert.equal((await good(user, 'GET', '/api/auth/me')).user, null);
  assert.equal((await good(second, 'GET', '/api/auth/me')).user, null);
  assert.equal(
    (await request(null, 'POST', '/api/auth/login', { email: user.email, password })).status,
    401,
  );
  assert.equal(
    (await request(null, 'POST', '/api/auth/login', { email: user.email, password: body.password }))
      .status,
    200,
  );
});

test('three people coordinate invitations, record expenses, settle and correct a mistaken repayment', async () => {
  const f = await trio();
  const dinner = await command(alice, f.id, 'addExpense', [
    expense('owner', { owner: 4000, [f.b]: 4000, [f.c]: 4000 }),
  ]);
  const ride = await command(bob, f.id, 'addExpense', [
    expense(f.b, { owner: 1000, [f.b]: 1000, [f.c]: 1000 }, 3000, { title: '返程车费' }),
  ]);
  let s = await consistent(f);
  assert.equal(s.expenses.length, 2);
  assert.deepEqual(Object.fromEntries(memberBalances(s).map((m) => [m.memberId, m.balanceCents])), {
    owner: 7000,
    [f.b]: -2000,
    [f.c]: -5000,
  });
  assert.match(settlementText(s), /小林 → 小周：¥40.00/);
  assert.match(settlementText(s, 'en'), /小周 → 小林: ¥10.00/);
  // "I sent 15" is only a conversation; the debtor cannot mark it received.
  assert.equal(
    (
      await post(bob, f.id, 'recordPayment', [
        { expenseId: dinner, fromMemberId: f.b, amountCents: 1500 },
      ])
    ).status,
    403,
  );
  const partial = await command(alice, f.id, 'recordPayment', [
    { expenseId: dinner, fromMemberId: f.b, amountCents: 1500, note: '先还一部分' },
  ]);
  s = await consistent(f);
  assert.equal(
    remainingFor(
      s.expenses.find((e) => e.id === dinner),
      f.b,
    ),
    2500,
  );
  assert.equal((await post(alice, f.id, 'reverseExpense', [dinner])).status, 400);
  await command(alice, f.id, 'reversePayment', [partial]);
  assert.equal((await post(alice, f.id, 'reversePayment', [partial])).status, 400);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: dinner, fromMemberId: f.b, amountCents: 4000 },
  ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: dinner, fromMemberId: f.c, amountCents: 4000 },
  ]);
  await command(bob, f.id, 'recordPayment', [
    { expenseId: ride, fromMemberId: 'owner', amountCents: 1000 },
  ]);
  await command(bob, f.id, 'recordPayment', [
    { expenseId: ride, fromMemberId: f.c, amountCents: 1000 },
  ]);
  s = await consistent(f);
  assert.ok(memberBalances(s).every((m) => m.balanceCents === 0));
  assert.match(settlementText(s), /当前记录没有待确认的还款/);
  assert.equal(s.payments.length, 6);
});

test('equal, percentage, exact amount and item splits preserve cents for all viewers', async () => {
  const f = await trio(),
    ids = ['owner', f.b, f.c];
  const cases = [
    [1, splitShares(1, ids), { owner: 1, [f.b]: 0, [f.c]: 0 }],
    [
      10001,
      splitShares(10001, ids, {
        type: 'percent',
        percentages: { owner: '20', [f.b]: '30', [f.c]: '50' },
      }),
      { owner: 2000, [f.b]: 3000, [f.c]: 5001 },
    ],
    [
      10000,
      splitShares(10000, [f.b], { type: 'percent', percentages: { [f.b]: '25' } }),
      { [f.b]: 2500 },
    ],
    [
      45000,
      splitShares(45000, ids, {
        type: 'amount',
        amounts: { owner: '200', [f.b]: '250', [f.c]: '0' },
      }),
      { owner: 20000, [f.b]: 25000, [f.c]: 0 },
    ],
  ];
  for (const [amount, shares, expected] of cases) {
    const id = await command(alice, f.id, 'addExpense', [expense('owner', shares, amount)]);
    const s = await consistent(f);
    assert.deepEqual(s.expenses.find((e) => e.id === id).shares, expected);
  }
  const items = [
      { title: '合住房', amountCents: 30000, memberIds: ids },
      { title: '早餐', amountCents: 2000, memberIds: [f.b, f.c] },
    ],
    details = itemizedShares(items);
  const id = await command(chen, f.id, 'addExpense', [
    expense(f.c, details.shares, details.amountCents, { items }),
  ]);
  const s = await consistent(f),
    row = s.expenses.find((e) => e.id === id);
  assert.deepEqual(row.shares, { owner: 10000, [f.b]: 11000, [f.c]: 11000 });
  assert.deepEqual(row.items, items);
});

test('simultaneous expense additions from three accounts all survive without lost updates', async () => {
  const f = await trio(),
    shares = { owner: 100, [f.b]: 100, [f.c]: 100 };
  const writes = await Promise.all(
    [alice, bob, chen].flatMap((u, index) =>
      Array.from({ length: 4 }, (_, n) =>
        command(u, f.id, 'addExpense', [
          expense(['owner', f.b, f.c][index], shares, 300, { title: `${index}-${n}` }),
        ]),
      ),
    ),
  );
  const s = await consistent(f);
  assert.equal(s.expenses.length, 12);
  assert.equal(new Set(writes).size, 12);
  assert.equal(
    s.expenses.reduce((n, e) => n + e.amountCents, 0),
    3600,
  );
});

async function repaymentFixture() {
  const f = await trio(),
    id = await command(bob, f.id, 'addExpense', [
      expense(f.b, { owner: 5000, [f.c]: 5000 }, 10000),
    ]);
  const args = [
    {
      expenseId: id,
      fromMemberId: f.c,
      toMemberId: f.b,
      expectedVersion: 1,
      expectedRemaining: 5000,
      amountCents: 5000,
    },
  ];
  return { f, args };
}

test('owner and recipient racing to confirm the same full repayment cannot overpay', async () => {
  const { f, args } = await repaymentFixture();
  const results = await Promise.all([
    post(alice, f.id, 'recordPayment', args),
    post(bob, f.id, 'recordPayment', args),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  let s = await consistent(f);
  assert.equal(s.payments.length, 1);
  assert.equal(s.expenses[0].repaid[f.c], 5000);
  const reversals = await Promise.all([
    post(alice, f.id, 'reversePayment', [s.payments[0].id]),
    post(bob, f.id, 'reversePayment', [s.payments[0].id]),
  ]);
  assert.deepEqual(reversals.map((r) => r.status).sort(), [200, 400]);
  s = await consistent(f);
  assert.equal(s.payments.length, 2);
  assert.equal(s.expenses[0].repaid[f.c], 0);
});

for (const role of ['owner', 'recipient']) {
  test(`lock wait: ${role} confirms the full payment before the other account`, async () => {
    const { f, args } = await repaymentFixture();
    const [first, second] = role === 'owner' ? [alice, bob] : [bob, alice];
    const results = await competingWrites(
      pool,
      'transactionid',
      () => post(first, f.id, 'recordPayment', args),
      () => post(second, f.id, 'recordPayment', args),
    );
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 409],
    );
    const s = await consistent(f);
    assert.equal(s.payments.length, 1);
    assert.equal(s.payments[0].createdByUid, first.uid);
    assert.equal(s.expenses[0].repaid[f.c], 5000);
  });

  test(`lock wait: ${role} reverses a payment before the other account`, async () => {
    const { f, args } = await repaymentFixture();
    await command(bob, f.id, 'recordPayment', args);
    const payment = (await consistent(f)).payments[0];
    const [first, second] = role === 'owner' ? [alice, bob] : [bob, alice];
    const results = await competingWrites(
      pool,
      'transactionid',
      () => post(first, f.id, 'reversePayment', [payment.id]),
      () => post(second, f.id, 'reversePayment', [payment.id]),
    );
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 400],
    );
    const s = await consistent(f);
    assert.equal(s.payments.length, 2);
    const reversal = s.payments.find((p) => p.reversesId === payment.id);
    assert.equal(reversal.createdByUid, first.uid);
    assert.equal(s.expenses[0].repaid[f.c], 0);
  });
}

test('lock wait: identical expense retries replay the first result', async () => {
  const f = await trio(),
    key = randomUUID(),
    args = [expense('owner', { owner: 3000, [f.b]: 3000, [f.c]: 3000 }, 9000)];
  const add = () => post(alice, f.id, 'addExpense', args, key);
  const [first, replay] = await competingWrites(pool, 'advisory', add, add);
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, first.data);
  assert.deepEqual(
    (await consistent(f)).expenses.map((e) => e.id),
    [first.result],
  );
});

test('lock wait: a different expense cannot reuse an in-flight idempotency key', async () => {
  const f = await trio(),
    key = randomUUID();
  const add = (title) =>
    post(alice, f.id, 'addExpense', [expense('owner', { owner: 100 }, 100, { title })], key);
  const results = await competingWrites(
    pool,
    'advisory',
    () => add('A'),
    () => add('B'),
  );
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 409],
  );
  assert.deepEqual(
    (await consistent(f)).expenses.map((e) => e.title),
    ['A'],
  );
});

test('lock wait: two refund submissions against one expense version apply once', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 3000, [f.b]: 3000, [f.c]: 3000 }, 9000),
    ]);
  const payload = await refundPayload(f, bill, 3000);
  const refund = () => post(alice, f.id, 'recordRefund', [payload]);
  const results = await competingWrites(pool, 'transactionid', refund, refund);
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 409],
  );
  const [saved] = (await consistent(f)).expenses;
  assert.equal(saved.refunds.length, 1);
  assert.equal(saved.refunds[0].amountCents, 3000);
  assert.equal(netExpenseAmount(saved), 6000);
});

test('lock wait: replaying a net settlement clears both debts exactly once', async () => {
  const f = await trio();
  await command(chen, f.id, 'addExpense', [expense(f.c, { [f.b]: 3000 }, 3000)]);
  await command(bob, f.id, 'addExpense', [expense(f.b, { [f.c]: 1000 }, 1000)]);
  const plan = netSettlementPlan((await consistent(f)).expenses, f.c, f.b);
  assert.equal(plan.cashCents, 2000);
  const key = randomUUID();
  const settle = () => post(chen, f.id, 'recordNetSettlement', [plan], key);
  const [first, replay] = await competingWrites(pool, 'advisory', settle, settle);
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, first.data);
  assert.equal(first.result.status, 'completed');
  const s = await consistent(f);
  assert.equal(s.payments.length, 2);
  assert.ok(memberBalances(s).every((m) => m.balanceCents === 0));
});

test('two browser sessions of the same account replay a committed request only once', async () => {
  const id = await ledger(),
    second = await login(alice),
    key = randomUUID(),
    args = [expense('owner', { owner: 100 }, 100)];
  const a = await post(alice, id, 'addExpense', args, key),
    b = await post(second, id, 'addExpense', args, key);
  assert.equal(a.status, 200);
  assert.deepEqual(a.data, b.data);
  assert.equal((await snapshot(alice, id)).expenses.length, 1);
  await good(second, 'POST', '/api/auth/logout', {});
  assert.equal((await request(second, 'GET', `/api/ledgers/${id}`)).status, 401);
  assert.equal((await request(alice, 'GET', `/api/ledgers/${id}`)).status, 200);
});

test('simultaneous same-name claims and approvals bind one identity and preserve pre-claim expenses', async () => {
  const id = await ledger(),
    member = await command(alice, id, 'addMember', ['小林']),
    token = await command(alice, id, 'createInvite', [member]);
  await command(alice, id, 'addExpense', [expense('owner', { [member]: 10000 }, 10000)]);
  for (const user of [bob, outsider]) {
    await good(user, 'POST', `/api/invites/${token}/commands`, {
      type: 'claim',
      displayName: '小林',
    });
    assert.equal((await request(user, 'GET', `/api/ledgers/${id}`)).status, 403);
  }
  const before = await snapshot(alice, id);
  assert.equal(before.claims.length, 2);
  const results = await Promise.all(
    [bob, outsider].map((user) =>
      request(alice, 'POST', `/api/invites/${token}/commands`, { type: 'approve', uid: user.uid }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  const winner = results[0].status === 200 ? bob : outsider,
    loser = winner === bob ? outsider : bob;
  const s = await snapshot(winner, id);
  assert.equal(s.members.find((m) => m.id === member).uid, winner.uid);
  assert.deepEqual(s.expenses, before.expenses);
  assert.equal(s.claims.length, 0);
  assert.equal(s.invites.length, 0);
  assert.equal((await request(loser, 'GET', `/api/ledgers/${id}`)).status, 403);
  assert.equal((await request(loser, 'GET', `/api/invites/${token}`)).status, 403);
});

test('expired invitations reject preview, claim and approval without granting membership', async () => {
  const id = await ledger(),
    member = await command(alice, id, 'addMember', ['迟到的伙伴']),
    token = await command(alice, id, 'createInvite', [member]);
  await good(bob, 'POST', `/api/invites/${token}/commands`, { type: 'claim' });
  await pool.query(
    "UPDATE bs_ledgers SET body=jsonb_set(body,ARRAY['invites',$2,'expiresAt'],to_jsonb('2000-01-01T00:00:00.000Z'::text)) WHERE id=$1",
    [id, token],
  );
  assert.equal((await request(bob, 'GET', `/api/invites/${token}`)).status, 400);
  assert.equal(
    (await request(chen, 'POST', `/api/invites/${token}/commands`, { type: 'claim' })).status,
    400,
  );
  assert.equal(
    (
      await request(alice, 'POST', `/api/invites/${token}/commands`, {
        type: 'approve',
        uid: bob.uid,
      })
    ).status,
    400,
  );
  assert.equal((await snapshot(alice, id)).members.find((m) => m.id === member).uid, null);
});

test('roles and currency stay scoped to each ledger, including receipt identifiers', async () => {
  const f = await trio(),
    other = await ledger(bob, 'USD');
  await command(alice, f.id, 'addExpense', [
    expense('owner', { owner: 100, [f.b]: 100, [f.c]: 100 }, 300, { receipts: [pdf()] }),
  ]);
  const receipt = (await snapshot(bob, f.id)).expenses[0].receipts[0];
  assert.equal((await request(alice, 'GET', `/api/ledgers/${other}`)).status, 403);
  assert.equal((await post(bob, f.id, 'createInvite', [f.b])).status, 403);
  await command(bob, other, 'addMember', ['美元账本伙伴']);
  assert.equal((await request(bob, 'GET', receipt.url.replace(f.id, other))).status, 403);
  assert.equal((await request(outsider, 'GET', receipt.url)).status, 403);
  assert.equal((await request(null, 'GET', receipt.url)).status, 401);
  assert.equal((await snapshot(alice, f.id)).ledger.currency, 'CNY');
  assert.equal((await snapshot(bob, other)).ledger.currency, 'USD');
  assert.equal((await snapshot(bob, other)).expenses.length, 0);
});

test('all member mutation commands reject an unrelated account and leave the ledger unchanged', async () => {
  const f = await trio(),
    id = await command(alice, f.id, 'addExpense', [expense('owner', { [f.b]: 100 }, 100)]),
    before = await snapshot(alice, f.id);
  const commands = {
    addMember: ['外人'],
    addExpense: [expense('owner', { owner: 100 }, 100)],
    saveTemplate: [{}],
    setTemplateStatus: [randomUUID(), 'archived'],
    skipOccurrence: [randomUUID(), '2026-01-01'],
    recordPayment: [{ expenseId: id, fromMemberId: f.b, amountCents: 100 }],
    reversePayment: [randomUUID()],
    reverseExpense: [id],
    createInvite: [f.b],
  };
  for (const [type, args] of Object.entries(commands))
    assert.equal((await post(outsider, f.id, type, args)).status, 403, type);
  assert.deepEqual(await snapshot(alice, f.id), before);
});

test('invalid amounts, dates, members, notes and receipt bytes roll back the entire write', async () => {
  const f = await trio(),
    valid = expense('owner', { owner: 100 }, 100),
    before = await snapshot(alice, f.id);
  const invalid = [
    { amountCents: 0 },
    { amountCents: -1 },
    { amountCents: 1.5 },
    { amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { amountCents: '100' },
    { shares: { owner: -1 } },
    { shares: { owner: 101 } },
    { shares: {} },
    { shares: { [randomUUID()]: 100 } },
    { payerMemberId: randomUUID() },
    { date: '2026-02-30' },
    { title: ' ' },
    { title: 'x'.repeat(121) },
    { note: 'x'.repeat(1001) },
    { items: [{ title: 'wrong', amountCents: 101, memberIds: ['owner'] }] },
    { receipts: [pdf(), pdf(), pdf(), pdf()] },
    { receipts: [{ ...pdf(), size: 2097153 }] },
    { receipts: [{ ...pdf(), dataUrl: 'data:application/pdf;base64,eA==', size: 1 }] },
    { sourceTemplateId: randomUUID() },
  ];
  for (const change of invalid) {
    const r = await post(alice, f.id, 'addExpense', [{ ...valid, ...change }]);
    assert.equal(r.status, 400, JSON.stringify(change));
  }
  assert.deepEqual(await snapshot(alice, f.id), before);
  assert.equal(
    Number(
      (await pool.query('SELECT count(*) FROM bs_receipts WHERE ledger_id=$1', [f.id])).rows[0]
        .count,
    ),
    0,
  );
});

test('receipt count and exact size boundaries work, and three users see private metadata', async () => {
  const f = await trio(),
    bytes = Buffer.alloc(2097152, 32);
  bytes.write('%PDF-1.4');
  const file = {
    name: '边界收据.pdf',
    type: 'application/pdf',
    size: bytes.length,
    dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
  };
  await command(alice, f.id, 'addExpense', [
    expense('owner', { owner: 100 }, 100, { note: '凭据', receipts: [file, pdf(), pdf()] }),
  ]);
  const s = await consistent(f);
  assert.equal(s.expenses[0].receipts.length, 3);
  const saved = s.expenses[0].receipts[0];
  assert.equal(saved.dataUrl, undefined);
  const response = await fetch(base + saved.url, { headers: { cookie: chen.cookie } });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('large groups support fifty participants while preserving per-item limits', async () => {
  const id = await ledger(),
    members = ['owner'];
  for (let i = 0; i < 50; i++) members.push(await command(alice, id, 'addMember', [`成员${i}`]));
  const shares = Object.fromEntries(members.map((m) => [m, 100]));
  assert.equal((await post(alice, id, 'addExpense', [expense('owner', shares, 5100)])).status, 400);
  await command(alice, id, 'addExpense', [
    expense('owner', splitShares(10001, members.slice(0, 50)), 10001),
  ]);
  const eight = members.slice(0, 8),
    items = eight.map((m, i) => ({ title: `项目${i}`, amountCents: 100, memberIds: [m] })),
    details = itemizedShares(items);
  await command(alice, id, 'addExpense', [
    expense('owner', details.shares, details.amountCents, { items }),
  ]);
  assert.equal(
    (
      await post(alice, id, 'addExpense', [
        expense('owner', details.shares, 900, { items: [...items, items[0]] }),
      ])
    ).status,
    400,
  );
  const s = await snapshot(alice, id);
  assert.equal(s.members.length, 51);
  assert.equal(s.expenses.length, 2);
});

test('template edit, pause, resume, archive and restore obey creator permissions and keep history', async () => {
  const f = await trio(),
    data = expense(f.b, { owner: 200, [f.b]: 100 }, 300, {
      frequency: 'monthly',
      startDate: '2026-10-01',
      note: '租金',
    }),
    id = await command(bob, f.id, 'saveTemplate', [data]);
  const before = await consistent(f);
  assert.equal(before.expenses.length, 0);
  assert.equal((await post(chen, f.id, 'saveTemplate', [data, id])).status, 403);
  assert.equal((await post(chen, f.id, 'setTemplateStatus', [id, 'paused'])).status, 403);
  assert.equal((await post(chen, f.id, 'skipOccurrence', [id, '2026-10-01'])).status, 403);
  await command(bob, f.id, 'saveTemplate', [{ ...data, title: '更新租金' }, id]);
  for (const status of ['paused', 'active', 'archived', 'active']) {
    await command(bob, f.id, 'setTemplateStatus', [id, status]);
    const s = await consistent(f);
    assert.equal(s.templates[0].status, status);
    assert.equal(s.expenses.length, 0);
    if (status !== 'active')
      assert.equal(dueOccurrences(s.templates, s.occurrences, '2026-10-30').length, 0);
  }
  assert.equal((await snapshot(alice, f.id)).templates[0].title, '更新租金');
});

test('weekly/monthly/yearly schedules persist, and skipped/posted periods cannot be consumed again', async () => {
  const f = await trio();
  for (const frequency of ['none', 'weekly', 'monthly', 'yearly']) {
    const data = expense(f.b, { owner: 100, [f.b]: 100 }, 200, {
        frequency,
        startDate: frequency === 'none' ? null : '2026-01-31',
      }),
      id = await command(bob, f.id, 'saveTemplate', [data]);
    if (frequency === 'none') continue;
    await command(bob, f.id, 'skipOccurrence', [id, '2026-01-31']);
    const next =
      frequency === 'weekly' ? '2026-02-07' : frequency === 'monthly' ? '2026-02-28' : '2027-01-31';
    const duplicate = await post(alice, f.id, 'addExpense', [
      { ...data, sourceTemplateId: id, sourceDate: '2026-01-31' },
    ]);
    assert.equal(duplicate.status, 400);
    if (frequency === 'yearly') {
      const future = `${Math.max(2027, new Date().getUTCFullYear() + 1)}-01-31`;
      assert.equal((await post(bob, f.id, 'skipOccurrence', [id, future])).status, 400);
      continue;
    }
    const saved = await command(bob, f.id, 'addExpense', [
      { ...data, date: next, sourceTemplateId: id, sourceDate: next },
    ]);
    await command(bob, f.id, 'reverseExpense', [saved]);
    assert.equal(
      (
        await post(alice, f.id, 'addExpense', [
          { ...data, date: next, sourceTemplateId: id, sourceDate: next },
        ])
      ).status,
      400,
    );
  }
  const s = await consistent(f);
  assert.equal(s.templates.length, 4);
  assert.equal(s.occurrences.length, 5);
  assert.ok(s.expenses.every((e) => e.status === 'reversed'));
});

test('skip versus post races produce exactly one occurrence and at most one expense', async () => {
  const f = await trio(),
    data = expense(f.b, { owner: 100, [f.b]: 100 }, 200, {
      frequency: 'weekly',
      startDate: '2026-01-01',
    }),
    id = await command(bob, f.id, 'saveTemplate', [data]);
  const results = await Promise.all([
    post(bob, f.id, 'skipOccurrence', [id, '2026-01-01']),
    post(alice, f.id, 'addExpense', [{ ...data, sourceTemplateId: id, sourceDate: '2026-01-01' }]),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  const s = await consistent(f);
  assert.equal(s.occurrences.length, 1);
  assert.equal(s.expenses.length, s.occurrences[0].status === 'posted' ? 1 : 0);
});

test('account switching revokes the previous cookie without mixing another account data', async () => {
  const id = await ledger(),
    a = await login(alice),
    b = await login(bob, a);
  assert.equal((await request(a, 'GET', `/api/ledgers/${id}`)).status, 401);
  assert.equal((await request(b, 'GET', `/api/ledgers/${id}`)).status, 403);
  assert.equal((await good(b, 'GET', '/api/auth/me')).user.uid, bob.uid);
  await good(b, 'POST', '/api/auth/logout', {});
  assert.equal((await good(b, 'GET', '/api/auth/me')).user, null);
});

test('update revisions expose only joined ledgers and advance atomically for every committed change', async () => {
  const f = await trio(),
    read = (user) => good(user, 'GET', '/api/ledger-updates');
  const version = async () => {
    const rows = await read(alice);
    return BigInt(rows.find((row) => row.id === f.id).revision);
  };
  assert.equal((await request(null, 'GET', '/api/ledger-updates')).status, 401);
  assert.equal(
    (await read(outsider)).some((row) => row.id === f.id),
    false,
  );
  const initial = await version(),
    key = randomUUID(),
    args = [expense('owner', { [f.b]: 100 }, 100)];
  const id = await command(alice, f.id, 'addExpense', args, key);
  assert.equal(await version(), initial + 1n);
  await command(alice, f.id, 'addExpense', args, key);
  assert.equal(await version(), initial + 1n);
  await post(bob, f.id, 'createInvite', [f.b]);
  assert.equal(await version(), initial + 1n);
  const payment = await command(alice, f.id, 'recordPayment', [
    { expenseId: id, fromMemberId: f.b, amountCents: 40 },
  ]);
  assert.equal(await version(), initial + 2n);
  await command(alice, f.id, 'reversePayment', [payment]);
  assert.equal(await version(), initial + 3n);
  await command(alice, f.id, 'reverseExpense', [id]);
  assert.equal(await version(), initial + 4n);
  const member = await command(alice, f.id, 'addMember', ['new']),
    token = await command(alice, f.id, 'createInvite', [member]);
  await good(outsider, 'POST', `/api/invites/${token}/commands`, { type: 'claim' });
  assert.equal(await version(), initial + 7n);
  assert.equal(
    (await read(outsider)).some((row) => row.id === f.id),
    false,
  );
  await good(alice, 'POST', `/api/invites/${token}/commands`, {
    type: 'approve',
    uid: outsider.uid,
  });
  const joined = (await read(outsider)).find((row) => row.id === f.id);
  assert.deepEqual(Object.keys(joined).sort(), ['id', 'revision']);
  assert.equal(BigInt(joined.revision), initial + 8n);
});

test('expense corrections preserve the original and update balances, actor, reason and version', async () => {
  const f = await trio(),
    original = expense(f.b, { owner: 4000, [f.b]: 4000, [f.c]: 4000 }, 12000, {
      note: 'original',
      receipts: [pdf()],
    });
  const id = await command(bob, f.id, 'addExpense', [original]);
  let row = (await snapshot(alice, f.id)).expenses[0];
  const file = row.receipts[0],
    key = randomUUID(),
    update = {
      ...original,
      amountCents: 15000,
      shares: { owner: 5000, [f.b]: 5000, [f.c]: 5000 },
      title: '住宿更正',
      note: 'corrected',
      receipts: [{ id: file.id }],
      expectedVersion: row.version,
      changeReason: '房价有调整',
      history: [{ actorUid: outsider.uid }],
      createdByUid: outsider.uid,
    };
  const response = await command(bob, f.id, 'updateExpense', [id, update], key);
  await command(bob, f.id, 'updateExpense', [id, update], key);
  assert.equal(response, id);
  row = (await consistent(f)).expenses[0];
  assert.equal(row.version, 2);
  assert.equal(row.history.length, 2);
  assert.equal(row.createdByUid, bob.uid);
  assert.equal(row.history[1].actorUid, bob.uid);
  assert.equal(row.history[1].actorName, '小林');
  assert.equal(row.history[1].reason, '房价有调整');
  assert.equal(row.history[0].after.amountCents, 12000);
  assert.equal(row.history[1].before.amountCents, 12000);
  assert.equal(row.history[1].after.amountCents, 15000);
  assert.equal(row.history[1].before.receipts[0].url, file.url);
  assert.equal(row.receipts[0].dataUrl, undefined);
  assert.equal(
    Number(
      (await pool.query('SELECT count(*) FROM bs_receipts WHERE expense_id=$1', [id])).rows[0]
        .count,
    ),
    1,
  );
});

test('paid expenses allow attachments and notes but reject financial changes until repayments reverse', async () => {
  const f = await trio(),
    original = expense(f.b, { owner: 5000, [f.b]: 5000 }, 10000);
  const id = await command(bob, f.id, 'addExpense', [original]),
    payment = await command(bob, f.id, 'recordPayment', [
      { expenseId: id, fromMemberId: 'owner', amountCents: 2000 },
    ]);
  let row = (await snapshot(bob, f.id)).expenses[0];
  await command(bob, f.id, 'updateExpense', [
    id,
    {
      ...original,
      receipts: [pdf()],
      note: '补充凭据',
      expectedVersion: row.version,
      changeReason: '补充付款截图',
    },
  ]);
  row = (await consistent(f)).expenses[0];
  assert.equal(row.repaid.owner, 2000);
  assert.equal(remainingFor(row, 'owner'), 3000);
  const bad = {
    ...original,
    amountCents: 12000,
    shares: { owner: 6000, [f.b]: 6000 },
    expectedVersion: row.version,
    changeReason: '金额更正',
    receipts: row.receipts.map((file) => ({ id: file.id })),
  };
  assert.equal((await post(bob, f.id, 'updateExpense', [id, bad])).status, 400);
  assert.equal((await snapshot(bob, f.id)).expenses[0].version, row.version);
  await command(bob, f.id, 'reversePayment', [payment]);
  row = (await snapshot(bob, f.id)).expenses[0];
  await command(bob, f.id, 'updateExpense', [id, { ...bad, expectedVersion: row.version }]);
  row = (await consistent(f)).expenses[0];
  assert.equal(row.amountCents, 12000);
  assert.deepEqual(
    row.history.map((event) => event.type),
    ['created', 'payment', 'updated', 'payment-reversed', 'updated'],
  );
});

test('simultaneous owner and payer corrections reject the stale version instead of overwriting', async () => {
  const f = await trio(),
    original = expense(f.b, { owner: 100, [f.b]: 100 }, 200),
    id = await command(bob, f.id, 'addExpense', [original]);
  const body = { ...original, expectedVersion: 1, changeReason: '补充说明' };
  const results = await Promise.all([
    post(alice, f.id, 'updateExpense', [id, { ...body, note: 'owner edit' }]),
    post(bob, f.id, 'updateExpense', [id, { ...body, note: 'payer edit' }]),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const row = (await consistent(f)).expenses[0];
  assert.equal(row.history.length, 2);
  assert.equal(row.version, 2);
  assert.equal(row.note, results[0].status === 200 ? 'owner edit' : 'payer edit');
});

test('other members, outsiders, forged receipt references and no-op updates leave history unchanged', async () => {
  const f = await trio(),
    original = expense(f.b, { owner: 100, [f.b]: 100 }, 200),
    id = await command(bob, f.id, 'addExpense', [original]);
  const other = await command(alice, f.id, 'addExpense', [
    expense('owner', { owner: 100 }, 100, { receipts: [pdf()] }),
  ]);
  const before = await snapshot(bob, f.id),
    receipt = before.expenses.find((row) => row.id === other).receipts[0],
    body = { ...original, expectedVersion: 1, changeReason: '更正', note: 'new' };
  for (const user of [chen, outsider])
    assert.equal((await post(user, f.id, 'updateExpense', [id, body])).status, 403);
  for (const change of [
    { receipts: [{ id: receipt.id }] },
    { receipts: [{ id: randomUUID() }] },
    { amountCents: 0 },
    { expectedVersion: 0 },
    { changeReason: '' },
    { note: '' },
  ])
    assert.equal(
      (await post(bob, f.id, 'updateExpense', [id, { ...body, ...change }])).status,
      400,
    );
  assert.deepEqual(await snapshot(bob, f.id), before);
});

test('removed receipts remain readable only to members through immutable history snapshots', async () => {
  const f = await trio(),
    original = expense('owner', { owner: 100, [f.b]: 100 }, 200, { receipts: [pdf()] }),
    id = await command(alice, f.id, 'addExpense', [original]);
  let row = (await snapshot(alice, f.id)).expenses[0];
  const first = row.receipts[0];
  await command(alice, f.id, 'updateExpense', [
    id,
    { ...original, receipts: [], expectedVersion: 1, changeReason: '替换附件' },
  ]);
  row = (await consistent(f)).expenses[0];
  assert.equal(row.receipts.length, 0);
  assert.equal(row.history[1].before.receipts[0].url, first.url);
  assert.equal(row.history[1].after.receipts.length, 0);
  assert.equal((await request(bob, 'GET', first.url)).status, 200);
  assert.equal((await request(outsider, 'GET', first.url)).status, 403);
  await command(alice, f.id, 'updateExpense', [
    id,
    {
      ...original,
      receipts: [{ id: first.id }],
      expectedVersion: 2,
      changeReason: '核对草稿后保留原收据',
    },
  ]);
  row = (await consistent(f)).expenses[0];
  assert.equal(row.receipts[0].id, first.id);
  assert.equal(row.history[1].after.receipts.length, 0);
  assert.equal(row.history[2].after.receipts[0].id, first.id);
  await command(alice, f.id, 'reverseExpense', [id]);
  row = (await snapshot(alice, f.id)).expenses[0];
  assert.equal(row.history.at(-1).type, 'reversed');
  assert.equal(row.history.at(-1).actorUid, alice.uid);
  assert.equal(
    (
      await post(alice, f.id, 'updateExpense', [
        id,
        { ...original, expectedVersion: row.version, changeReason: '改已撤销账单' },
      ])
    ).status,
    400,
  );
});

test('legacy expenses gain honest history without inventing a missing reversal actor', async () => {
  const f = await trio(),
    id = await command(alice, f.id, 'addExpense', [expense('owner', { owner: 100 }, 100)]);
  await command(alice, f.id, 'reverseExpense', [id]);
  await pool.query(
    "UPDATE bs_ledgers SET body=body #- ARRAY['expenses',$1::text,$2,'history'] #- ARRAY['expenses',$1::text,$2,'version'] WHERE id=$1::uuid",
    [f.id, id],
  );
  const row = (await snapshot(alice, f.id)).expenses[0];
  assert.deepEqual(
    row.history.map((event) => event.type),
    ['created', 'reversed'],
  );
  assert.equal(row.history.at(-1).actorUid, null);
  assert.equal(row.history.at(-1).actorName, null);
});

test('item corrections and payer reassignment preserve history and transfer editing permission', async () => {
  const f = await trio(),
    items = [
      { title: '住宿', amountCents: 30000, memberIds: ['owner', f.b, f.c] },
      { title: '早餐', amountCents: 2000, memberIds: [f.b, f.c] },
    ];
  const original = expense(f.b, itemizedShares(items).shares, 32000, { items }),
    id = await command(bob, f.id, 'addExpense', [original]);
  const correctedItems = [items[0], { ...items[1], amountCents: 1000, memberIds: [f.c] }],
    details = itemizedShares(correctedItems);
  const corrected = { ...original, ...details, expectedVersion: 1, changeReason: '早餐仅安安消费' };
  await command(bob, f.id, 'updateExpense', [id, corrected]);
  let row = (await consistent(f)).expenses[0];
  assert.deepEqual(row.shares, { owner: 10000, [f.b]: 10000, [f.c]: 11000 });
  assert.deepEqual(row.history[1].before.items, items);
  assert.deepEqual(row.history[1].after.items, correctedItems);
  const reassigned = {
    ...corrected,
    payerMemberId: f.c,
    expectedVersion: row.version,
    changeReason: '更正实际垫付人',
  };
  await command(alice, f.id, 'updateExpense', [id, reassigned]);
  row = (await consistent(f)).expenses[0];
  const supplement = {
    ...reassigned,
    note: '补充早餐明细',
    expectedVersion: row.version,
    changeReason: '补充说明',
  };
  assert.equal((await post(bob, f.id, 'updateExpense', [id, supplement])).status, 403);
  await command(chen, f.id, 'updateExpense', [id, supplement]);
  await command(chen, f.id, 'recordPayment', [
    { expenseId: id, fromMemberId: 'owner', amountCents: 1000 },
  ]);
  row = (await snapshot(chen, f.id)).expenses[0];
  assert.equal(
    (
      await post(chen, f.id, 'updateExpense', [
        id,
        {
          ...original,
          payerMemberId: f.c,
          expectedVersion: row.version,
          changeReason: '改变已收款明细',
        },
      ])
    ).status,
    400,
  );
  assert.equal(
    (
      await post(alice, f.id, 'updateExpense', [
        id,
        { ...supplement, payerMemberId: f.b, expectedVersion: row.version },
      ])
    ).status,
    400,
  );
  assert.equal((await consistent(f)).expenses[0].createdByUid, bob.uid);
});

test('archived ledgers remain readable but every financial and membership mutation is blocked', async () => {
  const f = await trio(),
    original = expense('owner', { owner: 5000, [f.b]: 5000 }, 10000),
    e = await command(alice, f.id, 'addExpense', [original]);
  const payment = await command(alice, f.id, 'recordPayment', [
    { expenseId: e, fromMemberId: f.b, amountCents: 1000 },
  ]);
  const template = await command(alice, f.id, 'saveTemplate', [
    { ...original, frequency: 'weekly', startDate: '2026-10-01' },
  ]);
  const member = await command(alice, f.id, 'addMember', ['待加入']),
    token = await command(alice, f.id, 'createInvite', [member]);
  await good(outsider, 'POST', `/api/invites/${token}/commands`, { type: 'claim' });
  const before = await snapshot(alice, f.id);
  assert.equal((await post(bob, f.id, 'setLedgerStatus', ['archived'])).status, 403);
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  const calls = [
    ['addMember', ['禁止']],
    ['addExpense', [original]],
    [
      'updateExpense',
      [e, { ...original, note: '不可改', expectedVersion: 2, changeReason: '试改' }],
    ],
    ['recordPayment', [{ expenseId: e, fromMemberId: f.b, amountCents: 100 }]],
    ['reversePayment', [payment]],
    ['reverseExpense', [e]],
    ['saveTemplate', [{ ...original, frequency: 'none' }]],
    ['setTemplateStatus', [template, 'paused']],
    ['skipOccurrence', [template, '2026-10-01']],
    ['createInvite', [member]],
  ];
  for (const [type, args] of calls) {
    const r = await post(alice, f.id, type, args);
    assert.equal(r.status, 400, type);
    assert.match(r.data.error.message, /已归档/, type);
  }
  for (const body of [{ type: 'claim' }, { type: 'approve', uid: outsider.uid }]) {
    const r = await request(
      body.type === 'claim' ? outsider : alice,
      'POST',
      `/api/invites/${token}/commands`,
      body,
    );
    assert.equal(r.status, 400);
    assert.match(r.data.error.message, /已归档/);
  }
  const after = await consistent(f);
  assert.deepEqual(after.expenses, before.expenses);
  assert.deepEqual(after.payments, before.payments);
  assert.equal(after.ledger.status, 'archived');
  assert.equal(after.ledger.statusHistory[0].actorUid, alice.uid);
  assert.equal((await post(bob, f.id, 'setLedgerStatus', ['active'])).status, 403);
  await command(alice, f.id, 'setLedgerStatus', ['active']);
  await command(bob, f.id, 'addExpense', [expense(f.b, { [f.b]: 100 }, 100)]);
  assert.equal((await consistent(f)).expenses.length, 2);
});

test('archiving serializes with another member adding an expense and restoration retains schedules', async () => {
  const f = await trio(),
    original = expense('owner', { owner: 100 }, 100),
    template = await command(alice, f.id, 'saveTemplate', [
      { ...original, frequency: 'monthly', startDate: '2026-10-01' },
    ]);
  const [archive, add] = await Promise.all([
    post(alice, f.id, 'setLedgerStatus', ['archived']),
    post(bob, f.id, 'addExpense', [expense(f.b, { [f.b]: 100 }, 100)]),
  ]);
  assert.equal(archive.status, 200);
  assert.ok([200, 400].includes(add.status));
  let s = await consistent(f);
  assert.equal(s.ledger.status, 'archived');
  assert.equal(s.expenses.length, add.status === 200 ? 1 : 0);
  assert.equal(
    (await post(bob, f.id, 'addExpense', [expense(f.b, { [f.b]: 100 }, 100)])).status,
    400,
  );
  await command(alice, f.id, 'setLedgerStatus', ['active']);
  s = await consistent(f);
  assert.equal(s.templates[0].id, template);
  assert.equal(s.templates[0].status, 'active');
  assert.equal(s.templates[0].startDate, '2026-10-01');
  assert.deepEqual(
    s.ledger.statusHistory.map((row) => row.status),
    ['archived', 'active'],
  );
});

test('members export complete private ZIPs with old receipts and outsiders cannot download them', async () => {
  const f = await trio(),
    original = expense('owner', { owner: 100, [f.b]: 100 }, 200, { receipts: [pdf()] }),
    id = await command(alice, f.id, 'addExpense', [original]);
  await command(alice, f.id, 'updateExpense', [
    id,
    {
      ...original,
      receipts: [],
      note: '移除当前附件',
      expectedVersion: 1,
      changeReason: '凭据已留档',
    },
  ]);
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  const response = await fetch(`${base}/api/ledgers/${f.id}/export`, {
    headers: { cookie: bob.cookie },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/zip/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const files = await unzip(Buffer.from(await response.arrayBuffer())),
    data = JSON.parse(files.get('ledger.json'));
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.ledger.status, 'archived');
  assert.equal(data.expenses[0].history.length, 2);
  assert.equal(data.expenses[0].receipts.length, 0);
  const file = data.expenses[0].history[0].after.receipts[0];
  assert.equal(
    files.get(file.path).toString(),
    Buffer.from(pdf().dataUrl.split(',')[1], 'base64').toString(),
  );
  assert.ok(files.has('shares.csv'));
  assert.ok(files.has('payments.csv'));
  assert.ok(files.has('ledger-status.csv'));
  assert.equal(data.invites, undefined);
  assert.equal(data.claims, undefined);
  assert.equal(
    (await fetch(`${base}/api/ledgers/${f.id}/export`, { headers: { cookie: outsider.cookie } }))
      .status,
    403,
  );
  assert.equal((await fetch(`${base}/api/ledgers/${f.id}/export`)).status, 401);
});

test('members add temporary participants without granting account or invitation access', async () => {
  const f = await trio(),
    before = await snapshot(alice, f.id),
    key = randomUUID();
  const temporary = await command(bob, f.id, 'addMember', ['同行伙伴'], key);
  assert.equal(await command(bob, f.id, 'addMember', ['同行伙伴'], key), temporary);
  const after = await consistent(f);
  assert.equal(after.members.length, before.members.length + 1);
  assert.equal(after.members.find((row) => row.id === temporary).uid, null);
  assert.deepEqual(after.ledger.memberUids, before.ledger.memberUids);
  assert.equal((await post(bob, f.id, 'createInvite', [temporary])).status, 403);
  assert.equal((await post(outsider, f.id, 'addMember', ['外人'])).status, 403);
  const id = await command(bob, f.id, 'addExpense', [
    expense(f.b, { [f.b]: 100, [temporary]: 100 }, 200),
  ]);
  assert.equal(
    (await snapshot(alice, f.id)).expenses.find((row) => row.id === id).shares[temporary],
    100,
  );
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  assert.equal((await post(bob, f.id, 'addMember', ['归档后'])).status, 400);
});

test('a resumed draft retry after a new login returns the original expense without duplicating history', async () => {
  const f = await trio(),
    key = randomUUID(),
    args = [expense(f.b, { [f.b]: 100 }, 100)];
  const id = await command(bob, f.id, 'addExpense', args, key),
    otherSession = await login(bob);
  assert.equal(await command(otherSession, f.id, 'addExpense', args, key), id);
  const s = await consistent(f);
  assert.equal(s.expenses.length, 1);
  assert.equal(s.expenses[0].history.length, 1);
});

test('single receipt freezes recipient/version/balance and stale submissions leave all accounts unchanged', async () => {
  const f = await trio(),
    original = expense('owner', { [f.b]: 10000 }, 10000),
    id = await command(alice, f.id, 'addExpense', [original]);
  const reviewed = {
    expenseId: id,
    fromMemberId: f.b,
    toMemberId: 'owner',
    expectedVersion: 1,
    expectedRemaining: 10000,
    amountCents: 5000,
    date: '2026-11-07',
    note: 'Received by original payer',
  };
  await command(alice, f.id, 'updateExpense', [
    id,
    { ...original, payerMemberId: f.c, expectedVersion: 1, changeReason: 'Correct payer' },
  ]);
  const before = await consistent(f);
  for (const payload of [
    reviewed,
    { ...reviewed, expectedVersion: 2 },
    { ...reviewed, toMemberId: f.c },
    { ...reviewed, toMemberId: f.c, expectedVersion: 2, expectedRemaining: 9000 },
    { expenseId: id, fromMemberId: f.b, amountCents: 100 },
  ]) {
    assert.equal((await post(alice, f.id, 'recordPayment', [payload])).status, 409);
    assert.deepEqual(financial(await consistent(f)), financial(before));
  }
  const corrected = { ...reviewed, toMemberId: f.c, expectedVersion: 2 },
    key = randomUUID();
  const payment = await command(chen, f.id, 'recordPayment', [corrected], key);
  assert.equal(await command(chen, f.id, 'recordPayment', [corrected], key), payment);
  const after = await consistent(f);
  assert.equal(after.payments[0].toMemberId, f.c);
  assert.equal(after.expenses[0].repaid[f.b], 5000);
  assert.equal((await post(alice, f.id, 'recordPayment', [corrected])).status, 409);
});

test('streamed full backup above former upload and expansion caps restores historical receipts and balances atomically', async () => {
  const f = await trio(),
    bytes = Buffer.alloc(2 * 1024 * 1024);
  bytes.write('%PDF-1.4\n');
  const receipt = {
    name: 'Full-size receipt.pdf',
    type: 'application/pdf',
    size: bytes.length,
    dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
  };
  for (let i = 0; i < 8; i++)
    await command(alice, f.id, 'addExpense', [
      expense('owner', { [f.b]: 10000 }, 10000, {
        title: 'Backup ' + i,
        receipts: [receipt, receipt, receipt],
      }),
    ]);
  let saved = await snapshot(alice, f.id),
    first = saved.expenses[0];
  await command(alice, f.id, 'updateExpense', [
    first.id,
    {
      ...first,
      receipts: first.receipts.slice(1),
      expectedVersion: 1,
      changeReason: 'Keep removed receipt in history',
    },
  ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: first.id, fromMemberId: f.b, amountCents: 1000, date: '2026-11-07' },
  ]);
  saved = await consistent(f);
  const exported = await fetch(base + `/api/ledgers/${f.id}/export`, {
    headers: { cookie: alice.cookie },
  });
  assert.equal(exported.status, 200);
  const zip = Buffer.from(await exported.arrayBuffer());
  assert.ok(zip.length > 40 * 1024 * 1024);
  const upload = await fetch(base + '/api/ledger-import/upload?format=zip', {
    method: 'POST',
    headers: {
      origin,
      cookie: bob.cookie,
      'x-bill-splitter': '1',
      'content-type': 'application/octet-stream',
    },
    body: Readable.from(
      (function* () {
        for (let i = 0; i < zip.length; i += 65536) yield zip.subarray(i, i + 65536);
      })(),
    ),
    duplex: 'half',
  });
  const preview = await upload.json();
  assert.equal(upload.status, 200, JSON.stringify(preview));
  assert.equal(preview.attachmentCount, 24);
  assert.equal(preview.totalCents, 80000);
  assert.equal(preview.outstandingCents, 79000);
  assert.equal(preview.from, '2026-10-30');
  assert.equal(preview.members.find((m) => m.id === f.b).payableCents, 79000);
  assert.equal(
    (
      await request(outsider, 'POST', '/api/ledger-import/commit', {
        token: preview.token,
        memberId: f.b,
      })
    ).status,
    410,
  );
  const key = randomUUID(),
    body = { token: preview.token, memberId: f.b, title: 'Recovered full backup' };
  const copied = await good(bob, 'POST', '/api/ledger-import/commit', body, key);
  assert.equal(await good(bob, 'POST', '/api/ledger-import/commit', body, key), copied);
  const restored = await snapshot(bob, copied);
  assert.equal(restored.expenses.length, 8);
  assert.equal(restored.payments.length, 1);
  assert.equal(JSON.stringify(restored).includes('importPath'), false);
  const balanceMap = (s) =>
    Object.fromEntries(memberBalances(s).map((m) => [m.name, m.balanceCents]));
  assert.deepEqual(balanceMap(restored), balanceMap(saved));
  const files = new Map();
  for (const e of restored.expenses)
    for (const version of [e, ...e.history.flatMap((h) => [h.before, h.after].filter(Boolean))])
      for (const file of version.receipts || []) files.set(file.id, file);
  assert.equal(files.size, 24);
  for (const file of files.values()) {
    const r = await fetch(base + file.url, { headers: { cookie: bob.cookie } });
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  }
  assert.equal((await request(alice, 'GET', `/api/ledgers/${copied}`)).status, 403);
  assert.deepEqual(financial(await consistent(f)), financial(saved));
  assert.equal((await request(bob, 'POST', '/api/ledger-import/commit', body)).status, 410);
  const rejected = await fetch(base + '/api/ledger-import/upload?format=zip', {
    method: 'POST',
    headers: {
      origin,
      cookie: bob.cookie,
      'x-bill-splitter': '1',
      'content-type': 'application/octet-stream',
    },
    body: Buffer.from('broken zip'),
  });
  assert.equal(rejected.status, 400);
  assert.equal(
    (await good(bob, 'GET', '/api/ledgers')).filter((l) => l.title === 'Recovered full backup')
      .length,
    1,
  );
});

test('batch members commit atomically, replay once, and detect concurrent name creation', async () => {
  const f = await trio(),
    entries = [
      { name: '小林', memberId: f.b },
      { name: '小宋', create: true, expectedMatches: [] },
    ];
  const before = await snapshot(alice, f.id);
  assert.equal(
    (await post(bob, f.id, 'addMembers', [[...entries, { name: 'Missing', memberId: 'foreign' }]]))
      .status,
    409,
  );
  assert.deepEqual(await snapshot(alice, f.id), before);
  assert.equal((await post(outsider, f.id, 'addMembers', [entries])).status, 403);
  const key = randomUUID(),
    added = await command(bob, f.id, 'addMembers', [entries], key);
  assert.deepEqual(await command(bob, f.id, 'addMembers', [entries], key), added);
  assert.equal(added[0].id, f.b);
  assert.equal(added[1].uid, null);
  const concurrent = [{ name: '小陶', create: true, expectedMatches: [] }];
  const results = await Promise.all([
    post(alice, f.id, 'addMembers', [concurrent]),
    post(chen, f.id, 'addMembers', [concurrent]),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const s = await consistent(f);
  assert.equal(s.members.filter((m) => m.name === '小宋').length, 1);
  assert.equal(s.members.filter((m) => m.name === '小陶').length, 1);
});

test('shared participant groups enforce versions, isolate ledgers, synchronize and survive backups', async () => {
  const f = await trio(),
    g = await command(bob, f.id, 'saveParticipantGroup', [
      { name: '晚餐四人', memberIds: ['owner', f.b, f.c] },
    ]);
  assert.deepEqual((await consistent(f)).participantGroups, [g]);
  assert.equal(
    (
      await post(chen, f.id, 'saveParticipantGroup', [
        { name: 'Changed', memberIds: [f.c], expectedVersion: 1 },
        g.id,
      ])
    ).status,
    403,
  );
  const another = await ledger();
  assert.equal(
    (await post(alice, another, 'saveParticipantGroup', [{ name: 'Foreign', memberIds: [f.b] }]))
      .status,
    400,
  );
  const changed = await command(alice, f.id, 'saveParticipantGroup', [
    { name: '同行伙伴', memberIds: [f.b, f.c], expectedVersion: 1 },
    g.id,
  ]);
  assert.equal(changed.version, 2);
  assert.equal((await post(bob, f.id, 'deleteParticipantGroup', [g.id, 1])).status, 409);
  const snapshotBefore = await consistent(f),
    { data } = ledgerExport(snapshotBefore);
  const copied = await good(bob, 'POST', '/api/ledger-import', {
    format: 'json',
    content: JSON.stringify(data),
    memberId: f.b,
  });
  const restored = await snapshot(bob, copied);
  assert.equal(restored.participantGroups[0].name, '同行伙伴');
  assert.equal(restored.participantGroups[0].memberIds.length, 2);
  assert.ok(
    restored.participantGroups[0].memberIds.every((id) =>
      restored.members.some((m) => m.id === id),
    ),
  );
  assert.equal((await request(chen, 'GET', `/api/ledgers/${copied}`)).status, 403);
  await command(bob, f.id, 'deleteParticipantGroup', [g.id, 2]);
  const after = await consistent(f);
  assert.deepEqual(after.participantGroups, []);
  assert.deepEqual(after.members, snapshotBefore.members);
  assert.deepEqual(after.expenses, snapshotBefore.expenses);
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  assert.equal(
    (await post(bob, f.id, 'saveParticipantGroup', [{ name: 'Archived', memberIds: [f.b] }]))
      .status,
    400,
  );
});

test('three accounts see one receipt after offline and repeated lost-response retries, including a tab reload', async () => {
  const f = await trio(),
    realFetch = globalThis.fetch,
    storage = new Map(),
    storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k) => storage.get(k),
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k),
    },
  });
  try {
    for (const amountCents of [5000, 10000])
      for (const fault of [
        'offline-before-send',
        'lost-response',
        'truncated-response',
        'server-error',
      ]) {
        const id = await command(alice, f.id, 'addExpense', [
            expense('owner', { [f.b]: 10000 }, 10000, { title: fault }),
          ]),
          writes = [];
        let failures = 2;
        globalThis.fetch = async (url, options) => {
          if (!String(url).startsWith('/api/')) return realFetch(url, options);
          const payment = options.method === 'POST',
            fail = payment && failures-- > 0;
          if (payment) writes.push({ key: options.headers['Idempotency-Key'], body: options.body });
          if (fail && fault === 'offline-before-send') throw new TypeError('offline');
          const response = await realFetch(base + url, {
            ...options,
            headers: { ...options.headers, origin, cookie: alice.cookie },
          });
          if (fail) {
            // Consume the successful HTTP response so the database commit is certain,
            // then simulate the browser failing to receive or parse that response.
            assert.equal(response.status, 200);
            await response.text();
            if (fault === 'server-error')
              return {
                ok: false,
                status: 503,
                json: async () => ({ error: { message: 'Unavailable' } }),
              };
            if (fault === 'truncated-response')
              return {
                ok: true,
                status: 200,
                json: async () => {
                  throw new SyntaxError('truncated');
                },
              };
            throw new TypeError('response lost after commit');
          }
          return response;
        };
        const store = createApiStore(alice),
          payload = {
            expenseId: id,
            fromMemberId: f.b,
            toMemberId: 'owner',
            expectedVersion: 1,
            expectedRemaining: 10000,
            amountCents,
            date: '2026-11-07',
            note: 'One actual transfer',
          };
        let submission = paymentSubmission(store, f.id, id, f.b);
        await assert.rejects(submission.submit(payload));
        assert.ok(submission.pending);
        assert.equal(storage.size, 1);
        const fresh = await import(
          `../public/scripts/payment-submission.mjs?reload=${randomUUID()}`
        );
        submission = fresh.paymentSubmission(store, f.id, id, f.b);
        assert.deepEqual(submission.pending.payload, payload);
        // A newer balance, changed inputs or payer must not mutate an unknown write.
        const changed = {
          ...payload,
          expectedVersion: 2,
          expectedRemaining: 5000,
          amountCents: 2500,
          toMemberId: f.c,
        };
        await assert.rejects(submission.submit(changed));
        await submission.submit(changed);
        assert.equal(storage.size, 0);
        assert.equal(new Set(writes.map((w) => w.key)).size, 1);
        assert.equal(new Set(writes.map((w) => w.body)).size, 1);
        globalThis.fetch = realFetch;
        const views = await consistent(f),
          payments = views.payments.filter((p) => p.expenseId === id);
        assert.equal(payments.length, 1);
        assert.equal(payments[0].amountCents, amountCents);
        assert.equal(payments[0].toMemberId, 'owner');
        assert.equal(
          remainingFor(
            views.expenses.find((e) => e.id === id),
            f.b,
          ),
          10000 - amountCents,
        );
      }
  } finally {
    globalThis.fetch = realFetch;
    if (storageDescriptor) Object.defineProperty(globalThis, 'sessionStorage', storageDescriptor);
    else delete globalThis.sessionStorage;
  }
});

test('group rename retains inactive members across accounts without permitting new inactive or foreign members', async () => {
  const f = await trio(),
    g = await command(bob, f.id, 'saveParticipantGroup', [
      { name: 'Dinner', memberIds: [f.b, f.c] },
    ]);
  await command(alice, f.id, 'setMemberStatus', [f.b, 'inactive']);
  await command(alice, f.id, 'setMemberStatus', [f.c, 'inactive']);
  const renamed = await command(bob, f.id, 'saveParticipantGroup', [
    { name: 'Friday dinner', memberIds: [f.b, f.c], expectedVersion: 1 },
    g.id,
  ]);
  assert.deepEqual(renamed.memberIds, [f.b, f.c]);
  assert.deepEqual((await consistent(f)).participantGroups, [renamed]);
  assert.equal(
    (
      await post(alice, f.id, 'saveParticipantGroup', [
        { name: 'Stale', memberIds: ['owner'], expectedVersion: 1 },
        g.id,
      ])
    ).status,
    409,
  );
  assert.equal(
    (await post(alice, f.id, 'saveParticipantGroup', [{ name: 'New inactive', memberIds: [f.b] }]))
      .status,
    400,
  );
  const other = await command(alice, f.id, 'saveParticipantGroup', [
    { name: 'Other', memberIds: ['owner'] },
  ]);
  assert.equal(
    (
      await post(alice, f.id, 'saveParticipantGroup', [
        { name: 'Other', memberIds: ['owner', f.b], expectedVersion: 1 },
        other.id,
      ])
    ).status,
    400,
  );
  assert.equal(
    (
      await post(alice, f.id, 'saveParticipantGroup', [
        { name: 'Foreign', memberIds: ['foreign'], expectedVersion: 2 },
        g.id,
      ])
    ).status,
    400,
  );
  await command(alice, f.id, 'setMemberStatus', [f.b, 'active']);
  await command(alice, f.id, 'setMemberStatus', [f.c, 'active']);
  const final = await consistent(f);
  assert.deepEqual(final.participantGroups.find((row) => row.id === g.id).memberIds, [f.b, f.c]);
});

test('deleted group update returns a recoverable conflict while real permission failures remain forbidden', async () => {
  const f = await trio(),
    g = await command(bob, f.id, 'saveParticipantGroup', [
      { name: 'Dinner', memberIds: ['owner', f.b] },
    ]);
  assert.equal(
    (
      await post(chen, f.id, 'saveParticipantGroup', [
        { name: 'Not mine', memberIds: ['owner'], expectedVersion: 1 },
        g.id,
      ])
    ).status,
    403,
  );
  await command(alice, f.id, 'deleteParticipantGroup', [g.id, 1]);
  const result = await post(bob, f.id, 'saveParticipantGroup', [
    { name: 'My draft', memberIds: ['owner', f.b], expectedVersion: 1 },
    g.id,
  ]);
  assert.equal(result.status, 409);
  assert.match(result.data.error.message, /删除/);
  assert.deepEqual((await consistent(f)).participantGroups, []);
});

test('project consumption spans ledgers with account identity, own preferences, currency and repayment isolation', async () => {
  const f = await trio();
  await command(alice, f.id, 'updateProject', [
    {
      title: '青岛三人旅行',
      projectType: 'trip',
      startDate: '2026-10-29',
      endDate: '2026-11-02',
      activityStatus: 'ended',
      expectedVersion: 1,
    },
  ]);
  assert.equal(
    (await post(bob, f.id, 'updateProject', [{ title: 'Changed', expectedVersion: 2 }])).status,
    403,
  );
  assert.equal(
    (await post(alice, f.id, 'updateProject', [{ title: 'Stale', expectedVersion: 1 }])).status,
    409,
  );
  const hotel = await command(alice, f.id, 'addExpense', [
    expense('owner', { owner: 30000, [f.b]: 30000, [f.c]: 30000 }, 90000, { category: 'lodging' }),
  ]);
  await command(bob, f.id, 'addExpense', [
    expense(f.b, { owner: 10000, [f.b]: 10000, [f.c]: 10000 }, 30000, { category: 'food' }),
  ]);
  await command(chen, f.id, 'addExpense', [
    expense(f.c, { owner: 5000, [f.b]: 5000, [f.c]: 5000 }, 15000, { category: 'entertainment' }),
  ]);
  const total = async (u) => {
    const data = await good(u, 'GET', '/api/personal-consumption');
    return data.rows.filter((r) => r.ledgerId === f.id).reduce((n, r) => n + r.amountCents, 0);
  };
  for (const u of [alice, bob, chen]) assert.equal(await total(u), 45000);
  const outsiders = await good(outsider, 'GET', '/api/personal-consumption');
  assert.ok(!outsiders.projects.some((p) => p.id === f.id));
  assert.ok(!outsiders.rows.some((r) => r.ledgerId === f.id));
  await command(alice, f.id, 'recordPayment', [
    { expenseId: hotel, fromMemberId: f.b, amountCents: 30000, date: '2026-11-09' },
  ]);
  assert.equal(await total(bob), 45000);
  const latest = (await snapshot(alice, f.id)).expenses.find((e) => e.id === hotel);
  await command(alice, f.id, 'updateExpense', [
    hotel,
    { ...latest, category: 'other', expectedVersion: latest.version, changeReason: '重新分类' },
  ]);
  assert.equal(
    (await good(chen, 'GET', '/api/personal-consumption')).rows.find(
      (r) => r.ledgerId === f.id && r.expenseId === hotel,
    ).category,
    'other',
  );
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  assert.equal(await total(alice), 45000);
  await command(bob, f.id, 'setAnalyticsInclusion', [false]);
  assert.equal(
    (await good(bob, 'GET', '/api/personal-consumption')).projects.find((p) => p.id === f.id)
      .included,
    false,
  );
  assert.equal(
    (await good(alice, 'GET', '/api/personal-consumption')).projects.find((p) => p.id === f.id)
      .included,
    true,
  );
  const secondSession = await login(bob);
  assert.equal(
    (await good(secondSession, 'GET', '/api/personal-consumption')).projects.find(
      (p) => p.id === f.id,
    ).included,
    false,
  );
  assert.equal((await post(outsider, f.id, 'setAnalyticsInclusion', [true])).status, 403);
  const saved = await snapshot(alice, f.id),
    bundle = ledgerExport(saved),
    copyId = await good(alice, 'POST', '/api/ledger-import', {
      format: 'json',
      content: JSON.stringify(bundle.data),
      memberId: 'owner',
    });
  const report = await good(alice, 'GET', '/api/personal-consumption');
  assert.equal(report.projects.find((p) => p.id === copyId).included, false);
  assert.equal((await snapshot(alice, copyId)).ledger.projectType, 'trip');
  assert.equal((await snapshot(alice, copyId)).ledger.activityStatus, 'ended');
  const usd = await ledger(alice, 'USD');
  await command(alice, usd, 'addExpense', [
    expense('owner', { owner: 1000 }, 1000, { category: 'shopping' }),
  ]);
  assert.equal(
    (await good(alice, 'GET', '/api/personal-consumption')).rows.find((r) => r.ledgerId === usd)
      .currency,
    'USD',
  );
  assert.equal((await good(null, 'GET', '/api/auth/me')).user, null);
  assert.equal((await request(null, 'GET', '/api/personal-consumption')).status, 401);
});

test('concurrent repeated group deletion returns a deleted conflict to the second authorized account', async () => {
  const f = await trio(),
    g = await command(bob, f.id, 'saveParticipantGroup', [
      { name: '同行', memberIds: ['owner', f.b, f.c] },
    ]);
  await command(alice, f.id, 'deleteParticipantGroup', [g.id, g.version]);
  const deleted = await post(bob, f.id, 'deleteParticipantGroup', [g.id, g.version]);
  assert.equal(deleted.status, 409);
  assert.match(deleted.data.error.message, /已删除/);
  await consistent(f);
});

async function refundPayload(f, bill, amountCents, benefits) {
  const e = (await snapshot(alice, f.id)).expenses.find((e) => e.id === bill);
  return {
    expenseId: bill,
    toMemberId: e.payerMemberId,
    expectedVersion: e.version,
    amountCents,
    date: '2026-11-10',
    note: '酒店退款',
    benefits: benefits || allocateRefund(amountCents, refundCapacity(e).capacities),
  };
}
async function returnPayment(f, bill, recipient, amountCents, user) {
  const e = (await snapshot(user, f.id)).expenses.find((e) => e.id === bill);
  return command(user, f.id, 'recordPayment', [
    {
      expenseId: bill,
      fromMemberId: e.payerMemberId,
      toMemberId: recipient,
      expectedVersion: e.version,
      expectedRemaining: remainingBetween(e, e.payerMemberId, recipient),
      amountCents,
      date: '2026-11-10',
    },
  ]);
}

for (const direction of ['repayment', 'return'])
  for (const fault of ['offline', 'lost-response'])
    test(`batch UI ${direction} ${fault}: reopen retries one original operation across three accounts`, async () => {
      const f = await trio(),
        bill = await command(alice, f.id, 'addExpense', [
          expense('owner', { owner: 30000, [f.b]: 30000, [f.c]: 30000 }, 90000),
        ]);
      if (direction === 'return') {
        for (const member of [f.b, f.c])
          await command(alice, f.id, 'recordPayment', [
            { expenseId: bill, fromMemberId: member, amountCents: 30000 },
          ]);
        await command(alice, f.id, 'recordRefund', [await refundPayload(f, bill, 30000)]);
      }
      const from = direction === 'return' ? 'owner' : f.b,
        to = direction === 'return' ? f.b : 'owner',
        actor = direction === 'return' ? bob : alice;
      const originalFetch = globalThis.fetch,
        calls = [];
      let fail = true,
        ui;
      globalThis.fetch = async (path, options = {}) => {
        const isBatch =
          options.method === 'POST' &&
          JSON.parse(options.body || '{}').type === 'recordPaymentBatch';
        if (isBatch) {
          calls.push({ body: options.body, key: options.headers['Idempotency-Key'] });
          if (fail && fault === 'offline') {
            fail = false;
            throw Error('offline before send');
          }
        }
        const response = await originalFetch(new URL(path, base), {
          ...options,
          headers: { ...options.headers, cookie: actor.cookie, origin },
        });
        if (isBatch && fail && response.ok) {
          fail = false;
          await response.text();
          throw Error('committed response lost');
        }
        return response;
      };
      try {
        const store = createApiStore(actor);
        ui = batchPaymentUI(store, await store.loadLedger(f.id));
        ui.open(from, to);
        ui.input('amount', '40.00');
        await ui.submit();
        assert.equal(ui.$('[name="amount"]').readOnly, true);
        assert.equal(ui.saved.length, 0);
        // Another account changes this expense between the failed response and retry.
        const latest = await store.loadLedger(f.id);
        globalThis.fetch = originalFetch;
        if (direction === 'return') await returnPayment(f, bill, f.c, 1000, chen);
        else
          await command(alice, f.id, 'recordPayment', [
            { expenseId: bill, fromMemberId: f.c, amountCents: 1000 },
          ]);
        const changed = await consistent(f),
          restoreFetch = async (path, options = {}) => {
            if (options.method === 'POST')
              calls.push({ body: options.body, key: options.headers['Idempotency-Key'] });
            return originalFetch(new URL(path, base), {
              ...options,
              headers: { ...options.headers, cookie: actor.cookie, origin },
            });
          };
        globalThis.fetch = restoreFetch;
        ui.dom.window.close();
        ui = batchPaymentUI(createApiStore(actor), changed);
        ui.open(from, to);
        assert.equal(ui.$('[name="amount"]').value, '40.00');
        await ui.submit();
        assert.deepEqual(calls[0], calls[1]);
        if (fault === 'offline') {
          // No original commit: intervening changes must cause a conflict, not silent replanning.
          assert.equal(ui.errors.at(-1).status, 409);
          assert.equal(ui.saved.length, 0);
          ui.input('amount', '40.00');
          await ui.submit();
          assert.notEqual(calls[1].key, calls[2].key);
        }
        assert.equal(ui.saved.length, 1);
      } finally {
        globalThis.fetch = originalFetch;
        ui?.dom.window.close();
      }
      const s = await consistent(f),
        payments = s.payments.filter(
          (p) => p.fromMemberId === from && p.toMemberId === to && p.type === 'payment',
        );
      assert.equal(payments.length, 1);
      assert.equal(payments[0].amountCents, 4000);
      assert.equal(
        remainingBetween(s.expenses[0], from, to),
        direction === 'return' ? 6000 : 26000,
      );
    });

test('three accounts: offline batch remains reachable after merchant refund reversal erases the direction', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 30000, [f.b]: 30000, [f.c]: 30000 }, 90000),
    ]);
  for (const member of [f.b, f.c])
    await command(alice, f.id, 'recordPayment', [
      { expenseId: bill, fromMemberId: member, amountCents: 30000 },
    ]);
  const refund = await command(alice, f.id, 'recordRefund', [await refundPayload(f, bill, 30000)]),
    originalFetch = globalThis.fetch,
    calls = [];
  let fail = true,
    ui;
  const clientFetch = async (path, options = {}) => {
    if (options.method === 'POST') {
      calls.push({ body: options.body, key: options.headers['Idempotency-Key'] });
      if (fail) {
        fail = false;
        throw TypeError('offline before send');
      }
    }
    return originalFetch(new URL(path, base), {
      ...options,
      headers: { ...options.headers, cookie: bob.cookie, origin },
    });
  };
  try {
    globalThis.fetch = clientFetch;
    const store = createApiStore(bob);
    ui = batchPaymentUI(store, await store.loadLedger(f.id));
    ui.open('owner', f.b);
    ui.input('amount', '40');
    await ui.submit();
    globalThis.fetch = originalFetch;
    let s = await consistent(f);
    await command(alice, f.id, 'reverseRefund', [
      bill,
      {
        refundId: refund,
        expectedVersion: s.expenses[0].version,
        reason: 'Incorrect merchant refund',
      },
    ]);
    s = await consistent(f);
    assert.equal(remainingBetween(s.expenses[0], 'owner', f.b), 0);
    assert.equal(s.payments.filter((p) => p.fromMemberId === 'owner').length, 0);
    ui.dom.window.close();
    globalThis.fetch = clientFetch;
    ui = batchPaymentUI(createApiStore(bob), s);
    assert.match(ui.settlements(), /核实上次收款/);
    ui.open('owner', f.b);
    assert.equal(ui.$('[name="amount"]').value, '40.00');
    await ui.submit();
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(ui.errors.at(-1).status, 409);
    assert.doesNotMatch(ui.settlements(), /核实上次收款/);
  } finally {
    globalThis.fetch = originalFetch;
    ui?.dom.window.close();
  }
  const s = await consistent(f);
  assert.equal(s.payments.length, 2);
  assert.equal(s.expenses[0].returned?.[f.b] || 0, 0);
  assert.deepEqual(expenseDebts(s.expenses[0]), []);
});

let reloadBudgetUser;
for (const amount of [100000, null, 0])
  test(`explicit budget reload uses current session version ${amount} for review and subsequent save`, async () => {
    const user = (reloadBudgetUser ??= await register('Budget reload test')),
      session = await login(user),
      path = '/api/personal-budget',
      seed = {
        month: amount === null ? '2026-09' : amount === 0 ? '2026-10' : '2026-08',
        currency: 'CNY',
        amountCents: 150000,
        expectedVersion: 0,
      };
    await good(user, 'POST', path, seed);
    const otherBefore = (await good(bob, 'GET', '/api/personal-consumption')).budgets;
    const dom = new JSDOM('<main></main>', { url: 'http://localhost' }),
      root = dom.window.document.querySelector('main'),
      config = { budgetMonth: seed.month },
      writes = [];
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    let release, ready;
    const reloadStarted = new Promise((resolve) => (ready = resolve));
    const reload = async () => {
      const old = (await good(user, 'GET', '/api/personal-consumption')).budgets;
      ready();
      return new Promise((resolve) => (release = () => resolve(old)));
    };
    const save = async (payload, key) => {
      writes.push(payload.expectedVersion);
      const result = await request(user, 'POST', path, payload, key);
      if (result.status !== 200)
        throw Object.assign(Error(result.data.error.message), { status: result.status });
      return (await good(user, 'GET', '/api/personal-consumption')).budgets;
    };
    const mount = (data) =>
      mountConsumption(root, {
        data,
        config,
        personal: true,
        today: '2026-11-10',
        onSaveBudget: save,
        onReloadBudgets: reload,
        onOpen: () => {},
      });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('budget UI did not settle');
    };
    try {
      mount(await good(user, 'GET', '/api/personal-consumption'));
      root.querySelector('[data-budget-edit]').click();
      const input = root.querySelector('[name="budgetAmount"]');
      input.value = '1800';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      await good(session, 'POST', path, { ...seed, amountCents: 200000, expectedVersion: 1 });
      root
        .querySelector('#budget-form')
        .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => config.budgetConflict && !config.budgetBusy);
      root.querySelector('[data-budget-reload]').click();
      await reloadStarted;
      await good(session, 'POST', path, { ...seed, amountCents: amount, expectedVersion: 2 });
      root.innerHTML = '';
      mount(await good(user, 'GET', '/api/personal-consumption'));
      const period = root.querySelector('[data-report-filter="period"]');
      period.value = 'custom';
      period.onchange();
      const date = root.querySelector('[data-report-filter="from"]');
      date.focus();
      date.value = '2026-10-01';
      date.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      release();
      await waitFor(() => !config.budgetBusy);
      assert.equal(config.budgetDraft.expectedVersion, 3);
      assert.equal(config.budgetDraft.hadBudget, amount !== null);
      assert.equal(root.querySelector('[name="budgetAmount"]').value, '1800');
      assert.match(
        root.querySelector('#budget-notice').textContent,
        amount === null ? /未设置/ : amount === 0 ? /0.00/ : /1000.00/,
      );
      assert.equal(root.querySelector('#budget-error').hidden, true);
      assert.equal(root.querySelector('[data-report-filter="from"]'), date);
      assert.equal(dom.window.document.activeElement, date);
      assert.equal(date.value, '2026-10-01');
      root
        .querySelector('#budget-form')
        .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await waitFor(() => !config.budgetBusy);
      assert.deepEqual(writes, [1, 3]);
      assert.equal(root.querySelector('#budget-form'), null);
      const result = (await good(session, 'GET', '/api/personal-consumption')).budgets.find(
        (b) => b.month === seed.month,
      );
      assert.equal(result.version, 4);
      assert.equal(result.amountCents, 180000);
      assert.deepEqual((await good(bob, 'GET', '/api/personal-consumption')).budgets, otherBefore);
    } finally {
      dom.window.close();
    }
  });

for (const amount of [100000, null, 0])
  test(`budget old real API response cannot replace newer session version ${amount} or erase date input`, async () => {
    const user = await register('Budget response test'),
      session = await login(user),
      id = await ledger(user);
    await command(user, id, 'addExpense', [
      expense('owner', { owner: 1000 }, 1000, { date: '2026-11-09' }),
    ]);
    const otherBefore = await good(bob, 'GET', '/api/personal-consumption'),
      dom = new JSDOM('<main></main>', { url: 'http://localhost' });
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    const config = {},
      root = dom.window.document.querySelector('main');
    let release,
      signal,
      writes = 0;
    const committed = new Promise((resolve) => (signal = resolve));
    const save = async (payload, key) => {
      writes++;
      await good(user, 'POST', '/api/personal-budget', payload, key);
      const old = await good(user, 'GET', '/api/personal-consumption');
      signal();
      return new Promise((resolve) => (release = () => resolve(old.budgets)));
    };
    const mount = (data) =>
      mountConsumption(root, {
        data,
        config,
        personal: true,
        today: '2026-11-10',
        onSaveBudget: save,
        onOpen: () => {},
        onReloadBudgets: async () => (await good(user, 'GET', '/api/personal-consumption')).budgets,
      });
    try {
      mount(await good(user, 'GET', '/api/personal-consumption'));
      root.querySelector('[data-budget-edit]').click();
      const input = root.querySelector('[name="budgetAmount"]');
      input.value = '2000';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      root
        .querySelector('#budget-form')
        .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await committed;
      await good(session, 'POST', '/api/personal-budget', {
        month: '2026-11',
        currency: 'CNY',
        amountCents: amount,
        expectedVersion: 1,
      });
      root.innerHTML = '';
      mount(await good(user, 'GET', '/api/personal-consumption'));
      const period = root.querySelector('[data-report-filter="period"]');
      period.value = 'custom';
      period.onchange();
      const date = root.querySelector('[data-report-filter="from"]');
      date.focus();
      date.value = '2026-10-01';
      date.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      const displayed = root.querySelector('.budget-values')?.textContent || 'unset';
      release();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(root.querySelector('.budget-values')?.textContent || 'unset', displayed);
      assert.equal(root.querySelector('#budget-form'), null);
      assert.equal(root.querySelector('[data-report-filter="from"]'), date);
      assert.equal(date.value, '2026-10-01');
      assert.equal(dom.window.document.activeElement, date);
      assert.equal(date.dataset.editing, 'true');
      assert.equal(writes, 1);
      const report = await good(session, 'GET', '/api/personal-consumption');
      assert.equal(report.budgets[0].version, 2);
      assert.equal(report.budgets[0].amountCents, amount);
      assert.deepEqual(
        (await good(bob, 'GET', '/api/personal-consumption')).budgets,
        otherBefore.budgets,
      );
    } finally {
      dom.window.close();
    }
  });

test('three-account refund/return reversals restore JSON and streaming ZIP with overpaid history intact', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 30000, [f.b]: 30000, [f.c]: 30000 }, 90000),
    ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.b, amountCents: 30000 },
  ]);
  const refund = await command(alice, f.id, 'recordRefund', [
    await refundPayload(f, bill, 10000, { [f.b]: 10000 }),
  ]);
  const returned = await returnPayment(f, bill, f.b, 10000, bob);
  let s = await consistent(f);
  await command(alice, f.id, 'reverseRefund', [
    bill,
    {
      refundId: refund,
      expectedVersion: s.expenses[0].version,
      reason: 'Incorrect merchant refund',
    },
  ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.b, amountCents: 10000 },
  ]);
  await command(bob, f.id, 'reversePayment', [returned]);
  for (const settled of [false, true]) {
    s = await consistent(f);
    if (settled) {
      await command(alice, f.id, 'updateExpense', [
        bill,
        {
          ...s.expenses[0],
          note: 'Confirmed overpayment',
          expectedVersion: s.expenses[0].version,
          changeReason: 'Add note',
        },
      ]);
      await returnPayment(f, bill, f.b, 10000, bob);
      s = await consistent(f);
    }
    assert.equal(remainingBetween(s.expenses[0], 'owner', f.b), settled ? 0 : 10000);
    const json = { format: 'json', content: ledgerExport(s).tables['ledger.json'] };
    await good(bob, 'POST', '/api/ledger-import/preview', json);
    const jsonId = await good(bob, 'POST', '/api/ledger-import', { ...json, memberId: f.b });
    const response = await fetch(base + `/api/ledgers/${f.id}/export`, {
      headers: { cookie: alice.cookie },
    });
    assert.equal(response.status, 200);
    const upload = await fetch(base + '/api/ledger-import/upload?format=zip', {
      method: 'POST',
      headers: {
        origin,
        cookie: chen.cookie,
        'x-bill-splitter': '1',
        'content-type': 'application/octet-stream',
      },
      body: Readable.fromWeb(response.body),
      duplex: 'half',
    });
    assert.equal(upload.status, 200);
    const preview = await upload.json();
    const zipId = await good(chen, 'POST', '/api/ledger-import/commit', {
      token: preview.token,
      memberId: f.c,
    });
    const balances = (view) =>
      Object.fromEntries(
        memberBalances(view).map((m) => [
          view.members.find((member) => member.id === m.memberId).name,
          m.balanceCents,
        ]),
      );
    for (const [user, id] of [
      [bob, jsonId],
      [chen, zipId],
    ]) {
      const copy = await snapshot(user, id);
      assert.deepEqual(balances(copy), balances(s));
      assert.equal(copy.payments.length, s.payments.length);
      assert.equal(copy.expenses[0].history.length, s.expenses[0].history.length);
    }
  }
});

test('refund UI locks all original fields during real commit and verifies the displayed 20 exactly once', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 3000, [f.b]: 3000, [f.c]: 3000 }, 9000),
    ]),
    s = await snapshot(alice, f.id);
  const dom = new JSDOM('<main></main>', { url: 'http://localhost' }),
    originalDocument = globalThis.document,
    originalFetch = globalThis.fetch,
    calls = [];
  let release, ready, finished;
  const committed = new Promise((resolve) => (ready = resolve)),
    errors = [];
  globalThis.document = dom.window.document;
  globalThis.fetch = async (path, options = {}) => {
    const response = await originalFetch(new URL(path, base), {
      ...options,
      headers: { ...options.headers, cookie: alice.cookie, origin },
    });
    if (options.method === 'POST') {
      calls.push({ body: options.body, key: options.headers['Idempotency-Key'] });
      if (calls.length === 1 && response.ok) {
        await response.text();
        ready();
        await new Promise((resolve) => (release = resolve));
        throw Error('response lost');
      }
    }
    return response;
  };
  try {
    openRefundEditor({
      store: createApiStore(alice),
      snapshot: s,
      expenseId: bill,
      today: '2026-11-10',
      openDialog: (_, html) => (document.querySelector('main').innerHTML = html),
      submitForm: (event, cb) => {
        event.preventDefault();
        finished = cb().catch((e) => errors.push(e));
        return finished;
      },
      onSaved: () => {},
    });
    const form = document.querySelector('form'),
      input = (name, value) => {
        form.elements[name].value = value;
        form.elements[name].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      },
      submit = () =>
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    input('amount', '20');
    input('note', 'Original note');
    submit();
    await committed;
    assert.equal(form.elements.amount.readOnly, true);
    assert.equal(form.elements.date.readOnly, true);
    assert.equal(form.elements.namedItem('item').disabled, true);
    input('amount', '30');
    input('note', 'Changed');
    release();
    await finished;
    assert.equal(form.elements.amount.value, '20.00');
    assert.equal(form.elements.note.value, 'Original note');
    submit();
    await finished;
    assert.deepEqual(calls[0], calls[1]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    dom.window.close();
  }
  const saved = await consistent(f);
  assert.equal(saved.expenses[0].refunds.length, 1);
  assert.equal(saved.expenses[0].refunds[0].amountCents, 2000);
});
test('three accounts reconcile a settled refund, recipient-only returns and private cross-month consumption', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 30000, [f.b]: 30000, [f.c]: 30000 }, 90000, {
        date: '2026-10-01',
        category: 'lodging',
      }),
    ]);
  for (const member of [f.b, f.c])
    await command(alice, f.id, 'recordPayment', [
      { expenseId: bill, fromMemberId: member, amountCents: 30000 },
    ]);
  const payload = await refundPayload(f, bill, 30000),
    before = await good(bob, 'GET', '/api/ledger-updates');
  assert.equal((await post(bob, f.id, 'recordRefund', [payload])).status, 403);
  assert.equal((await post(outsider, f.id, 'recordRefund', [payload])).status, 403);
  const key = randomUUID(),
    rid = await command(alice, f.id, 'recordRefund', [payload], key);
  assert.equal(await command(alice, f.id, 'recordRefund', [payload], key), rid);
  let s = await consistent(f);
  assert.equal(s.payments.length, 2);
  assert.equal(s.expenses[0].refunds.length, 1);
  assert.equal(netExpenseAmount(s.expenses[0]), 60000);
  assert.notDeepEqual(await good(bob, 'GET', '/api/ledger-updates'), before);
  const bobAgain = await login(bob);
  assert.deepEqual(financial(await snapshot(bobAgain, f.id)), financial(s));
  for (const user of [alice, bob, chen]) {
    const report = await good(user, 'GET', '/api/personal-consumption'),
      rows = report.rows.filter((r) => r.ledgerId === f.id);
    assert.equal(
      rows.reduce((n, r) => n + r.amountCents, 0),
      20000,
    );
    assert.equal(rows[0].date, '2026-10-01');
    assert.equal(rows[0].category, 'lodging');
    assert.equal(rows[0].shares, undefined);
  }
  const e = s.expenses[0];
  assert.equal(
    (
      await post(chen, f.id, 'recordPayment', [
        {
          expenseId: bill,
          fromMemberId: 'owner',
          toMemberId: f.b,
          expectedVersion: e.version,
          expectedRemaining: 10000,
          amountCents: 10000,
          date: '2026-11-10',
        },
      ])
    ).status,
    403,
  );
  await returnPayment(f, bill, f.b, 10000, bobAgain);
  await returnPayment(f, bill, f.c, 10000, chen);
  s = await consistent(f);
  assert.deepEqual(expenseDebts(s.expenses[0]), []);
  assert.deepEqual(
    memberBalances(s).map((r) => r.balanceCents),
    [0, 0, 0],
  );
});

test('partial payment and repeated refunds preserve balances through ZIP restore and refund reversal', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 30000, [f.b]: 30000, [f.c]: 30000 }, 90000, { receipts: [pdf()] }),
    ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.b, amountCents: 15000 },
  ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.c, amountCents: 30000 },
  ]);
  await command(alice, f.id, 'recordRefund', [await refundPayload(f, bill, 30000)]);
  let s = await consistent(f);
  assert.equal(remainingBetween(s.expenses[0], f.b, 'owner'), 5000);
  await returnPayment(f, bill, f.c, 10000, chen);
  const second = await command(alice, f.id, 'recordRefund', [
    await refundPayload(f, bill, 5000, { [f.b]: 5000 }),
  ]);
  s = await consistent(f);
  assert.equal(remainingBetween(s.expenses[0], f.b, 'owner'), 0);
  const response = await fetch(base + `/api/ledgers/${f.id}/export`, {
      headers: { cookie: alice.cookie },
    }),
    bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  const body = { format: 'zip', content: bytes.toString('base64') },
    preview = await good(bob, 'POST', '/api/ledger-import/preview', body);
  assert.equal(preview.totalCents, 55000);
  assert.equal(preview.attachmentCount, 1);
  const imported = await good(bob, 'POST', '/api/ledger-import', { ...body, memberId: f.b }),
    copy = await snapshot(bob, imported);
  assert.deepEqual(
    memberBalances(copy).map((r) => r.balanceCents),
    memberBalances(s).map((r) => r.balanceCents),
  );
  assert.equal(copy.expenses[0].refunds.length, 2);
  await command(alice, f.id, 'reverseRefund', [
    bill,
    { refundId: second, expectedVersion: s.expenses[0].version, reason: '第二笔金额记错' },
  ]);
  s = await consistent(f);
  assert.equal(remainingBetween(s.expenses[0], f.b, 'owner'), 5000);
  assert.equal(s.expenses[0].history.at(-1).type, 'refund-reversed');
  const over = await refundPayload(f, bill, 60001, { owner: 20000, [f.b]: 20000, [f.c]: 20001 });
  assert.equal((await post(alice, f.id, 'recordRefund', [over])).status, 400);
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  assert.equal(
    (await post(alice, f.id, 'recordRefund', [await refundPayload(f, bill, 1)])).status,
    400,
  );
});

test('concurrent and response-lost refund submissions create exactly one merchant refund', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 3000, [f.b]: 3000, [f.c]: 3000 }, 9000),
    ]);
  const payload = await refundPayload(f, bill, 3000),
    results = await Promise.all([
      post(alice, f.id, 'recordRefund', [payload]),
      post(alice, f.id, 'recordRefund', [payload]),
    ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await consistent(f)).expenses[0].refunds.length, 1);
  const next = await refundPayload(f, bill, 1500),
    originalFetch = globalThis.fetch;
  let dropped = false,
    writes = 0;
  globalThis.fetch = async (path, options = {}) => {
    const response = await originalFetch(new URL(path, base), {
      ...options,
      headers: { ...options.headers, cookie: alice.cookie, origin },
    });
    if (options.method === 'POST') {
      writes++;
      if (response.ok && !dropped) {
        dropped = true;
        await response.text();
        throw Error('lost success');
      }
    }
    return response;
  };
  try {
    const store = createApiStore(alice),
      submission = paymentSubmission(store, f.id, bill, 'refund', 'recordRefund');
    await assert.rejects(submission.submit(next));
    assert.ok(submission.pending);
    const changed = await store.loadLedger(f.id);
    assert.equal(changed.expenses[0].refunds.length, 2);
    const reopened = paymentSubmission(store, f.id, bill, 'refund', 'recordRefund');
    await reopened.submit({ ...next, expectedVersion: changed.expenses[0].version });
    assert.equal(reopened.pending, null);
    assert.equal(writes, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const s = await consistent(f);
  assert.equal(s.expenses[0].refunds.length, 2);
  assert.equal(netExpenseAmount(s.expenses[0]), 4500);
});

test('monthly budgets are private per account and currency, synchronize across sessions and stay out of ledger exports', async () => {
  const f = await trio(),
    path = '/api/personal-budget',
    payload = { month: '2026-11', currency: 'CNY', amountCents: 200000, expectedVersion: 0 };
  const bobBefore = await good(bob, 'GET', '/api/ledger-updates');
  const saved = await good(alice, 'POST', path, { ...payload, userId: bob.uid });
  assert.equal(saved.version, 1);
  await good(alice, 'POST', path, { ...payload, currency: 'USD', amountCents: 50000 });
  const session = await login(alice);
  const own = await good(session, 'GET', '/api/personal-consumption');
  assert.equal(own.budgets.length, 2);
  assert.equal(own.budgets.find((b) => b.currency === 'CNY').amountCents, 200000);
  for (const user of [bob, chen, outsider])
    assert.deepEqual((await good(user, 'GET', '/api/personal-consumption')).budgets, []);
  assert.deepEqual(await good(bob, 'GET', '/api/ledger-updates'), bobBefore);
  assert.ok(
    (await good(alice, 'GET', '/api/ledger-updates')).some((row) => row.id === 'personal-budgets'),
  );
  const exported = ledgerExport(await snapshot(alice, f.id)).data;
  assert.equal(exported.budgets, undefined);
  assert.equal(exported.personalBudgets, undefined);
  for (const bad of [
    { month: '2026-13' },
    { currency: 'cny' },
    { amountCents: -1 },
    { amountCents: 0.1 },
    { expectedVersion: -1 },
  ])
    assert.equal((await request(alice, 'POST', path, { ...payload, ...bad })).status, 400);
  assert.equal((await request(null, 'POST', path, payload)).status, 401);
});

test('budget concurrent edits, lost-response retries, removal and recreation preserve versions', async () => {
  const path = '/api/personal-budget',
    payload = { month: '2026-12', currency: 'CNY', amountCents: 200000, expectedVersion: 0 };
  const results = await Promise.all([
    request(alice, 'POST', path, payload),
    request(alice, 'POST', path, { ...payload, amountCents: 210000 }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const key = randomUUID(),
    next = { ...payload, expectedVersion: 1, amountCents: 190000 };
  await good(alice, 'POST', path, next, key);
  const retried = await good(await login(alice), 'POST', path, next, key);
  assert.equal(retried.version, 2);
  const removed = await good(alice, 'POST', path, {
    ...next,
    expectedVersion: 2,
    amountCents: null,
  });
  assert.equal(removed.version, 3);
  assert.equal((await request(alice, 'POST', path, payload)).status, 409);
  const recreated = await good(alice, 'POST', path, {
    ...next,
    expectedVersion: 3,
    amountCents: 0,
  });
  assert.equal(recreated.version, 4);
  assert.equal(recreated.amountCents, 0);
});

test('budget consumption follows personal net shares and original month, independently of repayments', async () => {
  const { budgetSummary } = await import('../public/scripts/personal-budget.mjs');
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 130000, [f.b]: 50000, [f.c]: 50000 }, 230000, {
        date: '2026-09-01',
      }),
    ]);
  await good(alice, 'POST', '/api/personal-budget', {
    month: '2026-09',
    currency: 'CNY',
    amountCents: 200000,
    expectedVersion: 0,
  });
  const summary = async () =>
    budgetSummary(await good(alice, 'GET', '/api/personal-consumption'), '2026-09', 'CNY');
  assert.equal((await summary()).remainingCents, 70000);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.b, amountCents: 50000 },
  ]);
  assert.equal((await summary()).remainingCents, 70000);
  const refund = await command(alice, f.id, 'recordRefund', [
    await refundPayload(f, bill, 30000, { owner: 30000 }),
  ]);
  assert.equal((await summary()).remainingCents, 100000);
  const s = await snapshot(alice, f.id);
  await command(alice, f.id, 'reverseRefund', [
    bill,
    { refundId: refund, expectedVersion: s.expenses[0].version, reason: '记录有误' },
  ]);
  assert.equal((await summary()).remainingCents, 70000);
  await command(alice, f.id, 'setAnalyticsInclusion', [false]);
  assert.equal((await summary()).spentCents, 0);
  await command(alice, f.id, 'setAnalyticsInclusion', [true]);
  await command(alice, f.id, 'setLedgerStatus', ['archived']);
  assert.equal((await summary()).remainingCents, 70000);
});

test('personal daily ledger records self-only spending and supports explicit shared participants', async () => {
  const id = await good(alice, 'POST', '/api/ledgers', {
    title: 'My daily expenses',
    currency: 'CNY',
    projectType: 'personal',
  });
  const first = await command(alice, id, 'addExpense', [
    expense('owner', { owner: 1250 }, 1250, {
      title: 'Breakfast',
      date: '2026-11-11',
      category: 'food',
    }),
  ]);
  let s = await snapshot(alice, id);
  assert.equal(s.members.length, 1);
  assert.equal(s.ledger.projectType, 'personal');
  assert.deepEqual(expenseDebts(s.expenses.find((e) => e.id === first)), []);
  assert.equal((await request(bob, 'GET', `/api/ledgers/${id}`)).status, 403);
  const b = await invite(id, alice, bob);
  const second = await command(alice, id, 'addExpense', [
    expense('owner', { owner: 6000, [b]: 4000 }, 10000, {
      title: 'Lunch',
      date: '2026-11-11',
      category: 'food',
    }),
  ]);
  const views = await Promise.all([snapshot(alice, id), snapshot(bob, id)]);
  assert.deepEqual(financial(views[0]), financial(views[1]));
  s = views[0];
  assert.equal(s.expenses.length, 2);
  assert.equal(expenseDebts(s.expenses.find((e) => e.id === second))[0].amountCents, 4000);
  const reportA = await good(alice, 'GET', '/api/personal-consumption'),
    reportB = await good(bob, 'GET', '/api/personal-consumption');
  assert.equal(
    reportA.rows.filter((r) => r.ledgerId === id).reduce((n, r) => n + r.amountCents, 0),
    7250,
  );
  assert.equal(
    reportB.rows.filter((r) => r.ledgerId === id).reduce((n, r) => n + r.amountCents, 0),
    4000,
  );
});

test('acceptance sample 1: three payers reconcile 990 without silently netting five transfers', async () => {
  const f = await trio();
  const dinner = await command(alice, f.id, 'addExpense', [
    expense('owner', { owner: 10000, [f.b]: 10000, [f.c]: 10000 }, 30000, { title: '晚餐' }),
  ]);
  const taxi = await command(bob, f.id, 'addExpense', [
    expense(f.b, { owner: 4500, [f.b]: 4500 }, 9000, { title: '打车' }),
  ]);
  const hotel = await command(chen, f.id, 'addExpense', [
    expense(f.c, { owner: 20000, [f.b]: 15000, [f.c]: 25000 }, 60000, { title: '住宿' }),
  ]);
  let s = await consistent(f);
  assert.equal(
    s.expenses.reduce((sum, e) => sum + e.amountCents, 0),
    99000,
  );
  assert.deepEqual(Object.fromEntries(memberBalances(s).map((m) => [m.memberId, m.balanceCents])), {
    owner: -4500,
    [f.b]: -20500,
    [f.c]: 25000,
  });
  assert.equal(s.expenses.flatMap(expenseDebts).length, 5);
  const assertConsumption = async () => {
    for (const [user, expected] of [
      [alice, 34500],
      [bob, 29500],
      [chen, 35000],
    ]) {
      const report = await good(user, 'GET', '/api/personal-consumption');
      assert.equal(
        report.rows.filter((r) => r.ledgerId === f.id).reduce((sum, r) => sum + r.amountCents, 0),
        expected,
      );
    }
  };
  await assertConsumption();
  for (const [user, bill, from, amount] of [
    [alice, dinner, f.b, 10000],
    [alice, dinner, f.c, 10000],
    [bob, taxi, 'owner', 4500],
    [chen, hotel, 'owner', 20000],
    [chen, hotel, f.b, 15000],
  ]) {
    await command(user, f.id, 'recordPayment', [
      { expenseId: bill, fromMemberId: from, amountCents: amount },
    ]);
  }
  s = await consistent(f);
  assert.equal(s.payments.length, 5);
  assert.equal(s.expenses.flatMap(expenseDebts).length, 0);
  assert.ok(memberBalances(s).every((m) => m.balanceCents === 0));
  await assertConsumption();
});

test('acceptance sample 2: two refunds after settlement preserve 600 original and 360 net', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 20000, [f.b]: 20000, [f.c]: 20000 }, 60000),
    ]);
  for (const from of [f.b, f.c])
    await command(alice, f.id, 'recordPayment', [
      { expenseId: bill, fromMemberId: from, amountCents: 20000 },
    ]);
  for (const [amount, share, net] of [
    [15000, 5000, 45000],
    [9000, 3000, 36000],
  ]) {
    await command(alice, f.id, 'recordRefund', [
      await refundPayload(f, bill, amount, { owner: share, [f.b]: share, [f.c]: share }),
    ]);
    let s = await consistent(f),
      e = s.expenses[0];
    assert.equal(e.amountCents, 60000);
    assert.equal(netExpenseAmount(e), net);
    assert.equal(remainingBetween(e, 'owner', f.b), share);
    assert.equal(remainingBetween(e, 'owner', f.c), share);
    await returnPayment(f, bill, f.b, share, bob);
    await returnPayment(f, bill, f.c, share, chen);
    s = await consistent(f);
    assert.deepEqual(expenseDebts(s.expenses[0]), []);
  }
  const s = await consistent(f);
  assert.equal(s.payments.length, 6);
  assert.equal(s.expenses[0].refunds.length, 2);
  for (const user of [alice, bob, chen]) {
    const report = await good(user, 'GET', '/api/personal-consumption');
    assert.equal(
      report.rows.filter((r) => r.ledgerId === f.id).reduce((sum, r) => sum + r.amountCents, 0),
      12000,
    );
  }
});

test('acceptance sample 3: partial 80 repayment then 300 and 150 refunds reverses only B direction', async () => {
  const f = await trio(),
    bill = await command(alice, f.id, 'addExpense', [
      expense('owner', { owner: 20000, [f.b]: 20000, [f.c]: 20000 }, 60000),
    ]);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.b, amountCents: 8000 },
  ]);
  await command(alice, f.id, 'recordRefund', [
    await refundPayload(f, bill, 30000, { owner: 10000, [f.b]: 10000, [f.c]: 10000 }),
  ]);
  let e = (await consistent(f)).expenses[0];
  assert.equal(remainingBetween(e, f.b, 'owner'), 2000);
  assert.equal(remainingBetween(e, f.c, 'owner'), 10000);
  await command(alice, f.id, 'recordRefund', [
    await refundPayload(f, bill, 15000, { owner: 5000, [f.b]: 5000, [f.c]: 5000 }),
  ]);
  e = (await consistent(f)).expenses[0];
  assert.equal(remainingBetween(e, 'owner', f.b), 3000);
  assert.equal(remainingBetween(e, f.c, 'owner'), 5000);
  await returnPayment(f, bill, f.b, 3000, bob);
  await command(alice, f.id, 'recordPayment', [
    { expenseId: bill, fromMemberId: f.c, amountCents: 5000 },
  ]);
  const s = await consistent(f);
  assert.deepEqual(expenseDebts(s.expenses[0]), []);
  assert.equal(netExpenseAmount(s.expenses[0]), 15000);
  assert.equal(s.payments.length, 3);
  for (const user of [alice, bob, chen]) {
    const report = await good(user, 'GET', '/api/personal-consumption');
    assert.equal(
      report.rows.filter((r) => r.ledgerId === f.id).reduce((sum, r) => sum + r.amountCents, 0),
      5000,
    );
  }
});

test('foreign expenses preserve the original quote across older clients, history and a restored backup', async () => {
  const id = await ledger();
  const fx = {
    currency: 'USD',
    originalAmountCents: 100,
    rate: '7.125',
    rateDate: '2026-11-06',
    source: 'ECB',
  };
  // The Saturday purchase uses Friday's quote. 100 original cents × 7.125 rounds to 713 ledger cents.
  const purchase = expense('owner', { owner: 713 }, 713, {
    title: 'Weekend fare',
    date: '2026-11-07',
    fx,
  });
  const rejected = await post(alice, id, 'addExpense', [
    { ...purchase, amountCents: 712, shares: { owner: 712 } },
  ]);
  assert.equal(rejected.status, 400);
  assert.equal(
    (await post(alice, id, 'addExpense', [{ ...purchase, fx: { ...fx, rateDate: '2026-11-08' } }]))
      .status,
    400,
  );
  assert.equal((await snapshot(alice, id)).expenses.length, 0);
  const expenseId = await command(alice, id, 'addExpense', [purchase]);
  const read = async () => (await snapshot(alice, id)).expenses.find((row) => row.id === expenseId);
  const created = await read();
  assert.equal(created.amountCents, 713);
  assert.deepEqual(created.fx, fx);
  assert.deepEqual(created.history[0].after.fx, fx);

  // A client that predates FX submits the saved ledger amount and omits fx entirely.
  const olderEdit = expense('owner', { owner: 713 }, 713, {
    title: purchase.title,
    date: purchase.date,
    note: 'Receipt checked',
    expectedVersion: created.version,
    changeReason: 'Add note',
  });
  await command(alice, id, 'updateExpense', [expenseId, olderEdit]);
  const corrected = await read();
  assert.equal(corrected.note, olderEdit.note);
  assert.deepEqual(corrected.fx, fx);
  assert.equal(corrected.history.length, 2);
  for (const event of corrected.history)
    for (const version of [event.before, event.after].filter(Boolean)) {
      assert.deepEqual(version.fx, fx);
      assert.equal(version.amountCents, 713);
      assert.equal(version.date, purchase.date);
    }
  const edit = { ...olderEdit, expectedVersion: corrected.version };
  // Each alternative still converts to 713, isolating changes to immutable provenance.
  for (const replacement of [
    null,
    { ...fx, rate: '7.126' },
    { ...fx, originalAmountCents: 125, rate: '5.704' },
    { ...fx, currency: 'GBP' },
    { ...fx, rateDate: '2026-11-05' },
    { ...fx, rateDate: purchase.date, source: 'manual' },
  ]) {
    assert.equal(
      (await post(alice, id, 'updateExpense', [expenseId, { ...edit, fx: replacement }])).status,
      400,
    );
  }
  assert.equal(
    (await post(alice, id, 'updateExpense', [expenseId, { ...edit, date: '2026-11-08' }])).status,
    400,
  );
  const unchanged = await read();
  assert.deepEqual(unchanged, corrected);

  const response = await fetch(base + `/api/ledgers/${id}/export`, {
    headers: { cookie: alice.cookie },
  });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer()),
    files = await unzip(bytes);
  const exported = JSON.parse(files.get('ledger.json')),
    exportedBill = exported.expenses[0];
  assert.deepEqual(exportedBill.fx, fx);
  assert.deepEqual(
    exportedBill.history.map((event) => event.after.fx),
    [fx, fx],
  );
  const csv = files.get('expenses.csv').toString();
  assert.match(csv, /original_currency/);
  assert.match(csv, /7\.125/);
  assert.match(csv, /ECB/);
  const imported = await good(alice, 'POST', '/api/ledger-import', {
    format: 'zip',
    content: bytes.toString('base64'),
    memberId: 'owner',
  });
  const copy = (await snapshot(alice, imported)).expenses[0];
  assert.deepEqual(copy.fx, fx);
  assert.equal(copy.amountCents, 713);
  assert.equal(copy.note, olderEdit.note);
  assert.deepEqual(copy.history[0].after.fx, fx);
  assert.deepEqual(copy.history[1].before.fx, fx);
  assert.deepEqual(copy.history[1].after.fx, fx);

  const tampered = structuredClone(exported);
  tampered.expenses[0].history[0].after.fx.rate = '7.126';
  assert.equal(
    (
      await request(alice, 'POST', '/api/ledger-import/preview', {
        format: 'json',
        content: JSON.stringify(tampered),
      })
    ).status,
    400,
  );
});

test('joint payers: one bill paid by two members balances exactly and reverses as a whole', async () => {
  const { id, b, c } = await trio();
  const jointId = await command(alice, id, 'addJointExpense', [
    {
      title: '火锅',
      date: '2026-11-30',
      amountCents: 36800,
      payers: { owner: 20000, [b]: 16800 },
      shares: { owner: 12267, [b]: 12267, [c]: 12266 },
      category: 'food',
    },
  ]);
  const view = await snapshot(alice, id);
  const parts = view.expenses.filter((e) => e.joint?.id === jointId);
  assert.equal(parts.length, 2);
  assert.deepEqual(
    parts.map((e) => [e.payerMemberId, e.amountCents]).sort(),
    [
      ['owner', 20000],
      [b, 16800],
    ].sort(),
  );
  for (const part of parts)
    assert.equal(
      Object.values(part.shares).reduce((n, v) => n + v, 0),
      part.amountCents,
    );
  for (const [member, share] of [
    ['owner', 12267],
    [b, 12267],
    [c, 12266],
  ])
    assert.equal(
      parts.reduce((n, e) => n + (e.shares[member] || 0), 0),
      share,
    );
  const balances = Object.fromEntries(
    memberBalances(view).map((m) => [m.memberId, m.balanceCents]),
  );
  assert.equal(balances.owner, 20000 - 12267);
  assert.equal(balances[b], 16800 - 12267);
  assert.equal(balances[c], -12266);

  // Parts cannot be edited or reversed one at a time.
  const part = parts[0];
  assert.equal(
    (
      await request(alice, 'POST', `/api/ledgers/${id}/commands`, {
        type: 'reverseExpense',
        args: [part.id],
      })
    ).status,
    400,
  );
  // An outsider to the payment (chen) cannot record a joint bill for others.
  assert.equal(
    (
      await request(chen, 'POST', `/api/ledgers/${id}/commands`, {
        type: 'addJointExpense',
        args: [
          {
            title: 'x',
            date: '2026-11-30',
            amountCents: 200,
            payers: { owner: 100, [b]: 100 },
            shares: { owner: 100, [c]: 100 },
          },
        ],
      })
    ).status,
    403,
  );
  for (const bad of [
    { payers: { owner: 36800 } },
    { payers: { owner: 20000, [b]: 10000 } },
    { shares: { owner: 100 } },
  ])
    assert.equal(
      (
        await request(alice, 'POST', `/api/ledgers/${id}/commands`, {
          type: 'addJointExpense',
          args: [
            {
              title: '火锅',
              date: '2026-11-30',
              amountCents: 36800,
              payers: { owner: 20000, [b]: 16800 },
              shares: { owner: 12267, [b]: 12267, [c]: 12266 },
              ...bad,
            },
          ],
        })
      ).status,
      400,
    );

  const response = await fetch(base + `/api/ledgers/${id}/export`, {
    headers: { cookie: alice.cookie },
  });
  const imported = await good(alice, 'POST', '/api/ledger-import', {
    format: 'zip',
    content: Buffer.from(await response.arrayBuffer()).toString('base64'),
    memberId: 'owner',
  });
  const copied = (await snapshot(alice, imported)).expenses.filter((e) => e.joint);
  assert.equal(copied.length, 2);
  assert.equal(new Set(copied.map((e) => e.joint.id)).size, 1);
  assert.notEqual(copied[0].joint.id, jointId);
  assert.equal(copied[0].joint.totalCents, 36800);
  assert.equal(Object.keys(copied[0].joint.payers).length, 2);

  assert.equal(await command(bob, id, 'reverseJointExpense', [jointId]), 2);
  const after = await snapshot(alice, id);
  assert.ok(
    after.expenses.filter((e) => e.joint?.id === jointId).every((e) => e.status === 'reversed'),
  );
});

test('expense comments and reactions: members discuss a bill, authors delete, export carries them', async () => {
  const { id, b, c } = await trio();
  await command(alice, id, 'addExpense', [
    {
      title: '民宿',
      date: '2026-11-30',
      amountCents: 90000,
      payerMemberId: 'owner',
      shares: { owner: 30000, [b]: 30000, [c]: 30000 },
    },
  ]);
  const expenseId = (await snapshot(alice, id)).expenses[0].id;
  const first = await command(bob, id, 'addComment', [expenseId, '  含清洁费吗？ ']);
  await command(alice, id, 'addComment', [expenseId, '含的，发票在附件里']);
  assert.equal(await command(chen, id, 'toggleReaction', [expenseId, '👍']), true);
  assert.equal(await command(bob, id, 'toggleReaction', [expenseId, '👍']), true);
  assert.equal(await command(bob, id, 'toggleReaction', [expenseId, '👍']), false);
  await command(alice, id, 'toggleReaction', [expenseId, '✅']);
  let view = await snapshot(chen, id);
  assert.deepEqual(
    view.comments.map((x) => [x.memberId, x.text]),
    [
      [b, '含清洁费吗？'],
      ['owner', '含的，发票在附件里'],
    ],
  );
  assert.deepEqual(view.reactions[expenseId], { '👍': [c], '✅': ['owner'] });

  const status = async (user, type, args) =>
    (await request(user, 'POST', `/api/ledgers/${id}/commands`, { type, args })).status;
  assert.equal(await status(bob, 'addComment', [expenseId, '   ']), 400);
  assert.equal(await status(bob, 'addComment', [expenseId, 'x'.repeat(501)]), 400);
  assert.equal(await status(bob, 'addComment', ['missing', 'hi']), 400);
  assert.equal(await status(bob, 'toggleReaction', [expenseId, '💩']), 400);
  // Only the author or the admin deletes a comment.
  assert.equal(await status(chen, 'deleteComment', [first]), 403);
  await command(alice, id, 'deleteComment', [first]);
  assert.equal(await status(bob, 'deleteComment', [first]), 400);
  view = await snapshot(bob, id);
  assert.equal(view.comments[0].text, '');
  assert.ok(view.comments[0].deletedAt);

  const response = await fetch(base + `/api/ledgers/${id}/export`, {
    headers: { cookie: alice.cookie },
  });
  const imported = await good(alice, 'POST', '/api/ledger-import', {
    format: 'zip',
    content: Buffer.from(await response.arrayBuffer()).toString('base64'),
    memberId: 'owner',
  });
  const copy = await snapshot(alice, imported),
    me = copy.members.find((m) => m.uid).id;
  assert.deepEqual(
    copy.comments.map((x) => [x.memberId, x.text, x.expenseId]),
    [[me, '含的，发票在附件里', copy.expenses[0].id]],
  );
  const reactions = copy.reactions[copy.expenses[0].id];
  assert.deepEqual(Object.keys(reactions).sort(), ['✅', '👍'].sort());
  assert.deepEqual(reactions['✅'], [me]);

  // Archived ledgers are read-only for discussion too.
  await command(alice, id, 'setLedgerStatus', ['archived']);
  assert.equal(await status(bob, 'addComment', [expenseId, '还有问题']), 400);
});

test('a Splitwise CSV becomes a new ledger through the normal import checks', async () => {
  const splitwiseCsv = [
    'Date,Description,Category,Cost,Currency,Alice,Bob,Chen',
    '2026-03-01,"Dinner, downtown",Dining out,90.00,USD,60.00,-30.00,-30.00',
    '2026-03-02,Hotel,Hotel,200.00,USD,-100.00,150.00,-50.00',
    '2026-03-03,Taxi,Taxi,30.00,USD,20.00,10.00,-30.00',
    '2026-03-04,Bob paid Alice,Payment,25.00,USD,-25.00,25.00,0.00',
    '2026-03-07,Total balance,,,USD,-45.00,105.00,-110.00',
  ].join('\n');
  const backup = csvBackup(readCsvLedger(splitwiseCsv), { title: 'Trip CSV' });
  const preview = await good(alice, 'POST', '/api/ledger-import/preview', {
    format: 'json',
    content: JSON.stringify(backup),
  });
  assert.equal(preview.expenseCount, 4);
  assert.equal(preview.totalCents, 32000);
  assert.deepEqual(
    preview.members.map((m) => m.name),
    ['Alice', 'Bob', 'Chen'],
  );
  const imported = await good(alice, 'POST', '/api/ledger-import', {
    format: 'json',
    content: JSON.stringify(backup),
    memberId: preview.members[0].id,
  });
  const view = await snapshot(alice, imported);
  assert.equal(view.ledger.currency, 'USD');
  assert.equal(view.payments.length, 1);
  assert.equal(view.payments[0].amountCents, 2500);
  const names = Object.fromEntries(view.members.map((m) => [m.id, m.name]));
  const balances = Object.fromEntries(
    memberBalances(view).map((m) => [names[m.memberId], m.balanceCents]),
  );
  assert.deepEqual(balances, { Alice: -4500, Bob: 15500, Chen: -11000 });
});

test('family ledgers: unsplit spending, income, budgets, reports and a backup round trip', async () => {
  const id = await good(alice, 'POST', '/api/ledgers', {
    title: '我家',
    currency: 'CNY',
    projectType: 'family',
  });
  const b = await invite(id, alice, bob);
  const status = async (user, type, args) =>
    (await request(user, 'POST', `/api/ledgers/${id}/commands`, { type, args })).status;
  await command(alice, id, 'addExpense', [
    {
      title: '超市',
      date: '2026-12-02',
      amountCents: 150000,
      payerMemberId: 'owner',
      shares: { owner: 150000 },
      category: 'food',
    },
  ]);
  // Spending is never split between family members.
  assert.equal(
    await status(alice, 'addExpense', [
      {
        title: '火锅',
        date: '2026-12-02',
        amountCents: 200,
        payerMemberId: 'owner',
        shares: { owner: 100, [b]: 100 },
      },
    ]),
    400,
  );
  assert.equal(
    await status(alice, 'addJointExpense', [
      {
        title: 'x',
        date: '2026-12-02',
        amountCents: 200,
        payers: { owner: 100, [b]: 100 },
        shares: { owner: 200 },
      },
    ]),
    400,
  );
  const temp = await command(alice, id, 'addMember', ['Temp']);
  const tempIncome = await command(alice, id, 'addIncome', [
    {
      title: 'Gift',
      amountCents: 5000,
      date: '2026-12-01',
      memberId: temp,
      category: 'gift',
    },
  ]);
  assert.equal(await status(alice, 'removeMember', [temp]), 400);
  assert.equal(
    await status(alice, 'updateProject', [
      { title: '家', projectType: 'general', expectedVersion: 1 },
    ]),
    400,
  );
  await command(alice, id, 'removeIncome', [tempIncome]);
  await command(alice, id, 'removeMember', [temp]);
  const salary = await command(alice, id, 'addIncome', [
    {
      title: '工资',
      amountCents: 1500000,
      date: '2026-12-01',
      memberId: 'owner',
      category: 'salary',
    },
  ]);
  await command(bob, id, 'addIncome', [
    { title: '奖金', amountCents: 300000, date: '2026-12-05', memberId: b, category: 'bonus' },
  ]);
  // Members record only their own income; the admin can record anyone's.
  assert.equal(
    await status(bob, 'addIncome', [
      { title: '代记', amountCents: 1, date: '2026-12-05', memberId: 'owner' },
    ]),
    403,
  );
  assert.equal(await status(bob, 'removeIncome', [salary]), 403);
  await command(bob, id, 'setFamilyBudgets', [{ food: 100000, transport: 20000 }]);
  let view = await snapshot(alice, id);
  assert.deepEqual(view.ledger.familyBudgets, { food: 100000, transport: 20000 });
  assert.equal(view.incomes.length, 2);
  assert.ok(memberBalances(view).every((m) => m.balanceCents === 0));
  const { familyMonth } = await import('../public/scripts/family-ledger.mjs');
  const month = familyMonth(view, '2026-12');
  assert.equal(month.incomeCents, 1800000);
  assert.equal(month.spendCents, 150000);
  assert.equal(month.categories.find((c) => c.id === 'food').budgetCents, 100000);

  // Split ledgers cannot record income or be relabelled as family once they have splits.
  const { id: other, b: ob } = await trio();
  assert.equal(
    (
      await request(alice, 'POST', `/api/ledgers/${other}/commands`, {
        type: 'addIncome',
        args: [{ title: 'x', amountCents: 1, date: '2026-12-01', memberId: 'owner' }],
      })
    ).status,
    400,
  );
  await command(alice, other, 'addExpense', [
    {
      title: '午饭',
      date: '2026-12-01',
      amountCents: 200,
      payerMemberId: 'owner',
      shares: { owner: 100, [ob]: 100 },
    },
  ]);
  assert.equal(
    (
      await request(alice, 'POST', `/api/ledgers/${other}/commands`, {
        type: 'updateProject',
        args: [{ title: '三人周末', projectType: 'family', expectedVersion: 1 }],
      })
    ).status,
    400,
  );

  const response = await fetch(base + `/api/ledgers/${id}/export`, {
    headers: { cookie: alice.cookie },
  });
  const imported = await good(alice, 'POST', '/api/ledger-import', {
    format: 'zip',
    content: Buffer.from(await response.arrayBuffer()).toString('base64'),
    memberId: 'owner',
  });
  const copy = await snapshot(alice, imported);
  assert.equal(copy.ledger.projectType, 'family');
  assert.deepEqual(copy.ledger.familyBudgets, { food: 100000, transport: 20000 });
  assert.deepEqual(copy.incomes.map((r) => [r.title, r.amountCents]).sort(), [
    ['奖金', 300000],
    ['工资', 1500000],
  ]);
  await command(alice, id, 'removeIncome', [salary]);
  view = await snapshot(bob, id);
  assert.equal(view.incomes.length, 1);
});

test('older exports retain income after changing type or removing its temporary member', async () => {
  const id = await good(alice, 'POST', '/api/ledgers', {
    title: '旧账本',
    currency: 'CNY',
    projectType: 'family',
  });
  const temp = await command(alice, id, 'addMember', ['旧成员']);
  for (const amountCents of [200, 400])
    await command(alice, id, 'addIncome', [
      {
        title: '礼金',
        amountCents,
        date: '2026-12-01',
        memberId: temp,
        category: 'gift',
      },
    ]);
  const old = ledgerExport(await snapshot(alice, id)).data;
  old.ledger.projectType = 'general';
  old.members = old.members.filter((m) => m.id !== temp);
  const restore = (data, memberId) =>
    good(alice, 'POST', '/api/ledger-import', {
      format: 'json',
      content: JSON.stringify(data),
      memberId,
    });
  const first = await snapshot(alice, await restore(old, 'owner'));
  const second = await snapshot(
    alice,
    await restore(ledgerExport(first).data, first.members.find((m) => m.uid === alice.uid).id),
  );
  for (const copy of [first, second]) {
    assert.equal(copy.ledger.projectType, 'general');
    assert.deepEqual(copy.incomes.map((r) => r.amountCents).sort(), [200, 400]);
    const removed = copy.members.find((m) => m.status === 'inactive');
    assert.ok(removed);
    assert.equal(removed.uid, null);
    assert.ok(copy.incomes.every((r) => r.memberId === removed.id));
    assert.deepEqual(copy.ledger.memberUids, [alice.uid]);
  }
});

test('retrying a month-old saved expense after cleanup only returns the original', async () => {
  const { purgeExpired } = await import('../server/maintenance.mjs');
  const { id, b } = await trio();
  const key = randomUUID(),
    body = {
      title: 'Late receipt',
      date: '2026-12-01',
      payerMemberId: 'owner',
      amountCents: 10000,
      shares: { [b]: 10000 },
    };
  const first = await command(alice, id, 'addExpense', [body], key);
  await pool.query(
    "UPDATE bs_requests SET created_at=now()-interval '45 days' WHERE user_id=$1 AND key=$2",
    [alice.uid, key],
  );
  await purgeExpired(pool);
  assert.equal(await command(alice, id, 'addExpense', [body], key), first);
  assert.equal(
    (await snapshot(alice, id)).expenses.filter((e) => e.title === 'Late receipt').length,
    1,
  );
});

test('discounts, tips and share counts survive write, history, template and backup restore', async () => {
  const { id, b } = await trio();
  const basic = { date: '2026-12-09', payerMemberId: 'owner' };
  const bill = {
    ...basic,
    title: 'Takeout',
    amountCents: 8600,
    items: [
      { title: 'A', amountCents: 4000, memberIds: ['owner'] },
      { title: 'B', amountCents: 6000, memberIds: [b] },
    ],
    adjustments: [
      { kind: 'discount', mode: 'proportional', amountCents: 2000 },
      { kind: 'delivery', mode: 'equal', amountCents: 600 },
    ],
    shares: { owner: 3500, [b]: 5100 },
  };
  const weighted = {
    ...basic,
    title: 'Ticket',
    amountCents: 101,
    shares: { owner: 34, [b]: 67 },
    shareUnits: [
      { memberId: 'owner', units: 1 },
      { memberId: b, units: 2 },
    ],
  };
  for (const entry of [bill, weighted]) {
    await command(alice, id, 'addExpense', [entry]);
    await command(alice, id, 'saveTemplate', [{ ...entry, frequency: 'none' }]);
    const bad = { ...entry, shares: { owner: 0, [b]: entry.amountCents } };
    assert.equal(
      (
        await request(alice, 'POST', `/api/ledgers/${id}/commands`, {
          type: 'addExpense',
          args: [bad],
        })
      ).status,
      400,
    );
  }
  const first = await snapshot(alice, id);
  const restored = await good(alice, 'POST', '/api/ledger-import', {
    format: 'json',
    memberId: 'owner',
    content: JSON.stringify(ledgerExport(first).data),
  });
  const copy = await snapshot(alice, restored);
  for (const s of [first, copy]) {
    for (const collection of [s.expenses, s.templates]) {
      assert.deepEqual(collection.find((e) => e.title === 'Takeout').adjustments, bill.adjustments);
      const ticket = collection.find((e) => e.title === 'Ticket');
      assert.deepEqual(
        ticket.shareUnits.map((row) => [row.units, ticket.shares[row.memberId]]),
        [
          [1, 34],
          [2, 67],
        ],
      );
    }
    const takeout = s.expenses.find((e) => e.title === 'Takeout');
    assert.deepEqual(takeout.history[0].after.adjustments, bill.adjustments);
  }
});
