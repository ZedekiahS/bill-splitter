import { test, expect } from '@playwright/test';

test.use({ timezoneId: 'UTC' });

test('personal spending and dates fit above filters, budget and mobile navigation @mobile', async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date('2026-09-19T12:00:00Z'));
  await page.goto('/app.html?demo=1#personal');
  const summary = page.locator('#consumption-report .report-total');
  await expect(summary.locator('strong')).toHaveText('¥709.63');
  await expect(summary.locator('p')).toHaveText('5笔账单 · 2026-09-01 — 2026-09-19');
  await expect(summary).toBeInViewport({ ratio: 1 });
  const box = await summary.boundingBox();
  const below = ['.report-filters', '.budget-panel'];
  if (isMobile) below.push('#mobile-nav');
  for (const selector of below) {
    const control = await page.locator(selector).boundingBox();
    expect(box.y + box.height, selector).toBeLessThanOrEqual(control.y);
  }
  await page.locator('[data-report-filter="ledgerId"]').selectOption('demo-dinner');
  await expect(summary.locator('strong')).toHaveText('¥142.00');
  await expect(summary.locator('p')).toHaveText('1笔账单 · 2026-09-01 — 2026-09-19');
  await page.locator('[data-report-view="history"]').click();
  await expect(summary.locator('strong')).toHaveText('¥142.00');
  await expect(page.locator('#report-rows')).toContainText('周五火锅');
  await expect(page.locator('#personal-budget')).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.selectOption('#language-picker', 'en');
  const category = page.locator('[data-report-filter="category"]');
  await expect(category.locator('option:checked')).toHaveText('All');
  await expect(page.locator('[data-report-filter="ledgerId"]')).toHaveValue('demo-dinner');
});
