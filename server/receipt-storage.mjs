import { createHash, createHmac } from 'node:crypto';

// Optional S3-compatible object storage for receipt files (AWS S3, Cloudflare R2,
// Aliyun OSS, MinIO …). Without RECEIPT_STORAGE=s3 receipts stay in PostgreSQL.
//   RECEIPT_STORAGE=s3
//   S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com   (path-style requests)
//   S3_BUCKET=bill-splitter-receipts
//   S3_REGION=auto            (R2: auto; AWS/OSS: the bucket's region)
//   S3_ACCESS_KEY_ID=…  S3_SECRET_ACCESS_KEY=…
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
const encodePath = (path) =>
  path
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
      ),
    )
    .join('/');

// AWS Signature Version 4 for a request without a query string.
export function signRequest({
  method,
  url,
  headers = {},
  body = '',
  region,
  service = 's3',
  accessKeyId,
  secretAccessKey,
  date = new Date(),
  payloadHash = sha256(body),
}) {
  const target = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, host: target.host, 'x-amz-date': amzDate };
  const names = Object.keys(all)
    .map((name) => name.toLowerCase())
    .sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), v]));
  const canonicalHeaders = names.map((name) => `${name}:${String(lower[name]).trim()}\n`).join('');
  const signedHeaders = names.join(';');
  const canonical = [
    method,
    target.pathname || '/',
    target.search.slice(1),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  // Signing key: HMAC chain over day, region, service, then "aws4_request".
  const key = [day, region, service, 'aws4_request'].reduce(
    (k, part) => hmac(k, part),
    'AWS4' + secretAccessKey,
  );
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function createReceiptStorage(env = process.env, request = fetch) {
  if (env.RECEIPT_STORAGE !== 's3') return null;
  for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])
    if (!env[name]) throw new Error(`RECEIPT_STORAGE=s3 requires ${name}.`);
  const base = env.S3_ENDPOINT.replace(/\/+$/, '') + '/' + encodeURIComponent(env.S3_BUCKET);
  const credentials = {
    region: env.S3_REGION || 'auto',
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  };
  async function send(method, key, body, extra = {}) {
    const url = `${base}/${encodePath(key)}`;
    const payloadHash = sha256(body || '');
    const headers = signRequest({
      ...credentials,
      method,
      url,
      body: body || '',
      payloadHash,
      headers: { 'x-amz-content-sha256': payloadHash, ...extra },
    });
    delete headers.host;
    const response = await request(url, {
      method,
      headers,
      body: body || undefined,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok && !(method === 'DELETE' && response.status === 404))
      throw new Error(`Object storage ${method} failed with ${response.status}`);
    return response;
  }
  return {
    kind: 's3',
    key: (ledgerId, receiptId) => `receipts/${ledgerId}/${receiptId}`,
    async put(key, bytes, mime) {
      await send('PUT', key, bytes, { 'content-type': mime });
    },
    async get(key) {
      return Buffer.from(await (await send('GET', key)).arrayBuffer());
    },
    async remove(key) {
      await send('DELETE', key);
    },
  };
}
