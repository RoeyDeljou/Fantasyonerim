import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { parseSecretsKey } from '../secrets.js';
import { latestMigration, listTables, quoteIdent, type RawSql } from './catalog.js';
import { decryptBackup, deriveBackupKey } from './crypto.js';
import { ManifestSchema, type BackupManifest } from './dump.js';

/**
 * Restore of a backup made by the `db_backup` job (backup/dump.ts) into an EMPTY database that has the migrations
 * applied (`prisma migrate deploy`). One transaction: tables in foreign-key order, rows in batches through
 * `jsonb_populate_recordset` (Postgres converts every JSON value back to its column type), serial sequences
 * moved past the restored ids, row counts verified against the manifest. Anything wrong → rolled back, nothing
 * half-restored. CLI: apps/api/scripts/restore-backup.mjs (docs/OPERATIONS.md).
 */
export const RESTORE_BATCH_ROWS = 500;
export const RESTORE_TIMEOUT_MS = 60 * 60_000;
export const BACKUP_PREFIX = 'backups/';

export interface ParsedBackup {
  manifest: BackupManifest;
  rows: Map<string, Record<string, unknown>[]>;
  total: number;
}

const RowLineSchema = z.object({ t: z.string(), r: z.record(z.string(), z.unknown()) });
const EndLineSchema = z.object({ kind: z.literal('end'), rows: z.number().int().nonnegative() });

/** Decrypts + decompresses + validates a backup file (manifest, every row line, end marker, counts). */
export function parseBackup(file: Buffer, secretsKey: Buffer): ParsedBackup {
  const plain = gunzipSync(decryptBackup(deriveBackupKey(secretsKey), file)).toString('utf8');
  const lines = plain.split('\n').filter((l) => l.length > 0);
  const manifest = ManifestSchema.parse(JSON.parse(lines[0] ?? 'null'));
  const end = EndLineSchema.parse(JSON.parse(lines.at(-1) ?? 'null'));
  const rows = new Map<string, Record<string, unknown>[]>(manifest.tables.map((t) => [t.name, []]));
  for (const line of lines.slice(1, -1)) {
    const { t, r } = RowLineSchema.parse(JSON.parse(line));
    const list = rows.get(t);
    if (list === undefined) throw new Error(`backup: row for table ${t}, which the manifest doesn't list`);
    list.push(r);
  }
  let total = 0;
  for (const table of manifest.tables) {
    const n = rows.get(table.name)?.length ?? 0;
    if (n !== table.rows) throw new Error(`backup: ${table.name} has ${n} rows, manifest says ${table.rows}`);
    total += n;
  }
  if (total !== end.rows) throw new Error(`backup: ${total} rows, end marker says ${end.rows}`);
  return { manifest, rows, total };
}

export interface RestoreReport {
  migration: { backup: string | null; target: string | null };
  tables: { name: string; rows: number }[];
  total: number;
  sequences: number;
  dryRun: boolean;
}

class DryRunRollback extends Error {
  constructor(readonly report: RestoreReport) {
    super('dry run: rolled back');
  }
}

/**
 * Loads a parsed backup into `prisma`'s database. Refuses a non-empty database, a target missing a table or
 * column the backup has, and a target on an OLDER migration than the backup. `dryRun` does everything (inserts
 * and checks included) and then rolls back.
 */
export async function restoreBackup(
  prisma: PrismaClient,
  backup: ParsedBackup,
  options: { dryRun?: boolean; batchRows?: number } = {},
): Promise<RestoreReport> {
  const batchRows = options.batchRows ?? RESTORE_BATCH_ROWS;
  const dryRun = options.dryRun ?? false;
  try {
    return await prisma.$transaction(
      async (tx) => {
        const report = await restoreIn(tx, backup, batchRows, dryRun);
        if (dryRun) throw new DryRunRollback(report);
        return report;
      },
      { timeout: RESTORE_TIMEOUT_MS, maxWait: 30_000 },
    );
  } catch (err) {
    if (err instanceof DryRunRollback) return err.report;
    throw err;
  }
}

async function restoreIn(
  sql: RawSql,
  backup: ParsedBackup,
  batchRows: number,
  dryRun: boolean,
): Promise<RestoreReport> {
  const target = await latestMigration(sql);
  const wanted = backup.manifest.migration;
  if (target === null)
    throw new Error('target database has no migrations: run `prisma migrate deploy` first');
  if (wanted !== null && target < wanted) {
    throw new Error(
      `target database is on migration ${target}, the backup on ${wanted}: deploy the migrations`,
    );
  }
  const tables = await listTables(sql);
  const byName = new Map(tables.map((t) => [t.name, t]));
  for (const t of backup.manifest.tables) {
    const table = byName.get(t.name);
    if (table === undefined) throw new Error(`target database has no table ${t.name}`);
    const missing = t.columns.filter((c) => !table.columns.includes(c));
    if (missing.length > 0) throw new Error(`target table ${t.name} lacks column(s) ${missing.join(', ')}`);
  }
  const counts = await countRows(
    sql,
    tables.map((t) => t.name),
  );
  const nonEmpty = [...counts].filter(([, n]) => n > 0).map(([name]) => name);
  if (nonEmpty.length > 0) {
    throw new Error(
      `target database is not empty (${nonEmpty.join(', ')}): restore only into an empty database`,
    );
  }

  const manifestTables = new Map(backup.manifest.tables.map((t) => [t.name, t]));
  for (const table of tables) {
    const entry = manifestTables.get(table.name);
    const rows = backup.rows.get(table.name) ?? [];
    if (entry === undefined || rows.length === 0) continue;
    // Only the backup's columns: a column added by a newer migration gets its default.
    const cols = entry.columns.map(quoteIdent).join(', ');
    const statement = `INSERT INTO ${quoteIdent(table.name)} (${cols})
      SELECT ${cols} FROM jsonb_populate_recordset(NULL::${quoteIdent(table.name)}, $1::jsonb)`;
    for (let i = 0; i < rows.length; i += batchRows) {
      await sql.$executeRawUnsafe(statement, JSON.stringify(rows.slice(i, i + batchRows)));
    }
  }

  const sequences = await fixSequences(sql);
  const after = await countRows(
    sql,
    tables.map((t) => t.name),
  );
  for (const t of backup.manifest.tables) {
    if ((after.get(t.name) ?? 0) !== t.rows) {
      throw new Error(
        `restore: ${t.name} has ${after.get(t.name) ?? 0} rows after the load, expected ${t.rows}`,
      );
    }
  }
  return {
    migration: { backup: wanted, target },
    tables: backup.manifest.tables.map((t) => ({ name: t.name, rows: t.rows })),
    total: backup.total,
    sequences,
    dryRun,
  };
}

async function countRows(sql: RawSql, names: readonly string[]): Promise<Map<string, number>> {
  if (names.length === 0) return new Map();
  const rows = await sql.$queryRawUnsafe<{ i: number; n: number }[]>(
    names
      .map((name, i) => `SELECT ${i} AS i, count(*)::int AS n FROM ${quoteIdent(name)}`)
      .join(' UNION ALL '),
  );
  return new Map(rows.map((r) => [names[r.i] ?? '', r.n]));
}

/** Every serial / identity sequence moved past the largest restored value (none in today's schema). */
async function fixSequences(sql: RawSql): Promise<number> {
  const seqs = await sql.$queryRawUnsafe<{ tbl: string; col: string; seq: string }[]>(`
    SELECT c.relname::text AS tbl, a.attname::text AS col,
      pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS seq
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL`);
  for (const s of seqs) {
    await sql.$queryRawUnsafe(
      `SELECT setval($1::regclass, COALESCE((SELECT max(${quoteIdent(s.col)}) FROM ${quoteIdent(s.tbl)}), 0) + 1, false)`,
      s.seq,
    );
  }
  return seqs.length;
}

// ---------- where the file comes from (CLI) ----------

export interface BackupSourceEnv {
  S3_ENDPOINT?: string | undefined;
  S3_REGION?: string | undefined;
  S3_BUCKET?: string | undefined;
  S3_ACCESS_KEY_ID?: string | undefined;
  S3_SECRET_ACCESS_KEY?: string | undefined;
  S3_PUBLIC_BASE_URL?: string | undefined;
}

function s3From(env: BackupSourceEnv): { client: S3Client; bucket: string } | null {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) return null;
  return {
    client: new S3Client({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION || 'auto',
      forcePathStyle: true,
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    }),
    bucket: env.S3_BUCKET,
  };
}

/** A local file path, or an object key (`backups/…`) read with the S3_* credentials or from S3_PUBLIC_BASE_URL. */
export async function readBackupSource(
  source: string,
  env: BackupSourceEnv,
  fetchImpl = fetch,
): Promise<Buffer> {
  if (existsSync(source)) return readFile(source);
  if (!source.startsWith(BACKUP_PREFIX))
    throw new Error(`no such file, and not an object key (${BACKUP_PREFIX}…)`);
  const s3 = s3From(env);
  if (s3 !== null) {
    const res = await s3.client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: source }));
    if (res.Body === undefined) throw new Error(`empty object ${source}`);
    return Buffer.from(await res.Body.transformToByteArray());
  }
  if (env.S3_PUBLIC_BASE_URL) {
    const res = await fetchImpl(`${env.S3_PUBLIC_BASE_URL.replace(/\/+$/, '')}/${source}`);
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  throw new Error('set S3_ENDPOINT/S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY (or S3_PUBLIC_BASE_URL)');
}

/** The bucket's backups, newest first (needs the S3_* credentials: the bucket itself never lists publicly). */
export async function listBackups(
  env: BackupSourceEnv,
): Promise<{ key: string; bytes: number; at: string }[]> {
  const s3 = s3From(env);
  if (s3 === null)
    throw new Error('--list needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY');
  const out: { key: string; bytes: number; at: string }[] = [];
  let token: string | undefined;
  do {
    const page = await s3.client.send(
      new ListObjectsV2Command({ Bucket: s3.bucket, Prefix: BACKUP_PREFIX, ContinuationToken: token }),
    );
    for (const o of page.Contents ?? []) {
      if (o.Key !== undefined) {
        out.push({ key: o.Key, bytes: o.Size ?? 0, at: o.LastModified?.toISOString() ?? '' });
      }
    }
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

export const RESTORE_USAGE = `Usage:
  node apps/api/scripts/restore-backup.mjs <objectKey|file> --database-url <url> [--dry-run]
  node apps/api/scripts/restore-backup.mjs <objectKey|file> --dry-run      (decrypt + verify the file only)
  node apps/api/scripts/restore-backup.mjs --list                          (needs the S3_* variables)
Env: SECRETS_KEY (the production key, base64) · S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY
     (or S3_PUBLIC_BASE_URL) to download an object key.`;

interface CliArgs {
  source: string | null;
  databaseUrl: string | null;
  dryRun: boolean;
  list: boolean;
}

export function parseRestoreArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { source: null, databaseUrl: null, dryRun: false, list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--list') args.list = true;
    else if (arg === '--database-url') {
      args.databaseUrl = argv[i + 1] ?? null;
      i += 1;
    } else if (arg?.startsWith('--database-url=')) args.databaseUrl = arg.slice('--database-url='.length);
    else if (arg !== undefined && !arg.startsWith('--') && args.source === null) args.source = arg;
    else throw new Error(`unexpected argument ${arg ?? ''}`);
  }
  if (!args.list && args.source === null) throw new Error('missing <objectKey|file>');
  if (!args.list && !args.dryRun && args.databaseUrl === null) throw new Error('missing --database-url');
  return args;
}

/** The CLI (scripts/restore-backup.mjs). Returns the process exit code; writes progress to stderr. */
export async function restoreCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  out: (line: string) => void = (line) => console.warn(line),
): Promise<number> {
  let args: CliArgs;
  try {
    args = parseRestoreArgs(argv);
  } catch (err) {
    out(`${err instanceof Error ? err.message : String(err)}\n\n${RESTORE_USAGE}`);
    return 2;
  }
  if (args.list) {
    for (const b of await listBackups(env)) out(`${b.at}  ${String(b.bytes).padStart(10)} B  ${b.key}`);
    return 0;
  }
  if (!env['SECRETS_KEY']) {
    out('SECRETS_KEY is not set (the production key: backups are encrypted with a key derived from it)');
    return 2;
  }
  const file = await readBackupSource(args.source ?? '', env);
  const backup = parseBackup(file, parseSecretsKey(env['SECRETS_KEY']));
  out(
    `backup OK: ${file.length} bytes, made ${backup.manifest.createdAt}, migration ${backup.manifest.migration ?? '?'}, ${backup.total} rows`,
  );
  for (const t of backup.manifest.tables) out(`  ${t.name.padEnd(24)} ${t.rows}`);
  if (args.databaseUrl === null) return 0;
  const prisma = new PrismaClient({ datasourceUrl: args.databaseUrl });
  try {
    const report = await restoreBackup(prisma, backup, { dryRun: args.dryRun });
    out(
      `${report.dryRun ? 'dry run OK (rolled back)' : 'restored'}: ${report.total} rows into a database on ` +
        `migration ${report.migration.target ?? '?'}; ${report.sequences} sequence(s) reset`,
    );
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}
