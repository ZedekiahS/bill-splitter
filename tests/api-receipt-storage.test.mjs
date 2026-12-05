import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { database, migrate } from '../server/database.mjs';
import { buildApp } from '../server/app.mjs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required; use the dedicated local test database.');
const target = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !target.pathname.endsWith('_test'))
  throw new Error('Tests require a loopback database ending in _test.');
const pool = database(url),
  origin = 'http://127.0.0.1:2801',
  objects = new Map();
const receiptStorage = {
  kind: 'memory',
  key: (ledgerId, receiptId) => `receipts/${ledgerId}/${receiptId}`,
  async put(key, bytes) {
    objects.set(key, Buffer.from(bytes));
  },
  async get(key) {
    if (!objects.has(key)) throw new Error('missing');
    return objects.get(key);
  },
  async remove(key) {
    objects.delete(key);
  },
};
let app;
before(async () => {
  await migrate(pool);
  await pool.query('DELETE FROM bs_auth_limits');
  app = await buildApp({ pool, origins: [origin], receiptStorage });
});
after(async () => {
  await app.close();
  await pool.end();
});
const call = (method, path, body, cookie) =>
  app.inject({
    method,
    url: path,
    payload: body,
    headers: {
      origin,
      'x-bill-splitter': '1',
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      ...(cookie ? { cookie } : {}),
    },
  });

test('receipts go to object storage, stay private and are removed with the account', async () => {
  const registered = await call('POST', '/api/auth/register', {
    email: `files-${randomUUID()}@example.test`,
    displayName: 'Files',
    password: 'Strong-local-test-123!',
  });
  const cookie = registered.headers['set-cookie'].split(';')[0],
    uid = registered.json().user.uid;
  const ledger = (
    await call(
      'POST',
      '/api/ledgers',
      { title: 'Receipts', currency: 'CNY', ownerUid: uid },
      cookie,
    )
  ).json().result;
  const pdf = Buffer.from('%PDF-1.4 receipt');
  const added = await call(
    'POST',
    `/api/ledgers/${ledger}/commands`,
    {
      type: 'addExpense',
      args: [
        {
          title: 'Dinner',
          amountCents: 1000,
          date: '2026-12-01',
          payerMemberId: 'owner',
          splitMode: 'exact',
          shares: { owner: 1000 },
          receipts: [
            {
              name: 'r.pdf',
              type: 'application/pdf',
              size: pdf.length,
              dataUrl: 'data:application/pdf;base64,' + pdf.toString('base64'),
            },
          ],
        },
      ],
    },
    cookie,
  );
  assert.equal(added.statusCode, 200, added.body);
  const snapshot = (await call('GET', `/api/ledgers/${ledger}`, undefined, cookie)).json();
  const receipt = snapshot.expenses[0].receipts[0];
  const { rows } = await pool.query('SELECT bytes,object_key FROM bs_receipts WHERE id=$1', [
    receipt.id,
  ]);
  assert.equal(rows[0].bytes, null);
  assert.equal(rows[0].object_key, `receipts/${ledger}/${receipt.id}`);
  const read = await call('GET', receipt.url, undefined, cookie);
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.rawPayload, pdf);
  assert.equal((await call('GET', receipt.url)).statusCode, 401);
  const exported = await call('GET', `/api/ledgers/${ledger}/export`, undefined, cookie);
  assert.equal(exported.statusCode, 200);
  assert.ok(exported.rawPayload.includes(pdf));

  const deleted = await call(
    'POST',
    '/api/account/delete',
    { password: 'Strong-local-test-123!', confirm: true },
    cookie,
  );
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal(objects.size, 0);
});
