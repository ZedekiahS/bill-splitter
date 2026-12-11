import budgetMessages from '../public/scripts/budget-messages.mjs';
import refundMessages from '../public/scripts/refund-messages.mjs';
import analyticsMessages from '../public/scripts/analytics-messages.mjs';
import accountMessages from '../public/scripts/account-messages.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { settlementText } from '../public/scripts/ledger-core.mjs';
import { loginMessages, authErrorSource } from '../public/scripts/login-messages.mjs';
import featureMessages from '../public/scripts/feature-messages.mjs';
import { appModules } from './app-source.mjs';

const saved = new Map([['bill-splitter-ledger-demo-v1', 'unchanged ledger data']]);
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
  },
});
const { t, registerMessages, setLanguage, getLanguage, formatDate, translateError } =
  await import('../public/scripts/i18n.mjs');
registerMessages(loginMessages);
registerMessages(budgetMessages);
registerMessages(featureMessages);
registerMessages(refundMessages);
registerMessages(analyticsMessages);

test('language selection persists across page loads without changing ledger data', async () => {
  assert.equal(getLanguage(), 'zh-CN');
  setLanguage('en');
  assert.equal(t('新建账本'), 'New ledger');
  const reloaded = await import('../public/scripts/i18n.mjs?reload');
  assert.equal(reloaded.getLanguage(), 'en');
  assert.equal(saved.get('bill-splitter-ledger-demo-v1'), 'unchanged ledger data');
  setLanguage('unsupported');
  assert.equal(getLanguage(), 'en');
  setLanguage('zh-CN');
  assert.equal(t('新建账本'), '新建账本');
});

test('storage restrictions do not prevent switching the current page', async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('disabled');
    },
  });
  const isolated = await import('../public/scripts/i18n.mjs?no-storage');
  isolated.setLanguage('en');
  assert.equal(isolated.t('新建账本'), 'New ledger');
});

test('expense counts use the English singular for one and preserve Chinese counts', async () => {
  const { default: appMessages } = await import('../public/scripts/app-messages.mjs');
  registerMessages(appMessages);
  for (const [language, expected] of [
    ['en', ['0 expenses', '1 expense', '2 expenses']],
    ['zh-CN', ['0笔账单', '1笔账单', '2笔账单']],
  ]) {
    setLanguage(language);
    assert.deepEqual(
      [0, 1, 2].map((count) => t('{count}笔账单', { count })),
      expected,
    );
  }
});

test('placeholder values remain literal and calendar dates do not shift across time zones', () => {
  registerMessages({ '邀请{name}': 'Invite {name}' });
  setLanguage('en');
  assert.equal(t('邀请{name}', { name: '小林 {name}' }), 'Invite 小林 {name}');
  assert.equal(formatDate('2026-09-18'), 'Sep 18');
  setLanguage('zh-CN');
  assert.equal(formatDate('2026-09-18'), '9月18日');
});

test('validation and account errors use the selected language without raw service details', () => {
  setLanguage('en');
  assert.equal(
    translateError(new Error('账本名称不能为空，且不能超过 120 个字。')),
    'Ledger name is required and must be no more than 120 characters.',
  );
  assert.match(
    translateError(new Error('分摊金额合计不足账单金额，请补齐后保存。')),
    /Allocate the remainder/,
  );
  assert.equal(
    t(authErrorSource({ code: 'auth/wrong-password' })),
    'The email or password is incorrect. Try again.',
  );
  assert.equal(
    translateError(new Error('Firebase internal failure: secret details')),
    'Could not save. Please try again.',
  );
});

test('English settlement export preserves names, expense titles, cents and input records', () => {
  const snapshot = {
    ledger: { title: '周末小账', currency: 'CNY' },
    members: [
      { id: 'a', name: '小林' },
      { id: 'b', name: 'Zed' },
    ],
    payments: [],
    expenses: [
      {
        title: '晚餐 Dinner',
        date: '2026-09-18',
        id: 'e1',
        status: 'active',
        payerMemberId: 'b',
        amountCents: 1001,
        shares: { a: 500, b: 501 },
        repaid: { a: 0, b: 0 },
      },
    ],
  };
  const before = JSON.stringify(snapshot);
  const statement = settlementText(snapshot, 'en');
  assert.match(statement, /Settlement statement/);
  assert.match(statement, /小林 → Zed: ¥5\.00 \(晚餐 Dinner · 2026-09-18\)/);
  assert.match(statement, /not a payment receipt/);
  assert.match(settlementText(snapshot), /待结算清单/);
  assert.equal(JSON.stringify(snapshot), before);
});

test('all shared-ledger source messages and login labels have English translations', async () => {
  const { default: appMessages } = await import('../public/scripts/app-messages.mjs');
  registerMessages(appMessages);
  registerMessages(accountMessages);
  setLanguage('en');
  const sources = await Promise.all(
    [
      'budget-view.mjs',
      'refund-entry.mjs',
      'consumption-view.mjs',
      'membership-view.mjs',
      'account-settings.mjs',
      'payment-codes.mjs',
      'reminder-settings.mjs',
      'smart-entry.mjs',
      'trip-mode.mjs',
      'expense-discussion.mjs',
      'csv-import-view.mjs',
      'family-view.mjs',
      ...appModules,
      'participant-tools.mjs',
      'participant-groups.mjs',
      'expense-entry.mjs',
      'expense-fx.mjs',
      'expense-history-view.mjs',
      'receipt-viewer.mjs',
    ].map((file) => readFile(new URL(`../public/scripts/${file}`, import.meta.url), 'utf8')),
  );
  const keys = sources.flatMap((source) =>
    [...source.matchAll(/\bt\((['"])(.*?)\1/g)].map((match) => match[2]),
  );
  const login = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  keys.push(...[...login.matchAll(/data-i18n="([^"]+)"/g)].map((match) => match[1]));
  const missing = [...new Set(keys)].filter((key) => /[\u4e00-\u9fff]/.test(t(key)));
  assert.deepEqual(missing, []);
});

test('item, receipt and recurring-expense errors retain actionable English messages', async () => {
  setLanguage('en');
  for (const source of [
    '条目名称不能为空，且不能超过 120 个字。',
    '条目合计或分摊金额与账单不一致，请重新核对。',
    '每份收据不能超过 200 KB。',
    '请选择有效的 JPG、PNG、WebP 图片或 PDF 收据。',
    '只有模板创建者或账本管理员可以管理此模板。',
    '这期账单已经处理，请刷新账本。',
  ]) {
    assert.equal(translateError(new Error(source)), featureMessages[source]);
    assert.doesNotMatch(translateError(new Error(source)), /[\u4e00-\u9fff]/);
  }
  assert.equal(t('移除收据 {name}', { name: '收据 {name}.pdf' }), 'Remove receipt 收据 {name}.pdf');
  const sources = await Promise.all(
    [
      'personal-budget.mjs',
      'expense-refunds.mjs',
      'expense-analytics.mjs',
      'expense-entry.mjs',
      'expense-fx.mjs',
      'exchange-rate.mjs',
      'participant-tools.mjs',
      'participant-groups.mjs',
      'expense-features.mjs',
      'receipt-files.mjs',
      'ledger-store.mjs',
      'ledger-domain.mjs',
      'api-store.mjs',
      'expense-drafts.mjs',
      'ledger-export.mjs',
    ].map((file) => readFile(new URL(`../public/scripts/${file}`, import.meta.url), 'utf8')),
  );
  const errors = [
    ...new Set(
      sources.flatMap((source) =>
        [...source.matchAll(/\bError\((['"])(.*?)\1/g)].map((match) => match[2]),
      ),
    ),
  ];
  const internal = new Set([
    '请明确选择 demo 或 cloud 模式。',
    '浏览器不支持本地演示存储。',
    'Firebase 尚未配置，请使用演示模式或配置真实服务。',
  ]);
  assert.deepEqual(
    errors.filter((source) => !internal.has(source) && /[\u4e00-\u9fff]/.test(t(source))),
    [],
  );
});

test('zero net balance does not claim opposing unpaid expenses are settled', () => {
  const snapshot = {
    ledger: { title: 'Dinner', currency: 'CNY' },
    members: [
      { id: 'a', name: 'Alice' },
      { id: 'b', name: 'Bob' },
    ],
    payments: [],
    expenses: [
      {
        id: 'one',
        title: 'Lunch',
        date: '2026-11-11',
        status: 'active',
        payerMemberId: 'a',
        amountCents: 10000,
        shares: { b: 10000 },
        repaid: {},
      },
      {
        id: 'two',
        title: 'Dinner',
        date: '2026-11-11',
        status: 'active',
        payerMemberId: 'b',
        amountCents: 10000,
        shares: { a: 10000 },
        repaid: {},
      },
    ],
  };
  const english = settlementText(snapshot, 'en');
  assert.match(english, /Bob → Alice: ¥100.00/);
  assert.match(english, /Alice → Bob: ¥100.00/);
  assert.match(english, /Alice: Net balance ¥0.00/);
  assert.match(english, /Bob: Net balance ¥0.00/);
  assert.doesNotMatch(english, /Settled/);
  assert.match(settlementText(snapshot, 'zh-CN'), /Alice：已平衡 ¥0.00/);
  snapshot.expenses[0].repaid.b = 10000;
  snapshot.expenses[1].repaid.a = 10000;
  assert.match(settlementText(snapshot, 'en'), /No outstanding repayments/);
});
