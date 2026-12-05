import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReceiptStorage, signRequest } from '../server/receipt-storage.mjs';

test('signature version 4 matches the published AWS get-vanilla example', () => {
  const headers = signRequest({
    method: 'GET',
    url: 'https://example.amazonaws.com/',
    region: 'us-east-1',
    service: 'service',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    date: new Date('2015-08-30T12:36:00Z'),
  });
  assert.equal(
    headers.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
});

test('object storage is off by default and validates its configuration', () => {
  assert.equal(createReceiptStorage({}), null);
  assert.throws(() => createReceiptStorage({ RECEIPT_STORAGE: 's3' }), /S3_ENDPOINT/);
});

test('receipts are written, read and deleted with path-style signed requests', async () => {
  const objects = new Map(),
    calls = [];
  const fake = async (url, init) => {
    calls.push({ url, init });
    const key = new URL(url).pathname;
    if (init.method === 'PUT') objects.set(key, Buffer.from(init.body));
    if (init.method === 'DELETE') objects.delete(key);
    if (init.method === 'GET' && !objects.has(key)) return new Response('', { status: 404 });
    return new Response(init.method === 'GET' ? objects.get(key) : '', { status: 200 });
  };
  const storage = createReceiptStorage(
    {
      RECEIPT_STORAGE: 's3',
      S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com/',
      S3_BUCKET: 'receipts',
      S3_ACCESS_KEY_ID: 'id',
      S3_SECRET_ACCESS_KEY: 'secret',
    },
    fake,
  );
  const key = storage.key('l1', 'r1');
  await storage.put(key, Buffer.from('pdf-bytes'), 'application/pdf');
  assert.equal(calls[0].url, 'https://account.r2.cloudflarestorage.com/receipts/receipts/l1/r1');
  assert.match(calls[0].init.headers.authorization, /\/auto\/s3\/aws4_request/);
  assert.equal(calls[0].init.headers['content-type'], 'application/pdf');
  assert.equal((await storage.get(key)).toString(), 'pdf-bytes');
  await storage.remove(key);
  await storage.remove(key);
  await assert.rejects(storage.get(key), /404/);
});
