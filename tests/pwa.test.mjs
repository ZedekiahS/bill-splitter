import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { swAssets } from '../scripts/update-sw-assets.mjs';

const read = (path) => readFileSync(new URL('../public/' + path, import.meta.url), 'utf8');

test('the service worker precaches exactly the current pages, modules and icons', () => {
  const listed = [...read('sw.js').matchAll(/^\s+'(\/[^']+)',$/gm)].map((m) => m[1]);
  assert.deepEqual(listed, swAssets(), 'Run: node scripts/update-sw-assets.mjs');
  for (const asset of listed)
    assert.ok(existsSync(new URL('../public' + asset, import.meta.url)), asset);
});

test('the manifest is installable and the service worker never caches writes or other APIs', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable'));
  for (const page of ['app.html', 'index.html'])
    assert.match(read(page), /rel="manifest" href="\/manifest.webmanifest"/);
  const sw = read('sw.js');
  assert.match(sw, /request\.method !== 'GET'/);
  const readable = sw.slice(
    sw.indexOf('READABLE_API'),
    sw.indexOf('];', sw.indexOf('READABLE_API')),
  );
  assert.doesNotMatch(readable, /export|statement-links|statement\/view|receipts|commands/);
});
