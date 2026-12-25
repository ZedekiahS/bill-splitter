import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertToLedgerCents, normalizeFx } from '../public/scripts/exchange-rate.mjs';
import { exchangeRateService } from '../server/exchange-rates.mjs';
import {
  formatMoney,
  previewFxPosting,
  consumptionShares,
  expensePieces,
  expenseDebts,
  memberBalances,
  netExpenseAmount,
} from '../public/scripts/ledger-core.mjs';
import { refundData } from '../public/scripts/expense-refunds.mjs';
import { consumptionRows } from '../public/scripts/expense-analytics.mjs';
import { JSDOM } from 'jsdom';
import { openFxPosting } from '../public/scripts/fx-posting-view.mjs';

const amount = {
  currency: 'USD',
  originalAmountCents: 101,
  rate: '1.5',
  rateDate: '2024-06-07',
  source: 'ECB',
};
const query = { date: '2024-06-08', from: 'USD', to: 'CNY' };

test('yen and won are whole amounts, and baht keeps two decimals', () => {
  const yen = {
    currency: 'JPY',
    originalAmountCents: 300000,
    rate: '0.0458',
    rateDate: '2026-12-01',
    source: 'ECB',
  };
  assert.equal(formatMoney(300000, 'JPY'), 'JPY 3000');
  assert.equal(formatMoney(-5000000, 'KRW'), '−KRW 50000');
  assert.equal(formatMoney(12050, 'THB'), 'THB 120.50');
  assert.equal(formatMoney(300000, 'CNY'), '¥3000.00');
  assert.equal(normalizeFx(yen, 'CNY', '2026-12-01', 13740).currency, 'JPY');
  for (const currency of ['JPY', 'KRW'])
    assert.throws(
      () =>
        normalizeFx(
          { ...yen, currency, originalAmountCents: 300050 },
          'CNY',
          '2026-12-01',
          convertToLedgerCents(300050, yen.rate),
        ),
      /没有小数/,
    );
});

test('the final FX charge preserves the quote, refunds, cash and cents in every item/category', () => {
  const bill = {
    id: 'e',
    title: 'Meal',
    date: query.date,
    amountCents: 70000,
    fx: { ...amount },
    status: 'active',
    payerMemberId: 'a',
    shares: { a: 35000, b: 35000 },
    items: [
      { title: 'Dinner', category: 'food', amountCents: 60000, memberIds: ['a', 'b'] },
      { title: 'Taxi', category: 'transport', amountCents: 10000, memberIds: ['a', 'b'] },
    ],
    repaid: { b: 35000 },
  };
  const posted = previewFxPosting(bill, 71200);
  assert.deepEqual(expenseDebts(posted), [
    { fromMemberId: 'b', toMemberId: 'a', amountCents: 600 },
  ]);
  assert.deepEqual(expenseDebts(previewFxPosting(posted, 68800)), [
    { fromMemberId: 'a', toMemberId: 'b', amountCents: 600 },
  ]);
  assert.deepEqual(expenseDebts(previewFxPosting(posted, 0)), [
    { fromMemberId: 'a', toMemberId: 'b', amountCents: 35000 },
  ]);
  assert.deepEqual(
    expensePieces(posted).map((r) => r.amountCents),
    [61028, 10172],
  );
  const snapshot = {
    ledger: { currency: 'CNY' },
    members: [{ id: 'a' }, { id: 'b' }],
    expenses: [posted],
    payments: [
      { type: 'payment', fromMemberId: 'b', toMemberId: 'a', expenseId: 'e', amountCents: 35000 },
    ],
  };
  assert.deepEqual(
    consumptionRows(snapshot).map((r) => r.amountCents),
    [61028, 10172],
  );
  assert.deepEqual(
    memberBalances(snapshot).map((row) => row.balanceCents),
    [600, -600],
  );
  assert.equal(netExpenseAmount(posted), 71200);
  assert.deepEqual(bill.shares, { a: 35000, b: 35000 });
  assert.equal(bill.amountCents, 70000);
  assert.deepEqual(bill.repaid, { b: 35000 });
  assert.throws(() => previewFxPosting(posted, 71200));
  assert.throws(() => previewFxPosting({ ...bill, fx: null }, 71200));
  const refund = refundData(posted, {
    amountCents: 5086,
    benefits: { b: 5086 },
    date: query.date,
    itemIndex: 1,
    toMemberId: 'a',
    note: '',
  });
  const refunded = { ...posted, refunds: [refund] };
  assert.equal(refund.postingBasisCents, 71200);
  assert.deepEqual(consumptionShares(refunded), { a: 35600, b: 30514 });
  assert.throws(() => previewFxPosting(refunded, 70000), /退款/);
});

test('FX adjustments include the payer remainder and preserve zero shares and tied cents', () => {
  const expense = {
    amountCents: 5,
    fx: amount,
    payerMemberId: 'payer',
    shares: { zero: 0, other: 2 },
  };
  assert.deepEqual(consumptionShares(previewFxPosting(expense, 7)), {
    zero: 0,
    other: 3,
    payer: 4,
  });
  assert.deepEqual(consumptionShares(previewFxPosting(expense, 0)), {
    zero: 0,
    other: 0,
    payer: 0,
  });
  const v = previewFxPosting({ ...expense, amountCents: 4 }, 5);
  assert.deepEqual(consumptionShares(v), { zero: 0, other: 3, payer: 2 });
  const repeated = previewFxPosting(v, 3);
  assert.deepEqual(consumptionShares(repeated), { zero: 0, other: 1, payer: 2 });
  const huge = previewFxPosting(
    { ...expense, amountCents: Number.MAX_SAFE_INTEGER, shares: { other: 1 } },
    1,
  );
  assert.deepEqual(consumptionShares(huge), { other: 0, payer: 1 });
});

test('the FX posting dialog previews the new debt and replays the exact submission after a lost receipt', async (t) => {
  const dom = new JSDOM('<main></main>'),
    element = dom.window.document.querySelector('main');
  t.after(() => dom.window.close());
  const bill = {
    id: 'fx',
    title: 'Fare',
    status: 'active',
    version: 2,
    date: query.date,
    fx: amount,
    amountCents: 70000,
    payerMemberId: 'a',
    shares: { a: 35000, b: 35000 },
    repaid: { b: 35000 },
  };
  const calls = [],
    completions = [];
  const state = {
    snapshot: {
      ledger: { id: crypto.randomUUID(), currency: 'CNY' },
      members: [
        { id: 'a', name: 'Alice' },
        { id: 'b', name: 'Bob' },
      ],
      expenses: [bill],
    },
    store: {
      currentUser: { uid: crypto.randomUUID() },
      mode: 'api',
      async saveDraftCommand(...args) {
        calls.push(structuredClone(args));
        if (calls.length === 1) throw Error('lost receipt');
      },
    },
  };
  let work;
  const opts = {
    openDialog(_title, html) {
      element.innerHTML = html;
      return { element, isCurrent: () => true, canSubmit: () => true };
    },
    submitForm(event, action) {
      event.preventDefault();
      work = action();
    },
    finishSave(...args) {
      completions.push(args);
    },
    canReceive: () => true,
    escape: String,
  };
  const open = () => {
    openFxPosting(state, 'fx', opts);
    return element.querySelector('form');
  };
  let form = open();
  const changeAmount = (value) => {
    form.elements.amount.value = value;
    form.elements.amount.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const confirmation = form.querySelector('#fx-confirmation');
  changeAmount('839.99');
  assert.equal(confirmation.hidden, true);
  changeAmount('840');
  assert.equal(confirmation.hidden, false);
  assert.equal(form.elements.confirmAmount.required, true);
  form.elements.confirmAmount.checked = true;
  changeAmount('840.01');
  assert.equal(form.elements.confirmAmount.checked, false);
  form.dispatchEvent(new dom.window.Event('submit'));
  await assert.rejects(work, /核对并确认/);
  assert.equal(calls.length, 0);
  changeAmount('0');
  assert.match(confirmation.textContent, /归零/);
  changeAmount('712');
  assert.equal(confirmation.hidden, true);
  form.elements.reason.value = 'posted';
  form.dispatchEvent(new dom.window.Event('input'));
  assert.match(form.textContent, /Bob → Alice · ¥6\.00/);
  form.dispatchEvent(new dom.window.Event('submit'));
  await assert.rejects(work, /lost receipt/);
  assert.equal(form.elements.amount.readOnly, true);
  bill.version++;
  form = open();
  assert.equal(form.elements.amount.value, '712.00');
  assert.equal(form.elements.reason.readOnly, true);
  form.dispatchEvent(new dom.window.Event('submit'));
  await work;
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0][1], 'postFxCharge');
  assert.equal(calls[0][2][0].expectedVersion, 2);
  assert.equal(completions.length, 1);
  form = open();
  changeAmount('0');
  form.elements.confirmAmount.checked = true;
  form.elements.reason.value = 'No charge on the final bank statement';
  form.dispatchEvent(new dom.window.Event('submit'));
  await work;
  assert.equal(calls[2][2][0].confirmedAmountCents, 0);
  assert.equal(calls[2][2][0].amountCents, 0);
});

test('conversion rounds half up once in integer cents, including large safe totals', () => {
  assert.equal(convertToLedgerCents(101, '1.5'), 152);
  assert.equal(convertToLedgerCents(101, '1.4999'), 151);
  assert.equal(
    convertToLedgerCents(Number.MAX_SAFE_INTEGER, '1.0000000000'),
    Number.MAX_SAFE_INTEGER,
  );
  for (const invalid of ['0', '-1', '1e0', 1.5, '1.00000000001'])
    assert.throws(() => convertToLedgerCents(101, invalid));
  assert.throws(() => convertToLedgerCents(Number.MAX_SAFE_INTEGER, '1.01'));
  assert.throws(() => convertToLedgerCents(1, '0.001'));
});

test('stored FX must agree with the booked amount, date, source and ledger currency', () => {
  assert.deepEqual(normalizeFx(amount, 'CNY', query.date, 152), amount);
  assert.equal(normalizeFx(undefined, 'CNY', query.date, 152), null);
  for (const patch of [
    { originalAmountCents: 200 },
    { rateDate: '2024-06-09' },
    { source: 'manual' },
    { source: 'other' },
    { currency: 'CNY' },
  ]) {
    assert.throws(() => normalizeFx({ ...amount, ...patch }, 'CNY', query.date, 152));
  }
});

test('weekend rate uses the most recent matching ECB observation, caches and coalesces lookups', async () => {
  let requests = 0;
  const lookup = exchangeRateService(async (url) => {
    requests++;
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, 'https://api.frankfurter.dev');
    assert.equal(endpoint.searchParams.get('providers'), 'ECB');
    assert.equal(endpoint.searchParams.get('to'), query.date);
    return {
      ok: true,
      json: async () => [
        { base: 'USD', quote: 'CNY', date: '2024-06-07', rate: 7.2413 },
        { base: 'EUR', quote: 'CNY', date: '2024-06-08', rate: 8 },
        { base: 'USD', quote: 'CNY', date: '2024-06-10', rate: 9 },
        { base: 'USD', quote: 'CNY', date: '2024-06-06', rate: 7.2448 },
      ],
    };
  });
  const expected = { rate: '7.2413', rateDate: '2024-06-07', source: 'ECB' };
  assert.deepEqual(await Promise.all([lookup(query), lookup(query)]), [expected, expected]);
  assert.deepEqual(await lookup(query), expected);
  assert.equal(requests, 1);
});

test('unavailable rates are not substituted or cached and invalid requests never reach the provider', async () => {
  let requests = 0;
  const lookup = exchangeRateService(async () => {
    requests++;
    if (requests === 1) throw new Error('offline');
    return { ok: true, json: async () => [] };
  });
  for (const invalid of [
    { from: 'BTC' },
    { to: 'USD' },
    { date: '2024-02-30' },
    { date: '9999-01-01' },
  ]) {
    await assert.rejects(lookup({ ...query, ...invalid }));
  }
  assert.equal(requests, 0);
  for (let i = 0; i < 2; i++) await assert.rejects(lookup(query), { statusCode: 503 });
  assert.equal(requests, 2);
});
