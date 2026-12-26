import { expect, test } from '@playwright/test';
import { PASSWORD, uniqueEmail } from './helpers.mjs';

test('demo invitations stay in the current browser and cannot be mistaken for shared links @mobile', async ({
  page,
  browser,
}) => {
  await page.goto('/app.html?demo=1#members');
  const banner = page.locator('#demo-notice');
  await expect(banner).toBeInViewport({ ratio: 1 });
  await expect(banner).toContainText('体验账本 · 仅保存在此浏览器');
  await expect(banner.getByRole('link', { name: '登录建账' })).toHaveAttribute(
    'href',
    'index.html',
  );
  await page.selectOption('#language-picker', 'en');
  await expect(banner).toContainText('Demo · Saved in this browser only');
  await page.selectOption('#language-picker', 'zh-CN');
  await page.click('[data-action="account"] >> visible=true');
  await expect(page.locator('dialog[open]')).toContainText('登录后不会自动导入');
  await expect(page.locator('[data-action="departed-statements"]')).toHaveCount(0);
  await page.click('dialog[open] [data-action="close-dialog"]');
  await page.getByRole('button', { name: '预览邀请' }).first().click();
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toContainText('仅可在此浏览器预览');
  await expect(dialog.locator('#invite-url, #copy-invite, a[href*="invite="]')).toHaveCount(0);
  await expect(dialog.getByRole('link', { name: '登录建账' })).toHaveAttribute(
    'href',
    'index.html',
  );
  const opened = page.context().waitForEvent('page');
  await dialog.getByRole('button', { name: '在本机预览' }).click();
  const preview = await opened;
  await expect(preview.locator('#claim-form')).toBeVisible();
  const previewUrl = preview.url();
  const other = await browser.newPage();
  try {
    await other.goto(previewUrl);
    await expect(other.locator('#main-content')).toContainText('请在生成邀请的浏览器中预览');
    await expect(other.locator('#main-content')).not.toContainText('索取新的邀请链接');
    await expect(other.locator('#claim-form')).toHaveCount(0);
    await other.selectOption('#language-picker', 'en');
    await expect(other.locator('#main-content')).toContainText(
      'Use the browser where the invitation was created',
    );
    await expect(other.getByRole('link', { name: 'Back to demo' })).toHaveAttribute(
      'href',
      'app.html?demo=1',
    );
  } finally {
    await other.close();
    await preview.close();
  }
  await dialog.locator('[data-revoke-invite]').click();
  await page.click('#confirm-form [type=submit]');
  await expect(page.locator('#confirm-form')).toBeHidden();
  await expect(page.locator('#toast')).toHaveText('邀请已撤销。');
  await page.goto(previewUrl);
  await expect(page.getByRole('heading', { name: '无法使用这份邀请' })).toBeVisible();
  await expect(page.locator('#claim-form')).toHaveCount(0);
});

test('without email verification saving the recovery code really opens the ledger @mobile', async ({
  page,
}) => {
  await page.route('**/api/auth/config', (route) => route.fulfill({ json: { mail: false } }));
  await page.goto('/index.html?signup=1');
  await page.fill('[name=displayName]', 'NoMail');
  await page.fill('#inputEmail', uniqueEmail('NoMail'));
  await page.fill('#inputPassword', PASSWORD);
  await page.click('#loginButton');
  await page.getByRole('button', { name: '已保存，进入账本' }).click();
  await expect(page).toHaveURL(/app\.html$/);
  await page.locator('#main-content [data-action="new-ledger"]').click();
  await expect(page.locator('#ledger-form [name=title]')).toBeVisible();
});
