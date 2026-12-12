// Rewrites the ASSETS list in public/sw.js from the pages' module graphs.
// Run after adding, renaming or removing a frontend module or icon:
//   node scripts/update-sw-assets.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../public');
export function swAssets() {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(
      /(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g,
    ))
      walk(resolve(dirname(file), spec));
  };
  for (const entry of ['app.mjs', 'login.mjs']) walk(resolve(root, 'scripts', entry));
  const modules = [...seen].map((file) => '/' + relative(root, file).replaceAll('\\', '/'));
  return [
    '/app.html',
    '/index.html',
    '/styles/app.css',
    '/favicon.svg',
    '/icons/shared-table.svg',
    '/icons/split-bill.svg',
    '/manifest.webmanifest',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    ...modules.sort(),
  ];
}
export function renderAssets(source, assets = swAssets()) {
  return source.replace(
    /\/\* assets:start \*\/[\s\S]*?\/\* assets:end \*\//,
    `/* assets:start */\n${assets.map((a) => `  '${a}',`).join('\n')}\n  /* assets:end */`,
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = resolve(root, 'sw.js');
  writeFileSync(file, renderAssets(readFileSync(file, 'utf8')));
  console.log('Updated public/sw.js');
}
