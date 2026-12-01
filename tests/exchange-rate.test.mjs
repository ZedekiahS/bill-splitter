import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertToLedgerCents, normalizeFx } from '../public/scripts/exchange-rate.mjs';
import { exchangeRateService } from '../server/exchange-rates.mjs';

const amount = {
  currency: 'USD',
  originalAmountCents: 101,
  rate: '1.5',
  rateDate: '2024-06-07',
  source: 'ECB',
};
const query = { date: '2024-06-08', from: 'USD', to: 'CNY' };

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
