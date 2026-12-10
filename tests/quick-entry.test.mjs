import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessCategory, parseSentence, toDraft } from '../public/scripts/quick-entry.mjs';
import { expenseOptions } from '../public/scripts/smart-entry.mjs';

const context = { today: '2026-12-05', memberNames: ['我', '小林', 'Zed', '阿美', '老王'] };
const snapshot = {
  members: [
    { id: 'owner', uid: 'u1', name: '我' },
    { id: 'm1', uid: null, name: '小林' },
    { id: 'm2', uid: null, name: 'Zed' },
    { id: 'm3', uid: null, name: '阿美' },
    { id: 'm4', uid: null, name: '老王' },
    { id: 'm5', uid: null, name: '离开的人', departedAt: '2026-11-01' },
  ],
};

test('sentences yield amount, date, payer, headcount and title', () => {
  const cases = [
    [
      '昨晚火锅 368 我付的 四个人平分',
      {
        title: '火锅',
        amount: '368',
        date: '2026-12-04',
        payerIsMe: true,
        headcount: 4,
        category: 'food',
      },
    ],
    [
      '小林付了打车钱56.5，我和阿美AA',
      {
        title: '打车钱',
        amount: '56.5',
        payerName: '小林',
        participantNames: ['阿美'],
        category: 'transport',
      },
    ],
    [
      '12月1日房租4500 大家平摊',
      { title: '房租', amount: '4500', date: '2026-12-01', everyone: true, category: 'household' },
    ],
    [
      '超市 ¥123.40 老王垫付',
      { title: '超市', amount: '123.40', payerName: '老王', category: 'shopping' },
    ],
    ['午饭 12.30 元', { date: '', amount: '12.30' }],
    ['Coffee 10.25 CNY', { date: '', amount: '10.25' }],
    ['2026.12.01 午饭 12.30 元', { date: '2026-12-01', amount: '12.30' }],
    ['上周五KTV 600 我们五个人', { title: 'KTV', amount: '600', date: '2026-11-27', headcount: 5 }],
    ['12月20日 演唱会门票 880', { date: '2025-12-20', amount: '880', category: 'entertainment' }],
  ];
  for (const [sentence, expected] of cases) {
    const parsed = parseSentence(sentence, context);
    for (const [key, value] of Object.entries(expected))
      assert.deepEqual(parsed[key], value, `${sentence} → ${key}`);
  }
  assert.equal(parseSentence('', context).amount, '');
});

test('drafts map names onto active members and keep balanced items only', () => {
  const four = toDraft(parseSentence('昨晚火锅 368 我付的 四个人平分', context), snapshot, 'u1');
  assert.equal(four.amountCents, 36800);
  assert.equal(four.payerMemberId, 'owner');
  assert.deepEqual(four.participantIds, ['owner'], 'unnamed people are picked in the form');
  assert.equal(four.headcount, 4);

  const all = toDraft(parseSentence('房租 4500 大家平摊 小林付的', context), snapshot, 'u1');
  assert.equal(all.payerMemberId, 'm1');
  assert.deepEqual(all.participantIds, ['owner', 'm1', 'm2', 'm3', 'm4']);

  const receipt = toDraft(
    {
      title: '',
      merchant: '海底捞',
      amount: '100',
      items: [
        { title: '锅底', amount: '40' },
        { title: '肉', amount: '50' },
      ],
    },
    snapshot,
    'u1',
  );
  assert.equal(receipt.title, '海底捞');
  assert.deepEqual(receipt.items, [], 'items that do not add up are dropped');
  assert.equal(receipt.amountCents, 10000);
  assert.equal(guessCategory('Uber to airport'), 'transport');
});

test('a draft opens the expense form as a fresh entry', () => {
  const options = expenseOptions(
    {
      title: '晚餐',
      amountCents: 36800,
      date: '2026-12-04',
      payerMemberId: 'owner',
      participantIds: ['owner', 'm1'],
      category: 'food',
      merchant: '海底捞',
      items: [],
    },
    'entry-1',
  );
  assert.deepEqual(options, {
    entryId: 'entry-1',
    participantIds: ['owner', 'm1'],
    suggestedDate: '2026-12-04',
    initial: {
      title: '晚餐',
      amountCents: 36800,
      payerMemberId: 'owner',
      category: 'food',
      note: '海底捞',
    },
  });
});

test('foreign receipt amounts go to the exchange-rate input, not the ledger amount', () => {
  const receipt = toDraft(
    {
      title: 'Hotel',
      amount: '100',
      currency: 'USD',
      items: [
        { title: 'a', amount: '50' },
        { title: 'b', amount: '50' },
      ],
    },
    snapshot,
    'u1',
  );
  const { initial } = expenseOptions(receipt, 'receipt', 'CNY');
  assert.equal(initial.amountCents, undefined);
  assert.equal(initial.foreignCurrency, 'USD');
  assert.equal(initial.originalAmountCents, 10000);
  assert.equal(initial.items, undefined);
  assert.equal(expenseOptions(receipt, 'same', 'USD').initial.amountCents, 10000);
  assert.throws(() => expenseOptions({ ...receipt, currency: 'XYZ' }, 'other', 'CNY'), /外币/);
});

test('receipt drafts keep dishes and actual tax and tip without adding the tip to an inclusive total', () => {
  const input = {
    amount: '65',
    currency: 'USD',
    items: [{ title: 'Dinner', amount: '50' }],
    adjustments: [
      { kind: 'tax', amount: '3' },
      { kind: 'tax', amount: '2' },
      { kind: 'tip', amount: '10' },
    ],
  };
  const draft = toDraft(input, snapshot, 'u1', { receipt: true });
  for (const ledgerCurrency of ['USD', 'CNY']) {
    const { initial } = expenseOptions(draft, 'receipt', ledgerCurrency);
    assert.equal(initial.receiptTotalCents, 6500);
    assert.equal(initial.adjustments.find((r) => r.kind === 'tax').amountCents, 500);
    assert.equal(initial.items[0].amountCents, 5000);
    assert.equal(initial.adjustments.find((r) => r.kind === 'tip').amountCents, 1000);
  }
  const pending = toDraft({ ...input, tipUnconfirmed: true }, snapshot, 'u1', { receipt: true });
  assert.equal(pending.amountCents, 0);
  assert.ok(pending.tipUnconfirmed);
  assert.ok(!pending.adjustments.some((r) => r.kind === 'tip'));
  const mismatch = toDraft({ ...input, amount: '67' }, snapshot, 'u1', { receipt: true });
  assert.equal(mismatch.items.length, 1);
  assert.equal(mismatch.amountCents, 6700);
});
