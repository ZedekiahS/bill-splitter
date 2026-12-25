import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memberTone } from '../public/scripts/member-tone.mjs';

const member = (id, minute) => ({ id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)) });
const iso = (m) => ({ ...m, createdAt: m.createdAt.toISOString() });

test('a member keeps the same avatar tone whatever the list order', () => {
  const a = iso(member('z', 1)),
    b = iso(member('a', 2)),
    c = iso(member('m', 3));
  assert.deepEqual(
    [a, b, c].map((m) => memberTone([a, b, c], m.id)),
    [0, 1, 2],
  );
  assert.deepEqual(
    [a, b, c].map((m) => memberTone([c, b, a], m.id)),
    [0, 1, 2],
  );
});
test('adding a member never recolours the others', () => {
  const early = [iso(member('b', 1)), iso(member('c', 2))],
    later = [iso(member('a', 9)), ...early];
  for (const m of early) assert.equal(memberTone(early, m.id), memberTone(later, m.id));
  assert.equal(memberTone(early, 'missing'), 0);
});
