import { test, expect } from '@playwright/test';
import { register, createLedger } from './helpers.mjs';

test.use({ serviceWorkers: 'block' });

async function receipt(page, lines) {
  const png = await page.evaluate((lines) => {
    const canvas = document.createElement('canvas');
    canvas.width = 660;
    canvas.height = lines.length * 70 + 60;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.font = '36px Arial';
    ctx.fillStyle = '#000';
    lines.forEach(([label, price], i) => {
      ctx.fillText(label, 40, 65 + i * 70);
      ctx.fillText(price, 465, 65 + i * 70);
    });
    return canvas.toDataURL().split(',')[1];
  }, lines);
  return { name: 'private-receipt.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
}

test('on-device receipt stays local and includes a tip only once @mobile', async ({
  page,
  context,
}) => {
  await register(page, 'Scanner');
  await createLedger(page, 'Receipt privacy');
  const file = await receipt(page, [
    ['Amount', '21.95'],
    ['Tip', '3.29'],
    ['Total', '25.24'],
  ]);
  const requests = [];
  const origin = new URL(page.url()).origin;
  context.on('request', (r) => requests.push(r));
  await page.click('[data-action="smart-entry"] >> visible=true');
  const form = page.locator('#smart-entry-form');
  await form.locator('[name=photo]').setInputFiles(file);
  await expect(form.locator('[name=attachReceipt]')).not.toBeChecked();
  await expect(form.locator('[data-privacy]')).toContainText('不上传照片');
  expect(requests.some((r) => r.url().includes('/ocr/'))).toBe(false);
  await form.locator('[type=submit]').click();
  const bill = page.locator('#expense-form');
  await expect(bill.locator('[name=receiptPaid]')).toHaveValue('25.24', { timeout: 20000 });
  await expect(bill.locator('.receipt-review strong')).toBeInViewport();
  await expect(bill.locator('[data-adjustment=tip]')).toHaveValue('3.29');
  await expect(bill.locator('[data-item-amount]')).toHaveValue('21.95');
  await expect(bill.locator('.receipt-preview')).toHaveCount(0);
  expect(requests.some((r) => r.url().endsWith('/eng.traineddata.gz'))).toBe(true);
  expect(requests.filter((r) => r.method() !== 'GET').map((r) => r.url())).toEqual([]);
  await bill.getByRole('button', { name: '保存账单', exact: true }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const [ledger] = await (await page.request.get('/api/ledgers')).json();
  const [saved] = (await (await page.request.get('/api/ledgers/' + ledger.id)).json()).expenses;
  expect(saved.receipts).toEqual([]);
  expect(saved.amountCents).toBe(2524);
  expect(saved.adjustments.find((row) => row.kind === 'tip').amountCents).toBe(329);
  for (const r of requests) {
    expect(new URL(r.url()).origin).toBe(origin);
    expect(r.url()).not.toContain('/assist/receipt');
    expect(r.postData() || '').not.toMatch(/private-receipt|data:image|iVBORw0KGgo/);
  }
});

test('selecting another photo resets consent and a missing model never uploads the image', async ({
  page,
}) => {
  await register(page, 'Privacy');
  await createLedger(page, 'No fallback');
  await page.route('**/api/assist', (route) =>
    route.fulfill({ json: { receipts: true, ai: true } }),
  );
  let uploads = 0;
  await page.route('**/assist/receipt', (route) => {
    uploads++;
    return route.abort();
  });
  await page.route('**/eng.traineddata.gz', (route) => route.fulfill({ status: 503, body: '' }));
  await page.click('[data-action="smart-entry"] >> visible=true');
  const form = page.locator('#smart-entry-form'),
    photo = form.locator('[name=photo]');
  await photo.setInputFiles(await receipt(page, [['TOTAL', '12.00']]));
  const source = form.locator('[name=receiptSource]'),
    attach = form.locator('[name=attachReceipt]');
  await expect(source).toHaveValue('browser');
  await source.selectOption('server');
  await expect(form.locator('[data-privacy]')).toContainText('AI');
  await attach.check();
  await photo.setInputFiles(await receipt(page, [['TOTAL', '13.00']]));
  await expect(source).toHaveValue('browser');
  await expect(attach).not.toBeChecked();
  await form.locator('[type=submit]').click();
  await expect(form.locator('#form-error')).toContainText('无法加载本机识别资源', {
    timeout: 15000,
  });
  expect(uploads).toBe(0);
  await expect(form.locator('[type=submit]')).toBeEnabled();
});

test('closing or cancelling a scan never opens a late expense draft', async ({ page }) => {
  await page.goto('/app.html?demo=1');
  await page.click('[data-action="smart-entry"] >> visible=true');
  const form = page.locator('#smart-entry-form');
  await form.locator('[name=photo]').setInputFiles(await receipt(page, [['TOTAL', '15.00']]));
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  await page.route('**/tesseract.esm.min.js', async (route) => {
    await blocked;
    await route.continue();
  });
  const waiting = page.waitForRequest('**/tesseract.esm.min.js');
  await form.locator('[type=submit]').click();
  await waiting;
  await form.locator('[data-cancel-scan]').click();
  await expect(form.locator('[type=submit]')).toBeEnabled();
  const downloaded = page.waitForResponse('**/tesseract.esm.min.js');
  await form.locator('[type=submit]').click();
  await page.keyboard.press('Escape');
  release();
  await downloaded;
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('#expense-form')).toHaveCount(0);
});
