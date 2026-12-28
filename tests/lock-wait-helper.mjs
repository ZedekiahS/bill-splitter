import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { transaction } from '../server/database.mjs';

// Observe outside the gate transaction so each poll has a fresh activity snapshot.
// Time only limits polling. PostgreSQL must report the lock before we proceed.
async function waitForLock(pool, request, blocker, event) {
  const deadline = Date.now() + 10000;
  do {
    const early = await Promise.race([request, delay(15)]);
    if (early) assert.fail(`HTTP ${early.status} returned before the ${event} wait`);
    const { rows } = await pool.query(
      `SELECT pid, wait_event FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
       AND $1::int = ANY(pg_blocking_pids(pid))`,
      [blocker],
    );
    if (rows.length) {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].wait_event, event);
      return rows[0].pid;
    }
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${event} lock held by PID ${blocker}`);
}

// SHARE permits the idempotency lookup but stops the first writer at the final
// bs_requests INSERT, while it still owns the ledger row and idempotency key.
export async function competingWrites(pool, event, first, second) {
  const pending = [];
  try {
    await transaction(pool, async (gate) => {
      await gate.query("SET LOCAL lock_timeout = '5s'");
      await gate.query("SET LOCAL idle_in_transaction_session_timeout = '30s'");
      await gate.query('LOCK TABLE bs_requests IN SHARE MODE');
      const {
        rows: [gatePid],
      } = await gate.query('SELECT pg_backend_pid() AS pid');
      pending.push(first());
      const writer = await waitForLock(pool, pending[0], gatePid.pid, 'relation');
      pending.push(second());
      const waiter = await waitForLock(pool, pending[1], writer, event);
      const {
        rows: [chain],
      } = await pool.query(
        `SELECT $1::int = ANY(pg_blocking_pids($2))
            AND $2::int = ANY(pg_blocking_pids($3)) AS blocked`,
        [gatePid.pid, writer, waiter],
      );
      assert.ok(chain.blocked, 'Both requests must still be waiting before the gate opens');
    });
  } finally {
    // Release the gate before draining requests, including on timeout or assertion failure.
    await Promise.allSettled(pending);
  }
  return Promise.all(pending);
}
