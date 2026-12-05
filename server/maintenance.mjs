// Financial requests may be replayed from a long-lived offline draft.
export async function purgeExpired(pool) {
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
