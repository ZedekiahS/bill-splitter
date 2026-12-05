import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { lookupExchangeRate } from '../public/scripts/exchange-rate.mjs';
import {
  apiFetch,
  apiUrl,
  publicUrl,
  sessionToken,
  setSessionToken,
  tokenMode,
} from '../public/scripts/api-config.mjs';

const keys = ['document', 'location', 'localStorage', 'fetch'],
  originals = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
afterEach(() => {
  for (const [key, value] of Object.entries(originals))
    if (value === undefined) delete globalThis[key];
    else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
});
function page(head, href = 'capacitor://localhost/app.html') {
  const dom = new JSDOM(`<!doctype html><head>${head}</head><body></body>`, {
    url: 'http://localhost/',
  });
  const calls = [];
  for (const [key, value] of Object.entries({
    document: dom.window.document,
    location: new URL(href),
    localStorage: dom.window.localStorage,
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/wrong-password'))
        return new Response(JSON.stringify({ error: { code: 'wrong_password' } }), { status: 401 });
      return new Response('{}', { status: url.endsWith('/expired') ? 401 : 200 });
    },
  }))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return calls;
}

test('the web build keeps same-origin cookies and relative URLs', async () => {
  const calls = page('', 'https://bills.example/app.html');
  assert.equal(tokenMode(), false);
  assert.equal(apiUrl('/api/ledgers'), '/api/ledgers');
  await apiFetch('/api/ledgers');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.headers.Authorization, undefined);
  setSessionToken('x'.repeat(43));
  assert.equal(sessionToken(), '');
  assert.equal(publicUrl('statement.html').href, 'https://bills.example/statement.html');
});

test('an app shell calls the hosted API with a bearer token and shares public links', async () => {
  const calls = page(
    '<meta name="bill-splitter-api-base" content="https://bills.example/">' +
      '<meta name="bill-splitter-public-base" content="https://bills.example">',
  );
  assert.equal(tokenMode(), true);
  await apiFetch('/api/auth/login', { method: 'POST' });
  assert.equal(calls[0].url, 'https://bills.example/api/auth/login');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.headers['X-Bill-Splitter-Session'], 'token');
  const token = 'a'.repeat(43);
  setSessionToken(token);
  await apiFetch('/api/ledgers');
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${token}`);
  await apiFetch('/api/wrong-password', { method: 'POST' });
  assert.equal(sessionToken(), token, 'a wrong current password keeps the session');
  await lookupExchangeRate({ date: '2026-12-01', from: 'USD', to: 'CNY' });
  assert.match(calls.at(-1).url, /^https:\/\/bills\.example\/api\/exchange-rate\?/);
  assert.equal(calls.at(-1).init.headers.Authorization, `Bearer ${token}`);
  await apiFetch('/api/expired');
  assert.equal(sessionToken(), '', 'a rejected token is forgotten');
  assert.equal(
    publicUrl('app.html').href,
    'https://bills.example/app.html',
    'invitations never point at the app shell origin',
  );
});
