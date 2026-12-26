import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  settlementGroups,
  repaymentPlan,
  paymentGroups,
  reversalChanges,
} from '../public/scripts/settlement-plans.mjs';
import { filterExpenses } from '../public/scripts/expense-search.mjs';
import { netSettlementPlan } from '../public/scripts/net-settlement.mjs';
import { createStateStore } from '../public/scripts/ledger-domain.mjs';
import { applyPayment, memberBalances } from '../public/scripts/ledger-core.mjs';
import { ledgerExport } from '../public/scripts/ledger-export.mjs';
import { restoreState } from '../server/ledger-import.mjs';
import {
  suggestedTransfers,
  suggestedTransfersMarkup,
} from '../public/scripts/suggested-transfers.mjs';
import { getLanguage, setLanguage } from '../public/scripts/i18n.mjs';
const expense = (id, date, cents, payer = 'a', debtor = 'b') => ({
  id,
  date,
  title: id,
  note: 'parking',
  status: 'active',
  amountCents: cents,
  payerMemberId: payer,
  shares: { [debtor]: cents },
  repaid: { [debtor]: 0 },
  version: 1,
});
const entries = [
  expense('new', '2026-11-02', 6000),
  expense('old', '2026-11-01', 3000),
  expense('opposite', '2026-11-03', 2000, 'b', 'a'),
];

async function netFixture() {
  const data = {
    ledgers: {},
    expenses: {},
    members: {},
    payments: {},
    invites: {},
    claims: {},
    templates: {},
    occurrences: {},
  };
  const store = (uid, db = data) =>
    createStateStore({
      user: { uid, displayName: uid },
      read: () => db,
      mutate: (fn) => fn(db, { uid }, '2026-11-10T12:00:00Z'),
    });
  const admin = store('admin'),
    id = await admin.createLedger({ title: 'Trip', currency: 'USD' });
  const a = await admin.addMember(id, 'Alice'),
    b = await admin.addMember(id, 'Bob');
  for (const member of [a, b]) {
    data.members[id][member].uid = member;
    data.ledgers[id].memberUids.push(member);
  }
  const add = (from, to, amount) =>
    admin.addExpense(id, {
      title: 'Meal',
      date: '2026-11-09',
      payerMemberId: to,
      amountCents: amount,
      shares: { [from]: amount },
    });
  const plan = async () => netSettlementPlan((await admin.loadLedger(id)).expenses, a, b);
  return { store, id, a, b, admin, add, plan };
}

test('bilateral settlement records only net cash, restores backups and reverses every allocation', async () => {
  const { store, id, a, b, admin, add, plan } = await netFixture();
  await add(a, b, 1200);
  await add(a, b, 1800);
  await add(b, a, 1000);
  const proposal = await plan(),
    sender = store(a),
    recipient = store(b);
  await assert.rejects(sender.recordNetSettlement(id, proposal), { statusCode: 403 });
  await assert.rejects(recipient.recordNetSettlement(id, { ...proposal, cashCents: 1 }), {
    statusCode: 409,
  });
  const result = await recipient.recordNetSettlement(id, proposal);
  assert.equal(result.status, 'completed');
  const s = await admin.loadLedger(id),
    [group] = paymentGroups(s.payments);
  assert.deepEqual(
    [group.offsetCents, group.amountCents, group.fromMemberId, group.toMemberId],
    [1000, 2000, a, b],
  );
  assert.deepEqual(settlementGroups(s.expenses), []);
  for (const m of memberBalances(s)) assert.equal(m.balanceCents, 0);
  const debtor = memberBalances(s).find((m) => m.memberId === a);
  assert.deepEqual([debtor.repaidCents, debtor.receivedCents], [2000, 0]);
  await assert.rejects(admin.reversePaymentBatch(id, result.id));
  await assert.rejects(sender.reverseNetSettlement(id, { batchId: result.id }), {
    statusCode: 403,
  });
  const backup = ledgerExport(s);
  assert.match(backup.tables['payments.csv'], /cash_cents.*offset_cents/);
  const restore = (data) =>
    restoreState({ data, files: new Map() }, { uid: 'new-owner' }, { memberId: a });
  const corrupt = structuredClone(backup.data);
  corrupt.payments[0].cashCents++;
  assert.throws(() => restore(corrupt));
  const incomplete = structuredClone(backup.data);
  incomplete.expenses[0].history.pop();
  assert.throws(() => restore(incomplete));
  const imported = restore(backup.data),
    copy = store('new-owner', imported.state);
  const [migrated] = paymentGroups((await copy.loadLedger(imported.id)).payments);
  assert.equal(migrated.amountCents, 2000);
  await copy.reverseNetSettlement(imported.id, { batchId: migrated.id });
  assert.equal(settlementGroups((await copy.loadLedger(imported.id)).expenses).length, 2);
  await recipient.reverseNetSettlement(id, { batchId: result.id });
  const reversed = await admin.loadLedger(id);
  assert.deepEqual(
    settlementGroups(reversed.expenses)
      .map((g) => g.totalCents)
      .sort((x, y) => x - y),
    [1000, 3000],
  );
  assert.ok(restore(ledgerExport(reversed).data));
  await assert.rejects(recipient.reverseNetSettlement(id, { batchId: result.id }));
});

test('equal offsets require distinct current approvals on entry and reversal, with withdrawal and owner override', async () => {
  const { store, id, a, b, admin, add, plan } = await netFixture(),
    one = store(a),
    two = store(b);
  await add(a, b, 700);
  await add(b, a, 700);
  const original = await plan(),
    first = await one.recordNetSettlement(id, original);
  assert.equal(first.status, 'pending');
  assert.deepEqual(await one.recordNetSettlement(id, original), first);
  await assert.rejects(two.withdrawNetSettlement(id, { approvalId: first.id }), {
    statusCode: 403,
  });
  await one.withdrawNetSettlement(id, { approvalId: first.id });
  assert.equal((await admin.loadLedger(id)).payments.length, 0);
  await one.recordNetSettlement(id, original);
  await add(a, b, 300);
  await add(b, a, 300);
  await assert.rejects(two.recordNetSettlement(id, original), { statusCode: 409 });
  const fresh = await plan();
  assert.equal((await two.recordNetSettlement(id, fresh)).status, 'pending');
  const complete = await one.recordNetSettlement(id, fresh),
    s = await admin.loadLedger(id);
  assert.equal(complete.status, 'completed');
  assert.equal(s.ledger.netApprovals.length, 0);
  assert.equal(paymentGroups(s.payments)[0].amountCents, 0);
  assert.deepEqual(s.payments[0].confirmedByUids, [b, a]);
  assert.equal((await one.reverseNetSettlement(id, { batchId: complete.id })).status, 'pending');
  assert.equal((await one.reverseNetSettlement(id, { batchId: complete.id })).status, 'pending');
  assert.equal((await two.reverseNetSettlement(id, { batchId: complete.id })).status, 'completed');
  const again = await admin.recordNetSettlement(id, await plan());
  assert.equal(again.status, 'completed');
  assert.equal((await admin.reverseNetSettlement(id, { batchId: again.id })).status, 'completed');
});
test('leaving cancels pending offsets for the departing member and keeps unrelated approvals', async () => {
  const { store, id, a, b, admin, add, plan } = await netFixture(),
    one = store(a),
    two = store(b);
  await add(a, b, 700);
  await add(b, a, 700);
  const prior = await admin.recordNetSettlement(id, await plan());
  await two.reverseNetSettlement(id, { batchId: prior.id });
  await add(a, b, 200);
  await add(b, a, 200);
  const proposed = await plan();
  await one.recordNetSettlement(id, proposed);
  await add(b, 'owner', 300);
  await add('owner', b, 300);
  const unrelated = netSettlementPlan((await admin.loadLedger(id)).expenses, b, 'owner');
  const keep = await two.recordNetSettlement(id, unrelated);
  assert.equal((await admin.loadLedger(id)).ledger.netApprovals.length, 3);

  await one.leaveLedger(id);
  const approvalIds = async () => (await admin.loadLedger(id)).ledger.netApprovals.map((p) => p.id);
  assert.deepEqual(await approvalIds(), [keep.id]);
  await assert.rejects(two.recordNetSettlement(id, proposed), { statusCode: 403 });
  await assert.rejects(two.reverseNetSettlement(id, { batchId: prior.id }), { statusCode: 403 });
  assert.deepEqual(await approvalIds(), [keep.id]);
  assert.equal((await admin.recordNetSettlement(id, proposed)).status, 'completed');
  assert.equal((await admin.reverseNetSettlement(id, { batchId: prior.id })).status, 'completed');
  assert.deepEqual(await approvalIds(), [keep.id]);
});

test('ledger import keeps a departed member’s debts separate from account access to either ledger', async () => {
  const { store, id, a, b, admin, add } = await netFixture(),
    former = store(a);
  await add(b, a, 550);
  await former.leaveLedger(id);
  const data = ledgerExport(await admin.loadLedger(id)).data;
  const imported = restoreState(
    { data, files: new Map() },
    { uid: 'new-owner' },
    { memberId: 'owner' },
  );
  const copy = store('new-owner', imported.state),
    snapshot = await copy.loadLedger(imported.id);
  const member = snapshot.members.find((m) => m.name === 'Alice');
  assert.equal(member.status, 'inactive');
  assert.equal(member.uid, null);
  assert.equal(settlementGroups(snapshot.expenses)[0].toMemberId, member.id);
  assert.equal(settlementGroups(snapshot.expenses)[0].totalCents, 550);
  assert.deepEqual(await store(a, imported.state).departedStatements(), []);
  assert.deepEqual(await store(a, imported.state).listLedgers(), []);
  await copy.setMemberStatus(imported.id, member.id, 'active');
  assert.ok(await copy.createInvite(imported.id, member.id));
  assert.equal((await former.departedStatements())[0].receive[0].amountCents, 550);
  await assert.rejects(admin.setMemberStatus(id, a, 'active'), /已退出/);
});

test('repayment applies oldest first without netting opposite debts', () => {
  assert.equal(settlementGroups(entries).length, 2);
  const plan = repaymentPlan(entries, { fromMemberId: 'b', toMemberId: 'a', amountCents: 5001 });
  assert.deepEqual(
    plan.map((p) => [p.expenseId, p.amountCents]),
    [
      ['old', 3000],
      ['new', 2001],
    ],
  );
  assert.throws(() =>
    repaymentPlan(entries, { fromMemberId: 'b', toMemberId: 'a', amountCents: 9001 }),
  );
  assert.throws(() =>
    repaymentPlan(entries, { fromMemberId: 'b', toMemberId: 'a', amountCents: 0 }),
  );
  assert.equal(
    paymentGroups(
      plan.map((p, i) => ({ ...p, id: String(i), batchId: 'batch', reversedBy: 'reverse' })),
    )[0].amountCents,
    5001,
  );
});
test('reversal previews use the full direct balance and leave both directions unchanged', () => {
  for (const amountCents of [1, 5001, 9000]) {
    const expenses = structuredClone(entries);
    const payment = { fromMemberId: 'b', toMemberId: 'a', amountCents };
    const rows = repaymentPlan(expenses, payment).map((row) => ({ ...payment, ...row }));
    for (const row of rows)
      applyPayment(
        expenses.find((e) => e.id === row.expenseId),
        row,
      );
    const before = structuredClone(expenses);
    assert.deepEqual(reversalChanges(expenses, { ...payment, entries: rows }), [
      { from: 'b', to: 'a', before: 9000 - amountCents, after: 9000 },
    ]);
    assert.deepEqual(expenses, before);
  }
});

test('filters combine note, inclusive dates, member role and status', () => {
  assert.deepEqual(
    filterExpenses(entries, {
      query: 'PARK',
      from: '2026-11-02',
      to: '2026-11-03',
      memberId: 'a',
      memberRole: 'payer',
      status: 'open',
    }).map((e) => e.id),
    ['new'],
  );
  assert.deepEqual(
    filterExpenses(entries, { memberId: 'a', memberRole: 'participant' }).map((e) => e.id),
    ['opposite'],
  );
  assert.equal(
    filterExpenses([{ ...entries[0], repaid: { b: 6000 } }], { status: 'settled' }).length,
    1,
  );
  assert.equal(
    filterExpenses([{ ...entries[0], status: 'reversed' }], { status: 'settled' }).length,
    0,
  );
  assert.throws(() => filterExpenses(entries, { from: '2026-11-03', to: '2026-11-02' }));
});

const debt = (fromMemberId, toMemberId, totalCents) => ({ fromMemberId, toMemberId, totalCents });
const transfer = (fromMemberId, toMemberId, amountCents) => ({
  fromMemberId,
  toMemberId,
  amountCents,
});

test('suggestions offset opposite debts and cycles while leaving the original groups available', () => {
  const groups = settlementGroups(entries);
  const original = structuredClone(groups);
  assert.deepEqual(suggestedTransfers(groups), {
    transfers: [transfer('b', 'a', 7000)],
    minimumProven: true,
  });
  assert.deepEqual(groups, original);
  for (const cycle of [[], [debt('a', 'b', 12), debt('b', 'c', 12), debt('c', 'a', 12)]]) {
    assert.deepEqual(suggestedTransfers(cycle), { transfers: [], minimumProven: true });
  }
});

test('minimum transfer count beats largest-first matching and is independent of input order', () => {
  // Net balances -8, -6, -5, +11, +8. Pairing 8 with 11 first takes four transfers.
  const groups = [debt('a', 'x', 8), debt('b', 'x', 3), debt('b', 'y', 3), debt('c', 'y', 5)];
  const expected = [transfer('a', 'y', 8), transfer('b', 'x', 6), transfer('c', 'x', 5)];
  const plan = suggestedTransfers(groups);
  assert.equal(plan.minimumProven, true);
  assert.deepEqual(
    [...plan.transfers].sort((a, b) => a.fromMemberId.localeCompare(b.fromMemberId)),
    expected,
  );
  assert.deepEqual(suggestedTransfers(groups.toReversed()), plan);
});

test('large plans preserve every net balance and distinguish a suggestion from a proven minimum', () => {
  const groups = Array.from({ length: 12 }, (_, i) => debt(`a${i}`, `b${i}`, 100));
  assert.equal(suggestedTransfers(groups).minimumProven, true);
  groups.push(debt('p', 'x', 8), debt('q', 'x', 3), debt('q', 'y', 3), debt('r', 'y', 5));
  const plan = suggestedTransfers(groups);
  assert.equal(plan.minimumProven, false);
  assert.deepEqual(suggestedTransfers(groups.toReversed()), plan);
  const balance = (rows, moneyKey) => {
    const totals = new Map();
    for (const row of rows) {
      const cents = BigInt(row[moneyKey]);
      totals.set(row.fromMemberId, (totals.get(row.fromMemberId) || 0n) - cents);
      totals.set(row.toMemberId, (totals.get(row.toMemberId) || 0n) + cents);
    }
    return totals;
  };
  assert.deepEqual(balance(plan.transfers, 'amountCents'), balance(groups, 'totalCents'));
});

test('separate valid debts can net above the safe cent limit without losing a cent', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const groups = [debt('a', 'b', max), debt('a', 'c', 2), debt('c', 'b', 2)];
  assert.deepEqual(suggestedTransfers(groups), {
    transfers: [transfer('a', 'b', max), transfer('a', 'b', 2)],
    minimumProven: true,
  });
  assert.throws(() => suggestedTransfers([debt('a', 'b', max + 1)]));
});

test('the suggested plan shows bilingual read-only amounts and escaped member names', () => {
  const previous = getLanguage();
  const options = {
    memberName: (id) => (id === 'a' ? '<Alice>' : 'Bob'),
    money: (cents) => `¥${cents / 100}`,
    escape: (text) => text.replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  };
  try {
    for (const [lang, label] of [
      ['zh-CN', '最少 1 笔转账'],
      ['en', 'Minimum: 1 transfer'],
    ]) {
      setLanguage(lang);
      const markup = suggestedTransfersMarkup([debt('a', 'b', 2000)], options);
      assert.ok(markup.includes(label));
      assert.ok(markup.includes('&lt;Alice&gt; → Bob · ¥20'));
      assert.doesNotMatch(markup, /<button|<form|<Alice>/);
    }
  } finally {
    setLanguage(previous);
  }
});

test('suggested transfers flag only rows that cannot be recorded for the proposed amount', () => {
  const previous = getLanguage();
  const options = {
    memberName: (id) => id,
    money: (cents) => String(cents),
    escape: (text) => text,
  };
  // A owes B, B owes C, and D owes E directly. Only the proposed A → C lacks a direct debt.
  const chain = [debt('A', 'B', 10000), debt('B', 'C', 10000), debt('D', 'E', 500)];
  try {
    for (const [lang, warning] of [
      ['zh-CN', '无法按此金额登记'],
      ['en', 'Cannot record this transfer in full'],
    ]) {
      setLanguage(lang);
      const markup = suggestedTransfersMarkup(chain, options);
      const summary = markup.match(
        /^<details class="net-estimate"><summary>(.*?)<\/summary>/s,
      )?.[1];
      assert.match(
        summary,
        lang === 'en' ? /For reference only.*cannot be recorded/ : /仅供核对.*无法直接登记/,
      );
      assert.doesNotMatch(summary, /A → C|10000/);
      const rows = markup.match(/<li>.*?<\/li>/gs);
      assert.ok(rows.find((row) => row.includes('A → C')).includes(warning));
      assert.ok(!rows.find((row) => row.includes('D → E')).includes(warning));
      const partial = [debt('A', 'B', 100), debt('B', 'C', 100), debt('A', 'C', 10)];
      assert.ok(suggestedTransfersMarkup(partial, options).includes(warning));
      const cap = Number.MAX_SAFE_INTEGER;
      const split = suggestedTransfersMarkup(
        [debt('A', 'B', cap), debt('A', 'C', 2), debt('C', 'B', 2)],
        options,
      );
      const installments = split.match(/<li>.*?<\/li>/gs);
      assert.ok(!installments[0].includes(warning));
      assert.ok(installments[1].includes(warning));
    }
  } finally {
    setLanguage(previous);
  }
});
