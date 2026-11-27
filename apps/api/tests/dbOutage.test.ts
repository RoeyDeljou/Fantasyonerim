import {
  ApiErrorSchema,
  CaptainBattleSchema,
  LeagueAvatarsSchema,
  LeagueStandingsSchema,
  MeSchema,
  PublicConfigSchema,
} from '@fant/shared';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DB_CIRCUIT_OPEN_MS } from '../src/db/outage.js';
import type { Job } from '../src/jobs/types.js';
import { parseSettingsFallbackJson } from '../src/settingsFallback.js';
import { FakeFplService, makePicks } from './fakeFpl.js';
import {
  adminToken,
  bearer,
  buildTestApp,
  createTestPrisma,
  migrateTestDb,
  registerUser,
  resetDb,
  TestClock,
} from './helpers.js';

/** Nothing listens on port 1: every connection attempt is refused at once (P1001), like a suspended Neon compute. */
const UNREACHABLE_URL = 'postgresql://x:y@127.0.0.1:1/z?connect_timeout=2';
const FALLBACK = parseSettingsFallbackJson(
  '{"leagueId":4611,"leagueName":"Fantasyonerim","leagueCode":"KJJGKB"}',
);

/** A Prisma-shaped connection failure, to open the circuit of an app on the real test database. */
function connectionLost(): Error {
  const err = new Error("Can't reach database server at `ep-test.neon.tech:5432`");
  err.name = 'PrismaClientInitializationError';
  Object.assign(err, { errorCode: 'P1001' });
  return err;
}

const opened: { app: FastifyInstance }[] = [];
const prismas: PrismaClient[] = [];
afterEach(async () => {
  for (const { app } of opened.splice(0)) await app.close();
});
afterAll(async () => {
  for (const p of prismas) await p.$disconnect();
});

function expectDbUnavailable(res: { statusCode: number; headers: Record<string, unknown>; json(): unknown }) {
  expect(res.statusCode).toBe(503);
  expect(ApiErrorSchema.parse(res.json())).toEqual({
    error: { code: 'upstream_unavailable', message: 'Database temporarily unavailable' },
  });
  expect(res.headers['retry-after']).toBe('60');
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['etag']).toBeUndefined();
}

describe('DB outage mode: database unreachable', () => {
  const unreachable = new PrismaClient({ datasourceUrl: UNREACHABLE_URL });
  prismas.push(unreachable);

  async function outageApp(options: { jobs?: Job[]; logs?: string[] } = {}) {
    const fpl = new FakeFplService();
    fpl.leagues.set(4611, { id: 4611, name: 'Fantasyonerim' });
    const clock = new TestClock();
    const logs = options.logs;
    const built = await buildTestApp(unreachable, {
      fpl,
      clock,
      config: { settingsFallback: FALLBACK },
      ...(logs ? { logger: { level: 'info', stream: { write: (l: string) => void logs.push(l) } } } : {}),
    });
    opened.push(built);
    return built;
  }

  it('/health is 200 and says db ok, then down after the first failure — without querying', async () => {
    const { app } = await outageApp();
    const before = await app.inject({ method: 'GET', url: '/health' });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ ok: true, db: 'ok' });
    expect(app.db.snapshot().queries).toBe(0);

    expectDbUnavailable(await app.inject({ method: 'GET', url: '/v1/news' }));
    const queries = app.db.snapshot().queries;
    const after = await app.inject({ method: 'GET', url: '/health' });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({ ok: true, db: 'down' });
    expect(after.headers['cache-control']).toBe('no-store');
    expect(app.db.snapshot().queries).toBe(queries);
  });

  it('/v1/config is 200 from SETTINGS_FALLBACK_JSON (league, join code, default assistant, default socials)', async () => {
    const { app } = await outageApp();
    const res = await app.inject({ method: 'GET', url: '/v1/config' });
    expect(res.statusCode).toBe(200);
    const config = PublicConfigSchema.parse(res.json());
    expect(config.league).toEqual({ id: 4611, name: 'Fantasyonerim' });
    expect(config.leagueJoin?.code).toBe('KJJGKB');
    expect(config.captainBattleEvent).toBeNull();
    expect(config.assistant).not.toBeNull();
    // Derived from the integration defaults (Spotify show, Apple podcast, the confirmed Instagram account).
    expect(config.socials.spotifyUrl).toMatch(/^https:\/\/open\.spotify\.com\/show\//);
    expect(config.socials.xUrl).toBeNull();
    // A 200 the CDN may keep briefly (it is real data); the circuit is open now.
    expect(res.headers['cache-control']).toMatch(/s-maxage=30/);
    expect(app.dbStatus.status().db).toBe('down');
  });

  it('/v1/league/standings and /v1/league/live are 200 from FPL alone', async () => {
    const { app, fpl } = await outageApp();
    const res = await app.inject({ method: 'GET', url: '/v1/league/standings' });
    expect(res.statusCode).toBe(200);
    expect(LeagueStandingsSchema.parse(res.json()).league).toEqual({ id: 4611, name: 'Fantasyonerim' });
    expect(fpl.calls).toContain('getLeagueStandings:4611:1');
    expect((await app.inject({ method: 'GET', url: '/v1/league/live' })).statusCode).toBe(200);
  });

  it('FPL proxy routes never need the database', async () => {
    const { app, fpl } = await outageApp();
    fpl.addEntry(11);
    fpl.picks.set('11:9', makePicks(11, 9, 1, 2));
    for (const url of [
      '/v1/fpl/bootstrap',
      '/v1/fpl/fixtures',
      '/v1/fpl/entries/11',
      '/v1/fpl/entries/11/picks',
      '/v1/fpl/entries/11/live',
    ]) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(200);
    }
    expect(app.db.snapshot().queries).toBe(0);
  });

  it('league avatars: an empty list, not cached', async () => {
    const { app } = await outageApp();
    const res = await app.inject({ method: 'GET', url: '/v1/league/avatars' });
    expect(res.statusCode).toBe(200);
    expect(LeagueAvatarsSchema.parse(res.json())).toEqual({ avatars: [] });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('/v1/news is 503 upstream_unavailable, no-store', async () => {
    const { app } = await outageApp();
    expectDbUnavailable(await app.inject({ method: 'GET', url: '/v1/news' }));
  });

  it('an authenticated /v1/me is 503, never 401 (the client keeps its session)', async () => {
    const { app } = await outageApp();
    const res = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer('a'.repeat(43)) });
    expectDbUnavailable(res);
  });

  it.each([
    ['GET', '/v1/community/posts'],
    ['GET', '/v1/league/roundup'],
    ['GET', '/v1/community-captain'],
    ['GET', '/v1/captain-battle'],
    ['GET', '/v1/league/season-captains'],
    ['GET', '/v1/admin/settings'],
    ['POST', '/v1/auth/register'],
  ] as const)('%s %s is a clean 503', async (method, url) => {
    const { app, fpl } = await outageApp();
    fpl.addEntry(12);
    const res = await app.inject({
      method,
      url,
      headers: bearer('b'.repeat(43)),
      ...(method === 'POST' ? { payload: { name: 'Fan', entryId: 12, email: 'fan12@example.test' } } : {}),
    });
    // Register validates first (400 for a body that doesn't match the contract), then needs the DB.
    if (res.statusCode === 400) throw new Error(`unexpected 400: ${res.body}`);
    expectDbUnavailable(res);
  });

  it('the circuit makes later calls fail fast without touching Prisma, and probes once a minute', async () => {
    const { app, clock } = await outageApp();
    const t0 = Date.now();
    expectDbUnavailable(await app.inject({ method: 'GET', url: '/v1/news' }));
    const firstMs = Date.now() - t0;
    const afterFirst = app.db.snapshot().queries;
    expect(afterFirst).toBe(1);

    const t1 = Date.now();
    for (let i = 0; i < 20; i += 1) {
      expectDbUnavailable(await app.inject({ method: 'GET', url: `/v1/news?limit=${(i % 5) + 1}` }));
      expectDbUnavailable(
        await app.inject({ method: 'GET', url: '/v1/me', headers: bearer('c'.repeat(43)) }),
      );
    }
    const fastMs = (Date.now() - t1) / 40;
    // No Prisma call at all while open (the counter only counts calls that reached Prisma).
    expect(app.db.snapshot().queries).toBe(afterFirst);
    expect(fastMs).toBeLessThan(Math.max(50, firstMs));

    // After the open period: exactly one probe reaches Prisma, then it is open again.
    clock.advance(DB_CIRCUIT_OPEN_MS);
    expectDbUnavailable(await app.inject({ method: 'GET', url: '/v1/news' }));
    expectDbUnavailable(await app.inject({ method: 'GET', url: '/v1/news?limit=2' }));
    expect(app.db.snapshot().queries).toBe(afterFirst + 1);
  });

  it('jobs: skipped while down, one warn line, no error spam; the cron tick still answers', async () => {
    const logs: string[] = [];
    let runs = 0;
    const job: Job = {
      name: 'podcast',
      everyMs: 60_000,
      async run() {
        runs += 1;
        return { summary: 'ran' };
      },
    };
    const { app, clock } = await outageApp({ jobs: [job], logs });
    expect(await app.jobs.runDue()).toEqual([]);
    for (let i = 0; i < 10; i += 1) {
      clock.advance(30_000);
      expect(await app.jobs.runDue()).toEqual([]);
    }
    expect(runs).toBe(0);
    const lines = logs.map((l) => JSON.parse(l) as { level: number; msg: string });
    expect(lines.filter((l) => l.level >= 50)).toEqual([]); // no error lines
    expect(lines.filter((l) => /jobs paused/.test(l.msg))).toHaveLength(1);
    expect(lines.filter((l) => /entering DB outage mode/.test(l.msg))).toHaveLength(1);
    // 5 minutes of ticks: the first load + one probe per minute at most.
    expect(app.db.snapshot().queries).toBeLessThanOrEqual(1 + 5);
  });
});

describe('DB outage mode: last-known data from memory (real database, then the circuit opens)', () => {
  const prisma = createTestPrisma();
  prismas.push(prisma);
  beforeAll(() => migrateTestDb());

  it('config, captain battle and the league keep the last-known settings; the DB coming back restores everything', async () => {
    await resetDb(prisma);
    const fpl = new FakeFplService();
    fpl.leagues.set(314, { id: 314, name: 'Stored League' });
    const built = await buildTestApp(prisma, { fpl, config: { settingsFallback: FALLBACK } });
    opened.push(built);
    const { app, clock } = built;
    const token = await adminToken(app, prisma);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/v1/admin/settings',
          headers: bearer(token),
          payload: {
            leagueId: 314,
            deadlineReminderMinutes: [1440, 120],
            socials: { spotifyUrl: null, appleUrl: null, instagramUrl: null, xUrl: null, whatsappUrl: null },
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/v1/admin/captain-battle',
          headers: bearer(token),
          payload: {
            event: 9,
            entries: [{ label: "Dor's captain", source: 'player', playerId: 2, kind: 'custom' }],
          },
        })
      ).statusCode,
    ).toBe(200);
    const fan = await registerUser(app, fpl, 11);
    // Reads while the database is up fill the last-known copies (and the session cache).
    expect(
      PublicConfigSchema.parse((await app.inject({ method: 'GET', url: '/v1/config' })).json()).league?.id,
    ).toBe(314);
    expect((await app.inject({ method: 'GET', url: '/v1/captain-battle' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(fan.token) })).statusCode).toBe(
      200,
    );

    // The database goes away; the memos expire (e.g. 15 minutes later).
    clock.advance(15 * 60 * 1000);
    app.dbStatus.failed(connectionLost());
    app.hot.invalidateConfig();
    const queries = app.db.snapshot().queries;

    const config = PublicConfigSchema.parse((await app.inject({ method: 'GET', url: '/v1/config' })).json());
    // The last-known settings (league 314), not SETTINGS_FALLBACK_JSON (4611).
    expect(config.league).toEqual({ id: 314, name: 'Stored League' });
    expect(config.captainBattleEvent).toBe(9);
    const standings = await app.inject({ method: 'GET', url: '/v1/league/standings' });
    expect(standings.statusCode).toBe(200);
    expect(LeagueStandingsSchema.parse(standings.json()).league.id).toBe(314);
    // The last-known captain battle, served to a signed-in viewer as to a guest (their session can't be read).
    const battle = await app.inject({ method: 'GET', url: '/v1/captain-battle', headers: bearer(fan.token) });
    expect(battle.statusCode).toBe(200);
    expect(CaptainBattleSchema.parse(battle.json()).rows.map((r) => r.label)).toContain("Dor's captain");
    expect(app.db.snapshot().queries).toBe(queries);

    // The database is back: the next probe closes the circuit and the real config is served again.
    clock.advance(DB_CIRCUIT_OPEN_MS);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(fan.token) })).statusCode).toBe(
      200,
    );
    const meRes = await app.inject({
      method: 'PATCH',
      url: '/v1/me',
      headers: bearer(fan.token),
      payload: {},
    });
    expect(meRes.statusCode).toBe(200);
    MeSchema.parse(meRes.json());
    expect(app.dbStatus.status().db).toBe('ok');
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toMatchObject({ db: 'ok' });
  });
});
