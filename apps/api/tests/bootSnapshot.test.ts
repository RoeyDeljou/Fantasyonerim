import { randomBytes } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/auth/tokens.js';
import { SNAPSHOT_KEY } from '../src/perf/snapshot.js';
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
