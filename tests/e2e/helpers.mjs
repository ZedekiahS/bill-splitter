import { expect } from '@playwright/test';
import pg from 'pg';
import { encode } from '../../server/auth.mjs';

export const PASSWORD = 'Strong-local-test-123!';
let counter = 0;
export const uniqueEmail = (name) =>
  `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now()}-${++counter}@example.test`;

export async function register(page, name, email = uniqueEmail(name)) {
  await page.goto('/index.html');
  await page.click('#signupButton');
  await page.fill('[name=displayName]', name);
  await page.fill('#inputEmail', email);
  await page.fill('#inputPassword', PASSWORD);
  await page.click('#loginButton');
  await page.getByRole('button', { name: '已保存，进入账本' }).click();
  await page.getByRole('button', { name: '以后再说' }).click();
  await page.waitForURL(/app\.html/);
  return email;
}

// Only a hash of an emailed code is stored, so tests swap in one they know.
export async function setEmailCode(email, purpose, code) {
  const client = new pg.Client({
    connectionString: process.env.E2E_DATABASE_URL || process.env.TEST_DATABASE_URL,
  });
  await client.connect();
  try {
    const { rowCount } = await client.query(
      'UPDATE bs_email_tokens SET token_hash=$3 WHERE email=$1 AND purpose=$2',
      [email, purpose, await encode(code)],
    );
    expect(rowCount).toBe(1);
  } finally {
    await client.end();
  }
}

export async function createLedger(page, title, { fromPicker = false } = {}) {
  if (fromPicker) await page.selectOption('#ledger-picker', '__new__');
  else await page.getByRole('button', { name: '新建账本' }).first().click();
  await page.fill('#ledger-form [name=title]', title);
  await page.click('#ledger-form [type=submit]');
  await expect(page.locator('#ledger-picker')).toContainText(title);
}

export async function addMember(page, name) {
  await page.click('[data-action="new-member"]');
  await page.fill('#member-form [name=name]', name);
  await page.click('#member-form [type=submit]');
  await expect(page.locator('#member-form [name=name]')).toHaveValue('');
  await page.click('#member-form [data-action="close-dialog"]');
}

export async function addExpense(page, { amount, title }) {
  await page.click('[data-action="new-expense"]');
  const form = page.locator('dialog[open] form').first();
  await form.locator('[name=amount]').fill(amount);
  await form.locator('[name=title]').fill(title);
  await form.getByRole('button', { name: '保存账单' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
}
