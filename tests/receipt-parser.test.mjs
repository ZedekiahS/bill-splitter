import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReceipt, receiptLines } from '../public/scripts/receipt-parser.mjs';
import { toDraft } from '../public/scripts/quick-entry.mjs';
import { itemizedShares } from '../public/scripts/expense-features.mjs';

test('Chinese OCR recovers split labels, full-width prices and the paid total with tip exactly once', () => {
  const receipt = parseReceipt(
    [
      '咖 啡 ８．００',
      '点心 ￥２．００',
      '商 品 小 计：１０．００',
      '税 额：１．００ 元',
      '小 费２．００',
      '实 付 金 额：人 民 币 １３．００ 元',
    ],
    'USD',
  );
  assert.equal(receipt.currency, 'CNY');
  assert.equal(receipt.amount, '13.00');
  assert.deepEqual(receipt.items, [
    { title: '咖啡', amount: '8.00' },
    { title: '点心', amount: '2.00' },
  ]);
  assert.deepEqual(receipt.adjustments, [
    { kind: 'tip', amount: '2.00' },
    { kind: 'tax', amount: '1.00' },
  ]);
  const draft = toDraft(receipt, { members: [{ id: 'owner', uid: 'u' }] }, 'u', { receipt: true });
  assert.equal(draft.amountCents, 1300);
  assert.equal(itemizedShares(draft.items, draft.adjustments).amountCents, 1300);
});

test('Chinese labels distinguish included tips, blanks and suggestions from charged amounts', () => {
  const read = (lines) => parseReceipt(lines, 'CNY');
  const paid = read(['总 计', '￥24.00', '已 含 小 费：￥4.00']);
  assert.equal(paid.amount, '24.00');
  assert.equal(paid.items[0].amount, '20.00');
  assert.deepEqual(paid.adjustments, [{ kind: 'tip', amount: '4.00' }]);
  for (const lines of [
    ['合计 12.00', '小 费：＿＿＿', '总计 ____'],
    ['应付金额 12.00', '建 议 小 费', '小费 2.40'],
    ['小计 12.00', '小费 2.40', '实付 12.00'],
  ]) {
    const result = read(lines);
    assert.equal(result.tipUnconfirmed, true);
    assert.equal(result.amount, '');
    assert.deepEqual(result.adjustments, []);
  }
  const explicit = read(['小费建议', '２０％ 2.40', '实际支付12.00元']);
  assert.equal(explicit.amount, '12.00');
  assert.deepEqual(explicit.adjustments, []);
});

test('full-width symbols retain currency and amount safeguards', () => {
  const yen = parseReceipt(['合计：￥３，０００'], 'JPY');
  assert.equal(yen.currency, 'JPY');
  assert.equal(yen.amount, '3000.00');
  for (const line of ['订单号 １２３４', '实付：－１２．００', '总计 １２．３', '实付 1 2.00'])
    assert.throws(() => parseReceipt([line], 'CNY'), { code: 'not_recognized', statusCode: 422 });
});

test('browser grayscale samples distinguish a pound sign from a genuine leading digit', () => {
  const rows = [
    '  ####',
    ' ##  ##',
    ' #    #',
    ' #',
    ' #',
    '#####',
    ' #',
    ' #',
    ' #',
    ' #',
    '##',
    '#######',
  ];
  const pixels = Uint8Array.from(
    rows.flatMap((row) => [...row.padEnd(rows.length)].map((c) => (c === '#' ? 20 : 235))),
  );
  const total = (prefix) =>
    parseReceipt(
      receiptLines([
        { text: 'Total', x: 0, y: 0, h: 12 },
        { text: '224.00', prefix, x: 90, y: 0, h: 12 },
      ]),
      'USD',
    );
  assert.equal(total(pixels).currency, 'GBP');
  assert.equal(total(pixels).amount, '24.00');
  assert.equal(total(pixels.fill(220)).amount, '224.00');
});
