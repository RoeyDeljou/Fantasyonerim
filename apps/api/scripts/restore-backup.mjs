#!/usr/bin/env node
// Restores an encrypted `db_backup` (apps/api/src/jobs/backup.ts) into an EMPTY database with the migrations applied.
// Step by step: docs/OPERATIONS.md "Restore a backup". Run from the repo root after `npm install`:
//
//   SECRETS_KEY=… S3_ENDPOINT=… S3_BUCKET=… S3_ACCESS_KEY_ID=… S3_SECRET_ACCESS_KEY=… \
//     node apps/api/scripts/restore-backup.mjs backups/2026-12-02-xxxx.fbk --database-url postgresql://… [--dry-run]
//
//   node apps/api/scripts/restore-backup.mjs ./backup.fbk --dry-run     decrypt + verify a downloaded file only
//   node apps/api/scripts/restore-backup.mjs --list                     list the bucket's backups (S3_* needed)
//
// The restore code itself is TypeScript (src/backup/restore.ts, the same code the tests exercise), loaded via tsx.
import { register } from 'tsx/esm/api';

register();
const { restoreCli } = await import('../src/backup/restore.ts');
try {
  process.exitCode = await restoreCli(process.argv.slice(2), process.env);
} catch (err) {
  console.error(`restore failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
