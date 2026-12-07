import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { decryptBackup, deriveSnapshotKey } from '../src/backup/crypto.js';
import { encryptSecrets } from '../src/integrations/store.js';
import { BOOT_RECONCILE_MS, SNAPSHOT_KEY } from '../src/perf/snapshot.js';
import { devSecretsKey } from '../src/secrets.js';
import type { FakeFplService } from './fakeFpl.js';
import { MemoryMediaStore } from './fakes.js';
import {
  bearer,
  buildTestApp,
  createTestPrisma,
  migrateTestDb,
  registerUser,
  resetDb,
  TEST_DATABASE_URL,
  TestClock,
} from './helpers.js';

const setup = createTestPrisma();
let queries: string[] = [];
const counting = new PrismaClient({
  datasourceUrl: TEST_DATABASE_URL,
  log: [{ emit: 'event', level: 'query' }],
});
counting.$on('query', (e) => queries.push(e.query));

let app: FastifyInstance;
let fpl: FakeFplService | undefined;
let clock: TestClock;
let media: MemoryMediaStore;

async function start(config: Record<string, unknown> = {}): Promise<void> {
  ({ app, fpl } = await buildTestApp(counting, {
    clock,
    ...(fpl !== undefined ? { fpl } : {}),
    media,
    config: { snapshots: { enabled: true }, codeVersion: 'test-1', ...config },
  }));
}

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(setup);
  clock = new TestClock();
  media = new MemoryMediaStore();
  fpl = undefined;
  await start();
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await counting.$disconnect();
  await setup.$disconnect();
});

/** The snapshot as stored, decrypted (test-only: the API never logs or returns it). */
function readSnapshot(): string {
  const file = media.objects.get(SNAPSHOT_KEY);
  if (file === undefined) throw new Error('no snapshot');
  return gunzipSync(decryptBackup(deriveSnapshotKey(devSecretsKey()), Buffer.from(file.bytes))).toString(
    'utf8',
  );
}

const OPEN = ['/v1/me', '/v1/config', '/v1/versions', '/v1/news?limit=10', '/v1/community/posts?limit=10'];

async function openApp(token: string): Promise<number[]> {
  const statuses: number[] = [];
  for (const url of OPEN) {
    statuses.push((await app.inject({ method: 'GET', url, headers: bearer(token) })).statusCode);
  }
  return statuses;
}

/** Closes the app (graceful shutdown writes the snapshot) and boots a new one on the same media store. */
async function redeploy(config: Record<string, unknown> = {}): Promise<void> {
  await app.close();
  clock.advance(2 * 60_000);
  await start(config);
  queries = [];
}

describe('boot snapshot', () => {
  it('a redeploy serves a signed-in app open without the database; the file is encrypted and holds no raw token', async () => {
    const user = await registerUser(app, fpl as FakeFplService, 501, 'Snapshot Fan');
    expect(await openApp(user.token)).toEqual([200, 200, 200, 200, 200]);
    await redeploy();
    expect(app.snapshots.lastRestore).toMatchObject({ restored: true, clean: true, memos: true });
    expect(await openApp(user.token)).toEqual([200, 200, 200, 200, 200]);
    expect(queries).toEqual([]);

    const file = media.objects.get(SNAPSHOT_KEY);
    expect(file).toBeDefined();
    const bytes = Buffer.from(file?.bytes ?? new Uint8Array());
    for (const plain of [
      user.token,
      hashToken(user.token),
      'Snapshot Fan',
      'fan501@example.test',
      'sessions',
    ]) {
      expect(bytes.includes(Buffer.from(plain)), plain).toBe(false);
    }
    // Not gzip (encrypted first).
    expect(bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(false);
    // A clean (shutdown) snapshot: no forced reconcile, the database stays asleep.
    clock.advance(BOOT_RECONCILE_MS + 60_000);
    await app.reconciler.maybeRun(clock.now().getTime(), false);
    expect(app.reconciler.pending).toBe(true);
    expect(queries).toEqual([]);
  });

  it('holds no credentials: decrypted, it has no raw token, no integration secrets, no recovery-code fields', async () => {
    await setup.integrationConfig.upsert({
      where: { id: 'x' },
      update: {
        enabled: true,
        settings: { username: 'fantasyonerim', userId: '4242' },
        secretsEnc: encryptSecrets(devSecretsKey(), { bearerToken: 'x-bearer-SECRET' }),
      },
      create: {
        id: 'x',
        enabled: true,
        settings: { username: 'fantasyonerim', userId: '4242' },
        secretsEnc: encryptSecrets(devSecretsKey(), { bearerToken: 'x-bearer-SECRET' }),
      },
    });
    const user = await registerUser(app, fpl as FakeFplService, 505, 'Whitelist Fan');
    await setup.user.update({
      where: { id: user.user.id },
      data: {
        recoveryCodeHash: 'legacy-hash-VALUE',
        recoveryCodeEnc: 'legacy-enc-VALUE',
        banReason: 'reason-VALUE',
      },
    });
    await openApp(user.token);
    await app.jobs.run('x'); // loads the integration rows (with secrets) into the runner's cache
    await redeploy();
    const json = readSnapshot();
    expect(json).toContain(hashToken(user.token)); // the hash (needed to restore), never the token
    expect(json).toContain('"hasSecrets":true'); // the X row is in it, without its credentials
    for (const forbidden of [
      user.token,
      'secretsEnc',
      'x-bearer-SECRET',
      'recoveryCode',
      'legacy-hash-VALUE',
      'legacy-enc-VALUE',
      'banReason',
      'reason-VALUE',
      'userAgent',
    ]) {
      expect(json.includes(forbidden), forbidden).toBe(false);
    }
    // The integration's secrets are re-read from the database when a job needs them.
    expect(app.snapshots.lastRestore).toMatchObject({ restored: true });
    queries = [];
    await app.jobs.run('x', { force: true });
    expect(queries.some((q) => q.includes('"IntegrationConfig"'))).toBe(true);
  });

  it('a signed-out token is not resurrected by the snapshot', async () => {
    const user = await registerUser(app, fpl as FakeFplService, 502);
    await openApp(user.token);
    const out = await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(user.token) });
    expect(out.statusCode).toBe(204);
    await redeploy();
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(user.token) })).statusCode).toBe(
      401,
    );
  });

  it('a corrupt, stale or foreign-key snapshot is ignored: the app warms up from the database', async () => {
    const user = await registerUser(app, fpl as FakeFplService, 503);
    await openApp(user.token);

    // Corrupt.
    await app.close();
    media.objects.set(SNAPSHOT_KEY, { bytes: randomBytes(300), contentType: 'application/octet-stream' });
    await start();
    expect(app.snapshots.lastRestore).toMatchObject({ restored: false });
    expect(await openApp(user.token)).toEqual([200, 200, 200, 200, 200]);

    // Older than 24 h.
    await app.close();
    clock.advance(25 * 60 * 60_000);
    await start();
    expect(app.snapshots.lastRestore).toEqual({ restored: false, reason: 'older than 24 h' });
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(user.token) })).statusCode).toBe(
      200,
    );

    // Written with another SECRETS_KEY.
    await redeploy({ secretsKey: randomBytes(32) });
    expect(app.snapshots.lastRestore).toMatchObject({ restored: false });
    queries = [];
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(user.token) })).statusCode).toBe(
      200,
    );
    expect(queries.length).toBeGreaterThan(0);
  });

  it('deploy overlap: writes on the old instance after its last periodic snapshot reach the new one within minutes', async () => {
    const author = await registerUser(app, fpl as FakeFplService, 506);
    const fan = await registerUser(app, fpl as FakeFplService, 507);
    const leaver = await registerUser(app, fpl as FakeFplService, 508);
    for (const u of [author, fan, leaver]) await openApp(u.token);
    // Instance A's periodic snapshot …
    expect(await app.snapshots.write({ clean: false, force: true })).toBe(true);
    // … then A keeps serving: a new post, a sign-out.
    const post = await app.inject({
      method: 'POST',
      url: '/v1/community/posts',
      headers: bearer(author.token),
      payload: { text: 'posted on A after its snapshot' },
    });
    expect(post.statusCode).toBe(201);
    const postId = (post.json() as { id: string }).id;
    expect(
      (await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer(leaver.token) }))
        .statusCode,
    ).toBe(204);

    // Render starts B (restores A's periodic snapshot) before it stops A.
    const a = app;
    clock.advance(30_000);
    await start();
    const b = app;
    expect(b.snapshots.lastRestore).toMatchObject({ restored: true, clean: false });
    await a.close(); // A's shutdown snapshot must not replace B's
    expect(JSON.parse(readSnapshot())).toMatchObject({ writer: b.db.processId });

    const ids = async () =>
      (
        (
          await b.inject({ method: 'GET', url: '/v1/community/posts?limit=10', headers: bearer(fan.token) })
        ).json() as {
          items: { id: string }[];
        }
      ).items.map((i) => i.id);
    // Reconciled BOOT_RECONCILE_MS after boot, even though nothing woke the database.
    clock.advance(BOOT_RECONCILE_MS);
    queries = [];
    await b.reconciler.maybeRun(clock.now().getTime(), false);
    const reconcileQueries = queries.length;
    expect(b.reconciler.pending).toBe(false);
    console.warn(`[boot-snapshot] post-deploy reconcile: ${reconcileQueries} queries (one burst)`);
    expect(reconcileQueries).toBeLessThanOrEqual(30);
    expect(await ids()).toContain(postId);
    expect((await b.inject({ method: 'GET', url: '/v1/me', headers: bearer(leaver.token) })).statusCode).toBe(
      401,
    );
    expect((await b.inject({ method: 'GET', url: '/v1/me', headers: bearer(fan.token) })).statusCode).toBe(
      200,
    );
  });

  it('is off without the flag: nothing is written or read', async () => {
    await app.close();
    media = new MemoryMediaStore();
    await start({ snapshots: { enabled: false } });
    await registerUser(app, fpl as FakeFplService, 504);
    await app.close();
    expect(media.objects.has(SNAPSHOT_KEY)).toBe(false);
    await start({ snapshots: { enabled: false } });
    expect(app.snapshots.lastRestore).toMatchObject({ restored: false });
  });
});
