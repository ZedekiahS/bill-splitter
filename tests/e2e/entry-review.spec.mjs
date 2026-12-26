import { test, expect } from '@playwright/test';
import { createLedger, register } from './helpers.mjs';

test('add people beside the selection count and read the first expense on a short screen @mobile', async ({
  page,
}) => {
  await register(page, '李明');
  await createLedger(page, '共同开销');
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/app.html#expenses');
  await page.locator('.page-actions [data-action="new-expense"]').click();
  const form = page.locator('#expense-form');
  const add = form.getByRole('button', { name: '加人', exact: true });
  const name = form.locator('[name=inlineMemberName]');
  await form.locator('[name=amount]').fill('100');
  await form.locator('[name=title]').fill('午餐');
  await expect(form.locator('#participant-count')).toHaveText('已选 1 人');
  await expect(add).toBeInViewport({ ratio: 1 });
  await add.click();
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport({ ratio: 1 });
  await expect(form.locator('#batch-member-tools > summary')).toBeVisible();
  await expect(form.locator('#saved-group-tools > summary')).toBeVisible();
  await name.fill('小林');
  await form.locator('#entry-add-member').click();
  await expect(form.locator('#participant-count')).toHaveText('已选 2 人');
  await expect(name).toBeFocused();
  await form.locator('#entry-members-done').click();
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(form.locator('.entry-save-summary')).toBeHidden();
  await expect(form.locator('#split-preview')).toContainText('待收回 ¥50.00');

  await page.setViewportSize({ width: 390, height: 844 });
  const summary = form.locator('.entry-save-summary');
  await expect(summary).toHaveText('2 人 · 垫付人待收 ¥50.00');
  await expect(summary).toBeInViewport({ ratio: 1 });
  await form.getByRole('button', { name: '保存账单', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 568 });
  await page.reload();
  const amount = page
    .locator('#expense-results .expense-row')
    .first()
    .locator('.expense-amount strong');
  await expect(amount).toHaveText('¥100.00');
  await expect(amount).toBeInViewport({ ratio: 1 });
  const rect = await amount.boundingBox();
  const nav = await page.locator('.mobile-nav').boundingBox();
  expect(rect.y + rect.height).toBeLessThan(nav.y);
  await expect(page.locator('#expense-search')).toBeInViewport();
  await page.locator('[data-action="toggle-expense-filters"]').click();
  await expect(page.locator('#advanced-expense-filters')).toBeVisible();
});
