import { test, expect } from '@playwright/test';

test('English template and ledger export controls fit narrow screens @mobile', async ({ page }) => {
  await page.goto('/app.html?demo=1#expenses');
  await page.selectOption('#language-picker', 'en');
  await page.locator('[data-expense-tab="templates"]').click();

  const heading = page.locator('.plan-section .section-heading');
  const create = heading.getByRole('button', { name: 'New template' });
  const download = page.getByRole('button', { name: /Download ledger JSON/ });
  for (const width of [320, 360, 1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
    for (const name of ['View archived', 'Back to templates']) {
      await expect(create).toBeInViewport({ ratio: 1 });
      expect(await heading.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      await heading.getByRole('button', { name }).click();
    }
    await page.locator('[data-action="ledger-options"]').click();
    await expect(download).toBeInViewport({ ratio: 1 });
    expect(await download.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.locator('dialog[open] [data-action="close-dialog"]').click();
  }
});
