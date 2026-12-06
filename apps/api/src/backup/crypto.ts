import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Backup file encryption: AES-256-GCM with a key derived (HKDF-SHA256) from SECRETS_KEY, so no new secret is
 * needed and the backup key is never the key that protects the stored social tokens.
 *
 * File layout: MAGIC (8 bytes, also the GCM additional data) · IV (12 random bytes) · ciphertext · tag (16 bytes).
 * The plaintext is the gzip'd NDJSON export (backup/dump.ts). A flipped bit anywhere, a truncated file or another
 * SECRETS_KEY fails authentication: nothing is ever restored from a file that isn't exactly what was written.
 */
export const BACKUP_MAGIC = Buffer.from('FNTBAK01', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HKDF_SALT = Buffer.from('fantasyonerim/db-backup', 'utf8');
const HKDF_INFO = Buffer.from('aes-256-gcm v1', 'utf8');

export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

/** The backup key for a 32-byte SECRETS_KEY (deterministic: the same SECRETS_KEY always decrypts). */
export function deriveBackupKey(secretsKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', secretsKey, HKDF_SALT, HKDF_INFO, 32));
}

const SNAPSHOT_HKDF_SALT = Buffer.from('fantasyonerim/app-snapshot', 'utf8');

/**
 * The boot snapshot's key (perf/snapshot.ts): the same construction with its own salt, so it is neither the backup
 * key nor the key that protects the stored social tokens.
 */
export function deriveSnapshotKey(secretsKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', secretsKey, SNAPSHOT_HKDF_SALT, HKDF_INFO, 32));
}

export function encryptBackup(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(BACKUP_MAGIC);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([BACKUP_MAGIC, iv, body, cipher.getAuthTag()]);
}

/** Throws BackupFormatError when the file isn't a backup, was modified / truncated, or another key made it. */
export function decryptBackup(key: Buffer, file: Buffer): Buffer {
  if (file.length < BACKUP_MAGIC.length + IV_BYTES + TAG_BYTES) {
    throw new BackupFormatError('Not a Fantasyonerim backup (file too short)');
  }
  if (!file.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new BackupFormatError('Not a Fantasyonerim backup (unknown header)');
  }
  const iv = file.subarray(BACKUP_MAGIC.length, BACKUP_MAGIC.length + IV_BYTES);
  const body = file.subarray(BACKUP_MAGIC.length + IV_BYTES, file.length - TAG_BYTES);
  const tag = file.subarray(file.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(BACKUP_MAGIC);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new BackupFormatError('Backup failed authentication (modified, truncated, or another SECRETS_KEY)');
  }
}
