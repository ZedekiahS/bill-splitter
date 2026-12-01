import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { JSDOM } from 'jsdom';
import { buildApp } from '../server/app.mjs';
import { mountStatementLinks } from '../public/scripts/statement-links.mjs';
import { setLanguage } from '../public/scripts/i18n.mjs';

function page(t, html, url) {
  const dom = new JSDOM(html, { url });
  const keys = ['window', 'document', 'location', 'Option', 'CustomEvent'];
  const prior = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys)
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
  t.after(() => {
    dom.window.close();
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    setLanguage('zh-CN');
  });
  return dom.window.document;
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const token = 'a'.repeat(43);

test('the public statement page is served and its read token stays out of request logs', async (t) => {
  let logs = '';
  const origin = 'http://localhost';
  const app = await buildApp({
    origins: [origin],
    pool: { query: async () => ({ rows: [] }) },
    logger: {
      stream: new Writable({
        write(chunk, _encoding, done) {
          logs += chunk.toString();
          done();
        },
      }),
    },
  });
  t.after(() => app.close());
  const page = await app.inject('/statement.html');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="referrer" content="no-referrer"/);
  assert.equal((await app.inject('/scripts/public-statement.mjs')).statusCode, 200);
  const response = await app.inject({
    method: 'POST',
    url: '/api/statement/view',
    payload: { token },
    headers: { origin, 'x-bill-splitter': '1' },
  });
  assert.equal(response.statusCode, 404);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(logs.includes('/api/statement/view'));
  assert.ok(!logs.includes(token));
});

test('statement link manager creates, displays and revokes only the selected member link', async (t) => {
  const doc = page(t, '<div id="anchor"></div>', 'http://localhost/app.html');
  const calls = [];
  let active = null;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    calls.push([path, options.method]);
    if (path.endsWith('/revoke')) {
      active = null;
      return Response.json({ ok: true });
    }
    if (options.method === 'POST') {
      active = { id: 'link-id', expiresAt: '2026-12-07T12:00:00Z' };
      return Response.json({ token, link: active });
    }
    return Response.json({ link: active });
  });
  mountStatementLinks(
    doc.querySelector('#anchor'),
    'ledger',
    [
      { id: 'owner', name: 'Ale' },
      { id: 'member', name: 'Bex' },
    ],
    'member',
  );
  const get = (selector) => doc.querySelector(selector),
    command = (name) => get(`[data-command="${name}"]`);
  const opened = new Promise((resolve) =>
    get('details').addEventListener('toggle', resolve, { once: true }),
  );
  get('summary').click();
  await opened;
  await tick();
  assert.equal(get('select').value, 'member');
  assert.equal(command('create').hidden, false, get('[role=status]').textContent);
  await command('create').onclick();
  assert.equal(get('input').value, `http://localhost/statement.html#${token}`);
  assert.equal(command('revoke').hidden, false);
  await command('revoke').onclick();
  assert.equal(get('input').value, '');
  assert.equal(command('create').hidden, false);
  assert.ok(calls.every(([path]) => path.startsWith('/api/ledgers/ledger/statement-links/member')));
});

test('guest page reads the fragment privately, renders names as text and clears a revoked view', async (t) => {
  const html = await readFile(new URL('../public/statement.html', import.meta.url), 'utf8');
  const doc = page(t, html, 'http://localhost/statement.html#' + token);
  const calls = [];
  let active = true;
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    calls.push([path, options]);
    return active
      ? Response.json({
          name: '<b>Bex</b>',
          currency: 'CNY',
          pay: [{ name: 'Ale', amountCents: 1500 }],
          receive: [],
        })
      : Response.json({ error: {} }, { status: 404 });
  });
  await import('../public/scripts/public-statement.mjs');
  await tick();
  const stamp = doc.querySelector('time');
  const refreshedAt = new Date(stamp.dateTime);
  assert.equal(stamp.textContent, '上次刷新：' + refreshedAt.toLocaleString('zh-CN'));
  setLanguage('en');
  assert.equal(
    doc.querySelector('time').textContent,
    'Last refreshed: ' + refreshedAt.toLocaleString('en'),
  );
  const [path, options] = calls[0];
  assert.equal(path, '/api/statement/view');
  assert.deepEqual(JSON.parse(options.body), { token });
  assert.equal(options.credentials, 'omit');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(doc.querySelector('h2').textContent, '<b>Bex</b>');
  assert.equal(doc.querySelector('#statement b'), null);
  assert.match(doc.querySelector('#statement').textContent, /To pay.*Ale.*15\.00/);
  active = false;
  doc.querySelector('#reload').click();
  await tick();
  assert.match(doc.querySelector('#statement').textContent, /unavailable or has expired/);
  assert.equal(doc.querySelector('li'), null);
  assert.equal(doc.querySelector('time'), null);
});

test('returning to a guest statement checks the balance once and ignores late reads after revocation', async (t) => {
  const html = await readFile(new URL('../public/statement.html', import.meta.url), 'utf8');
  const doc = page(t, html, 'http://localhost/statement.html#' + token);
  const win = doc.defaultView;
  let hidden = false;
  Object.defineProperty(doc, 'hidden', { get: () => hidden });
  const visibility = (background) => {
    hidden = background;
    doc.dispatchEvent(new win.Event('visibilitychange'));
  };
  const requests = [];
  t.mock.method(
    globalThis,
    'fetch',
    () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  );
  const statement = (cents) =>
    Response.json({
      name: 'Bex',
      currency: 'CNY',
      pay: [{ name: 'Ale', amountCents: cents }],
      receive: [],
    });
  const panel = doc.querySelector('#statement');
  await import('../public/scripts/public-statement.mjs?foreground');
  requests[0].resolve(statement(3000));
  await tick();
  assert.match(panel.textContent, /30\.00/);

  visibility(true);
  visibility(false);
  assert.doesNotMatch(panel.textContent, /30\.00/);
  requests[1].resolve(statement(1000));
  await tick();
  assert.match(panel.textContent, /10\.00/);

  visibility(true);
  win.dispatchEvent(new win.Event('pagehide'));
  visibility(false);
  const restore = new win.PageTransitionEvent('pageshow', { persisted: true });
  win.dispatchEvent(restore);
  assert.equal(requests.length, 3);
  requests[2].reject(new Error('offline'));
  await tick();
  assert.match(panel.textContent, /网络连接失败/);
  assert.equal(panel.querySelector('li'), null);

  doc.querySelector('#reload').click();
  win.dispatchEvent(new win.Event('pagehide'));
  win.dispatchEvent(restore);
  visibility(false);
  assert.equal(requests.length, 5);
  requests[4].resolve(Response.json({}, { status: 404 }));
  await tick();
  requests[3].resolve(statement(1000));
  await tick();
  assert.match(panel.textContent, /无效或已过期/);
  assert.equal(panel.querySelector('li'), null);
  assert.equal(panel.querySelector('time'), null);
});
