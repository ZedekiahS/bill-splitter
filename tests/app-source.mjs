// The ledger app (public/app.html) is split into page modules that share one
// scope through imports. Tests that drive it inside a vm context join those
// modules into one script: in module evaluation order, without the import
// statements and export keywords. `imports` holds every binding they import
// from the other modules, ready to spread into the vm context.
import { readFile } from 'node:fs/promises';

const dir = new URL('../public/scripts/', import.meta.url);
export const appModules = [
  'app.mjs',
  'app-state.mjs',
  'app-shell.mjs',
  'overview-page.mjs',
  'expenses-page.mjs',
  'expense-dialogs.mjs',
  'settlements-page.mjs',
  'members-page.mjs',
  'personal-page.mjs',
  'ledger-settings.mjs',
  'invitation-page.mjs',
  'account-page.mjs',
];
const importPattern = /^import\s+([^;]+?)\s+from\s+['"](.+?)['"];\r?\n/gm;
const texts = Object.fromEntries(
  await Promise.all(appModules.map(async (f) => [f, await readFile(new URL(f, dir), 'utf8')])),
);
const order = [];
(function visit(file, active = new Set()) {
  if (order.includes(file) || active.has(file)) return;
  active.add(file);
  for (const [, , path] of texts[file].matchAll(importPattern)) {
    const name = path.replace(/^\.\//, '');
    if (appModules.includes(name)) visit(name, active);
  }
  order.push(file);
})('app.mjs');
export const imports = {};
for (const file of order)
  for (const [, binding, path] of texts[file].matchAll(importPattern)) {
    if (appModules.includes(path.replace(/^\.\//, ''))) continue;
    const mod = await import(new URL(path, dir));
    if (binding.startsWith('{'))
      for (const name of binding
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean))
        imports[name] = mod[name];
    else imports[binding] = mod.default;
  }
export const appSource = order
  .map((file) => texts[file].replace(importPattern, '').replace(/^export /gm, ''))
  .join('\n');
// One top-level function of the joined source, e.g. functionSource('render').
export function functionSource(name) {
  const start = appSource.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`No function ${name} in the app modules`);
  const rest = appSource
    .slice(start + 1)
    .search(/^(?:async function |function |const |let |\/\/)/m);
  return appSource.slice(start, rest < 0 ? undefined : start + 1 + rest);
}
