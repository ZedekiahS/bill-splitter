import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { database, migrate } from '../server/database.mjs';
import { purgeExpired } from '../server/maintenance.mjs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required; use the dedicated local test database.');
const target = new URL(url);
if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !target.pathname.endsWith('_test'))
  throw new Error('Tests require a loopback database ending in _test.');
const pool = database(url);
before(() => migrate(pool));
after(() => pool.end());

test('maintenance removes only expired sessions, limits, statement links and old request records', async () => {
  const user = randomUUID();
  await pool.query("INSERT INTO bs_users(id,display_name) VALUES($1,'Cleanup')", [user]);
  const tag = randomUUID();
  await pool.query(
    `INSERT INTO bs_sessions(token_hash,user_id,expires_at) VALUES
     ($1,$3,now()-interval '1 minute'),($2,$3,now()+interval '1 day')`,
    [`old-${tag}`, `live-${tag}`, user],
  );
  await pool.query(
    `INSERT INTO bs_auth_limits(key,count,expires_at) VALUES
     ($1,3,now()-interval '1 minute'),($2,3,now()+interval '1 minute')`,
    [`old-${tag}`, `live-${tag}`],
  );
  const oldKey = randomUUID(),
    liveKey = randomUUID();
  await pool.query(
    `INSERT INTO bs_requests(user_id,key,fingerprint,result,created_at) VALUES
     ($1,$2,'f','{}',now()-interval '31 days'),($1,$3,'f','{}',now()-interval '29 days')`,
    [user, oldKey, liveKey],
  );
  const removed = await purgeExpired(pool);
  assert.ok(removed.sessions >= 1 && removed.authLimits >= 1 && removed.requests >= 1);
  const count = async (sql, values) => (await pool.query(sql, values)).rowCount;
  assert.equal(await count('SELECT 1 FROM bs_sessions WHERE token_hash=$1', [`old-${tag}`]), 0);
  assert.equal(await count('SELECT 1 FROM bs_sessions WHERE token_hash=$1', [`live-${tag}`]), 1);
  assert.equal(await count('SELECT 1 FROM bs_auth_limits WHERE key=$1', [`old-${tag}`]), 0);
  assert.equal(await count('SELECT 1 FROM bs_auth_limits WHERE key=$1', [`live-${tag}`]), 1);
  assert.equal(await count('SELECT 1 FROM bs_requests WHERE key=$1', [oldKey]), 0);
  assert.equal(await count('SELECT 1 FROM bs_requests WHERE key=$1', [liveKey]), 1);
});
