import { test, expect } from '@playwright/test';
import {
  addExpense,
  addMember,
  createLedger,
  PASSWORD,
  register,
  setEmailCode,
  uniqueEmail,
} from './helpers.mjs';

test('a new account creates a ledger, adds a member and splits an expense @mobile', async ({
  page,
}) => {
  await register(page, 'Alice');
  await createLedger(page, '合租生活');
  await addMember(page, 'Bob');
  await addExpense(page, { amount: '100', title: '周末火锅' });
  await page.goto('/app.html#overview');
  await expect(page.getByText('¥50.00').first()).toBeVisible();
  await expect(page.getByText('转账后，由收款人或账本管理员确认到账。')).toBeVisible();
  await page.locator('#language-picker').selectOption('en');
  await expect(
    page.getByText('After the transfer, the recipient or ledger owner confirms receipt.'),
  ).toBeVisible();
  await page.locator('#language-picker').selectOption('zh-CN');
  await page.goto('/app.html#expenses');
  await expect(page.getByText('周末火锅')).toBeVisible();
  const filters = page.locator('#advanced-expense-filters');
  await expect(filters).toBeHidden();
  await page.locator('[data-action="toggle-expense-filters"]').click();
  await expect(filters).toBeVisible();
});

const QR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('an invited friend claims a member, is approved and the owner records repayment', async ({
  browser,
}) => {
  const owner = await (await browser.newContext()).newPage();
  const friend = await (
    await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
  ).newPage();
  await register(owner, 'Owner');
  await createLedger(owner, '旅行');
  const transfer = owner.locator('[data-action="transfer-ownership"]');
  await expect(owner.locator('.member-row')).toHaveCount(1);
  await expect(transfer).toHaveCount(0);
  await expect(owner.locator('#demo-notice')).toBeHidden();
  await addMember(owner, 'Friend');
  await expect(transfer).toHaveCount(0);
  await expect(owner.locator('.members-grid .side-column')).toHaveCount(0);
  await addExpense(owner, { amount: '80', title: '车票' });

  await owner.goto('/app.html#members');
  await owner.locator('[data-invite-member]').first().click();
  const link = await owner.locator('#invite-url').inputValue();
  await expect(owner.locator('#copy-invite')).toBeVisible();
  await expect(owner.locator('#preview-invite')).toHaveCount(0);
  expect(new URL(link).searchParams.has('demo')).toBe(false);
  await owner.click('dialog[open] [data-action="close-dialog"]');

  // A paused invitation must explain the archive before asking a visitor to sign up.
  await owner.click('[data-action="ledger-options"]');
  await owner.click('dialog[open] [data-action="archive-ledger"]');
  await owner.click('#confirm-form [type=submit]');
  await expect(owner.locator('.ledger-archive-status')).toBeVisible();
  await friend.goto(link);
  await expect(friend.locator('#main-content')).toContainText('账本已归档');
  await expect(friend.getByRole('link', { name: '注册后申请加入' })).toHaveCount(0);
  await expect(friend.locator('#main-content')).not.toContainText('索取新的邀请链接');
  await owner.click('.ledger-archive-status [data-action="restore-ledger"]');
  await owner.click('#confirm-form [type=submit]');
  await expect(owner.locator('.ledger-archive-status')).toHaveCount(0);

  // The link says who sent it before asking for an account.
  await friend.goto(link);
  await expect(friend.getByText('Owner 邀请你以「Friend」的身份加入账本「旅行」。')).toBeVisible();
  await expect(friend.locator('.topbar-actions button:visible')).toHaveCount(0);
  await expect(friend.locator('#language-picker')).toBeVisible();
  await friend.getByRole('link', { name: '注册后申请加入' }).click();
  await expect(friend.getByText('Owner 邀请你以「Friend」的身份加入账本「旅行」。')).toBeVisible();
  await expect(friend.getByText('至少 10 个字符。')).toBeVisible();
  await expect(friend.locator('.login-demo')).toBeHidden();
  await friend.fill('[name=displayName]', 'Friend');
  await friend.fill('#inputEmail', uniqueEmail('Friend'));
  await friend.fill('#inputPassword', PASSWORD);
  await friend.getByRole('button', { name: '显示密码' }).click();
  await expect(friend.locator('#inputPassword')).toHaveAttribute('type', 'text');
  await friend.click('#loginButton');
  await friend.getByRole('button', { name: '复制恢复码' }).click();
  await expect(friend.locator('#copy-status')).toHaveText('恢复码已复制。');
  const copied = await friend.evaluate(() => navigator.clipboard.readText());
  await expect(friend.getByRole('textbox', { name: '恢复码' })).toHaveValue(copied);
  await friend.getByRole('button', { name: '已保存，下一步' }).click();
  await friend.getByRole('button', { name: '以后再说' }).click();
  await expect(friend.getByText('确认这是我')).toBeVisible();
  await expect(friend.locator('#ledger-picker')).toBeHidden();
  await expect(friend.locator('[data-action="ledger-options"]')).toBeHidden();
  await expect(friend.locator('[data-action="refresh"]')).toBeVisible();
  await friend.getByRole('button', { name: '申请加入', exact: true }).click();
  await expect(friend.getByText('加入申请已提交')).toBeVisible();
  await expect(friend.locator('#claim-form')).toHaveCount(0);
  await expect(friend.getByText('车票')).toHaveCount(0);

  await owner.goto('/app.html#members');
  await owner.reload();
  await expect(owner.getByRole('heading', { name: '加入申请' })).toBeVisible();
  await expect(transfer).toHaveCount(0);
  await owner.getByRole('button', { name: '核对本人后批准' }).click();
  await owner.getByRole('button', { name: '确认并批准' }).click();
  await expect(owner.getByText('核对本人后批准')).toHaveCount(0);
  await expect(owner.locator('.members-grid .side-column')).toHaveCount(0);
  await expect(transfer).toBeVisible();
  await transfer.click();
  await expect(owner.locator('[name=newOwner] option')).toHaveText(['请选择成员', 'Friend']);
  await owner.click('dialog[open] [data-action="close-dialog"]');

  await friend.goto('/app.html');
  await expect(friend.locator('#ledger-picker')).toContainText('旅行');
  await expect(friend.locator('#ledger-picker')).toBeVisible();
  await expect(friend.locator('[data-action="ledger-options"]')).toBeVisible();
  await expect(friend.getByText('车票').first()).toBeVisible();
  await expect(friend.getByText('转账后，由收款人或账本管理员确认到账。')).toBeVisible();

  // The friend owes the owner, so the owner's payment code appears on the friend's settlement page.
  await owner.click('[data-action="account"] >> visible=true');
  await owner.click('[data-action="account-payment-codes"]');
  await owner.click('[data-payment-code-edit="wechat"]');
  await owner.setInputFiles('#payment-code-form [name=image]', {
    name: 'wechat.png',
    mimeType: 'image/png',
    buffer: QR_PNG,
  });
  await owner.click('#payment-code-form [type=submit]');
  await expect(owner.locator('dialog[open] [data-payment-code-remove="wechat"]')).toBeVisible();
  await owner.click('dialog[open] [data-action="close-dialog"]');

  await friend.goto('/app.html#settlements');
  await friend.getByRole('button', { name: '看收款码' }).click();
  await expect(friend.locator('dialog[open]')).toContainText('¥40.00');
  const code = friend.locator('dialog[open] .payment-code img');
  await expect(code).toHaveAttribute('alt', /微信收款码/);
  await expect.poll(() => code.evaluate((img) => img.complete && img.naturalWidth)).toBe(1);
  await friend.click('dialog[open] [data-action="close-dialog"]');

  // The owner's open page picks up the report without a reload.
  await owner.goto('/app.html#settlements');
  // The friend says they paid, withdraws it, and says so again.
  for (const last of [false, true]) {
    await friend.getByRole('button', { name: '我已转账' }).click();
    await expect(friend.locator('#report-paid-form [name=amount]')).toHaveValue('40.00');
    await friend.locator('#report-paid-form [type=submit]').click();
    await expect(friend.getByText('已告诉对方你转了 ¥40.00')).toBeVisible();
    await expect(friend.getByRole('button', { name: '我已转账' })).toBeHidden();
    if (last) continue;
    await friend.getByRole('button', { name: '撤回' }).click();
    await expect(friend.getByRole('button', { name: '我已转账' })).toBeVisible();
  }

  await expect(owner.getByText('Friend 说已转来 ¥40.00')).toBeVisible({ timeout: 20_000 });
  await owner.goto('/app.html#overview');
  await expect(owner.getByText('¥40.00').first()).toBeVisible();
  await expect(owner.getByText('Friend 说已转给 Owner ¥40.00')).toBeVisible();
  await owner.getByRole('button', { name: '确认收到' }).click();
  const dialog = owner.locator('dialog[open]');
  await dialog.locator('[type=submit]').last().click();
  await expect(owner.locator('dialog[open]')).toHaveCount(0);
  await owner.goto('/app.html#overview');
  await expect(owner.locator('.balance-strip .balance-amount').first()).toHaveText('¥0.00');
  await expect(owner.getByText('已结清').first()).toBeVisible();
  await expect(owner.getByText('转账后，由收款人或账本管理员确认到账。')).toHaveCount(0);
});

test('account settings change the display name', async ({ page }) => {
  await register(page, 'Carol');
  await createLedger(page, '日常');
  await page.click('[data-action="account"] >> visible=true');
  await page.click('[data-action="account-profile"]');
  await page.fill('#account-profile-form [name=displayName]', 'Caroline');
  await page.click('#account-profile-form [type=submit]');
  await expect(page.getByText('称呼已更新。')).toBeVisible();
  await expect(page.getByText('已同步到 1 个账本。')).toBeVisible();
  await expect(page.locator('#account-name')).toHaveText('Caroline');
  await expect(page.locator('#main-content').getByText('Caroline').first()).toBeAttached();

  await page.click('dialog[open] [data-action="close-dialog"]');
  await page.click('[data-action="account"] >> visible=true');
  await page.click('[data-action="account-reminders"]');
  await expect(page.getByText('服务器还没有开启推送通知。')).toBeVisible();
  await page.selectOption('#reminder-form [name=overdueDays]', '14');
  await page.click('#reminder-form [type=submit]');
  await expect(page.getByText('提醒设置已保存。')).toBeVisible();
  await expect(page.locator('#reminder-form [name=overdueDays]')).toHaveValue('14');
});

test('email codes verify a new account and later reset its password @mobile', async ({ page }) => {
  const email = uniqueEmail('Mail');
  await page.goto('/index.html');
  await page.click('#signupButton');
  await page.fill('[name=displayName]', 'Mail');
  await page.fill('#inputEmail', email);
  await page.fill('#inputPassword', PASSWORD);
  await page.click('#loginButton');
  await page.getByRole('button', { name: '已保存，下一步' }).click();
  await expect(page.locator('#resendVerifyCode')).toContainText('秒后可重新发送');
  await setEmailCode(email, 'verify', '123456');
  await page.fill('#verifyEmailForm [name=code]', '654321');
  await page.click('#verifyEmailForm [type=submit]');
  await expect(page.getByText('验证码不正确或已过期')).toBeVisible();
  await page.fill('#verifyEmailForm [name=code]', '123456');
  await page.click('#verifyEmailForm [type=submit]');
  await page.waitForURL(/app\.html/);
  await page.click('[data-action="account"] >> visible=true');
  await expect(page.locator('.account-status')).toHaveText('已验证');
  await page.click('#sign-out');
  await page.waitForURL(/index\.html/);

  await page.click('#recoverButton');
  await page.fill('#inputEmail', email);
  await page.click('#sendResetCode');
  await expect(page.locator('#login-error')).toContainText('如果这个邮箱已注册');
  await expect(page.locator('#sendResetCode')).toBeDisabled();
  await setEmailCode(email, 'reset', '246810');
  await page.fill('[name=emailCode]', '246810');
  await page.fill('#inputPassword', 'Brand-new-password-1');
  await page.click('#loginButton');
  await expect(page.locator('#login-error')).toContainText('密码已更新');
  // A half-typed code left in the hidden field does not block signing in.
  await page.click('#recoverButton');
  await page.fill('[name=emailCode]', '123');
  await page.click('#recoverButton');
  await page.fill('#inputPassword', 'Brand-new-password-1');
  await page.click('#loginButton');
  await page.waitForURL(/app\.html/);
});

test('smart entry turns a sentence into a pre-filled expense form', async ({ page }) => {
  await register(page, 'Smart');
  await createLedger(page, '周末');
  await addMember(page, '小林');
  await page.click('[data-action="smart-entry"] >> visible=true');
  await page.fill('#smart-entry-form [name=text]', '昨天烧烤 120 小林付的 大家平分');
  await page.click('#smart-entry-form [type=submit]');
  const form = page.locator('#expense-form');
  await expect(form.locator('[name=title]')).toHaveValue('烧烤');
  await expect(form.locator('[name=amount]')).toHaveValue('120.00');
  const yesterday = await page.evaluate(() => {
    const d = new Date(Date.now() - 864e5);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  });
  await expect(form.locator('[name=date]')).toHaveValue(yesterday);
  await expect(form.locator('[name=payer] option:checked')).toHaveText(/小林/);
  await expect(form.locator('[name=participant]:checked')).toHaveCount(2);
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.goto('/app.html#expenses');
  await expect(page.getByRole('button', { name: /烧烤 .*小林垫付/ })).toBeVisible();
});

test('a recognized foreign receipt uses the exchange rate before saving', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await register(page, 'Receipt');
    await createLedger(page, '小票');
    await page.route('**/api/assist', (route) =>
      route.fulfill({ json: { ai: true, receipts: true } }),
    );
    await page.route('**/assist/receipt', (route) =>
      route.fulfill({
        json: {
          currency: 'USD',
          draft: {
            title: 'Hotel',
            amountCents: 10000,
            payerMemberId: 'owner',
            participantIds: ['owner'],
            items: [],
          },
        },
      }),
    );
    await page.route('**/api/exchange-rate**', (route) => route.fulfill({ status: 503, json: {} }));
    await page.click('[data-action="smart-entry"] >> visible=true');
    await page.locator('#smart-entry-form [name=photo]').setInputFiles({
      name: 'receipt.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    // Sending a photo for the mocked server recognition now requires explicit consent.
    await page.selectOption('#smart-entry-form [name=receiptSource]', 'server');
    await page.click('#smart-entry-form [type=submit]');
    const form = page.locator('#expense-form');
    await expect(form.locator('[name=fxCurrency]')).toHaveValue('USD');
    await expect(form.locator('[name=fxOriginal]')).toHaveValue('100.00');
    await expect(form.locator('[name=amount]')).toHaveValue('');
    await form.locator('[name=fxRate]').fill('7');
    await expect(form.locator('[name=amount]')).toHaveValue('700.00');
    await form.getByRole('button', { name: '保存账单' }).click();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    const saved = await page.evaluate(async () => {
      const [ledger] = await (await fetch('/api/ledgers')).json();
      return (await (await fetch('/api/ledgers/' + ledger.id)).json()).expenses[0];
    });
    expect(saved.amountCents).toBe(70000);
    expect(saved.fx.originalAmountCents).toBe(10000);
  } finally {
    await context.close();
  }
});

test('two members can pay one bill together', async ({ page }) => {
  await register(page, 'Joint');
  await createLedger(page, '聚餐');
  await addMember(page, '小林');
  await addMember(page, '阿美');
  await page.click('[data-action="new-expense"] >> visible=true');
  const form = page.locator('#expense-form');
  await form.locator('[name=amount]').fill('300');
  await form.locator('[name=title]').fill('烤肉');
  await form.locator('[data-joint-toggle]').click();
  const inputs = form.locator('[data-joint-amount]');
  await inputs.nth(0).fill('200');
  await inputs.nth(1).fill('100');
  await expect(form.locator('#joint-summary')).toContainText('¥300.00');
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.goto('/app.html#expenses');
  await expect(page.getByText('共同付款 1/2')).toBeVisible();
  await expect(page.getByText('共同付款 2/2')).toBeVisible();
  await page.goto('/app.html#overview');
  // I paid 200 and my share is 100: per bill I am owed part of mine and owe
  // part of 小林's, and the two net to 100.
  const amounts = page.locator('.balance-strip .balance-amount');
  await expect(amounts.first()).not.toHaveText('¥0.00');
  const [owed, owing] = (await amounts.allTextContents()).map((v) =>
    Math.round(Number(v.replace(/[^\d.]/g, '')) * 100),
  );
  expect(owed - owing).toBe(10000);
});

test('a member without an account reports a payment through the statement link', async ({
  browser,
}) => {
  const owner = await (await browser.newContext()).newPage();
  await register(owner, 'Lender');
  await createLedger(owner, '周末');
  await addMember(owner, '访客');
  await addExpense(owner, { amount: '80', title: '门票' });
  await owner.goto('/app.html#settlements');
  await owner.locator('[data-action="share"]').click();
  await owner.getByText('个人结算链接', { exact: true }).click();
  const panel = owner.locator('details').filter({ has: owner.locator('[name="includeDetails"]') });
  await panel.locator('select').selectOption({ label: '访客' });
  await expect(panel.locator('[name="includeDetails"]')).not.toBeChecked();
  await expect(panel.locator('[name="allowReplies"]')).not.toBeChecked();
  await panel.locator('[name="includeDetails"]').check();
  await panel.locator('[name="allowReplies"]').check();
  await panel.locator('[data-command=create]').click();
  await expect(panel.locator('input[type=url]')).toBeVisible();
  const link = await panel.locator('input[type=url]').inputValue();
  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  await expect(guest.locator('.statement-list > li').first()).toContainText('Lender · ¥40.00 CNY');
  await guest.getByText('查看待结明细').click();
  await expect(guest.locator('.statement-list details li')).toContainText('门票');
  await expect(guest.locator('.statement-list details li')).toContainText('待结 ¥40.00');
  await guest.getByRole('button', { name: '我已转账' }).click();
  await guest.locator('.statement-pay-form input').first().fill('20.00');
  await guest.getByRole('button', { name: '告诉对方我已转账' }).click();
  await expect(guest.getByText('已告诉对方。')).toBeVisible();
  await expect(guest.getByText(/告诉 Lender 已转 ¥20.00/)).toBeVisible();

  await owner.goto('/app.html#overview');
  await owner.reload();
  await expect(owner.getByText(/访客 通过结算链接说已转给 Lender ¥20.00/)).toBeVisible();
  await owner.locator('#pending-tasks [data-batch-from]').click();
  await expect(owner.locator('#batch-payment-form [name=amount]')).toHaveValue('20.00');
  await owner.locator('dialog[open] [type=submit]').last().click();
  await expect(owner.locator('dialog[open]')).toHaveCount(0);
  await owner.reload();
  await expect(owner.getByText(/通过结算链接说已转给/)).toHaveCount(0);
  await guest.reload();
  await guest.getByText('查看待结明细').click();
  await expect(guest.locator('.statement-list details li')).toContainText('待结 ¥20.00');

  // Record the next transfer manually while its confirmation is still available.
  await guest.getByRole('button', { name: '我已转账' }).click();
  await guest.locator('.statement-pay-form input').first().fill('5.00');
  await guest.getByRole('button', { name: '告诉对方我已转账' }).click();
  await expect(guest.getByText('已告诉对方。')).toBeVisible();
  await owner.goto('/app.html#settlements');
  await expect(owner.locator('[data-response-id]')).toBeVisible();
  await owner.locator('.settlement-row [data-batch-from]').click();
  await owner.fill('#batch-payment-form [name=amount]', '5');
  await owner.click('#batch-payment-form [type=submit]');
  await expect(owner.locator('.settlement-amount')).toHaveText('¥15.00');
  await owner.reload();
  await expect(owner.locator('.settlement-amount')).toHaveText('¥15.00');
  await expect(owner.locator('[data-response-id]')).toHaveCount(0);
  await owner.goto('/app.html#overview');
  await expect(owner.locator('.balance-strip .balance-amount').first()).toHaveText('¥15.00');
  await expect(owner.locator('#pending-tasks [data-response-id]')).toHaveCount(0);
  await guest.reload();
  await guest.getByText('查看待结明细').click();
  await expect(guest.locator('.statement-list details li')).toContainText('待结 ¥15.00');
});

test('a trip ledger shows trip mode, defaults to the trip currency and ends into settle-up', async ({
  page,
}) => {
  await register(page, 'Traveler');
  await page.getByRole('button', { name: '新建账本' }).first().click();
  await page.fill('#ledger-form [name=title]', 'Tokyo 5 days');
  await expect(page.locator('#ledger-form .project-options')).toHaveJSProperty('open', false);
  await page.selectOption('#ledger-form [name=projectType]', 'trip');
  await expect(page.locator('#ledger-form .project-options')).toHaveJSProperty('open', true);
  await page.selectOption('#ledger-form [name=tripCurrency]', 'USD');
  await page.click('#ledger-form [type=submit]');
  await expect(page.locator('#ledger-picker')).toContainText('Tokyo 5 days');
  await addMember(page, '小林');
  await page.click('[data-action="new-expense"] >> visible=true');
  const form = page.locator('#expense-form');
  await expect(form.locator('[name=fxCurrency]')).toHaveValue('USD');
  await form.locator('[name=fxCurrency]').selectOption('CNY');
  await form.locator('[name=amount]').fill('120');
  await form.locator('[name=title]').fill('拉面');
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.goto('/app.html#overview');
  const panel = page.locator('.trip-panel');
  await expect(panel).toContainText('旅行模式');
  await expect(panel).toContainText('¥120.00');
  const download = page.waitForEvent('download');
  await panel.getByRole('button', { name: '分享旅行小结' }).click();
  // Headless Chromium drops non-ASCII download names, so this ledger uses an ASCII title.
  expect((await download).suggestedFilename()).toBe('Tokyo 5 days.png');
  await panel.getByRole('button', { name: '结束旅行并结算' }).click();
  await page.locator('#trip-end-form').getByRole('button', { name: '结束旅行' }).click();
  await expect(page).toHaveURL(/#settlements/);
  await page.goto('/app.html#overview');
  await expect(page.locator('.trip-panel')).toContainText('旅行已结束');
});

test('members comment on and react to an expense', async ({ page }) => {
  await register(page, 'Talker');
  await createLedger(page, '周末');
  await addMember(page, '小林');
  await addExpense(page, { amount: '88', title: '烧烤' });
  await page.goto('/app.html#expenses');
  await page.getByRole('button', { name: /烧烤/ }).click();
  const dialog = page.locator('#action-dialog');
  const discussion = dialog.locator('.expense-discussion');
  await discussion.locator('textarea').fill('炭火钱算进去了');
  await discussion.getByRole('button', { name: '发送' }).click();
  await expect(discussion.locator('.comment-row')).toContainText('炭火钱算进去了');
  await discussion.locator('[data-react="👍"]').click();
  await expect(discussion.locator('[data-react="👍"]')).toHaveAttribute('aria-pressed', 'true');
  await discussion.getByRole('button', { name: '删除' }).click();
  await expect(discussion.locator('.comment-row')).toContainText('评论已删除');
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('.expense-row').first()).not.toContainText('💬');
});

test('a Splitwise CSV export imports as a new ledger', async ({ page }) => {
  await register(page, 'Importer');
  await page.getByRole('button', { name: '导入账本' }).first().click();
  const form = page.locator('#import-form');
  await form.locator('[name=file]').setInputFiles({
    name: 'Lisbon.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      [
        'Date,Description,Category,Cost,Currency,Ana,Ben',
        '2026-05-01,Dinner,Dining out,80.00,EUR,40.00,-40.00',
        '2026-05-02,Ben paid Ana,Payment,10.00,EUR,-10.00,10.00',
        '2026-05-03,Total balance,,,EUR,30.00,-30.00',
      ].join('\n'),
    ),
  });
  await expect(form).toContainText('Splitwise 导出');
  await expect(form).toContainText('1笔转账记录');
  await expect(form.locator('[name=title]')).toHaveValue('Lisbon');
  await form.locator('[name=memberId]').selectOption({ label: 'Ana' });
  await form.getByRole('button', { name: '导入为新账本' }).click();
  await expect(page.locator('#ledger-picker')).toContainText('Lisbon');
  await page.goto('/app.html#expenses');
  await expect(page.locator('.expense-row')).toHaveCount(1);
  await expect(page.locator('.expense-row')).toContainText('Dinner');
});

test('a family ledger records spending and income against monthly budgets @mobile', async ({
  page,
  isMobile,
}) => {
  await register(page, 'Parent');
  await page.getByRole('button', { name: '新建账本' }).first().click();
  await page.fill('#ledger-form [name=title]', '我家');
  await page.selectOption('#ledger-form [name=projectType]', 'family');
  await page.click('#ledger-form [type=submit]');
  await expect(page.locator('#ledger-picker')).toContainText('我家');
  await addMember(page, '小美');
  await page.goto('/app.html#overview');
  // Nothing is owed between members here, so there is no settle-up page.
  const nav = page.locator(isMobile ? '#mobile-nav' : '#primary-nav');
  await expect(nav.locator('[data-view=expenses]')).toBeVisible();
  await expect(
    page.locator('#primary-nav [data-view=settlements], #mobile-nav [data-view=settlements]'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: '设置预算' }).click();
  await page.locator('#budget-form [name=food]').fill('1000');
  await page.locator('#budget-form').getByRole('button', { name: '保存预算' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.click('[data-action="new-expense"] >> visible=true');
  const form = page.locator('#expense-form');
  await expect(form.locator('.participant-fieldset')).toBeHidden();
  await form.locator('[name=amount]').fill('1200');
  await form.locator('[name=title]').fill('年货');
  await form.locator('[name=category]').selectOption('food');
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.getByRole('button', { name: '记收入' }).first().click();
  const income = page.locator('#income-form');
  await income.locator('[name=amount]').fill('8000');
  await income.locator('[name=title]').fill('工资');
  await income.getByRole('button', { name: '保存收入' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const totals = page.locator('.family-totals');
  await expect(totals).toContainText('¥8000.00');
  await expect(totals).toContainText('¥1200.00');
  await expect(totals).toContainText('¥6800.00');
  await expect(page.locator('.family-budget.is-over')).toContainText('超支 ¥200.00');
  await page.getByRole('button', { name: '年度报表' }).click();
  await expect(page.locator('.family-year-table')).toBeVisible();
});

for (const family of [false, true])
  test(
    'a tipped foreign receipt reconciles the final charge exactly once in a ' +
      (family ? 'family' : 'shared') +
      ' ledger',
    async ({ browser }) => {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      try {
        const page = await context.newPage();
        await register(page, 'Diner');
        if (family) {
          await page.getByRole('button', { name: '新建账本' }).first().click();
          await page.fill('#ledger-form [name=title]', '家庭');
          await page.selectOption('#ledger-form [name=projectType]', 'family');
          await page.click('#ledger-form [type=submit]');
          await expect(page.locator('#ledger-picker')).toContainText('家庭');
          await addMember(page, 'Sam');
        } else await createLedger(page, '聚餐');
        await page.route('**/api/assist', (route) =>
          route.fulfill({ json: { ai: true, receipts: true } }),
        );
        await page.route('**/assist/receipt', (route) =>
          route.fulfill({
            json: {
              currency: 'USD',
              draft: {
                title: 'Dinner',
                receipt: true,
                amountCents: 6500,
                payerMemberId: 'owner',
                participantIds: ['owner'],
                items: [{ title: 'Pasta', amountCents: 5000, memberIds: ['owner'] }],
                adjustments: [
                  { kind: 'tax', amountCents: 500, mode: 'proportional' },
                  { kind: 'tip', amountCents: 1000, mode: 'proportional' },
                ],
              },
            },
          }),
        );
        await page.route('**/api/exchange-rate**', (route) =>
          route.fulfill({ status: 503, json: {} }),
        );
        await page.click('[data-action="smart-entry"] >> visible=true');
        await page
          .locator('#smart-entry-form [name=photo]')
          .setInputFiles({ name: 'dinner.png', mimeType: 'image/png', buffer: QR_PNG });
        await page.selectOption('#smart-entry-form [name=receiptSource]', 'server');
        await page.check('#smart-entry-form [name=attachReceipt]');
        await page.click('#smart-entry-form [type=submit]');
        const form = page.locator('#expense-form');
        const review = form.locator('.receipt-review');
        await expect(review.locator('strong')).toHaveText('USD 65.00');
        await expect(form.locator('.entry-fx')).toContainText('小票条目和小费用 USD 填写');
        await review.locator('.receipt-preview').click();
        await expect(page.locator('#receipt-viewer[open] img')).toBeVisible();
        await page.locator('#receipt-viewer [data-viewer-close]').click();
        await expect(form.locator('[data-item-amount]')).toHaveValue('50.00');
        await expect(form.locator('[data-adjustment=tax]')).toHaveValue('5.00');
        await expect(form.locator('[data-adjustment=tip]')).toHaveValue('10.00');
        await expect(form.locator('[name=receiptPaid]')).toHaveValue('65.00');
        if (family) await form.locator('[name=payer]').selectOption({ label: 'Sam' });
        await form.locator('[name=fxRate]').fill('7');
        await expect(form.locator('[name=amount]')).toHaveValue('455.00');
        await form.locator('[data-adjustment=tip]').fill('12');
        await form.getByRole('button', { name: '保存账单', exact: true }).click();
        await expect(form.locator('#form-error')).toContainText('小票最终实付');
        await form.locator('[name=receiptPaid]').fill('67');
        await expect(form.locator('[name=fxOriginal]')).toHaveValue('67');
        await form.getByRole('button', { name: '保存账单', exact: true }).click();
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        const saved = await latestExpense(page);
        expect(saved.shares).toEqual({ [saved.payerMemberId]: 46900 });
        expect(saved.amountCents).toBe(46900);
        expect(saved.fx.originalAmountCents).toBe(6700);
        expect(saved.adjustments.find((row) => row.kind === 'tip').amountCents).toBe(8400);
        await page.goto('/app.html#expenses');
        await page.locator('.expense-row').filter({ hasText: saved.title }).click();
        await expect(page.locator('dialog[open]')).toContainText('小费 · ¥84.00 · 按菜品金额');
      } finally {
        await context.close();
      }
    },
  );

async function latestExpense(page) {
  return page.evaluate(async () => {
    const [ledger] = await (await fetch('/api/ledgers')).json();
    return (await (await fetch('/api/ledgers/' + ledger.id)).json()).expenses[0];
  });
}

test('members split a bill by whole-number shares', async ({ page }) => {
  await register(page, 'Alice');
  await createLedger(page, '周末');
  await addMember(page, 'Bob');
  await addMember(page, 'Carol');
  await page.click('[data-action="new-expense"] >> visible=true');
  const form = page.locator('#expense-form');
  await form.locator('[name=title]').fill('门票');
  await form.locator('[name=amount]').fill('350');
  await form.locator('.entry-split-method > summary').click();
  await form.locator('[data-split=units]').click();
  const units = form.locator('[data-share-units]');
  for (const [i, n] of ['2', '2', '1'].entries()) await units.nth(i).fill(n);
  await form.getByRole('button', { name: '保存账单', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const saved = await latestExpense(page);
  expect(saved.shareUnits.map(({ units, memberId }) => [units, saved.shares[memberId]])).toEqual([
    [2, 14000],
    [2, 14000],
    [1, 7000],
  ]);
  await page.goto('/app.html#expenses');
  await page.locator('.expense-row').filter({ hasText: saved.title }).click();
  await expect(page.locator('dialog[open] .form-hint').filter({ hasText: '份数' })).toHaveText(
    /份数 · .+ × 2、.+ × 2、.+ × 1/,
  );
});

test('Back closes a dialog before leaving the page and keeps the draft @mobile', async ({
  page,
}) => {
  await register(page, 'Backer');
  await createLedger(page, '日常');
  await page.click('[data-view="expenses"] >> visible=true');
  await page.click('[data-action="new-expense"] >> visible=true');
  await page.locator('#expense-form [name=title]').fill('早餐');
  await page.goBack();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page).toHaveURL(/#expenses$/);

  // Enter saves the bill and closes the form instead of starting another one.
  await page.click('[data-action="new-expense"] >> visible=true');
  await expect(page.locator('#expense-form [name=title]')).toHaveValue('早餐');
  await page.locator('#expense-form [name=amount]').fill('12');
  await page.locator('#expense-form [name=title]').press('Enter');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('.expense-row').filter({ hasText: '早餐' })).toBeVisible();

  // The closed form leaves nothing extra to go back through.
  await page.goBack();
  await expect(page).toHaveURL(/#members$/);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('a yen bill starts from the original amount @mobile', async ({ page }) => {
  await register(page, 'Yen');
  await createLedger(page, '东京');
  await page.route('**/api/exchange-rate**', (route) =>
    route.fulfill({ json: { rate: '0.0458', rateDate: '2026-12-01', source: 'ECB' } }),
  );
  await page.click('[data-action="new-expense"] >> visible=true');
  const form = page.locator('#expense-form');
  await form.getByText('更多 · 分类、外币、备注与收据').click();
  await form.getByText('外币金额与汇率').click();
  await form.locator('[name=fxCurrency]').selectOption('JPY');
  const original = form.locator('[name=fxOriginal]');
  await expect(original).toBeFocused();
  const above = await original.boundingBox(),
    below = await form.locator('[name=amount]').boundingBox();
  expect(above.y).toBeLessThan(below.y);
  await form.locator('[name=title]').fill('拉面');
  await original.fill('3000.5');
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(form.locator('#form-error')).toContainText('没有小数');
  await original.fill('3000');
  await expect(form.locator('[name=amount]')).toHaveValue('137.40');
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.goto('/app.html#expenses');
  await page.locator('.expense-row').filter({ hasText: '拉面' }).click();
  await expect(page.locator('dialog[open]')).toContainText('JPY 3000 (JPY)');
});

test('the owner deletes a ledger nobody else uses after confirming @mobile', async ({
  page,
  isMobile,
}) => {
  await register(page, 'Cleaner');
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await createLedger(page, '留下');
  const kept = await page.inputValue('#ledger-picker');
  await createLedger(page, '试试看', { fromPicker: isMobile });
  const removed = await page.inputValue('#ledger-picker');
  await addExpense(page, { amount: '123.45', title: '离线测试午餐' });
  await page.goto('/app.html#personal');
  await expect(page.locator('#consumption-report')).toContainText('¥123.45');
  const offlineCopy = (url) => page.evaluate(async (url) => Boolean(await caches.match(url)), url);
  await expect.poll(() => offlineCopy('/api/personal-consumption')).toBe(true);
  await expect.poll(() => offlineCopy('/api/ledgers/' + removed)).toBe(true);
  await page.goto('/app.html?ledger=' + removed + '#overview');
  await expect(page.locator('#ledger-picker')).toHaveValue(removed);
  await page.click('[data-action="ledger-options"]');
  await page.click('[data-action="delete-ledger"]');
  await page.click('#ledger-delete-form [type=submit]');
  await expect(page.locator('#ledger-delete-form')).toBeVisible();
  await page.check('#ledger-delete-form [name=confirm]');
  await page.click('#ledger-delete-form [type=submit]');
  await expect(page.getByText('账本已删除。')).toBeVisible();
  await expect(page.locator('#ledger-picker')).not.toContainText('试试看');
  await expect(page.locator('#ledger-picker')).toContainText('留下');
  expect(await offlineCopy('/api/ledgers/' + removed)).toBe(false);
  expect(await offlineCopy('/api/personal-consumption')).toBe(false);
  expect(await offlineCopy('/api/ledgers/' + kept)).toBe(true);
  await page.context().setOffline(true);
  await page.locator('[data-view=personal]:visible').first().click();
  await expect(page.locator('#consumption-report')).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#main-content')).not.toContainText('¥123.45');
  await expect(page.locator('#main-content')).not.toContainText('试试看');
});
