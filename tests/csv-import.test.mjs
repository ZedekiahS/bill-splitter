import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, readCsvLedger, csvBackup } from '../public/scripts/csv-import.mjs';

const splitwiseCsv = [
  'Date,Description,Category,Cost,Currency,Alice,Bob,Chen',
  '',
  '2026-03-01,"Dinner, downtown",Dining out,90.00,USD,60.00,-30.00,-30.00',
  '2026-03-02,Hotel,Hotel,200.00,USD,-100.00,150.00,-50.00',
  '2026-03-03,Taxi,Taxi,30.00,USD,20.00,10.00,-30.00',
  '2026-03-04,Bob paid Alice,Payment,25.00,USD,-25.00,25.00,0.00',
  '2026-03-05,Museum,Entertainment,40.00,EUR,20.00,-20.00,0.00',
  'not a date,Broken,General,10.00,USD,5.00,-5.00,0.00',
  '2026-03-06,Bad sum,General,10.00,USD,5.00,-4.00,0.00',
  '2026-03-07,Total balance,,,USD,-45.00,105.00,-110.00',
].join('\r\n');

test('CSV parser handles quotes, BOM, semicolons and blank lines', () => {
  assert.deepEqual(parseCsv('﻿a,"b ""q"", c"\n\n1,2'), [
    ['a', 'b "q", c'],
    ['1', '2'],
  ]);
  assert.deepEqual(parseCsv('日期;标题\n2026-01-01;午饭'), [
    ['日期', '标题'],
    ['2026-01-01', '午饭'],
  ]);
});

test('Splitwise export rebuilds payers, shares, transfers and skips bad rows', () => {
  const parsed = readCsvLedger(splitwiseCsv);
  assert.equal(parsed.format, 'splitwise');
  assert.equal(parsed.currency, 'USD');
  assert.deepEqual(parsed.members, ['Alice', 'Bob', 'Chen']);
  const [dinner, hotel, taxi, payment] = parsed.bills;
  assert.deepEqual(dinner.parts, [
    { payer: 'Alice', amountCents: 9000, shares: { Bob: 3000, Chen: 3000, Alice: 3000 } },
  ]);
  assert.equal(dinner.category, 'food');
  assert.equal(dinner.title, 'Dinner, downtown');
  assert.deepEqual(hotel.parts, [
    { payer: 'Bob', amountCents: 20000, shares: { Alice: 10000, Chen: 5000, Bob: 5000 } },
  ]);
  assert.equal(hotel.category, 'lodging');
  // Two members came out ahead: rebuilt as balance-equivalent parts.
  assert.equal(taxi.approximate, true);
  assert.deepEqual(taxi.parts, [
    { payer: 'Alice', amountCents: 2000, shares: { Chen: 2000 } },
    { payer: 'Bob', amountCents: 1000, shares: { Chen: 1000 } },
  ]);
  assert.equal(payment.payment, true);
  assert.deepEqual(payment.parts, [{ payer: 'Bob', amountCents: 2500, shares: { Alice: 2500 } }]);
  assert.deepEqual(
    parsed.skipped.map((row) => row.line),
    [6, 7, 8],
  );
  assert.equal(parsed.skipped[0].params.currency, 'EUR');
  // Every member's net effect matches the source file.
  const net = { Alice: 0, Bob: 0, Chen: 0 };
  for (const bill of parsed.bills)
    for (const part of bill.parts) {
      net[part.payer] += part.amountCents;
      for (const [name, v] of Object.entries(part.shares)) net[name] -= v;
    }
  assert.deepEqual(net, { Alice: -4500, Bob: 15500, Chen: -11000 });
});

test('generic CSV splits listed participants, or everyone when none are listed', () => {
  const parsed = readCsvLedger(
    [
      '日期,标题,金额,付款人,参与人,分类',
      '2026/1/5,超市,100,小林,小林、阿美、Zed,日用',
      '2026-01-06,电费,10.01,Zed,,',
    ].join('\n'),
  );
  assert.equal(parsed.format, 'generic');
  assert.equal(parsed.currency, 'CNY');
  assert.deepEqual(parsed.bills[0].parts[0].shares, { 小林: 3334, 阿美: 3333, Zed: 3333 });
  assert.equal(parsed.bills[0].category, 'household');
  assert.equal(parsed.bills[0].date, '2026-01-05');
  assert.deepEqual(parsed.bills[1].parts[0].shares, { 小林: 334, 阿美: 334, Zed: 333 });
  const backup = csvBackup(parsed, { title: '家里', now: '2026-12-05T00:00:00.000Z' });
  assert.equal(backup.schemaVersion, 1);
  assert.equal(backup.members.length, 3);
  assert.equal(backup.expenses[0].payerMemberId, backup.members[0].id);
});

test('unknown or empty CSV files are rejected with a clear message', () => {
  assert.throws(() => readCsvLedger('foo,bar\n1,2'), /无法识别/);
  assert.throws(() => readCsvLedger('Date,Description,Category,Cost,Currency,A,B'), /没有找到账单/);
});

test('transfers repay expenses and preserve gross spending and individual balances', () => {
  const header = 'Date,Description,Category,Cost,Currency,A,B,C';
  const rows = [
    header,
    '2026-01-01,Dinner,Food,100,USD,10,10,-20',
    '2026-01-02,C paid A,Payment,5,USD,-5,0,5',
    '2026-01-03,Unmatched transfer,Payment,25,USD,-25,0,25',
    '2026-01-04,Unknown payer,Food,100,USD,0,0,0',
  ];
  const parsed = readCsvLedger(rows.join('\n')),
    backup = csvBackup(parsed, { title: 'Trip' });
  assert.equal(
    backup.expenses.reduce((s, e) => s + e.amountCents, 0),
    10000,
  );
  assert.deepEqual(
    backup.payments.map((p) => [p.fromMemberId, p.toMemberId, p.amountCents]),
    [['m3', 'm1', 500]],
  );
  assert.deepEqual(
    parsed.skipped.map((r) => r.line),
    [4, 5],
  );
  assert.equal(backup.expenses[0].repaid.m3, 500);
});
test('decimal commas are amounts; ambiguous separators are flagged', () => {
  const parsed = readCsvLedger(
    '日期;标题;金额;付款人\n2026-12-01;A;12,50;Alice\n2026-12-01;B;1.234,56;Alice\n2026-12-01;C;1,234;Alice',
  );
  assert.deepEqual(
    parsed.bills.map((b) => b.parts[0].amountCents),
    [1250, 123456],
  );
  assert.deepEqual(
    parsed.skipped.map((r) => r.line),
    [4],
  );
});
