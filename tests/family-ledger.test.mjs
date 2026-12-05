import test from 'node:test';
import assert from 'node:assert/strict';
import {
  familyMonth,
  familyYear,
  budgetData,
  requireUnsplit,
  shiftMonth,
} from '../public/scripts/family-ledger.mjs';

const snapshot = {
  ledger: {
    id: 'f1',
    title: '我家',
    currency: 'CNY',
    projectType: 'family',
    familyBudgets: { food: 200000, transport: 50000 },
  },
  members: [
    { id: 'owner', name: '爸爸', uid: 'u1' },
    { id: 'm2', name: '妈妈', uid: 'u2' },
  ],
  expenses: [
    {
      id: 'e1',
      title: '超市',
      date: '2026-12-02',
      status: 'active',
      category: 'food',
      payerMemberId: 'owner',
      amountCents: 150000,
      shares: { owner: 150000 },
    },
    {
      id: 'e2',
      title: '外卖',
      date: '2026-12-03',
      status: 'active',
      category: 'food',
      payerMemberId: 'm2',
      amountCents: 80000,
      shares: { m2: 80000 },
    },
    {
      id: 'e3',
      title: '电费',
      date: '2026-11-20',
      status: 'active',
      category: 'household',
      payerMemberId: 'm2',
      amountCents: 30000,
      shares: { m2: 30000 },
    },
    {
      id: 'e4',
      title: '撤销',
      date: '2026-12-04',
      status: 'reversed',
      category: 'food',
      payerMemberId: 'owner',
      amountCents: 999,
      shares: { owner: 999 },
    },
  ],
  incomes: [
    {
      id: 'i1',
      title: '工资',
      amountCents: 1500000,
      date: '2026-12-01',
      memberId: 'owner',
      category: 'salary',
    },
    {
      id: 'i2',
      title: '奖金',
      amountCents: 300000,
      date: '2026-11-15',
      memberId: 'm2',
      category: 'bonus',
    },
  ],
};

test('a family month sums income, spending and budget use by category and member', () => {
  const report = familyMonth(snapshot, '2026-12');
  assert.equal(report.incomeCents, 1500000);
  assert.equal(report.spendCents, 230000);
  assert.equal(report.netCents, 1270000);
  assert.equal(report.budgetCents, 250000);
  assert.deepEqual(
    report.categories.map((c) => [c.id, c.spentCents, c.budgetCents]),
    [
      ['food', 230000, 200000],
      ['transport', 0, 50000],
    ],
  );
  assert.deepEqual(
    report.members.map((m) => [m.name, m.spentCents, m.incomeCents]),
    [
      ['爸爸', 150000, 1500000],
      ['妈妈', 80000, 0],
    ],
  );
});

test('a family year lists all twelve months', () => {
  const year = familyYear(snapshot, 2026);
  assert.equal(year.months.length, 12);
  assert.deepEqual(year.months[10], {
    month: '2026-11',
    incomeCents: 300000,
    spendCents: 30000,
    netCents: 270000,
  });
  assert.equal(year.incomeCents, 1800000);
  assert.equal(year.spendCents, 260000);
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
});

test('family rules reject splits and bad budgets', () => {
  const family = { projectType: 'family' };
  assert.doesNotThrow(() =>
    requireUnsplit(family, { payerMemberId: 'a', shares: { a: 100 }, items: [] }),
  );
  assert.throws(
    () => requireUnsplit(family, { payerMemberId: 'a', shares: { a: 50, b: 50 } }),
    /不分摊/,
  );
  assert.throws(
    () =>
      requireUnsplit(family, {
        payerMemberId: 'a',
        shares: { a: 100 },
        items: [{ memberIds: ['a', 'b'] }],
      }),
    /不分摊/,
  );
  assert.doesNotThrow(() =>
    requireUnsplit({ projectType: 'general' }, { payerMemberId: 'a', shares: { b: 100 } }),
  );
  assert.deepEqual(budgetData({ food: 100, transport: null, shopping: 0 }), { food: 100 });
  assert.throws(() => budgetData({ rocket: 100 }), /分类/);
  assert.throws(() => budgetData({ food: -1 }));
});
