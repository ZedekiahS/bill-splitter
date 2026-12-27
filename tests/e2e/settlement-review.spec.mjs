import { test, expect } from '@playwright/test';
import { addExpense, addMember, createLedger, register } from './helpers.mjs';

test('owners distinguish confirming for another payee from their own receipts @mobile', async ({
  page,
}) => {
  await page.goto('/app.html?demo=1#settlements');
  const outgoing = page.locator('.settlement-group').filter({ hasText: 'Zed → 小林' });
  const incoming = page.locator('.settlement-group').filter({ hasText: '小林 → Zed' });
  await expect(incoming.locator('[data-batch-from]')).toHaveText('记录收款');
  await expect(outgoing.locator('[data-batch-from]')).toHaveText('代确认收款');
  await outgoing.locator('[data-batch-from]').click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog.locator('h2')).toHaveText('代确认收款');
  await expect(dialog).toContainText('请先与 小林 核实到账');
  await expect(dialog).toContainText('直接抵扣欠款');
  await expect(dialog.locator('[type=submit]')).toHaveText('确认对方已收到');
  await dialog.locator('.dialog-close').click();
  await outgoing.locator('summary').click();
  await outgoing.locator('[data-expense]').click();
  const debt = dialog.locator('.member-row').filter({ hasText: 'Zed → 小林' });
  await debt.getByRole('button', { name: '代确认收款' }).click();
  await expect(dialog.locator('#payment-form')).toContainText('对方实收金额');
  await expect(dialog).toContainText('请先与 小林 核实到账');
  await dialog.locator('#payment-form [name=amount]').fill('1.00');
  await dialog.getByRole('button', { name: '确认对方已收到' }).click();
  await expect(outgoing.locator('.settlement-amount')).toHaveText('¥30.63');
  await incoming.locator('[data-batch-from]').click();
  await expect(dialog.locator('[type=submit]')).toHaveText('确认已收到');
  await expect(dialog).not.toContainText('代为确认');
});

test('a three-person estimate is separate from recordable balances @mobile', async ({ page }) => {
  await register(page, 'Alice');
  await createLedger(page, '旅行');
  await addMember(page, 'Bob');
  await addExpense(page, { amount: '100', title: '住宿' });
  await addMember(page, 'Carol');
  await page.click('[data-action="new-expense"]');
  const form = page.locator('#expense-form');
  await form.locator('[name=amount]').fill('50');
  await form.locator('[name=title]').fill('车票');
  await form.locator('[name=payer]').selectOption({ label: 'Bob' });
  await form.locator('#participants-clear').click();
  await form.locator('.member-check').filter({ hasText: 'Carol' }).click();
  await form.getByRole('button', { name: '保存账单', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.goto('/app.html#settlements');
  const estimate = page.locator('details.net-estimate');
  await expect(page.locator('.settlement-row')).toHaveCount(1);
  await expect(estimate).toHaveCount(0);
  await page.click('[data-settlement-scope="all"]');
  await expect(page.locator('.settlement-row [data-batch-from]')).toHaveCount(2);
  for (const names of ['Bob → Alice', 'Carol → Bob']) {
    await expect(page.locator('.settlement-row').filter({ hasText: names })).toContainText(
      '¥50.00',
    );
  }
  await expect(
    page.locator('.settlement-row').filter({ hasText: 'Carol → Bob' }).locator('[data-batch-from]'),
  ).toHaveText('代确认收款');
  const summary = estimate.locator('summary');
  await expect(summary).toContainText('净额测算');
  await expect(summary).toContainText('仅供核对');
  await expect(summary).toContainText('无法直接登记');
  await expect(estimate.locator('li')).toBeHidden();
  await summary.click();
  await expect(estimate.locator('li')).toBeVisible();
  await expect(estimate.locator('li')).toContainText('Carol → Alice · ¥50.00 · 无法按此金额登记');
  await expect(estimate.locator('button, form')).toHaveCount(0);
});

test('reversing a partial batch or single payment previews the exact outstanding balance @mobile', async ({
  page,
}) => {
  await register(page, 'Alice');
  await createLedger(page, '合租');
  await addMember(page, 'Bob');
  await addExpense(page, { amount: '60', title: '晚餐' });
  await addExpense(page, { amount: '40', title: '饮料' });
  await page.goto('/app.html#settlements');
  await page.click('.settlement-row [data-batch-from]');
  await page.fill('#batch-payment-form [name=amount]', '35');
  await page.fill('#batch-payment-form [name=date]', '2026-10-02');
  await page.click('#batch-payment-form [type=submit]');
  await expect(page.locator('.settlement-amount')).toHaveText('¥15.00');
  const dialog = page.locator('dialog[open]');
  await page.click('[data-reverse-batch]');
  await expect(dialog).toContainText('Bob → Alice · 2026-10-02 · ¥35.00');
  await expect(dialog).toContainText('待收金额由 ¥15.00 变为 ¥50.00');
  await page.click('#confirm-form [data-action="close-dialog"]');
  await expect(page.locator('.settlement-amount')).toHaveText('¥15.00');
  await page.click('[data-reverse-batch]');
  await page.click('#confirm-form [type=submit]');
  await expect(page.locator('.settlement-amount')).toHaveText('¥50.00');
  await page.click('.settlement-group summary');
  await page.locator('.settlement-group').getByRole('button', { name: '晚餐' }).click();
  await page.click('dialog[open] [data-payment]');
  await page.fill('#payment-form [name=date]', '2026-10-03');
  await page.click('#payment-form [type=submit]');
  await expect(page.locator('.settlement-amount')).toHaveText('¥20.00');
  await page.click('[data-reverse-payment]');
  await expect(dialog).toContainText('Bob → Alice · 2026-10-03 · ¥30.00');
  await expect(dialog).toContainText('待收金额由 ¥20.00 变为 ¥50.00');
  await page.click('#confirm-form [type=submit]');
  await expect(page.locator('.settlement-amount')).toHaveText('¥50.00');
  await expect(page.locator('.journal-row .badge')).toHaveText(['已撤销', '已撤销']);
});
