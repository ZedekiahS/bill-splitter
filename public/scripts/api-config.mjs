// Where the API lives and how this page authenticates to it.
//
// On the web the page and API share one origin and the browser sends the
// HttpOnly session cookie. A packaged app shell (Capacitor) loads the same files
// from its own origin, so it sets <meta name="bill-splitter-api-base"> to the
// hosted server; the session is then a bearer token kept on the device.
// <meta name="bill-splitter-public-base"> sets the address used in links that
// are shared with other people (invitations, statements).
const TOKEN_KEY = 'bill-splitter.session-token';
const meta = (name) =>
  globalThis.document?.querySelector?.(`meta[name="${name}"]`)?.content?.trim() || '';
const origin = () => globalThis.location?.origin || '';

export function apiBase() {
  const base = meta('bill-splitter-api-base').replace(/\/+$/, '');
  return base && base !== origin() ? base : '';
}
export const tokenMode = () => Boolean(apiBase());

function storage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}
export const sessionToken = () => (tokenMode() && storage()?.getItem(TOKEN_KEY)) || '';
export function setSessionToken(value) {
  if (!tokenMode()) return;
  if (value) storage()?.setItem(TOKEN_KEY, value);
  else storage()?.removeItem(TOKEN_KEY);
}

export function apiUrl(path) {
  return apiBase() + path;
}
// fetch() for /api/... paths with the right base, credentials and auth headers.
export async function apiFetch(path, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (tokenMode()) {
    const token = sessionToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    else headers['X-Bill-Splitter-Session'] = 'token';
  }
  const response = await fetch(apiUrl(path), {
    ...init,
    headers,
    credentials: tokenMode() ? 'omit' : 'same-origin',
  });
  // A wrong current password is a 401 on a still-valid session; keep the token for a retry.
  if (tokenMode() && response.status === 401) {
    const code = await response
      .clone()
      .json()
      .then((body) => body?.error?.code)
      .catch(() => null);
    if (code !== 'wrong_password') setSessionToken('');
  }
  return response;
}

export function publicUrl(path) {
  const base = meta('bill-splitter-public-base');
  return new URL(path, base ? base.replace(/\/?$/, '/') : globalThis.location.href);
}

// In token mode <img src="/api/..."> and download links cannot carry the bearer
// token, so private receipt and payment-code URLs are fetched and swapped for blob: URLs.
const blobs = new Map();
async function blobUrl(path) {
  if (!blobs.has(path))
    blobs.set(
      path,
      apiFetch(path, { cache: 'no-store' }).then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return URL.createObjectURL(await response.blob());
      }),
    );
  try {
    return await blobs.get(path);
  } catch (error) {
    blobs.delete(path);
    throw error;
  }
}
const PRIVATE = new RegExp(
  '^/api/(ledgers/[a-f0-9-]+/(receipts/[a-f0-9-]+|members/[A-Za-z0-9_-]+/payment-codes/[a-z]+)' +
    '|account/payment-codes/[a-z]+)(\\?v=\\d+)?$',
);
export const privateApiPath = (path) => PRIVATE.test(path || '');
function hydrate(root) {
  for (const [selector, attribute] of [
    ['img[src^="/api/"]', 'src'],
    ['a[href^="/api/"]', 'href'],
    ['[data-view-receipt^="/api/"]', 'data-view-receipt'],
  ])
    for (const node of root.querySelectorAll?.(selector) || []) {
      const path = node.getAttribute(attribute);
      if (!privateApiPath(path)) continue;
      node.setAttribute(attribute, '');
      blobUrl(path).then(
        (url) => node.setAttribute(attribute, url),
        () => node.dispatchEvent(new Event('error')),
      );
    }
}
export function installReceiptLoader(root = globalThis.document?.body) {
  if (!tokenMode() || !root || typeof MutationObserver === 'undefined') return;
  hydrate(root);
  new MutationObserver((changes) => {
    for (const change of changes)
      for (const node of change.addedNodes)
        if (node.nodeType === 1) hydrate(node.parentNode || node);
  }).observe(root, { childList: true, subtree: true });
}
