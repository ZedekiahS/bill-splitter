import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { addExpense, addMember, createLedger, register } from './helpers.mjs';

const axeSource = readFileSync(
  createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
  'utf8',
);
test.use({ bypassCSP: true });

async function violations(page) {
  // Let dialog entrance transitions finish so colors are measured at rest.
  await page.waitForTimeout(400);
  await page.evaluate(axeSource);
  return page.evaluate(async () => {
    const result = await globalThis.axe.run(document, {
      runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'best-practice'],
    });
    return result.violations.map(
      (v) =>
        `${v.id}: ${v.nodes.map((n) => n.target.join(' ') + ' ' + (n.any[0]?.message || '')).join(', ')}`,
    );
  });
}

for (const colorScheme of ['light', 'dark'])
  test(`main views have no axe violations in the ${colorScheme} theme`, async ({ browser }) => {
    const page = await (await browser.newContext({ colorScheme, bypassCSP: true })).newPage();
    await page.goto('/index.html');
    expect(await violations(page), 'sign-in').toEqual([]);
    await register(page, `A11y ${colorScheme}`);
    await createLedger(page, '无障碍检查');
    await addMember(page, 'Bo');
    await addExpense(page, { amount: '42', title: '午饭' });
    for (const view of ['overview', 'expenses', 'settlements', 'members']) {
      await page.goto(`/app.html#${view}`);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(`#primary-nav [data-view="${view}"]`)).toHaveAttribute(
        'aria-current',
        'page',
      );
      expect(await violations(page), view).toEqual([]);
    }
    for (const [view, title, amount] of [
      ['personal', '我的消费', '¥21.00'],
      ['project-stats', '项目统计', '¥42.00'],
    ]) {
      await page.goto(`/app.html#${view}`);
      const content = page.locator('#main-content');
      await expect(content.getByRole('heading', { name: title, exact: true })).toBeVisible();
      const report = content.locator('#consumption-report:not([aria-busy="true"])');
      await expect(report).toBeVisible();
      await expect(report).toContainText(amount);
      if (view === 'personal') {
        expect(await violations(page), view).toEqual([]);
        await report.getByRole('button', { name: '查看历史明细' }).click();
      }
      await expect(report.locator('#report-details')).toContainText('午饭');
      expect(await violations(page), view === 'personal' ? 'personal history' : view).toEqual([]);
    }
    await page.goto('/app.html#overview');
    await page.click('[data-action="new-expense"] >> visible=true');
    expect(await violations(page), 'new expense dialog').toEqual([]);
    await page.keyboard.press('Escape');
    await page.click('[data-action="account"] >> visible=true');
    expect(await violations(page), 'account dialog').toEqual([]);
  });
