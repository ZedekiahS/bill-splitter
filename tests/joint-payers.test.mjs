import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePayers, splitJoint } from '../public/scripts/joint-payers.mjs';

const sum = (values) => values.reduce((n, v) => n + v, 0);

test('each part equals what its payer paid and each share is preserved', () => {
  const parts = splitJoint(
    [
      ['a', 20000],
      ['b', 16800],
    ],
    { a: 12267, b: 12267, c: 12266 },
  );
  assert.deepEqual(
    parts.map((p) => p.amountCents),
    [20000, 16800],
  );
  for (const part of parts) assert.equal(sum(Object.values(part.shares)), part.amountCents);
  for (const [id, share] of Object.entries({ a: 12267, b: 12267, c: 12266 }))
    assert.equal(sum(parts.map((p) => p.shares[id] || 0)), share);
});

test('random bills always balance to the cent', () => {
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  for (let run = 0; run < 500; run++) {
    const people = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, 1 + random(6));
    const shares = Object.fromEntries(people.map((id) => [id, random(5000)]));
    const total = sum(Object.values(shares));
    if (total < 3) continue;
    const payerCount = 2 + random(3);
    const cuts = [
      ...new Set(Array.from({ length: payerCount - 1 }, () => 1 + random(total - 1))),
    ].sort((x, y) => x - y);
    const amounts = [...cuts, total].map((cut, i, all) => cut - (all[i - 1] || 0));
    const payers = amounts.map((cents, i) => [`p${i}`, cents]);
    const parts = splitJoint(payers, shares);
    parts.forEach((part, i) => {
      assert.equal(sum(Object.values(part.shares)), payers[i][1]);
      assert.ok(Object.values(part.shares).every((v) => v > 0));
    });
    for (const [id, share] of Object.entries(shares))
      assert.equal(sum(parts.map((p) => p.shares[id] || 0)), share);
  }
});

test('payers are validated against members and the total', () => {
  const members = { a: {}, b: {} };
  assert.throws(() => normalizePayers({ a: 100 }, 100, members), /2–10/);
  assert.throws(() => normalizePayers({ a: 50, x: 50 }, 100, members), /付款人/);
  assert.throws(() => normalizePayers({ a: 50, b: 0 }, 50, members), /大于 0/);
  assert.throws(() => normalizePayers({ a: 50, b: 40 }, 100, members), /合计/);
  assert.deepEqual(normalizePayers({ a: 60, b: 40 }, 100, members), [
    ['a', 60],
    ['b', 40],
  ]);
});
