process.env.TZ ||= 'Asia/Shanghai';
// The Windows launcher reads this argument from the listening process to identify its commit.
const expectedPrefix = '--expected-revision=';
const expected = process.argv.slice(2).find((argument) => argument.startsWith(expectedPrefix));
if (expected !== undefined) {
  const { revision } = await import('./revision.mjs');
  if (expected.slice(expectedPrefix.length) !== revision) {
    throw new Error('The running revision does not match the expected revision.');
  }
}
const { database } = await import('./database.mjs');
const { buildApp } = await import('./app.mjs');
const { startMaintenance } = await import('./maintenance.mjs');
const { createMailer } = await import('./mailer.mjs');
const { createReceiptStorage } = await import('./receipt-storage.mjs');
const { createErrorReporter } = await import('./error-reporting.mjs');
const { createPushSender, startReminders } = await import('./reminders.mjs');
const { createAssistant } = await import('./assist.mjs');
const { revision } = await import('./revision.mjs');
const errorReporter = createErrorReporter(process.env, { release: revision || undefined });
process.on('unhandledRejection', (error) => errorReporter.capture(error, { kind: 'process' }));
const production = process.env.NODE_ENV === 'production',
  port = Number(process.env.PORT || 2801);
const pool = database(process.env.DATABASE_URL);
await pool.query('SELECT version FROM bs_schema WHERE version=1');
const app = await buildApp({
  pool,
  production,
  logger: { level: process.env.LOG_LEVEL || 'info' },
  // Render provides RENDER_EXTERNAL_URL, the service's own https address.
  origins: (
    process.env.PUBLIC_ORIGINS ||
    process.env.RENDER_EXTERNAL_URL ||
    `http://127.0.0.1:${port},http://localhost:${port}`
  )
    .split(',')
    .map((s) => s.trim()),
  registration: process.env.ALLOW_REGISTRATION !== 'false',
  // Sign-ups per IP address per 15 minutes; raised only for local browser tests.
  registerLimit: Number(process.env.REGISTER_LIMIT_PER_IP) || 10,
  trustProxy: process.env.TRUST_PROXY || false,
  mailer: createMailer(process.env),
  receiptStorage: createReceiptStorage(process.env),
  errorReporter,
  appOrigins: (process.env.APP_ORIGINS || '').split(',').map((s) => s.trim()),
  publicBase: process.env.PUBLIC_BASE_URL || undefined,
  push: createPushSender(process.env),
  assistant: createAssistant(process.env),
});
await app.listen({ port, host: process.env.HOST || '127.0.0.1' });
const stopMaintenance = startMaintenance(pool, app.log);
const stopReminders = startReminders(app.reminders, app.log);
console.log(`Bill Splitter: http://${process.env.HOST || '127.0.0.1'}:${port}`);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, async () => {
    stopMaintenance();
    stopReminders();
    await app.close();
    await pool.end();
    process.exit(0);
  });
