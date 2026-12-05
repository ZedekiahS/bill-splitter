// Measures how ledger size affects the main server paths. For each size it
// builds a realistic ledger in memory (4 members, receipts excluded, a third of
// the expenses partly repaid, some corrected), stores it, then times:
//   - one more expense through the real API (load + lock + validate + rewrite JSONB)
//   - loading the ledger, the update check, and the cross-ledger consumption report
//
//   BENCH_DATABASE_URL=postgresql://…/bill_splitter_bench node scripts/benchmark-ledger.mjs [sizes…]
//
// The database name must end in _test or _bench: the script inserts rows.
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { database, migrate } from '../server/database.mjs';
import { buildApp } from '../server/app.mjs';
import { createStateStore } from '../public/scripts/ledger-domain.mjs';
import { remainingBetween } from '../public/scripts/ledger-core.mjs';

const url = process.env.BENCH_DATABASE_URL;
if (!url || !/_(test|bench)$/.test(new URL(url).pathname))
  throw new Error('Set BENCH_DATABASE_URL to a database whose name ends in _test or _bench.');
const sizes = process.argv.slice(2).map(Number).filter(Boolean);
if (!sizes.length) sizes.push(100, 1000, 3000, 6000);
const pool = database(url),
  origin = 'http://127.0.0.1:2801';
await migrate(pool);
await pool.query('DELETE FROM bs_auth_limits');
const app = await buildApp({ pool, origins: [origin] });
const call = (method, path, body, cookie) =>
  app.inject({
    method,
    url: path,
    payload: body,
    headers: {
      origin,
      ...(cookie ? { cookie } : {}),
      'x-bill-splitter': '1',
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
  });
async function time(label, action, runs = 5) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const response = await action(i);
    samples.push(performance.now() - start);
    if (response.statusCode >= 300) throw new Error(`${label}: ${response.body}`);
  }
  samples.sort((a, b) => a - b);
  return Math.round(samples[Math.floor(samples.length / 2)]);
}

const results = [];
for (const size of sizes) {
  const registered = await call('POST', '/api/auth/register', {
    email: `bench-${randomUUID()}@example.test`,
    displayName: 'Bench',
    password: 'Strong-local-bench-123!',
  });
  const cookie = registered.headers['set-cookie'].split(';')[0],
    user = registered.json().user;
  const state = {
    ledgers: {},
    members: {},
    expenses: {},
    payments: {},
    templates: {},
    occurrences: {},
    invites: {},
    claims: {},
  };
  const store = createStateStore({
    user,
    read: () => state,
    mutate: (fn) => fn(state, user, new Date().toISOString()),
  });
  const id = await store.createLedger({ title: `Bench ${size}`, currency: 'CNY' });
  const members = ['owner'];
  for (const name of ['Bo', 'Cy', 'Di']) members.push(await store.addMember(id, name));
  for (let i = 0; i < size; i++) {
    const amount = 1000 + (i % 97) * 37,
      share = Math.floor(amount / 4);
    const shares = Object.fromEntries(members.map((m) => [m, share]));
    shares.owner += amount - share * 4;
    const expenseId = await store.addExpense(id, {
      title: `Expense ${i}`,
      amountCents: amount,
      date: `2026-${String((i % 12) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      payerMemberId: 'owner',
      splitMode: 'exact',
      shares,
      note: i % 5 ? '' : 'Shared groceries and household items',
    });
    if (i % 3 === 0) {
      const expense = state.expenses[id][expenseId];
      await store.recordPayment(id, {
        expenseId,
        fromMemberId: members[1],
        toMemberId: 'owner',
        amountCents: Math.floor(share / 2),
        date: '2026-12-01',
        expectedVersion: expense.version || 1,
        expectedRemaining: remainingBetween(expense, members[1], 'owner'),
      });
    }
  }
  await pool.query('INSERT INTO bs_ledgers(id,owner_id,body) VALUES($1,$2,$3)', [
    id,
    user.uid,
    state,
  ]);
  await pool.query('INSERT INTO bs_memberships(ledger_id,user_id) VALUES($1,$2)', [id, user.uid]);
  const { rows } = await pool.query(
    'SELECT pg_column_size(body) AS stored, octet_length(body::text) AS json FROM bs_ledgers WHERE id=$1',
    [id],
  );
  const shares = Object.fromEntries(members.map((m) => [m, 250]));
  results.push({
    expenses: size,
    'JSON KB': Math.round(rows[0].json / 1024),
    'stored KB': Math.round(rows[0].stored / 1024),
    'add expense ms': await time('add', (i) =>
      call(
        'POST',
        `/api/ledgers/${id}/commands`,
        {
          type: 'addExpense',
          args: [
            {
              title: `Extra ${i}`,
              amountCents: 1000,
              date: '2026-12-02',
              payerMemberId: 'owner',
              splitMode: 'exact',
              shares,
            },
          ],
        },
        cookie,
      ),
    ),
    'response KB': Math.round(
      (await call('GET', `/api/ledgers/${id}`, undefined, cookie)).rawPayload.length / 1024,
    ),
    'gzip KB': Math.round(
      (
        await app.inject({
          method: 'GET',
          url: `/api/ledgers/${id}`,
          headers: { cookie, 'accept-encoding': 'gzip' },
        })
      ).rawPayload.length / 1024,
    ),
    'open ledger ms': await time('get', () => call('GET', `/api/ledgers/${id}`, undefined, cookie)),
    'update check ms': await time('updates', () =>
      call('GET', '/api/ledger-updates', undefined, cookie),
    ),
    'consumption ms': await time('consumption', () =>
      call('GET', '/api/personal-consumption', undefined, cookie),
    ),
  });
  console.log(JSON.stringify(results.at(-1)));
}
console.table(results);
await app.close();
await pool.end();
