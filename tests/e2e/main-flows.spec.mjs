import { test, expect } from '@playwright/test';
import { addExpense, addMember, createLedger, register } from './helpers.mjs';

test('a new account creates a ledger, adds a member and splits an expense @mobile', async ({
  page,
}) => {
  await register(page, 'Alice');
  await createLedger(page, '合租生活');
  await addMember(page, 'Bob');
  await addExpense(page, { amount: '100', title: '周末火锅' });
  await page.goto('/app.html#overview');
  await expect(page.getByText('¥50.00').first()).toBeVisible();
  await page.goto('/app.html#expenses');
  await expect(page.getByText('周末火锅')).toBeVisible();
});

test('an invited friend claims a member, is approved and the owner records repayment', async ({
  browser,
}) => {
  const owner = await (await browser.newContext()).newPage();
  const friend = await (await browser.newContext()).newPage();
  await register(owner, 'Owner');
  await createLedger(owner, '旅行');
  await addMember(owner, 'Friend');
  await addExpense(owner, { amount: '80', title: '车票' });

  await owner.goto('/app.html#members');
  await owner.locator('[data-invite-member]').first().click();
  const link = await owner.locator('#invite-url').inputValue();
  await owner.click('dialog[open] [data-action="close-dialog"]');

  await register(friend, 'Friend');
  await friend.goto(link);
  await friend.locator('#claim-form [type=submit]').click();
  await expect(friend.getByText('认领申请已提交')).toBeVisible();

  await owner.goto('/app.html#members');
  await owner.reload();
  await owner.getByRole('button', { name: '核对本人后批准' }).click();
  await owner.getByRole('button', { name: '确认并批准' }).click();
  await expect(owner.getByText('核对本人后批准')).toHaveCount(0);

  await friend.goto('/app.html');
  await expect(friend.locator('#ledger-picker')).toContainText('旅行');
  await expect(friend.getByText('车票').first()).toBeVisible();

  await owner.goto('/app.html#overview');
  await expect(owner.getByText('¥40.00').first()).toBeVisible();
  await owner.goto('/app.html#settlements');
  await owner.getByRole('button', { name: '记录收款' }).first().click();
  const dialog = owner.locator('dialog[open]');
  await dialog.locator('[type=submit]').last().click();
  await expect(owner.locator('dialog[open]')).toHaveCount(0);
  await owner.goto('/app.html#overview');
  await expect(owner.getByText('¥40.00')).toHaveCount(0);
});

test('account settings change the display name', async ({ page }) => {
  await register(page, 'Carol');
  await page.click('[data-action="account"] >> visible=true');
  await page.click('[data-action="account-profile"]');
  await page.fill('#account-profile-form [name=displayName]', 'Caroline');
  await page.click('#account-profile-form [type=submit]');
  await expect(page.getByText('称呼已更新。')).toBeVisible();
  await expect(page.locator('#account-name')).toHaveText('Caroline');
});
