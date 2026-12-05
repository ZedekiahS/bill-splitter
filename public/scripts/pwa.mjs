// Installable app support. The service worker (public/sw.js) is optional: the
// app works the same without it, for example in private windows.
const PRIVATE_CACHE = 'bs-private-v1';
export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !globalThis.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
// Remove the last-loaded ledger data kept for offline viewing.
export async function clearPrivateCache() {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: 'clear-private' });
    await globalThis.caches?.delete(PRIVATE_CACHE);
  } catch {}
}
