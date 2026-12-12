import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReceipt, receiptLines } from '../server/receipt-ocr.mjs';
import { toDraft } from '../public/scripts/quick-entry.mjs';
import { itemizedShares } from '../public/scripts/expense-features.mjs';

const read = (lines) => parseReceipt(lines, 'CAD');
test('aligns right-aligned prices and reads a card slip without adding its tip twice', () => {
  const lines = receiptLines([
    { text: 'AMOUNT', x: 20, y: 10, h: 10 },
    { text: 'TIP', x: 20, y: 30, h: 10 },
    { text: 'TOTAL', x: 20, y: 50, h: 10 },
    { text: '$12.00', x: 140, y: 9, h: 11 },
    { text: '$1.80', x: 145, y: 30, h: 10 },
    { text: '$13.80', x: 138, y: 69, h: 16 },
  ]);
  const result = read(lines);
  const draft = toDraft(result, { members: [{ id: 'owner', uid: 'u' }] }, 'u', { receipt: true });
  assert.equal(draft.currency, 'CAD');
  assert.equal(draft.amountCents, 1380);
  assert.deepEqual(draft.adjustments, [{ kind: 'tip', amountCents: 180, mode: 'proportional' }]);
  assert.equal(itemizedShares(draft.items, draft.adjustments).amountCents, 1380);
});
test('preserves reconciling items and explicit tax; skips suggestions after final payment', () => {
  const r = read([
    'Coffee $8.00',
    'Biscuit $2.00',
    'Subtotal $10.00',
    'Tax $1.00',
    'Gratuity $2.00',
    'Total $13.00',
    'Suggested Tips',
    '20% $2.20',
  ]);
  assert.equal(r.amount, '13.00');
  assert.deepEqual(r.items, [
    { title: 'Coffee', amount: '8.00' },
    { title: 'Biscuit', amount: '2.00' },
  ]);
  assert.deepEqual(r.adjustments, [
    { kind: 'tip', amount: '2.00' },
    { kind: 'tax', amount: '1.00' },
  ]);
  const included = read(['Total $24.00', 'Tip included: $4.00']);
  assert.equal(included.amount, '24.00');
  assert.equal(included.items[0].amount, '20.00');
});
test('requires confirmation for mismatching totals, an open tip or unaccepted suggestions', () => {
  for (const lines of [
    ['Amount $12.00', 'TIP $2.00', 'TOTAL $13.00'],
    ['Total $12.00', 'Tip ______', 'TOTAL ____'],
    ['Total $12.00', 'Tip S.illegible'],
    ['Subtotal $12.00', 'Total $12.00', 'Suggested tips', 'Tip $2.40'],
    ['Amount $12.00', 'Tip $2.00', 'Total $14.00', 'Amount paid $15.00'],
  ]) {
    const r = read(lines);
    assert.equal(r.tipUnconfirmed, true);
    assert.equal(r.amount, '');
    assert.ok(!r.adjustments.some((a) => a.kind === 'tip'));
  }
  assert.equal(read(['Total paid $12.00', 'Suggested tips', 'Tip $2.40']).amount, '12.00');
  assert.throws(
    () => read(['WELCOME', 'ORDER #123']),
    (err) => err.status === 422 || err.statusCode === 422,
  );
});

test('requires confirmation when an open tip follows the printed grand total', () => {
  for (const label of ['Grand Total', 'Final Total']) {
    const open = read([label + ' $12.00', 'Tip ______', 'Total ______']);
    assert.equal(open.tipUnconfirmed, true);
    assert.equal(open.amount, '');
    const settled = read([label + ' $12.00', 'Tip $2.00', 'Total $14.00']);
    assert.equal(settled.tipUnconfirmed, false);
    assert.equal(settled.amount, '14.00');
    assert.equal(read(['Amount $12.00', 'Tip $2.00', label + ' $14.00']).amount, '14.00');
  }
});

test('reads printed pound and euro symbols before using the selected fallback currency', () => {
  for (const [value, code] of [
    ['£24.00', 'GBP'],
    ['€ 24.00', 'EUR'],
    ['$24.00', 'CAD'],
    ['USD 24.00', 'USD'],
  ]) {
    const result = read(['Total ' + value]);
    assert.equal(result.amount, '24.00');
    assert.equal(result.currency, code);
  }
});

test('repairs ambiguous Windows amount prefixes only when the pixels show a pound sign', () => {
  // One square sample from the beginning of an OCR word, as sent by windows-ocr.ps1.
  const sample = (rows) =>
    Buffer.from(
      rows.flatMap((row) => [...row.padEnd(rows.length)].map((c) => (c === '#' ? 20 : 235))),
    ).toString('base64');
  const pound = sample([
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
  ]);
  const two = sample([
    '  ####',
    ' ##  ##',
    ' #    #',
    '      #',
    '     ##',
    '    ##',
    '   ##',
    '  ##',
    ' ##',
    '##',
    '##',
    '#######',
  ]);
  const euro = sample([
    '  ####',
    ' ##  ##',
    ' #',
    ' #',
    '######',
    ' #',
    '######',
    ' #',
    ' #',
    ' #    #',
    ' ##  ##',
    '  ####',
  ]);
  const total = (text, prefix) => {
    const lines = receiptLines([
      { text: 'Total', x: 0, y: 0, h: 12 },
      { text, prefix, x: 90, y: 0, h: 12 },
    ]);
    const { currency, amount } = read(lines);
    return [currency, amount];
  };
  for (const text of ['224.00', '€24.00', 'E24.OO']) {
    assert.deepEqual(total(text, pound), ['GBP', '24.00']);
  }
  assert.deepEqual(total('E19.50', pound), ['GBP', '19.50']);
  assert.deepEqual(total('€24.00', euro), ['EUR', '24.00']);
  for (const prefix of [two, undefined, Buffer.alloc(144, 220).toString('base64')]) {
    assert.deepEqual(total('224.00', prefix), ['CAD', '224.00']);
  }
  assert.deepEqual(total('GBP 224.00'), ['GBP', '224.00']);
});
