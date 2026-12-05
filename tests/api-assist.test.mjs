import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { database, migrate } from '../server/database.mjs';
import { buildApp } from '../server/app.mjs';
import { createAssistant } from '../server/assist.mjs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required; use the dedicated local test database.');
const target = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !target.pathname.endsWith('_test'))
  throw new Error('Tests require a loopback database ending in _test.');
const pool = database(url),
  origin = 'http://127.0.0.1:2804';

const calls = [];
let reply = null;
const fakeClient = {
  beta: {
    messages: {
      async create(body) {
        calls.push(body);
        return reply;
      },
    },
  },
};
const json = (value) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(value) }],
});
let plain, smart;
before(async () => {
  await migrate(pool);
  await pool.query('DELETE FROM bs_auth_limits');
  plain = await buildApp({ pool, origins: [origin] });
  smart = await buildApp({
    pool,
    origins: [origin],
    assistant: createAssistant({ ASSIST_MODEL: '' }, { client: fakeClient }),
  });
});
after(async () => {
  await plain.close();
  await smart.close();
  await pool.end();
});
async function request(app, method, path, body, user) {
  return app.inject({
    method,
    url: path,
    payload: body,
    headers: {
      origin,
      'x-bill-splitter': '1',
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      ...(user ? { cookie: user.cookie } : {}),
    },
  });
}
async function good(app, method, path, body, user) {
  const response = await request(app, method, path, body, user);
  assert.ok(response.statusCode < 300, response.body);
  const data = response.json();
  return Object.hasOwn(data, 'result') ? data.result : data;
}
async function setup() {
  const email = `assist-${randomUUID()}@example.test`;
  const response = await request(plain, 'POST', '/api/auth/register', {
    email,
    displayName: '我',
    password: 'Strong-local-test-123!',
  });
  const user = { ...response.json().user, cookie: response.headers['set-cookie'].split(';')[0] };
  const ledger = await good(
    plain,
    'POST',
    '/api/ledgers',
    { title: '周末', currency: 'CNY', ownerUid: user.uid },
    user,
  );
  const ids = {};
  for (const name of ['小林', 'Zed', '阿美'])
    ids[name] = await good(
      plain,
      'POST',
      `/api/ledgers/${ledger}/commands`,
      { type: 'addMember', args: [name] },
      user,
    );
  return { user, ledger, ids };
}

test('sentences become drafts with the built-in rules when no AI is configured', async () => {
  const { user, ledger, ids } = await setup();
  assert.deepEqual(await good(plain, 'GET', '/api/assist', undefined, user), {
    ai: false,
    receipts: false,
  });
  const { source, draft } = await good(
    plain,
    'POST',
    `/api/ledgers/${ledger}/assist/sentence`,
    { text: '小林付了打车 56.5 和阿美AA' },
    user,
  );
  assert.equal(source, 'rules');
  assert.equal(draft.title, '打车');
  assert.equal(draft.amountCents, 5650);
  assert.equal(draft.payerMemberId, ids['小林']);
  assert.deepEqual(new Set(draft.participantIds), new Set(['owner', ids['小林'], ids['阿美']]));
  assert.equal(draft.category, 'transport');

  const everyone = await good(
    plain,
    'POST',
    `/api/ledgers/${ledger}/assist/sentence`,
    { text: '房租 4500 大家平摊' },
    user,
  );
  assert.equal(everyone.draft.participantIds.length, 4);
  assert.equal(everyone.draft.payerMemberId, 'owner');

  assert.equal(
    (await request(plain, 'POST', `/api/ledgers/${ledger}/assist/sentence`, { text: '' }, user))
      .statusCode,
    400,
  );
  assert.equal(
    (
      await request(
        plain,
        'POST',
        `/api/ledgers/${ledger}/assist/receipt`,
        { mime: 'image/png', data: 'AAAA' },
        user,
      )
    ).statusCode,
    503,
  );
});

test('outsiders cannot use a ledger’s smart entry', async () => {
  const { ledger } = await setup();
  const { user: stranger } = await setup();
  assert.equal(
    (
      await request(
        plain,
        'POST',
        `/api/ledgers/${ledger}/assist/sentence`,
        { text: '奶茶 30' },
        stranger,
      )
    ).statusCode,
    403,
  );
});

test('with Claude configured, receipts and sentences are read into drafts', async () => {
  const { user, ledger, ids } = await setup();
  assert.deepEqual(await good(smart, 'GET', '/api/assist', undefined, user), {
    ai: true,
    receipts: true,
  });
  reply = json({
    title: '晚餐',
    merchant: '海底捞',
    amount: '368.00',
    currency: 'CNY',
    date: '2026-12-04',
    payerName: '',
    payerIsMe: false,
    participantNames: [],
    everyone: false,
    headcount: 0,
    category: 'food',
    items: [
      { title: '锅底', amount: '68' },
      { title: '肥牛', amount: '300.00' },
    ],
  });
  calls.length = 0;
  const photo = Buffer.from('fake-jpeg').toString('base64');
  const { draft } = await good(
    smart,
    'POST',
    `/api/ledgers/${ledger}/assist/receipt`,
    { mime: 'image/jpeg', data: photo },
    user,
  );
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.model, 'claude-opus-5-5');
  assert.deepEqual(call.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(call.fallbacks, 'default');
  assert.equal(call.output_config.format.type, 'json_schema');
  assert.deepEqual(call.messages[0].content[0].source, {
    type: 'base64',
    media_type: 'image/jpeg',
    data: photo,
  });
  assert.match(call.messages[0].content[1].text, /"小林"/);
  assert.equal(draft.title, '晚餐');
  assert.equal(draft.amountCents, 36800);
  assert.equal(draft.date, '2026-12-04');
  assert.equal(draft.payerMemberId, 'owner');
  assert.equal(draft.merchant, '海底捞');
  assert.deepEqual(
    draft.items.map((i) => [i.title, i.amountCents, i.memberIds.length]),
    [
      ['锅底', 6800, 4],
      ['肥牛', 30000, 4],
    ],
  );

  reply = json({
    title: 'KTV',
    merchant: '',
    amount: '600',
    currency: '',
    date: '',
    payerName: 'Zed',
    payerIsMe: false,
    participantNames: ['阿美'],
    everyone: false,
    headcount: 0,
    category: 'entertainment',
    items: [],
  });
  const sentence = await good(
    smart,
    'POST',
    `/api/ledgers/${ledger}/assist/sentence`,
    { text: 'Zed 请 KTV 600，我和阿美一起' },
    user,
  );
  assert.equal(sentence.source, 'ai');
  assert.equal(sentence.draft.payerMemberId, ids.Zed);
  assert.deepEqual(
    new Set(sentence.draft.participantIds),
    new Set(['owner', ids.Zed, ids['阿美']]),
  );
  assert.match(
    calls.at(-1).messages[0].content[0].text,
    /<note>Zed 请 KTV 600，我和阿美一起<\/note>/,
  );

  reply = { stop_reason: 'refusal', content: [] };
  assert.equal(
    (
      await request(
        smart,
        'POST',
        `/api/ledgers/${ledger}/assist/receipt`,
        { mime: 'image/png', data: photo },
        user,
      )
    ).statusCode,
    422,
  );
  // A failed AI call still answers a sentence with the rules.
  reply = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] };
  const fallback = await good(
    smart,
    'POST',
    `/api/ledgers/${ledger}/assist/sentence`,
    { text: '奶茶 30 我付的' },
    user,
  );
  assert.equal(fallback.source, 'rules');
  assert.equal(fallback.draft.amountCents, 3000);
  assert.equal(
    (
      await request(
        smart,
        'POST',
        `/api/ledgers/${ledger}/assist/receipt`,
        { mime: 'image/gif', data: photo },
        user,
      )
    ).statusCode,
    400,
  );
});
