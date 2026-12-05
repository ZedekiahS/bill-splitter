// Copies receipts stored in PostgreSQL to the configured object storage and then
// clears their bytes, one receipt per transaction. Safe to stop and run again.
//   node --env-file=.env scripts/move-receipts-to-object-storage.mjs [--dry-run]
import { database } from '../server/database.mjs';
import { createReceiptStorage } from '../server/receipt-storage.mjs';

const dryRun = process.argv.includes('--dry-run');
const storage = createReceiptStorage(process.env);
if (!storage) throw new Error('Set RECEIPT_STORAGE=s3 and the S3_* variables first.');
const pool = database(process.env.DATABASE_URL);
let moved = 0;
try {
  for (;;) {
    const { rows } = await pool.query(
      'SELECT id,ledger_id,mime FROM bs_receipts WHERE object_key IS NULL ORDER BY id LIMIT 50',
    );
    if (!rows.length || dryRun) {
      if (dryRun) {
        const { rows: count } = await pool.query(
          'SELECT count(*)::int AS n FROM bs_receipts WHERE object_key IS NULL',
        );
        console.log(`${count[0].n} receipts would be moved.`);
      }
      break;
    }
    for (const row of rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: locked } = await client.query(
          'SELECT bytes FROM bs_receipts WHERE id=$1 AND object_key IS NULL FOR UPDATE',
          [row.id],
        );
        if (locked.length) {
          const key = storage.key(row.ledger_id, row.id);
          await storage.put(key, locked[0].bytes, row.mime);
          // Read back before the database copy is dropped.
          if (!(await storage.get(key)).equals(locked[0].bytes))
            throw new Error(`Stored copy of ${row.id} does not match.`);
          await client.query('UPDATE bs_receipts SET bytes=NULL,object_key=$2 WHERE id=$1', [
            row.id,
            key,
          ]);
          moved++;
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    console.log(`Moved ${moved} receipts so far.`);
  }
} finally {
  await pool.end();
}
console.log(dryRun ? 'Dry run finished.' : `Done. Moved ${moved} receipts.`);
