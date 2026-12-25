import { createHash, createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { Prisma, type AppSettings } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Auth, SnapshotSessionEntry } from '../auth/session.js';
import { decryptBackup, deriveSnapshotKey, encryptBackup } from '../backup/crypto.js';
import type { AppContext } from '../context.js';
import type { RunnerSnapshot, SnapshotIntegration } from '../jobs/runner.js';
import type { JobRunner } from '../jobs/runner.js';
import { decode, encode } from './codec.js';
import { BOOT_OVERLAP_MS } from './drift.js';
import type { HotDataSnapshot } from './hotData.js';
import { MeterStateSchema } from './usageMeter.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Object key (MediaStore, private: mediaCacheControl no-store; vercel.json 404s /media/snapshots/). */
export const SNAPSHOT_KEY = 'snapshots/app-state.json.enc';
/**
 * Bump when the snapshot's shape changes: an older/newer snapshot is then ignored (DB warm-up instead). Also bumped
 * when a data-only migration rewrites rows the snapshot holds (the shape fingerprint can't see it): 3 = migration
 * 20261225120000_fpl_lad_captain_auto_only cleared the FPL Lad captain an admin chose (the cached battle and the
 * fpl_lad_captain job state must not come back from the old snapshot).
 */
export const SNAPSHOT_VERSION = 3;
/** An older snapshot is ignored. */
export const SNAPSHOT_MAX_AGE_MS = 24 * HOUR;
/** While running, the snapshot is rewritten at most this often, and only when something in it changed. */
export const SNAPSHOT_EVERY_MS = 15 * MINUTE;
/**
 * After a restore, the in-memory copies are reconciled with the database at the first moment it is awake anyway
 * once the deploy overlap is over (BOOT_OVERLAP_MS), or unconditionally after this long.
 */
export const RECONCILE_HARD_MS = 6 * HOUR;
/**
 * After restoring a PERIODIC snapshot (not the clean shutdown one), the reconcile runs this long after boot whether
 * or not the database is awake: Render starts the new instance before it stops the old one, and the old one may
 * have taken writes after its last periodic snapshot (posts, likes, sign-outs …).
 */
export const BOOT_RECONCILE_MS = 3 * MINUTE;

/** Shape of the database the snapshot's rows were read from: a migration makes an older snapshot unusable. */
export function dbShapeFingerprint(): string {
  const models = Prisma.dmmf.datamodel.models.map((m) => ({
    name: m.name,
    fields: m.fields.map((f) => `${f.name}:${f.type}:${f.isList ? '[]' : ''}${f.isRequired ? '' : '?'}`),
  }));
  return createHash('sha256').update(JSON.stringify(models)).digest('base64url').slice(0, 22);
}

const EnvelopeSchema = z.object({
  v: z.number().int(),
  writtenAt: z.number(),
  writer: z.string(),
  /** Written on graceful shutdown (after the write-behind flush) rather than periodically. */
  clean: z.boolean(),
  dbShape: z.string(),
  code: z.string().nullable(),
  /** HMAC of the boot-seeding inputs (never the inputs): seeding is skipped when unchanged. */
  seed: z.string().nullable(),
  /** One-off data upgrades done at boot (e.g. captain kinds). */
  upgraded: z.array(z.string()),
  sessions: z.unknown(),
  runner: z.unknown(),
  hot: z.unknown(),
  audience: z.number().int(),
  writeGeneration: z.object({ epoch: z.string(), gen: z.number().int().nonnegative() }),
  meter: z.unknown(),
});
type Envelope = z.infer<typeof EnvelopeSchema>;

function hasScalarFields(value: unknown, fields: Record<string, string>): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return Object.keys(fields).every((f) => f in value);
}

const isSettings = (v: unknown): v is AppSettings => hasScalarFields(v, Prisma.AppSettingsScalarFieldEnum);
const INTEGRATION_FIELDS_NO_SECRETS = Object.fromEntries(
  Object.entries(Prisma.IntegrationConfigScalarFieldEnum).filter(([f]) => f !== 'secretsEnc'),
);
/** Integration rows without credentials: a `secretsEnc` in the file is refused (never restored). */
const isSnapshotIntegration = (v: unknown): v is SnapshotIntegration =>
  hasScalarFields(v, INTEGRATION_FIELDS_NO_SECRETS) &&
  typeof (v as { hasSecrets?: unknown }).hasSecrets === 'boolean' &&
  !('secretsEnc' in (v as object));

const nullableString = z.string().nullable();
/** Whitelisted fields only (auth/session.ts SNAPSHOT_USER_FIELDS); anything else in the file is dropped. */
const SessionsSchema = z.array(
  z.object({
    tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
    verifiedAt: z.number(),
    user: z.object({
      id: z.string(),
      name: z.string(),
      entryId: z.number().int().nullable(),
      teamName: nullableString,
      role: z.enum(['USER', 'ADMIN']),
      locale: z.string(),
      email: nullableString,
      createdAt: z.date(),
      updatedAt: z.date(),
      bannedAt: z.date().nullable(),
      avatarUrl: nullableString,
      avatarKey: nullableString,
    }),
    session: z.object({
      id: z.string(),
      userId: z.string(),
      tokenHash: z.string(),
      createdAt: z.date(),
      lastUsedAt: z.date(),
      expiresAt: z.date(),
    }),
  }),
) satisfies z.ZodType<SnapshotSessionEntry[]>;

const RunnerSchema = z.object({
  loaded: z.boolean(),
  jobs: z.array(
    z.object({
      name: z.string(),
      lastRunAt: z.number().nullable(),
      persistedRunAt: z.number().nullable(),
      state: z.record(z.string(), z.unknown()),
      lastError: z.string().nullable(),
      memo: z.record(z.string(), z.unknown()),
    }),
  ),
  checks: z.array(
    z.object({
      id: z.string(),
      ok: z.boolean(),
      error: z.string().nullable(),
      at: z.number(),
      persistedAt: z.number(),
    }),
  ),
  integrations: z.array(z.custom<SnapshotIntegration>(isSnapshotIntegration)).nullable(),
  settings: z.custom<AppSettings>(isSettings).nullable(),
});

const HotSchema = z.object({
  settings: z.custom<AppSettings>(isSettings).nullable(),
  battle: z.object({ value: z.unknown() }).nullable(),
  hot: z.array(z.object({ key: z.string(), json: z.string(), storedAt: z.number() })),
  community: z.object({
    heads: z.array(
      z.object({ key: z.string(), value: z.object({ take: z.number(), rows: z.array(z.unknown()) }) }),
    ),
    blocks: z.array(z.object({ key: z.string(), value: z.array(z.string()) })),
    likes: z.array(z.object({ viewer: z.string(), liked: z.array(z.tuple([z.string(), z.boolean()])) })),
    tallies: z.array(
      z.object({ key: z.string(), value: z.object({ voters: z.number(), result: z.unknown() }) }),
    ),
    votes: z.array(z.object({ key: z.string(), value: z.number().nullable() })),
  }),
});

export type RestoreOutcome =
  | { restored: true; ageMs: number; clean: boolean; sessions: number; memos: boolean }
  | { restored: false; reason: string };

export interface AppSnapshotsDeps {
  ctx: AppContext;
  auth: Auth;
  runner: JobRunner;
  enabled: boolean;
}

/**
 * Restarts without the database (docs/OPERATIONS.md "Boot snapshot"). The in-memory state a boot would otherwise
 * reload from Postgres — job leases / state / memos, integration rows (WITHOUT secretsEnc), settings, the latest
 * captain battle, the DB-derived hot bodies (config, news, league avatars), the community copies, the session cache
 * (token hashes + whitelisted user fields: names and emails, never credentials), the push-audience version, the
 * usage meter and the write generation — is written to the MediaStore as
 * ONE object, gzip'd JSON encrypted with AES-256-GCM under a key HKDF-derived from SECRETS_KEY
 * (backup/crypto.ts, its own salt). The bucket may be public-read: the object is useless without SECRETS_KEY.
 *
 * - Written on graceful shutdown (after the write-behind flush) and, while running, at most every 15 min when
 *   something in it changed. Object-storage uploads only, never a database query.
 * - Restored at boot when it decrypts, validates (Zod), has this SNAPSHOT_VERSION and database shape, and is
 *   younger than 24 h: the boot then skips the database warm-up (and the seeding when its inputs are unchanged).
 *   Job memos are only restored by the same code version. Anything else → a warning and today's warm-up.
 * - Reconciled with the database (BootReconciler): BOOT_RECONCILE_MS after boot when the snapshot was a periodic
 *   one (the old instance may have taken writes after it), else at the first burst after the deploy overlap, at
 *   the latest 6 h after boot.
 * - Every instance writes its own snapshot right after boot (`claim`); an instance that finds one written by an
 *   instance booted after it never writes again (a deploy's old instance must not overwrite the new one's view).
 */
export class AppSnapshots {
  private readonly key: Buffer;
  private lastHash: string | null = null;
  private lastWriteAt = -Infinity;
  private writing: Promise<void> | null = null;
  private seed: string | null = null;
  private readonly upgraded = new Set<string>();
  private restoredFrom: Envelope | null = null;
  private log: FastifyBaseLogger | null = null;
  readonly enabled: boolean;
  /** Set by `restore`. */
  lastRestore: RestoreOutcome = { restored: false, reason: 'not attempted' };
  /** A newer instance (booted after this one) owns the snapshot: this one never writes it again. */
  private retired = false;
  private readonly bootAt: number;

  constructor(private readonly deps: AppSnapshotsDeps) {
    this.key = deriveSnapshotKey(deps.ctx.config.secretsKey);
    this.bootAt = deps.ctx.clock.now().getTime();
    this.enabled = deps.enabled && deps.ctx.media.get !== undefined;
  }

  setLogger(log: FastifyBaseLogger): void {
    this.log = log;
  }

  /** HMAC of the boot-seeding inputs (env credentials, bootstrap admin): compared, never stored in the clear. */
  seedFingerprint(inputs: unknown): string {
    return createHmac('sha256', this.key).update(JSON.stringify(inputs)).digest('base64url');
  }

  /** The restored snapshot's seeding fingerprint equals `fp` (seeding can be skipped). */
  seededWith(fp: string): boolean {
    return this.restoredFrom?.seed === fp;
  }

  markSeeded(fp: string): void {
    this.seed = fp;
  }

  wasUpgraded(name: string): boolean {
    return this.upgraded.has(name);
  }

  markUpgraded(name: string): void {
    this.upgraded.add(name);
  }

  private collect(clean: boolean): Envelope {
    const { ctx } = this.deps;
    const sessions: SnapshotSessionEntry[] = this.deps.auth.exportSessions();
    const runner: RunnerSnapshot = this.deps.runner.exportState();
    const hot: HotDataSnapshot = ctx.hot.exportState();
    return {
      v: SNAPSHOT_VERSION,
      writtenAt: ctx.clock.now().getTime(),
      writer: ctx.db.processId,
      clean,
      dbShape: dbShapeFingerprint(),
      code: ctx.config.codeVersion ?? null,
      seed: this.seed ?? this.restoredFrom?.seed ?? null,
      upgraded: [...this.upgraded],
      sessions: encode(sessions),
      runner: encode(runner),
      hot: encode(hot),
      audience: ctx.audience.version,
      writeGeneration: ctx.db.writeGeneration,
      meter: ctx.db.meter.state(),
    };
  }

  /** Writes the snapshot if enabled and (unless `force`) something changed since the last write. */
  async write(options: { clean: boolean; force?: boolean }): Promise<boolean> {
    if (!this.enabled || this.retired) return false;
    if (this.writing !== null) await this.writing.catch(() => undefined);
    const envelope = this.collect(options.clean);
    const { writtenAt: _at, clean: _clean, meter: _meter, ...content } = envelope;
    const json = JSON.stringify(envelope);
    // Dirty = anything but the timestamp / the meter's savedAt changed.
    const hash = createHash('sha256')
      .update(JSON.stringify(content))
      .update(JSON.stringify(this.deps.ctx.db.meter.totals()))
      .digest('base64url');
    if (options.force !== true && hash === this.lastHash) return false;
    const put = this.deps.ctx.media.get === undefined ? null : this.deps.ctx.media;
    if (put === null) return false;
    if (await this.superseded()) {
      this.retired = true;
      this.log?.info('boot snapshot: a newer instance owns it, this one stops writing it');
      return false;
    }
    this.writing = (async () => {
      const file = encryptBackup(this.key, await gzipAsync(Buffer.from(json, 'utf8')));
      await put.put(SNAPSHOT_KEY, file, 'application/octet-stream');
      this.lastHash = hash;
      this.lastWriteAt = this.deps.ctx.clock.now().getTime();
      this.log?.debug({ bytes: file.length, clean: options.clean }, 'boot snapshot written');
    })().finally(() => {
      this.writing = null;
    });
    await this.writing;
    return true;
  }

  /**
   * Whether the stored snapshot was written by another instance that booted after this one (a deploy's new
   * instance): the old instance must not overwrite it with its own, older view — not even on shutdown.
   */
  private async superseded(): Promise<boolean> {
    const media = this.deps.ctx.media;
    if (media.get === undefined) return false;
    try {
      const file = await media.get(SNAPSHOT_KEY);
      if (file === null) return false;
      const plain = await gunzipAsync(decryptBackup(this.key, Buffer.from(file)));
      const head = z
        .object({ writer: z.string(), writtenAt: z.number() })
        .safeParse(JSON.parse(plain.toString('utf8')));
      return (
        head.success && head.data.writer !== this.deps.ctx.db.processId && head.data.writtenAt >= this.bootAt
      );
    } catch {
      return false; // unreadable / foreign: ours replaces it
    }
  }

  /**
   * Boot, right after `restore`: writes this instance's snapshot at once, so the instance it replaces (still running
   * during a deploy) sees a newer owner and stops writing its own, older view. No database access.
   */
  async claim(): Promise<void> {
    try {
      await this.write({ clean: false, force: true });
    } catch (err) {
      this.log?.warn({ err }, 'boot snapshot claim failed');
    }
  }

  /** Rider: every SNAPSHOT_EVERY_MS while running, when dirty. Never touches the database. */
  async maybeWrite(now: number): Promise<void> {
    if (!this.enabled || now - this.lastWriteAt < SNAPSHOT_EVERY_MS) return;
    this.lastWriteAt = now; // also after an unchanged check: at most one check per period
    try {
      await this.write({ clean: false });
    } catch (err) {
      this.log?.warn({ err }, 'boot snapshot write failed (retried later)');
    }
  }

  /** Reads and applies the snapshot (boot, before anything reads the database). */
  async restore(): Promise<RestoreOutcome> {
    this.lastRestore = await this.tryRestore();
    if (this.lastRestore.restored) {
      this.log?.info(
        {
          ageMinutes: Math.round(this.lastRestore.ageMs / MINUTE),
          clean: this.lastRestore.clean,
          sessions: this.lastRestore.sessions,
          memos: this.lastRestore.memos,
        },
        'boot snapshot restored: database warm-up skipped',
      );
    } else if (this.enabled && this.lastRestore.reason !== 'none') {
      this.log?.warn(
        { reason: this.lastRestore.reason },
        'boot snapshot ignored: warming up from the database',
      );
    }
    return this.lastRestore;
  }

  private async tryRestore(): Promise<RestoreOutcome> {
    if (!this.enabled || this.deps.ctx.media.get === undefined)
      return { restored: false, reason: 'disabled' };
    let file: Uint8Array | null;
    try {
      file = await this.deps.ctx.media.get(SNAPSHOT_KEY);
    } catch (err) {
      this.log?.warn({ err }, 'boot snapshot unreadable');
      return { restored: false, reason: 'unreadable' };
    }
    if (file === null) return { restored: false, reason: 'none' };
    let raw: unknown;
    try {
      const plain = await gunzipAsync(decryptBackup(this.key, Buffer.from(file)));
      raw = JSON.parse(plain.toString('utf8'));
    } catch {
      return { restored: false, reason: 'corrupt (decryption / decompression / JSON failed)' };
    }
    const env = EnvelopeSchema.safeParse(raw);
    if (!env.success) return { restored: false, reason: 'invalid envelope' };
    const e = env.data;
    const { ctx } = this.deps;
    const now = ctx.clock.now().getTime();
    if (e.v !== SNAPSHOT_VERSION) return { restored: false, reason: `version ${e.v} ≠ ${SNAPSHOT_VERSION}` };
    if (now - e.writtenAt > SNAPSHOT_MAX_AGE_MS) return { restored: false, reason: 'older than 24 h' };
    if (e.dbShape !== dbShapeFingerprint()) return { restored: false, reason: 'database shape changed' };

    let sessions: z.infer<typeof SessionsSchema>;
    let runner: z.infer<typeof RunnerSchema>;
    let hot: z.infer<typeof HotSchema>;
    try {
      sessions = SessionsSchema.parse(decode(e.sessions));
      runner = RunnerSchema.parse(decode(e.runner));
      hot = HotSchema.parse(decode(e.hot));
    } catch {
      return { restored: false, reason: 'invalid content' };
    }

    const memos = (e.code ?? null) === (ctx.config.codeVersion ?? null);
    this.deps.runner.importState(runner as RunnerSnapshot, memos);
    ctx.hot.importState(hot as HotDataSnapshot);
    const restoredSessions = this.deps.auth.importSessions(sessions);
    ctx.audience.restore(e.audience);
    ctx.db.restoreWriteGeneration(e.writeGeneration);
    ctx.db.meter.adopt(MeterStateSchema.safeParse(e.meter).success ? e.meter : null);
    for (const u of e.upgraded) this.upgraded.add(u);
    this.restoredFrom = e;
    return { restored: true, ageMs: now - e.writtenAt, clean: e.clean, sessions: restoredSessions, memos };
  }
}

/**
 * The post-boot reconcile (a rider): the copies restored from the snapshot — or loaded while a deploy's old
 * instance could still write — are checked against the database once, at the first moment it is awake anyway
 * after the boot overlap, or (only after a restore) unconditionally RECONCILE_HARD_MS after boot.
 */
export class BootReconciler {
  private done = false;

  constructor(
    private readonly ctx: AppContext,
    private readonly runner: JobRunner,
    private readonly auth: Auth,
    private readonly startedAt: number,
    private readonly restored: () => RestoreOutcome,
    private readonly log: () => FastifyBaseLogger | null,
  ) {}

  get pending(): boolean {
    return !this.done;
  }

  async maybeRun(now: number, awake: boolean): Promise<boolean> {
    if (this.done || this.ctx.dbCircuit.isRefusing) return false;
    const since = now - this.startedAt;
    const r = this.restored();
    // A periodic (not shutdown) snapshot: the instance that wrote it may have taken writes after it — typically a
    // zero-downtime deploy, where this instance boots while the old one still serves. Reconcile BOOT_RECONCILE_MS
    // after boot (the old instance has been stopped by then) even if that wakes the database: one burst per deploy.
    const dirty = r.restored && !r.clean;
    const forced = dirty && since >= BOOT_RECONCILE_MS;
    const ride = awake && since >= BOOT_OVERLAP_MS;
    const hard = r.restored && since >= RECONCILE_HARD_MS;
    if (!(forced || ride || hard)) return false;
    // From here on the database is the truth (the old instance is gone): copies loaded now get the long TTL.
    if (dirty) this.ctx.hot.drift.endOverlap(now);
    await this.ctx.writeBehind.flush();
    await this.runner.reconcile();
    await this.ctx.hot.revalidate();
    const sessions = await this.auth.revalidate(now + 1);
    this.ctx.versions.bumpAll();
    this.done = true;
    this.log()?.info({ sessions, forced: !awake, dirtySnapshot: dirty }, 'boot reconcile done');
    return true;
  }
}
