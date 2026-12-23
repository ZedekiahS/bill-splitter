import { database, migrate } from './database.mjs';
// Neon's pooled address (-pooler) breaks the session-level lock used by reminders.
if (/-pooler\./.test(process.env.DATABASE_URL))
  throw new Error('Use the direct Neon connection string: turn off "Connection pooling".');
const pool = database(process.env.DATABASE_URL);
try {
  await migrate(pool);
  console.log('Database schema is ready.');
} finally {
  await pool.end();
}
