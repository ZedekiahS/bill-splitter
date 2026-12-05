// One metadata limit for JSON/ZIP export and both import transports.
export {
  MAX_BACKUP_METADATA_BYTES,
  checkBackupMetadata,
} from '../public/scripts/backup-format.mjs';
export const MAX_BACKUP_RECEIPT_BYTES = 2 * 1024 * 1024;
