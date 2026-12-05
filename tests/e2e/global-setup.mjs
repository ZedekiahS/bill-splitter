import pg from 'pg';
// Registration is rate limited per address and every browser test comes from
// 127.0.0.1, so each run starts from a clean limit window.
export default async function globalSetup() {
  const client = new pg.Client({
    connectionString: process.env.E2E_DATABASE_URL || process.env.TEST_DATABASE_URL,
  });
  await client.connect();
  try {
    await client.query('DELETE FROM bs_auth_limits');
  } catch (error) {
    if (error.code !== '42P01') throw error;
  } finally {
    await client.end();
  }
}
