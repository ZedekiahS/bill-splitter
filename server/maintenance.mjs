// Periodic removal of rows that can no longer be used. Idempotency records are
// kept long enough for any realistic client retry of an uncertain write.
export const REQUEST_RETENTION_DAYS = 30;

export async function purgeExpired(pool, { requestRetentionDays = REQUEST_RETENTION_DAYS } = {}) {
  const run = async (sql, values = []) => (await pool.query(sql, values)).rowCount;
  return {
    sessions: await run('DELETE FROM bs_sessions WHERE expires_at < now()'),
    authLimits: await run('DELETE FROM bs_auth_limits WHERE expires_at < now()'),
    emailTokens: await run('DELETE FROM bs_email_tokens WHERE expires_at < now()'),
    statementLinks: await run('DELETE FROM bs_statement_links WHERE expires_at < now()'),
    // Long enough that a still-pending item is not sent again.
    reminders: await run(
      "DELETE FROM bs_reminders_sent WHERE sent_at < now() - interval '90 days'",
    ),
    requests: await run(
      'DELETE FROM bs_requests WHERE created_at < now() - make_interval(days => $1)',
      [requestRetentionDays],
    ),
  };
}

export function startMaintenance(pool, log, { intervalMs = 6 * 60 * 60 * 1000 } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const removed = await purgeExpired(pool);
      log.info({ event: 'maintenance.purged', removed }, 'Expired rows removed');
    } catch (error) {
      log.warn({ event: 'maintenance.failed', message: error.message }, 'Maintenance failed');
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 10_000);
  const timer = setInterval(tick, intervalMs);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
