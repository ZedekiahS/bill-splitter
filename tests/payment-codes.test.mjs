import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateApiPath } from '../public/scripts/api-config.mjs';
import {
  codeImageData,
  memberCodePath,
  ownCodePath,
  paymentCodeSlot,
} from '../public/scripts/payment-codes.mjs';

const ledger = '0f8fad5b-d9cb-469f-a165-70867728950e',
  code = { kind: 'wechat', updatedAt: '2026-12-05T04:00:00.000Z' };

test('payment code image paths change with each upload and load as private blobs', () => {
  const own = ownCodePath(code),
    member = memberCodePath(ledger, 'owner', code);
  assert.equal(own, `/api/account/payment-codes/wechat?v=${Date.parse(code.updatedAt)}`);
  assert.notEqual(member, memberCodePath(ledger, 'owner', { ...code, updatedAt: '2026-12-06' }));
  assert.ok(privateApiPath(own));
  assert.ok(privateApiPath(member));
  assert.ok(privateApiPath(`/api/ledgers/${ledger}/receipts/${ledger}`));
  assert.ok(!privateApiPath('/api/account/export'));
  assert.ok(!privateApiPath(`${member}&x=1`));
});

test('the settlement slot carries the payee and amount', () => {
  assert.equal(
    paymentCodeSlot('m1', '¥86.00'),
    '<span class="payment-code-slot" data-payment-code-slot="m1" data-amount="¥86.00"></span>',
  );
});

test('uploads accept small PNG, JPG and WebP files and encode them as base64', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const file = new Blob([bytes], { type: 'image/png' });
  assert.equal(await codeImageData(file), Buffer.from(bytes).toString('base64'));
  await assert.rejects(codeImageData(new Blob(['<svg/>'], { type: 'image/svg+xml' })), /PNG、JPG/);
  const big = new Blob([new Uint8Array(1024 * 1024 + 1)], { type: 'image/jpeg' });
  await assert.rejects(codeImageData(big, { createBitmap: null }), /1 MB/);
});
