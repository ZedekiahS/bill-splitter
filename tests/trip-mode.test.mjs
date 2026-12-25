import test from 'node:test';
import assert from 'node:assert/strict';
import { tripSummary, tripDayLabel, drawTripCard } from '../public/scripts/trip-mode.mjs';
import { projectData } from '../public/scripts/expense-analytics.mjs';

const t = (s, v = {}) => s.replace(/\{(\w+)\}/g, (_, k) => v[k]);
const snapshot = (ledger = {}) => ({
  ledger: {
    id: 'l1',
    title: '东京五日',
    currency: 'CNY',
    projectType: 'trip',
    startDate: '2026-10-01',
    endDate: '2026-10-05',
    activityStatus: 'ongoing',
    ...ledger,
  },
  members: [
    { id: 'a', name: '小林', status: 'active' },
    { id: 'b', name: 'Zed', status: 'active' },
    { id: 'c', name: '阿米', status: 'departed' },
  ],
  expenses: [
    {
      id: 'e1',
      title: '拉面',
      date: '2026-10-01',
      status: 'active',
      category: 'food',
      payerMemberId: 'a',
      amountCents: 3000,
      shares: { a: 1500, b: 1500 },
    },
    {
      id: 'e2',
      title: '酒店',
      date: '2026-10-02',
      status: 'active',
      category: 'lodging',
      payerMemberId: 'b',
      amountCents: 20001,
      shares: { a: 10000, b: 10001 },
    },
    {
      id: 'e3',
      title: '撤销的',
      date: '2026-10-02',
      status: 'reversed',
      payerMemberId: 'b',
      amountCents: 999,
      shares: { a: 999 },
    },
  ],
});

test('trip summary counts days, daily totals and each member', () => {
  const s = tripSummary(snapshot(), '2026-10-02');
  assert.equal(s.dayIndex, 2);
  assert.equal(s.dayCount, 5);
  assert.equal(s.totalCents, 23001);
  assert.equal(s.todayCents, 20001);
  assert.equal(s.dailyAverageCents, 11501);
  assert.equal(s.expenseCount, 2);
  assert.deepEqual(
    s.days.map((d) => d.amountCents),
    [3000, 20001, 0, 0, 0],
  );
  assert.deepEqual(
    s.people.map((p) => [p.name, p.consumedCents, p.paidCents]),
    [
      ['Zed', 11501, 20001],
      ['小林', 11500, 3000],
    ],
  );
  assert.deepEqual(
    s.categories.map((c) => c.id),
    ['lodging', 'food'],
  );
  assert.equal(tripDayLabel(s, t), '第2天 / 共5天');
});

test('trip summary works without dates and after the trip ends', () => {
  const open = tripSummary(snapshot({ startDate: null, endDate: null }), '2026-10-04');
  assert.equal(open.start, '2026-10-01');
  assert.equal(open.end, '2026-10-04');
  assert.equal(open.dayIndex, 4);
  assert.equal(tripDayLabel(tripSummary(snapshot(), '2026-09-01'), t), '旅行还没开始');
  assert.equal(tripDayLabel(tripSummary(snapshot(), '2026-11-01'), t), '旅行已过结束日期');
  const ended = tripSummary(snapshot({ activityStatus: 'ended' }), '2026-11-01');
  assert.equal(tripDayLabel(ended, t), '旅行已结束 · 共5天');
  const empty = tripSummary(
    { ...snapshot({ startDate: null, endDate: null }), expenses: [] },
    '2026-10-04',
  );
  assert.equal(empty.dayCount, 1);
  assert.equal(empty.totalCents, 0);
});

test('trip card draws onto any 2D canvas', () => {
  const calls = [];
  const context = new Proxy(
    { measureText: (s) => ({ width: s.length * 10 }) },
    {
      get: (target, key) => (key in target ? target[key] : (...args) => calls.push([key, ...args])),
      set: () => true,
    },
  );
  const canvas = { getContext: () => context };
  drawTripCard(canvas, tripSummary(snapshot(), '2026-10-02'), { t, money: (c) => `¥${c / 100}` });
  assert.equal(canvas.width, 1440);
  assert.ok(calls.some(([key, text]) => key === 'fillText' && text === '¥230.01'));
  assert.ok(calls.some(([key, text]) => key === 'fillText' && text === 'Zed'));
});

test('project settings accept an optional default trip currency', () => {
  assert.equal(projectData({ projectType: 'trip' }).tripCurrency, null);
  assert.equal(projectData({ projectType: 'trip', tripCurrency: 'USD' }).tripCurrency, 'USD');
  assert.equal(projectData({ projectType: 'trip', tripCurrency: 'JPY' }).tripCurrency, 'JPY');
  assert.throws(() => projectData({ tripCurrency: 'XYZ' }), /默认币种/);
});
