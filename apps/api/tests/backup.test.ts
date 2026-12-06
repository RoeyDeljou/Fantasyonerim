import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listTables, quoteIdent } from '../src/backup/catalog.js';
import { BackupFormatError, decryptBackup, deriveBackupKey, encryptBackup } from '../src/backup/crypto.js';
import { parseBackup, restoreBackup, restoreCli } from '../src/backup/restore.js';
import { selectRetained, type StoredBackup } from '../src/backup/retention.js';
import type { AppContext } from '../src/context.js';
import { dbBackupJob, israelDay, readBackupState } from '../src/jobs/backup.js';
import type { JobPlanContext } from '../src/jobs/types.js';
import { devSecretsKey } from '../src/secrets.js';
import { createComment, createPost } from './communityFixtures.js';
import { FakePushProvider, MemoryMediaStore, subscribe } from './fakes.js';
import type { FakeFplService } from './fakeFpl.js';
import {
  adminToken,
  bearer,
  buildTestApp,
  createTestPrisma,
  migrateTestDb,
  registerUser,
  resetDb,
  TEST_DATABASE_URL,
  type TestClock,
} from './helpers.js';

const prisma = createTestPrisma();
const API_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_DIR = resolve(API_DIR, '../..');
const HOUR = 3_600_000;

/** A second database on the same server: the restore target (created + migrated once). */
const RESTORE_URL = (() => {
  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `${url.pathname}_restore`;
  return url.toString();
})();
const restoreDbName = new URL(RESTORE_URL).pathname.slice(1);
let target: PrismaClient;

class FlakyMediaStore extends MemoryMediaStore {
  failDeletes = new Set<string>();
  override async delete(key: string): Promise<void> {
    if (this.failDeletes.has(key)) throw new Error('bucket unreachable');
    await super.delete(key);
  }
}

let app: FastifyInstance;
let fpl: FakeFplService;
let clock: TestClock;
let media: FlakyMediaStore;

beforeAll(async () => {
  migrateTestDb();
  const exists = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_database WHERE datname = ${restoreDbName}`;
  if ((exists[0]?.n ?? 0) === 0)
    await prisma.$executeRawUnsafe(`CREATE DATABASE ${quoteIdent(restoreDbName)}`);
  execFileSync(
    process.execPath,
    [resolve(REPO_DIR, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
    {
      cwd: API_DIR,
      env: { ...process.env, DATABASE_URL: RESTORE_URL, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
      stdio: 'pipe',
    },
  );
  target = new PrismaClient({ datasourceUrl: RESTORE_URL });
}, 120_000);
beforeEach(async () => {
  await resetDb(prisma);
  await resetDb(target);
  media = new FlakyMediaStore();
  ({ app, fpl, clock } = await buildTestApp(prisma, {
    media,
    push: new FakePushProvider(),
    config: { backups: { mode: 'daily' } },
  }));
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await target.$disconnect();
  await prisma.$disconnect();
});

/** Rows in every table with every column type we use (json, arrays, enums, nulls, Hebrew text). */
async function seed(): Promise<void> {
  fpl.leagues.set(314, { id: 314, name: 'Fantasyonerim League' });
  const token = await adminToken(app, prisma);
  const settings = await app.inject({
    method: 'PUT',
    url: '/v1/admin/settings',
    headers: bearer(token),
    payload: {
      leagueId: 314,
      deadlineReminderMinutes: [1440, 120, 30],
      socials: { spotifyUrl: null, appleUrl: null, instagramUrl: null, xUrl: null, whatsappUrl: null },
    },
  });
  expect(settings.statusCode).toBe(200);
  const fans = [];
  for (let n = 0; n < 12; n += 1) {
    const fan = await registerUser(app, fpl, 100 + n, `אוהד ${n} "quoted" \\ back`);
    await subscribe(app, fan.token, `https://push.test/${n}`);
    fans.push(fan);
  }
  const [a, b, c] = fans;
  if (a === undefined || b === undefined || c === undefined) throw new Error('fans');
  await app.inject({
    method: 'PUT',
    url: '/v1/me/notification-prefs',
    headers: bearer(a.token),
    payload: { news: false, fpl: true, live: true, community: false, league: false, captain: true },
  });
  // Several pages of rows (the test dumps with 7-row pages).
  for (let n = 0; n < 9; n += 1) {
    const post = await createPost(app, (n % 2 === 0 ? a : b).token, { text: `פוסט ${n} 🚀` });
    await createComment(app, c.token, post.id, `תגובה ${n}`);
    await app.inject({ method: 'PUT', url: `/v1/community/posts/${post.id}/like`, headers: bearer(c.token) });
  }
  const users = await prisma.user.findMany({ orderBy: { createdAt: 'asc' } });
  const [u1, u2] = users;
  if (u1 === undefined || u2 === undefined) throw new Error('users');
  await prisma.userBlock.create({ data: { blockerId: u1.id, blockedId: u2.id } });
  await prisma.notificationLog.createMany({
    data: users.map((u, i) => ({ userId: u.id, key: `news:item-${i}` })),
  });
  await prisma.newsItem.create({
    data: {
      dedupeKey: 'podcast:ep-1',
      source: 'podcast',
      title: 'פרק 1',
      text: null,
      links: { spotify: 'https://open.spotify.com/episode/1', apple: null },
      podcast: { durationSec: 3600, episode: 1 },
      publishedAt: new Date('2026-11-01T10:00:00.000Z'),
      media: {
        create: [
          {
            order: 0,
            kind: 'image',
            url: 'https://media.test/a.jpg',
            sourceUrl: 'https://cdn.test/a.jpg',
            variants: [{ width: 480, url: 'https://media.test/a-480.webp', key: 'a-480.webp' }],
          },
        ],
      },
    },
  });
  await prisma.gameweekRoundup.create({
    data: {
      leagueId: 314,
      event: 9,
      leagueName: 'ליגה',
      data: { table: [{ entryId: 1, points: 71.5 }], nested: { deep: [1, [2, 3]] } },
      captains: [],
      captainPoints: { '1': 12 },
      builtAt: new Date('2026-10-30T12:00:00.123Z'),
    },
  });
  await prisma.captainBattle.create({
    data: {
      event: 9,
      entries: {
        create: [
          { order: 0, label: 'Community', kind: 'COMMUNITY' },
          { order: 1, label: 'Salah', kind: 'CUSTOM', source: 'PLAYER', playerId: 1, tag: 'Mo' },
        ],
      },
    },
  });
  await prisma.broadcast.create({
    data: {
      text: 'GOAL',
      targets: ['news', 'push'],
      results: [{ target: 'news', ok: true }],
      sentById: u1.id,
      sentByName: 'admin',
    },
  });
  await prisma.communityCaptainResult.create({
    data: {
      event: 9,
      status: 'decided',
      source: 'votes',
      winnerPlayerId: 1,
      top: [{ playerId: 1, votes: 3 }],
    },
  });
  await prisma.jobLease.create({ data: { name: 'podcast', state: { cursor: 'etag', list: [1, 2] } } });
}

/** Every table's rows, as Postgres sees them (to_jsonb, primary-key order). */
async function snapshot(db: PrismaClient): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of await listTables(db)) {
    const order = table.pk.length > 0 ? `ORDER BY ${table.pk.map(quoteIdent).join(', ')}` : '';
    const rows = await db.$queryRawUnsafe<{ r: unknown }[]>(
      `SELECT to_jsonb(x) AS r FROM ${quoteIdent(table.name)} x ${order}`,
    );
    out[table.name] = rows.map((row) => row.r);
  }
  return out;
}

async function storedBackup(): Promise<{ key: string; bytes: Buffer }> {
  const lease = await prisma.jobLease.findUnique({ where: { name: 'db_backup' } });
  const state = readBackupState((lease?.state ?? {}) as Record<string, unknown>);
  const key = state.last?.key ?? '';
  const object = media.objects.get(key);
  if (object === undefined) throw new Error(`no stored backup ${key}`);
  return { key, bytes: Buffer.from(object.bytes) };
}

describe('backup encryption', () => {
  const key = deriveBackupKey(devSecretsKey());

  it('round-trips, with a random IV (two encryptions differ)', () => {
    const plain = Buffer.from('{"kind":"manifest"}\n'.repeat(100));
    const one = encryptBackup(key, plain);
    const two = encryptBackup(key, plain);
    expect(one.equals(two)).toBe(false);
    expect(decryptBackup(key, one).equals(plain)).toBe(true);
    expect(decryptBackup(key, two).equals(plain)).toBe(true);
    // The derived key is not SECRETS_KEY itself, and it is stable.
    expect(key.equals(devSecretsKey())).toBe(false);
    expect(deriveBackupKey(devSecretsKey()).equals(key)).toBe(true);
  });

  it('detects tampering, truncation, a foreign file and another SECRETS_KEY', () => {
    const file = encryptBackup(key, Buffer.from('secret rows'));
    for (const at of [3, 10, 25, file.length - 1]) {
      const bad = Buffer.from(file);
      bad[at] = (bad[at] ?? 0) ^ 0x01;
      expect(() => decryptBackup(key, bad)).toThrow(BackupFormatError);
    }
    expect(() => decryptBackup(key, file.subarray(0, file.length - 4))).toThrow(BackupFormatError);
    expect(() => decryptBackup(key, Buffer.from('hello'))).toThrow(BackupFormatError);
    const other = deriveBackupKey(Buffer.alloc(32, 7));
    expect(() => decryptBackup(other, file)).toThrow(/another SECRETS_KEY/);
  });
});

describe('backup retention', () => {
  const day = (offset: number) =>
    new Date(Date.UTC(2026, 11, 2) + offset * 86_400_000).toISOString().slice(0, 10);
  const backup = (d: string): StoredBackup => ({
    key: `backups/${d}-x.fbk`,
    day: d,
    at: `${d}T03:00:00.000Z`,
    bytes: 1,
  });

  it('keeps every backup of the last 14 days + one per week (as of each Sunday) for 8 weeks', () => {
    // Daily backups for 100 days up to Wednesday 2026-12-02.
    const all = Array.from({ length: 100 }, (_, i) => backup(day(-99 + i)));
    const { keep, remove } = selectRetained(all, day(0));
    const kept = keep.map((b) => b.day);
    expect(kept.filter((d) => d >= day(-13))).toHaveLength(14);
    // Sundays: Nov 29, 22, 15, 8, 1, Oct 25, 18, 11 (Nov 29 and 22 are inside the 14 days already).
    const older = kept.filter((d) => d < day(-13));
    expect(older).toEqual([
      '2026-10-11',
      '2026-10-18',
      '2026-10-25',
      '2026-11-01',
      '2026-11-08',
      '2026-11-15',
    ]);
    for (const d of older) expect(new Date(`${d}T00:00:00Z`).getUTCDay()).toBe(0);
    expect(keep.length + remove.length).toBe(100);
    expect(remove.every((b) => b.day < day(-13))).toBe(true);
  });

  it('with skipped (unchanged) days, a week keeps the newest backup on or before its Sunday; the newest always stays', () => {
    const sparse = ['2026-08-01', '2026-09-03', '2026-10-14', '2026-11-04'].map(backup);
    const { keep, remove } = selectRetained(sparse, '2026-12-02');
    // Sundays Oct 11 → Sep 3 backup; Oct 18, 25, Nov 1 → Oct 14; Nov 8 … 29 → Nov 4.
    expect(keep.map((b) => b.day)).toEqual(['2026-09-03', '2026-10-14', '2026-11-04']);
    expect(remove.map((b) => b.day)).toEqual(['2026-08-01']);
    expect(selectRetained([backup('2025-01-01')], '2026-12-02').keep).toHaveLength(1);
  });
});

describe('db_backup schedule (DB-free plan)', () => {
  const planAt = (
    iso: string,
    options: {
      dbAwake?: boolean;
      state?: Record<string, unknown>;
      mode?: 'auto' | 'daily' | 'weekly' | null;
      down?: boolean;
      generation?: { epoch: string; gen: number };
    } = {},
  ) => {
    const ctx = {
      app: {
        config: { backups: options.mode === null ? null : { mode: options.mode ?? 'daily' } },
        dbCircuit: { isDown: options.down ?? false },
        db: { writeGeneration: options.generation ?? { epoch: 'e1', gen: 7 } },
      } as unknown as AppContext,
      now: new Date(iso),
      state: { backup: options.state ?? {} },
      memo: {},
      log: { debug: () => undefined } as unknown as FastifyBaseLogger,
      dbAwake: options.dbAwake ?? false,
      integration: () => Promise.reject(new Error('unused')),
      settings: () => Promise.reject(new Error('unused')),
      checked: () => undefined,
    } satisfies JobPlanContext;
    return dbBackupJob.plan?.(ctx);
  };

  it('from 04:00 Israel rides a database burst; wakes the database itself only from 12:00', async () => {
    // December: Israel = UTC+2.
    expect(israelDay(new Date('2026-12-02T02:30:00Z'))).toEqual({ day: '2026-12-02', hour: 4 });
    expect((await planAt('2026-12-02T01:30:00Z', { dbAwake: true }))?.run).toBe(false); // 03:30
    expect((await planAt('2026-12-02T02:30:00Z'))?.run).toBe(false); // 04:30, asleep
    expect((await planAt('2026-12-02T02:30:00Z', { dbAwake: true }))?.run).toBe(true);
    expect((await planAt('2026-12-02T09:59:00Z'))?.run).toBe(false); // 11:59, asleep
    expect((await planAt('2026-12-02T10:00:00Z'))?.run).toBe(true); // 12:00
  });

  it('nothing written since the last check (same write generation): no check, at most for 7 days', async () => {
    const state = { checkedDay: '2026-12-01', generation: { epoch: 'e1', gen: 7 } };
    // Same generation the next day at 12:00 (would otherwise wake the database itself): skipped, DB-free.
    const same = await planAt('2026-12-02T10:00:00Z', { state });
    expect(same).toMatchObject({ run: false, summary: expect.stringContaining('nothing written') });
    // A write since (generation moved), or another process's counter (epoch), or 7 days later: checked as before.
    expect((await planAt('2026-12-02T10:00:00Z', { state, generation: { epoch: 'e1', gen: 8 } }))?.run).toBe(
      true,
    );
    expect((await planAt('2026-12-02T10:00:00Z', { state, generation: { epoch: 'e2', gen: 7 } }))?.run).toBe(
      true,
    );
    expect((await planAt('2026-12-08T10:00:00Z', { state }))?.run).toBe(true);
  });

  it('once per day (weekly: every 7 days); off without config, during an outage and for 2 h after a failure', async () => {
    const awake = { dbAwake: true };
    expect(
      (await planAt('2026-12-02T08:00:00Z', { ...awake, state: { checkedDay: '2026-12-02' } }))?.run,
    ).toBe(false);
    expect(
      (await planAt('2026-12-02T08:00:00Z', { ...awake, state: { checkedDay: '2026-12-01' } }))?.run,
    ).toBe(true);
    const weekly = { ...awake, mode: 'weekly' as const };
    expect(
      (await planAt('2026-12-02T08:00:00Z', { ...weekly, state: { checkedDay: '2026-11-27' } }))?.run,
    ).toBe(false);
    expect(
      (await planAt('2026-12-02T08:00:00Z', { ...weekly, state: { checkedDay: '2026-11-25' } }))?.run,
    ).toBe(true);
    // auto: daily while an export is small, weekly once it reads more than ~16 MB from Neon.
    const last = (plainBytes: number) => ({
      checkedDay: '2026-11-29',
      last: { at: '', key: '', bytes: 1, plainBytes, rows: 1, tables: {}, migration: null, ms: 1 },
    });
    expect((await planAt('2026-12-02T08:00:00Z', { ...awake, mode: 'auto', state: last(5e6) }))?.run).toBe(
      true,
    );
    expect((await planAt('2026-12-02T08:00:00Z', { ...awake, mode: 'auto', state: last(3e7) }))?.run).toBe(
      false,
    );
    expect((await planAt('2026-12-06T08:00:00Z', { ...awake, mode: 'auto', state: last(3e7) }))?.run).toBe(
      true,
    );
    expect((await planAt('2026-12-02T08:00:00Z', { ...awake, mode: null }))?.run).toBe(false);
    expect((await planAt('2026-12-02T08:00:00Z', { ...awake, down: true }))?.run).toBe(false);
    const failure = { at: '2026-12-02T07:00:00.000Z', error: 'bucket unreachable' };
    expect((await planAt('2026-12-02T08:00:00Z', { ...awake, state: { failure } }))?.run).toBe(false);
    expect((await planAt('2026-12-02T09:01:00Z', { ...awake, state: { failure } }))?.run).toBe(true);
  });
});

describe('db_backup job', () => {
  it('stores an encrypted, unguessably named backup; skips an unchanged database; prunes old backups', async () => {
    await seed();
    // Old backups from earlier runs (one of them cannot be deleted right now).
    const old = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 7, 1) + i * 86_400_000).toISOString().slice(0, 10);
      return { key: `backups/${d}-old${i}.fbk`, day: d, at: `${d}T02:00:00.000Z`, bytes: 10 };
    });
    for (const b of old) await media.put(b.key, new Uint8Array([1]), 'application/octet-stream');
    media.failDeletes.add('backups/2026-08-02-old1.fbk');
    await prisma.jobLease.create({ data: { name: 'db_backup', state: { backup: { backups: old } } } });

    expect(await app.jobs.run('db_backup', { force: true })).toBe('ok');
    const first = await storedBackup();
    expect(first.key).toMatch(/^backups\/\d{4}-\d{2}-\d{2}-[A-Za-z0-9_-]{24}\.fbk$/);
    expect(first.bytes.includes(Buffer.from('אוהד'))).toBe(false); // encrypted
    expect(first.bytes.includes(Buffer.from('podcast:ep-1'))).toBe(false);
    const lease = await prisma.jobLease.findUnique({ where: { name: 'db_backup' } });
    const state = readBackupState((lease?.state ?? {}) as Record<string, unknown>);
    expect(state.last).toMatchObject({ key: first.key, bytes: first.bytes.length });
    expect(state.last?.tables['User']).toBe(13);
    expect(state.last?.rows).toBeGreaterThan(80);
    // Retention on Sunday 2026-10-25: nothing old is within 14 days; for each of the last 8 Sundays the newest
    // backup on or before it is the new one (Oct 25) or Aug 30. The undeletable Aug 2 stays listed for next time.
    expect(media.deleted).toHaveLength(28);

    // A new fan → a new backup.
    const fan = await registerUser(app, fpl, 900);
    expect(await app.jobs.run('db_backup', { force: true })).toBe('ok');
    const second = await storedBackup();
    expect(second.key).not.toBe(first.key);
    const objects = media.objects.size;

    // Only bookkeeping changed (session use, job leases): no export, no upload.
    clock.advance(25 * HOUR);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(fan.token) })).statusCode).toBe(
      200,
    );
    expect(await app.jobs.run('db_backup', { force: true })).toBe('ok');
    const unchanged = readBackupState(
      ((await prisma.jobLease.findUnique({ where: { name: 'db_backup' } }))?.state ?? {}) as Record<
        string,
        unknown
      >,
    );
    expect(unchanged.lastCheck?.result).toBe('unchanged');
    expect(unchanged.last?.key).toBe(second.key);
    expect(media.objects.size).toBe(objects);
  });

  it('never runs while the database circuit is open (outage mode)', async () => {
    // 14:00 Israel: due, and past the hour it would wake the database itself.
    app.dbStatus.failed(
      Object.assign(new Error("Can't reach database server at `ep-test.neon.tech:5432`"), {
        name: 'PrismaClientInitializationError',
        errorCode: 'P1001',
      }),
    );
    const queries = app.db.snapshot().queries;
    expect(await app.jobs.runDue()).toEqual([]);
    expect(app.db.snapshot().queries).toBe(queries);
    expect(media.objects.size).toBe(0);
  });
});

describe('backup → restore round trip', () => {
  it('restores every row into a fresh database (equal counts and contents); dry run and non-empty targets', async () => {
    await seed();
    expect(await app.jobs.run('db_backup', { force: true })).toBe('ok');
    const { bytes } = await storedBackup();
    const source = await snapshot(prisma);
    // The usage meter's row (perf/usagePersistence.ts) is written by the rider right after the run.
    if (source['JobLease'] !== undefined) {
      source['JobLease'] = source['JobLease'].filter((r) => (r as { name?: unknown }).name !== 'db_usage');
    }

    const parsed = parseBackup(bytes, devSecretsKey());
    expect(parsed.manifest.migration).toMatch(/^\d{14}_/);
    // Dry run: everything checked, nothing kept.
    const dry = await restoreBackup(target, parsed, { dryRun: true, batchRows: 7 });
    expect(dry.dryRun).toBe(true);
    expect(await target.user.count()).toBe(0);

    const report = await restoreBackup(target, parsed, { batchRows: 7 });
    expect(report.total).toBe(Object.values(source).reduce((n, rows) => n + rows.length, 0));
    const restored = await snapshot(target);
    // The backup job's own lease row was written after its snapshot (lock + state): compared by count only.
    const ownLease = (rows: unknown[] | undefined) =>
      (rows ?? []).filter((r) => (r as { name?: unknown }).name !== 'db_backup');
    for (const [table, rows] of Object.entries(source)) {
      expect(restored[table]?.length, table).toBe(rows.length);
      expect(ownLease(restored[table]), table).toEqual(ownLease(rows));
    }
    // Prisma reads the restored rows like the originals.
    const settings = await target.appSettings.findUnique({ where: { id: 1 } });
    expect(settings?.deadlineReminderMinutes).toEqual([1440, 120, 30]);
    const roundup = await target.gameweekRoundup.findFirst();
    expect(roundup?.data).toEqual({ table: [{ entryId: 1, points: 71.5 }], nested: { deep: [1, [2, 3]] } });

    // Never into a database with data.
    await expect(restoreBackup(target, parsed)).rejects.toThrow(/not empty/);
  });

  it('the CLI script verifies a downloaded file and restores it (tsx-loaded TypeScript)', async () => {
    await seed();
    expect(await app.jobs.run('db_backup', { force: true })).toBe('ok');
    const { bytes } = await storedBackup();
    const dir = mkdtempSync(join(tmpdir(), 'fant-backup-'));
    const file = join(dir, 'backup.fbk');
    writeFileSync(file, bytes);
    const env = { ...process.env, SECRETS_KEY: devSecretsKey().toString('base64') };
    const run = (args: string[]) =>
      execFileSync(process.execPath, [resolve(API_DIR, 'scripts/restore-backup.mjs'), ...args], {
        cwd: REPO_DIR,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    run([file, '--dry-run']);
    run([file, '--database-url', RESTORE_URL]);
    expect(await target.user.count()).toBe(await prisma.user.count());
    expect(await target.comment.count()).toBe(9);

    // Wrong key → refused, nothing written.
    await resetDb(target);
    const lines: string[] = [];
    const wrong = { ...env, SECRETS_KEY: Buffer.alloc(32, 9).toString('base64') };
    await expect(
      restoreCli([file, '--database-url', RESTORE_URL], wrong, (l) => lines.push(l)),
    ).rejects.toThrow(/authentication/);
    expect(await target.user.count()).toBe(0);
    expect(await restoreCli([], env, (l) => lines.push(l))).toBe(2);
  }, 120_000);

  it('a backup in pages of 7 rows still exports every row exactly once', async () => {
    await seed();
    const { dumpDatabase } = await import('../src/backup/dump.js');
    const dump = await dumpDatabase(prisma, { now: clock.now(), previousSignature: null, pageRows: 7 });
    if (dump.kind !== 'dump') throw new Error('expected a dump');
    const file = encryptBackup(deriveBackupKey(devSecretsKey()), dump.gzip);
    const parsed = parseBackup(file, devSecretsKey());
    expect(parsed.rows.get('NotificationLog')?.length).toBe(await prisma.notificationLog.count());
    const ids = (parsed.rows.get('Comment') ?? []).map((r) => r['id']);
    expect(new Set(ids).size).toBe(ids.length);
    // Same content → same signature → "unchanged".
    const again = await dumpDatabase(prisma, {
      now: clock.now(),
      previousSignature: dump.manifest.signature,
    });
    expect(again.kind).toBe('unchanged');
    await prisma.jobLease.create({ data: { name: 'x', state: Prisma.DbNull } });
    const changed = await dumpDatabase(prisma, {
      now: clock.now(),
      previousSignature: dump.manifest.signature,
    });
    expect(changed.kind).toBe('unchanged'); // job leases are not part of the signature
  });
});
