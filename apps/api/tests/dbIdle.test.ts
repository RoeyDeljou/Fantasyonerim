import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encryptSecrets } from '../src/integrations/store.js';
import { devSecretsKey } from '../src/secrets.js';
import type { AppConfig } from '../src/context.js';
import {
  FakePushProvider,
  MemoryMediaStore,
  episode,
  fakeIntegrations,
  fakeMediaFetch,
  igPost,
  igStory,
  result,
  subscribe,
} from './fakes.js';
import {
  makeBootstrap,
  makeEntryLive,
  makeEvents,
  makeFixture,
  makePicks,
  type FakeFplService,
} from './fakeFpl.js';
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

/**
 * "Keeping Neon asleep": simulates whole days of the production schedule (in-process scheduler every 30 s, the
 * external cron tick + /health ping every 5 min) with the fake clock and counts every SQL statement the app
 * sends. Neon suspends its compute ~5 minutes after the last query, so "awake minutes" = the union of
 * [query, query + 5 min) windows.
 *
 * Measured on this simulation (Nov 2026):
 * - before (keep-alive SELECT 1 on /health, lease read on every 30 s tick, every due job writing its lease):
 *   24 h idle = 15,668 queries / ~1,195 awake minutes (~20 h); busy evening = 3,322 queries (24.8 per app open).
 * - after: see the asserted bounds below (≈ 110 queries / ~15 awake minutes per idle day; ≈ 7.5 queries per open).
 * - with the daily encrypted backup on (Dec 2026): the idle day's ~145 queries include one full backup (~35
 *   statements) that rides the 07:00 burst — still ~15 awake minutes.
 * - live alerts (Dec 2026), match day of 3 fixtures over 4 h with 4 goals/assists + 2 league moves: before 1,502
 *   queries / ~241 awake minutes (every 2-min run read the users + dedupe counts and wrote its lease); after
 *   ~150 queries / ~25 awake minutes (only the runs that send an alert touch the database).
 * - polls from open screens (Dec 2026, DriftTtl + community/cache.ts): 10 users with the app open for 1 h (Community
 *   head every 2 min, News every 5, stories / vote / captain battle every 10), nothing new: before 1,498 queries /
 *   ~65 awake minutes, after 0 / 0. The match day with 10 fans polling the captain battle + live table every 30 s
 *   while a match is on: before 630 queries / ~136 awake minutes (50 in the quiet half hour), after ~190 / ~26 (0).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const AWAKE_AFTER_QUERY_MS = 5 * MINUTE;
const CRON = 'cron-secret-0123456789abcdef';
const setupPrisma = createTestPrisma();

interface QueryLog {
  times: number[];
  /** The statements, in order (to see which ones remain). */
  queries: string[];
  start(): void;
  stop(): { queries: number; awakeMinutes: number; wakes: number };
}

/** Counts the app's queries (its own PrismaClient) at the simulated time they were sent. */
function countingPrisma(clock: () => number): { prisma: PrismaClient; log: QueryLog } {
  const prisma = new PrismaClient({
    datasourceUrl: TEST_DATABASE_URL,
    log: [{ emit: 'event', level: 'query' }],
  });
  let on = false;
  const log: QueryLog = {
    times: [],
    queries: [],
    start() {
      log.times = [];
      log.queries = [];
      on = true;
    },
    stop() {
      on = false;
      return { queries: log.times.length, awakeMinutes: awakeMinutes(log.times), wakes: wakes(log.times) };
    },
  };
  prisma.$on('query', (e) => {
    // Transaction bookkeeping (BEGIN/COMMIT) rides on the statements around it.
    if (!on || /^(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query.trim())) return;
    log.times.push(clock());
    log.queries.push(e.query);
  });
  return { prisma, log };
}

export function awakeMinutes(times: readonly number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  let total = 0;
  let until = -Infinity;
  for (const t of sorted) {
    const end = t + AWAKE_AFTER_QUERY_MS;
    total += end - Math.max(t, until) > 0 ? end - Math.max(t, until) : 0;
    until = Math.max(until, end);
  }
  return Math.round(total / MINUTE);
}

/** Times Neon was woken: a query after ≥ 5 min without one (the first query counts). */
export function wakes(times: readonly number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  let n = 0;
  let last = -Infinity;
  for (const t of sorted) {
    if (t - last >= AWAKE_AFTER_QUERY_MS) n += 1;
    last = t;
  }
  return n;
}

let app: FastifyInstance;
let fpl: FakeFplService;
let clock: TestClock;
let counting: { prisma: PrismaClient; log: QueryLog };
let fakes: ReturnType<typeof fakeIntegrations>;
let push: FakePushProvider;

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(setupPrisma);
});
afterEach(async () => {
  await app.close();
  await counting.prisma.$disconnect();
});
afterAll(async () => {
  await setupPrisma.$disconnect();
});

async function boot(start: string, extra: Partial<AppConfig> = {}): Promise<void> {
  fakes = fakeIntegrations();
  const files = new Map<string, { contentType: string }>([
    ['https://cdn.ig.test/p.jpg', { contentType: 'image/jpeg' }],
    ['https://cdn.ig.test/s.jpg', { contentType: 'image/jpeg' }],
  ]);
  const holder: { clock: TestClock | null } = { clock: null };
  counting = countingPrisma(() => holder.clock?.now().getTime() ?? 0);
  ({ app, fpl, clock } = await buildTestApp(counting.prisma, {
    integrations: fakes.factories,
    push: (push = new FakePushProvider()),
    media: new MemoryMediaStore(),
    fetch: fakeMediaFetch(files).fetch,
    config: { cronSecret: CRON, keepAlive: { quietHours: [2, 7] }, backups: { mode: 'auto' }, ...extra },
  }));
  holder.clock = clock;
  clock.advance(Date.parse(start) - clock.now().getTime());

  // Between deadlines: GW11 finished + official, GW12's deadline 2026-10-31 10:00Z, nothing live.
  fpl.bootstrap = { ...makeBootstrap(11, 12), events: makeEvents(11, 11) };
  fpl.fixtures = [makeFixture(100, 11, 'finished')];
  fpl.leagues.set(314, { id: 314, name: 'Fantasyonerim League' });
  const token = await adminToken(app, setupPrisma);
  const res = await app.inject({
    method: 'PUT',
    url: '/v1/admin/settings',
    headers: bearer(token),
    payload: {
      leagueId: 314,
      deadlineReminderMinutes: [1440, 120],
      socials: { spotifyUrl: null, appleUrl: null, instagramUrl: null, xUrl: null, whatsappUrl: null },
    },
  });
  expect(res.statusCode).toBe(200);
  const ig = {
    enabled: true,
    settings: { igUserId: '1784', username: 'fantasyonerimfpl', pageId: '99' },
    secretsEnc: encryptSecrets(devSecretsKey(), { accessToken: 'page-token' }),
  };
  await setupPrisma.integrationConfig.upsert({
    where: { id: 'instagram' },
    update: ig,
    create: { id: 'instagram', ...ig },
  });
  const x = {
    enabled: true,
    settings: { username: 'fantasyonerim', userId: '4242' },
    secretsEnc: encryptSecrets(devSecretsKey(), { bearerToken: 'bt' }),
  };
  await setupPrisma.integrationConfig.upsert({ where: { id: 'x' }, update: x, create: { id: 'x', ...x } });

  const now = clock.now().getTime();
  // First polls see content; afterwards the upstream never changes (RSS / YouTube answer 304, Instagram and X
  // return the same items every time — they have no conditional GET).
  fakes.podcast.next = result(
    [episode(1, new Date(now - 72 * HOUR)), episode(2, new Date(now - 30 * HOUR))],
    {
      cursor: 'etag-1',
    },
  );
  fakes.youtube.next = result([], { cursor: 'yt-etag', notModified: false });
  fakes.igPosts.next = result([igPost('p', new Date(now - 20 * HOUR), ['https://cdn.ig.test/p.jpg'])]);
  fakes.igStories.next = result([igStory('s', new Date(now - 2 * HOUR), 'https://cdn.ig.test/s.jpg')]);
  fakes.x.next = result([], { cursor: '1000' });
}

/** The production schedule for `ms`: scheduler every 30 s, cron tick + /health every 5 min, `extra` per step. */
async function simulate(ms: number, extra?: (at: number) => Promise<void>): Promise<void> {
  const end = clock.now().getTime() + ms;
  let step = 0;
  while (clock.now().getTime() < end) {
    clock.advance(30_000);
    step += 1;
    await app.jobs.runDue();
    if (step % 10 === 0) {
      await app.inject({ method: 'GET', url: '/health' });
      await app.inject({ method: 'POST', url: '/internal/jobs/tick', headers: { 'x-cron-secret': CRON } });
    }
    if (extra) await extra(clock.now().getTime());
  }
  // Fire-and-forget statements (old keep-alive) land on the query log asynchronously.
  await new Promise((r) => setTimeout(r, 50));
}

function steadyUpstream(): void {
  fakes.podcast.next = result([], { cursor: 'etag-1', notModified: true });
  fakes.youtube.next = result([], { cursor: 'yt-etag', notModified: true });
}

describe('keeping Neon asleep', () => {
  /** Boot at 00:00Z, two fans with push, warm-up, then one whole uncounted idle day (its first backup etc.). */
  async function idleSince(day: string): Promise<void> {
    // 00:00Z = 02:00 in Israel.
    await boot(`${day}T00:00:00.000Z`);
    for (const n of [1, 2]) {
      fpl.picks.set(`${600 + n}:11`, makePicks(600 + n, 11, 1));
      const user = await registerUser(app, fpl, 600 + n);
      await subscribe(app, user.token, `https://push.test/${n}`);
    }
    // Warm-up: first syncs, roundup build, GW summary push, first fingerprints.
    await simulate(2 * HOUR);
    steadyUpstream();
    await simulate(HOUR);
    // A whole day like the one measured, so the measured day is a steady day between gameweeks (yesterday's
    // writes are backed up, every first check has happened).
    await simulate(24 * HOUR);
  }

  const causes = () =>
    JSON.stringify(
      app.db.meter
        .report()
        .lastWakes.slice(0, 6)
        .map((w) => `${w.at.slice(11, 16)} ${w.cause}`),
    );

  it('24 h of an idle app (no users, no upstream changes) barely touches the database', async () => {
    await idleSince('2026-10-25');
    counting.log.start();
    await simulate(24 * HOUR);
    const idle = counting.log.stop();
    console.warn(
      `[db-idle] 24 h idle: ${idle.queries} queries, ~${idle.awakeMinutes} awake minutes, ${idle.wakes} wakes; ` +
        `last wakes ${causes()}`,
    );
    // Before (Nov 2026): 15,668 queries, ~1,195 awake minutes. Dec 2026: ~146 queries / ~15 min / 3 wakes (the
    // 12-hourly settings + integration re-reads, the X fetch, a first image back-fill check). Now: nothing written
    // and nothing new upstream = (almost) nothing to do.
    expect(idle.wakes).toBeLessThanOrEqual(2);
    expect(idle.queries).toBeLessThan(30);
    expect(idle.awakeMinutes).toBeLessThanOrEqual(10);
    // The app's own tracker sees the same activity (it is what the hourly log line reports).
    expect(app.db.snapshot().queries).toBeGreaterThan(0);
  }, 600_000);

  it('a quiet day with a new podcast episode: one burst for the ingest (and its push)', async () => {
    await idleSince('2026-10-25');
    counting.log.start();
    const episodeAt = clock.now().getTime() + 11 * HOUR; // 14:00Z = 16:00 Israel
    let published = false;
    await simulate(24 * HOUR, async (now) => {
      if (!published && now >= episodeAt) {
        published = true;
        fakes.podcast.next = result([episode(3, new Date(now - 10 * MINUTE))], { cursor: 'etag-2' });
      } else if (published && now >= episodeAt + 15 * MINUTE) {
        // The feed is polled every 5 min; afterwards it answers 304 again.
        fakes.podcast.next = result([], { cursor: 'etag-2', notModified: true });
      }
    });
    const day = counting.log.stop();
    console.warn(
      `[db-idle] quiet day + 1 podcast episode: ${day.queries} queries, ~${day.awakeMinutes} awake minutes, ` +
        `${day.wakes} wakes; last wakes ${causes()}; ${push.sent.length} pushes`,
    );
    expect(push.sent.some((s) => s.payload.tag?.startsWith('news-') === true)).toBe(true);
    expect(day.wakes).toBe(1);
    expect(day.awakeMinutes).toBeLessThanOrEqual(10);
  }, 600_000);

  it('a busy evening: 100 users opening the app over 2 h', async () => {
    // 2026-10-26 17:00Z = 19:00 in Israel.
    await boot('2026-10-26T15:00:00.000Z');
    const users: { token: string }[] = [];
    for (let n = 0; n < 100; n += 1) users.push(await registerUser(app, fpl, 700 + n));
    await simulate(2 * HOUR);
    steadyUpstream();
    await simulate(HOUR);
    // A new process: no warm session cache (users open the app after a deploy / restart worst case is similar).
    const opens = users.flatMap((u, i) => [
      { at: clock.now().getTime() + i * 72_000, token: u.token },
      ...(i % 3 === 0 ? [{ at: clock.now().getTime() + i * 72_000 + 40 * MINUTE, token: u.token }] : []),
    ]);
    opens.sort((a, b) => a.at - b.at);
    let next = 0;
    counting.log.start();
    await simulate(2 * HOUR, async (now) => {
      while (next < opens.length && (opens[next]?.at ?? Infinity) <= now) {
        const open = opens[next];
        next += 1;
        if (open === undefined) continue;
        for (const url of [
          '/v1/config',
          '/v1/me',
          '/v1/news',
          '/v1/news/stories',
          '/v1/fpl/bootstrap',
          '/v1/league/standings',
          '/v1/captain-battle',
          '/v1/community/posts',
        ]) {
          await app.inject({ method: 'GET', url, headers: bearer(open.token) });
        }
      }
    });
    const busy = counting.log.stop();
    console.warn(
      `[db-idle] busy evening (100 users, ${opens.length} app opens, 2 h): ${busy.queries} queries ` +
        `(${(busy.queries / opens.length).toFixed(1)} per open), ~${busy.awakeMinutes} awake minutes`,
    );
    // Before: 24.8 queries per app open.
    expect(busy.queries / opens.length).toBeLessThan(10);
  }, 600_000);

  it.each([5, 15])(
    'a busy evening with 40 active fans (write-behind window %i min): opens, likes, prefs over 3 h',
    async (windowMin) => {
      // 2026-10-26 15:00Z = 17:00 in Israel.
      await boot('2026-10-26T15:00:00.000Z', { writeBehindFlushMs: windowMin * MINUTE });
      const users: { token: string }[] = [];
      for (let n = 0; n < 40; n += 1) {
        const user = await registerUser(app, fpl, 900 + n);
        await subscribe(app, user.token, `https://push.test/e${n}`);
        users.push(user);
      }
      const posts: string[] = [];
      for (const u of users.slice(0, 3)) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/community/posts',
          headers: bearer(u.token),
          payload: { text: 'Captain pick?' },
        });
        posts.push((res.json() as { id: string }).id);
      }
      const open = async (token: string) => {
        for (const url of [
          '/v1/versions',
          '/v1/config',
          '/v1/me',
          '/v1/news?limit=10',
          '/v1/news/stories',
          '/v1/community/posts?limit=10',
          '/v1/captain-battle',
        ]) {
          const res = await app.inject({ method: 'GET', url, headers: bearer(token) });
          expect(res.statusCode, url).toBe(200);
        }
      };
      await simulate(2 * HOUR);
      steadyUpstream();
      // Everyone has used the app before today (their sessions and overlays are known to the API).
      for (const u of users) await open(u.token);
      await simulate(HOUR);

      // Each fan opens the app twice in the evening; every 4th open likes a post; every 10th toggles a pref.
      const start = clock.now().getTime();
      const opens = users
        .flatMap((u, i) => [
          { at: start + i * 2 * MINUTE, token: u.token, i },
          { at: start + 90 * MINUTE + i * 2 * MINUTE, token: u.token, i: i + 40 },
        ])
        .sort((a, b) => a.at - b.at);
      let next = 0;
      let likes = 0;
      counting.log.start();
      await simulate(3 * HOUR, async (now) => {
        while (next < opens.length && (opens[next]?.at ?? Infinity) <= now) {
          const o = opens[next];
          next += 1;
          if (o === undefined) continue;
          await open(o.token);
          if (o.i % 4 === 0) {
            const res = await app.inject({
              method: 'PUT',
              url: `/v1/community/posts/${posts[o.i % 3] ?? ''}/like`,
              headers: bearer(o.token),
            });
            expect(res.statusCode).toBe(200);
            likes += 1;
          }
          if (o.i % 10 === 0) {
            const res = await app.inject({
              method: 'PUT',
              url: '/v1/me/notification-prefs',
              headers: bearer(o.token),
              payload: {
                news: true,
                fpl: true,
                live: true,
                community: o.i % 20 === 0,
                league: true,
                captain: true,
              },
            });
            expect(res.statusCode).toBe(200);
          }
        }
      });
      const evening = counting.log.stop();
      console.warn(
        `[db-idle] busy evening (40 fans, window ${windowMin} min, ${opens.length} app opens, ${likes} likes, 3 h): ${evening.queries} ` +
          `queries, ~${evening.awakeMinutes} awake minutes, ${evening.wakes} wakes; last wakes ${causes()}`,
      );
      // Every like reached the database without a forced flush (normal-priority write-behind flushes within
      // 5 minutes; only lazy session touches may still be pending).
      expect(await setupPrisma.postLike.count()).toBe(likes);
      expect(evening.awakeMinutes).toBeLessThanOrEqual(windowMin === 5 ? 150 : 100);
    },
    600_000,
  );

  it('a match day: 3 fixtures over 4 h with a handful of goals touches the database only around the events', async () => {
    // Saturday 2026-10-31 (GW12, deadline 10:00Z). Counting starts 12:00Z (14:00 Israel).
    await boot('2026-10-31T10:30:00.000Z');
    fpl.bootstrap = { ...makeBootstrap(12, 13), events: makeEvents(12, 11) };
    const T0 = Date.parse('2026-10-31T12:00:00.000Z');
    // Captains: 901–906 Salah (1), 907–910 Haaland (2), 911–912 Palmer (3). Live table: 9xx at rank xx − 900.
    const entries = Array.from({ length: 12 }, (_, i) => 901 + i);
    const captainOf = (e: number) => (e <= 906 ? 1 : e <= 910 ? 2 : 3);
    const tokens: string[] = [];
    for (const e of entries) {
      const user = await registerUser(app, fpl, e);
      await subscribe(app, user.token, `https://push.test/${e}`);
      tokens.push(user.token);
    }
    // Minute (from T0) → the match state at that minute.
    const at = (m: number) => {
      const fixtureStatus = (from: number, to: number) =>
        m < from ? ('not_started' as const) : m < to ? ('live' as const) : ('finished_provisional' as const);
      // A + B 12:30–14:25Z, C 14:30–16:25Z.
      const fixtures = [
        { ...makeFixture(201, 12), status: fixtureStatus(30, 145) },
        { ...makeFixture(202, 12), status: fixtureStatus(30, 145) },
        { ...makeFixture(203, 12), status: fixtureStatus(150, 265) },
      ];
      // Salah scores at 12:50 and 14:00, Haaland assists at 13:35, Palmer scores at 15:00.
      const goals = new Map([
        [1, (m >= 50 ? 1 : 0) + (m >= 120 ? 1 : 0)],
        [3, m >= 180 ? 1 : 0],
      ]);
      const assists = new Map([[2, m >= 95 ? 1 : 0]]);
      // 13:35: 912 jumps from 12th to 4th; 15:00: 911 goes top.
      const order = [...entries];
      if (m >= 95) order.splice(3, 0, ...order.splice(order.indexOf(912), 1));
      if (m >= 180) order.unshift(...order.splice(order.indexOf(911), 1));
      return { fixtures, goals, assists, order };
    };
    const apply = (now: number) => {
      const state = at(Math.floor((now - T0) / MINUTE));
      fpl.fixtures = state.fixtures;
      for (const e of entries) {
        const playerId = captainOf(e);
        fpl.entryLive.set(
          `${e}:12`,
          makeEntryLive(e, 12, {
            playerId,
            goals: state.goals.get(playerId) ?? 0,
            assists: state.assists.get(playerId) ?? 0,
          }),
        );
      }
      fpl.liveLeagueByPage = new Map([
        [
          1,
          state.order.map((entryId, i) => ({
            liveRank: i + 1,
            officialRank: entries.indexOf(entryId) + 1,
            entryId,
            entryName: `Team ${entryId}`,
            managerName: `Manager ${entryId}`,
            livePoints: 80 - i,
            liveTotal: 800 - i,
            captainPlayerId: captainOf(entryId),
            effectiveCaptainPlayerId: captainOf(entryId),
            activeChip: null,
            playersYetToPlay: 3,
          })),
        ],
      ]);
    };
    apply(clock.now().getTime());
    // Warm-up (first syncs, fingerprints) until T0.
    await simulate(HOUR, async (now) => apply(now));
    steadyUpstream();
    await simulate(T0 - clock.now().getTime(), async (now) => apply(now));
    push.sent = [];

    counting.log.start();
    // 10 fans keep Live open while a match is on: the captain battle and the live table every 30 s each.
    let livePolls = 0;
    await simulate(6 * HOUR, async (now) => {
      apply(now);
      if (!(fpl.fixtures ?? []).some((f) => f.status === 'live')) return;
      for (const token of tokens.slice(0, 10)) {
        for (const url of ['/v1/captain-battle', '/v1/league/live']) {
          const res = await app.inject({ method: 'GET', url, headers: bearer(token) });
          expect(res.statusCode).toBe(200);
          livePolls += 1;
        }
      }
    });
    const day = counting.log.stop();
    const times = counting.log.times;
    const window = (from: number, to: number) =>
      times.filter((t) => t >= T0 + from * MINUTE && t < T0 + to * MINUTE).length;
    console.warn(
      `[db-idle] match day (12:00–18:00Z, 3 fixtures 12:30–16:25Z, 4 goals/assists + 2 league moves): ` +
        `${day.queries} queries, ~${day.awakeMinutes} awake minutes; quiet live stretch 13:00–13:30Z: ` +
        `${window(60, 90)} queries; ${livePolls} live polls (10 fans, captain battle + live table every 30 s)`,
    );

    // Every alert exactly once: Salah g1 + g2 (6 fans each), Haaland a1 (4), Palmer g1 (2), one jump, one first.
    const tags = push.sent.map((s) => s.payload.tag ?? '');
    const count = (tag: string) => tags.filter((t) => t === tag).length;
    expect(count('live-12-cap-1-g1')).toBe(6);
    expect(count('live-12-cap-1-g2')).toBe(6);
    expect(count('live-12-cap-2-a1')).toBe(4);
    expect(count('live-12-cap-3-g1')).toBe(2);
    expect(count('live-12-jump-1')).toBe(1);
    expect(count('live-12-first-1')).toBe(1);
    expect(tags.filter((t) => t.startsWith('live-'))).toHaveLength(20);
    // Before (every live run read the users, the dedupe counts and the league settings, and wrote its lease):
    // 1,502 queries / ~241 awake minutes, 171 queries in a quiet half hour. After: ~150 / ~25 (each event ≈ 5 min).
    // With 10 fans polling Live: before the drift-bounded caches, 630 queries / ~136 awake minutes.
    expect(window(60, 90)).toBe(0);
    expect(day.awakeMinutes).toBeLessThanOrEqual(40);
    expect(day.queries).toBeLessThan(300);
  }, 600_000);

  it('10 users with the app open for 1 hour, no new content: polls are answered without the database', async () => {
    // 2026-10-26 17:00Z = 19:00 in Israel; between deadlines, nothing live.
    await boot('2026-10-26T15:00:00.000Z');
    const users: { token: string }[] = [];
    for (let n = 0; n < 10; n += 1) users.push(await registerUser(app, fpl, 800 + n));
    // Some content: a few posts (one liked by every user), so the feed is personalised.
    const first = await app.inject({
      method: 'POST',
      url: '/v1/community/posts',
      headers: bearer(users[0]?.token ?? ''),
      payload: { text: 'Who are you captaining?' },
    });
    expect(first.statusCode).toBe(201);
    const postId = (first.json() as { id: string }).id;
    for (const u of users.slice(1, 4)) {
      await app.inject({
        method: 'POST',
        url: '/v1/community/posts',
        headers: bearer(u.token),
        payload: { text: 'Salah, obviously' },
      });
    }
    for (const u of users) {
      await app.inject({
        method: 'PUT',
        url: `/v1/community/posts/${postId}/like`,
        headers: bearer(u.token),
      });
    }
    await simulate(2 * HOUR);
    steadyUpstream();
    await simulate(HOUR);

    // Each user has the app open on Community (head poll every 2 min), News (head every 5 min, stories every
    // 10 min) and opens the vote screen every 10 min; their polls are spread over the period.
    const polls: { every: number; url: string }[] = [
      { every: 2 * MINUTE, url: '/v1/community/posts?limit=5' },
      { every: 5 * MINUTE, url: '/v1/news?limit=5' },
      { every: 10 * MINUTE, url: '/v1/news/stories' },
      { every: 10 * MINUTE, url: '/v1/community-captain' },
      { every: 10 * MINUTE, url: '/v1/captain-battle' },
    ];
    const start = clock.now().getTime();
    const schedule = users.flatMap((u, i) =>
      polls.map((p) => ({ ...p, token: u.token, due: start + ((i * 12_000) % p.every) })),
    );
    const statuses = new Map<number, number>();
    const poll = async (now: number) => {
      for (const s of schedule) {
        if (s.due > now) continue;
        s.due += s.every;
        const res = await app.inject({ method: 'GET', url: s.url, headers: bearer(s.token) });
        statuses.set(res.statusCode, (statuses.get(res.statusCode) ?? 0) + 1);
      }
    };
    // The app has been open (and polling) before counting starts: caches are warm.
    await simulate(10 * MINUTE, poll);
    counting.log.start();
    await simulate(HOUR, poll);
    const hour = counting.log.stop();
    const byStatement = new Map<string, number>();
    for (const q of counting.log.queries) {
      const k = q.replace(/\s+/g, ' ').slice(0, 140);
      byStatement.set(k, (byStatement.get(k) ?? 0) + 1);
    }
    console.warn(
      `[db-idle] 10 users, app open 1 h, no new content: ${hour.queries} queries, ~${hour.awakeMinutes} awake ` +
        `minutes; statuses ${JSON.stringify([...statuses])}\n` +
        [...byStatement].map(([q, n]) => `  ${n} × ${q}`).join('\n'),
    );
    expect([...statuses.keys()]).toEqual([200]);
    // Before (Dec 2026): 1,498 queries / ~65 awake minutes (Neon never slept): every community poll read the
    // viewer's blocks, the head posts + authors + images and the viewer's likes; the vote read its count + the
    // viewer's pick; sessions were re-read every 30 min, settings / news pages every 10 min. After: none.
    expect(hour.queries).toBeLessThanOrEqual(5);
    expect(hour.awakeMinutes).toBeLessThanOrEqual(5);
  }, 600_000);
});
