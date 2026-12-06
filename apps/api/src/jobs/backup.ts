import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { encryptBackup, deriveBackupKey } from '../backup/crypto.js';
import { dumpDatabase } from '../backup/dump.js';
import { BACKUP_PREFIX } from '../backup/restore.js';
import { selectRetained, type StoredBackup } from '../backup/retention.js';
import { KEEPALIVE_TIME_ZONE } from '../perf/keepAlive.js';
import { isDbUnavailableError } from '../db/outage.js';
import { HOUR, MINUTE, type Job, type JobOutcome, type JobRunContext } from './types.js';

/**
 * `db_backup`: an encrypted logical backup of the whole database, once a day (docs/OPERATIONS.md "Backups").
 *
 * - When: from 04:00 Israel time, riding the first moment the database is awake anyway (another job's burst, a
 *   user's request); if none came by 12:00, it wakes the database itself. The plan is DB-free.
 * - Skip-if-unchanged: a content signature computed inside Postgres (backup/dump.ts) equal to the last backup's →
 *   no export, no upload (only a few bytes of Neon transfer).
 * - What: gzip'd NDJSON of every table from one snapshot, AES-256-GCM with a key derived from SECRETS_KEY
 *   (backup/crypto.ts), uploaded through the MediaStore under `backups/<day>-<random>.fbk`: the media bucket is
 *   public-read, so the name is unguessable and the content useless without SECRETS_KEY. Never listed anywhere
 *   public; the object keys live in this job's state (and the B2 console).
 * - Retention: every backup of the last 14 days + one per week for 8 weeks (backup/retention.ts); deletes are
 *   best effort (a failed delete is retried on the next backup).
 * - How often (`config.backups.mode`, env DB_BACKUPS): `auto` (default) = daily while a full export reads at most
 *   BACKUP_DAILY_MAX_PLAIN_BYTES from Neon (≈ 10 % of the free plan's 5 GB monthly transfer at 30 backups a month),
 *   weekly once the database outgrows that; or always `daily` / `weekly`. Unchanged days cost a few bytes only.
 */
export const BACKUP_FROM_HOUR = 4;
/** No database burst since BACKUP_FROM_HOUR by this hour → the job wakes the database itself. */
export const BACKUP_FORCE_HOUR = 12;
export const BACKUP_CHECK_EVERY_MS = 5 * MINUTE;
/** `auto`: above this export size (uncompressed NDJSON ≈ bytes read from Neon) backups become weekly. */
export const BACKUP_DAILY_MAX_PLAIN_BYTES = 16 * 1024 * 1024;
/** After a failed backup (e.g. the bucket unreachable) the next attempt waits this long. */
export const BACKUP_RETRY_MS = 2 * HOUR;
/** Even with nothing written (as far as this app knows), a check runs at least this often. */
export const BACKUP_MAX_SKIP_DAYS = 7;
const BACKUP_CONTENT_TYPE = 'application/octet-stream';

const StoredBackupSchema = z.object({
  key: z.string(),
  day: z.string(),
  at: z.string(),
  bytes: z.number(),
});

export const BackupStateSchema = z.object({
  /** Israel day (YYYY-MM-DD) of the last completed check (a backup or "unchanged"). */
  checkedDay: z.string().nullable().default(null),
  /** Content signature of the database as of the last backup. */
  signature: z.string().nullable().default(null),
  last: z
    .object({
      at: z.string(),
      key: z.string(),
      /** Encrypted file size (what is stored and what a restore downloads). */
      bytes: z.number(),
      /** Uncompressed NDJSON size (≈ what was read from the database). */
      plainBytes: z.number(),
      rows: z.number(),
      tables: z.record(z.string(), z.number()),
      migration: z.string().nullable(),
      ms: z.number(),
    })
    .nullable()
    .default(null),
  lastCheck: z
    .object({ at: z.string(), result: z.enum(['backup', 'unchanged']) })
    .nullable()
    .default(null),
  backups: z.array(StoredBackupSchema).default([]),
  /** The last failed attempt (cleared by the next success). */
  failure: z.object({ at: z.string(), error: z.string() }).nullable().default(null),
  /**
   * The app's write generation (perf/dbActivity.ts: mutating statements, bookkeeping excluded) when the last check
   * started. Unchanged since → nothing was written: no check at all (no database) until BACKUP_MAX_SKIP_DAYS.
   */
  generation: z.object({ epoch: z.string(), gen: z.number() }).nullable().default(null),
});
export type BackupState = z.infer<typeof BackupStateSchema>;

export function readBackupState(raw: Readonly<Record<string, unknown>>): BackupState {
  const parsed = BackupStateSchema.safeParse(raw['backup'] ?? {});
  return parsed.success ? parsed.data : BackupStateSchema.parse({});
}

const israelParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: KEEPALIVE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: 'numeric',
  hourCycle: 'h23',
});

/** Israel calendar day (YYYY-MM-DD) and hour of `date`. */
export function israelDay(date: Date): { day: string; hour: number } {
  const parts = Object.fromEntries(israelParts.formatToParts(date).map((p) => [p.type, p.value]));
  return { day: `${parts['year']}-${parts['month']}-${parts['day']}`, hour: Number(parts['hour']) };
}

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / (24 * HOUR));

/** Days between backups for a mode (auto: by the size of the last export). */
export function backupEveryDays(mode: 'auto' | 'daily' | 'weekly', state: BackupState): number {
  if (mode === 'daily') return 1;
  if (mode === 'weekly') return 7;
  return state.last !== null && state.last.plainBytes > BACKUP_DAILY_MAX_PLAIN_BYTES ? 7 : 1;
}

export const dbBackupJob: Job = {
  name: 'db_backup',
  everyMs: BACKUP_CHECK_EVERY_MS,
  leaseMs: 20 * MINUTE,
  // DB-free: decides from the clock, the job state in memory and whether the database is awake right now.
  async plan(ctx) {
    const config = ctx.app.config.backups;
    if (config === undefined || config === null) return { run: false, summary: 'backups not configured' };
    if (ctx.app.dbCircuit.isDown) return { run: false, summary: 'database unavailable' };
    const state = readBackupState(ctx.state);
    const { day, hour } = israelDay(ctx.now);
    const every = backupEveryDays(config.mode, state);
    if (state.checkedDay !== null && daysBetween(state.checkedDay, day) < every) {
      return { run: false, summary: `checked ${state.checkedDay}` };
    }
    const generation = ctx.app.db.writeGeneration;
    if (
      state.generation !== null &&
      state.generation.epoch === generation.epoch &&
      state.generation.gen === generation.gen &&
      state.checkedDay !== null &&
      daysBetween(state.checkedDay, day) < BACKUP_MAX_SKIP_DAYS
    ) {
      return { run: false, summary: `nothing written since the check of ${state.checkedDay}` };
    }
    if (state.failure !== null && ctx.now.getTime() - Date.parse(state.failure.at) < BACKUP_RETRY_MS) {
      return { run: false, summary: `failed at ${state.failure.at}; retried later` };
    }
    if (hour < BACKUP_FROM_HOUR) return { run: false, summary: `not before ${BACKUP_FROM_HOUR}:00 Israel` };
    if (!ctx.dbAwake && hour < BACKUP_FORCE_HOUR) {
      return { run: false, summary: 'waiting for the database to be awake anyway' };
    }
    return {
      run: true,
      reason: ctx.dbAwake ? 'database awake' : `no database burst by ${BACKUP_FORCE_HOUR}:00`,
    };
  },
  async run(ctx) {
    const state = readBackupState(ctx.state);
    try {
      return await backup(ctx, state);
    } catch (err) {
      // The outage path (runner) handles a lost database; anything else is recorded in the state and retried
      // after BACKUP_RETRY_MS, instead of failing the lease (which would re-run the job on every tick).
      if (isDbUnavailableError(err)) throw err;
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      ctx.log.error({ err }, 'db backup failed (retried later)');
      return {
        summary: `failed: ${error}`,
        state: { ...ctx.state, backup: { ...state, failure: { at: ctx.now.toISOString(), error } } },
      };
    }
  },
};

async function backup(ctx: JobRunContext, state: BackupState): Promise<JobOutcome> {
  const { app } = ctx;
  // Taken before the export: a write made while it runs moves the generation, so the next day checks again.
  const generation = app.db.writeGeneration;
  const { day } = israelDay(ctx.now);
  const started = Date.now();
  const dump = await dumpDatabase(app.prisma, { now: ctx.now, previousSignature: state.signature });
  if (dump.kind === 'unchanged') {
    const next: BackupState = {
      ...state,
      checkedDay: day,
      lastCheck: { at: ctx.now.toISOString(), result: 'unchanged' },
      failure: null,
      generation,
    };
    return {
      summary: `unchanged since ${state.last?.at ?? 'the last backup'} (${dump.rows} rows): skipped`,
      state: { ...ctx.state, backup: next },
    };
  }

  const file = encryptBackup(deriveBackupKey(app.config.secretsKey), dump.gzip);
  const key = `${BACKUP_PREFIX}${day}-${randomBytes(18).toString('base64url')}.fbk`;
  await app.media.put(key, file, BACKUP_CONTENT_TYPE);
  const record: StoredBackup = { key, day, at: ctx.now.toISOString(), bytes: file.length };

  // Retention (best effort: a failed delete stays listed and is retried next time).
  const { keep, remove } = selectRetained([...state.backups, record], day);
  const kept = [...keep];
  for (const old of remove) {
    // Defence against a hand-edited state: never delete anything outside the backups prefix.
    if (!old.key.startsWith(BACKUP_PREFIX)) {
      ctx.log.warn({ key: old.key }, 'db backup: retention skipped a key outside the backups prefix');
      continue;
    }
    try {
      await app.media.delete(old.key);
    } catch (err) {
      ctx.log.warn({ err, key: old.key }, 'db backup: delete of an old backup failed (retried next time)');
      kept.push(old);
    }
  }
  const tables = Object.fromEntries(dump.manifest.tables.map((t) => [t.name, t.rows]));
  const rows = dump.manifest.tables.reduce((n, t) => n + t.rows, 0);
  const next: BackupState = {
    checkedDay: day,
    signature: dump.manifest.signature,
    last: {
      at: ctx.now.toISOString(),
      key,
      bytes: file.length,
      plainBytes: dump.plainBytes,
      rows,
      tables,
      migration: dump.manifest.migration,
      ms: Date.now() - started,
    },
    lastCheck: { at: ctx.now.toISOString(), result: 'backup' },
    backups: kept.sort((a, b) => a.at.localeCompare(b.at)),
    failure: null,
    generation,
  };
  // The object key goes to the (private) server log too: with the database lost, it is how to find the file.
  ctx.log.info({ key, bytes: file.length, plainBytes: dump.plainBytes, rows }, 'db backup stored');
  return {
    summary: `${rows} rows, ${dump.plainBytes} B → ${file.length} B encrypted; ${remove.length - (kept.length - keep.length)} old backup(s) deleted`,
    state: { ...ctx.state, backup: next },
  };
}
