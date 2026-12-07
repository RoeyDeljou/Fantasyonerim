import {
  AdminDbUsageSchema,
  CommunityPageSchema,
  NotificationPrefsSchema,
  VersionsSchema,
} from '@fant/shared';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BOOT_OVERLAP_MS } from '../src/perf/drift.js';
import { WRITE_BEHIND_FLUSH_EVERY_MS } from '../src/perf/writeBehind.js';
import type { FakeFplService } from './fakeFpl.js';
import { FakePushProvider, subscribe } from './fakes.js';
import {
  adminToken,
  bearer,
  buildTestApp,
  createTestPrisma,
  migrateTestDb,
  registerUser,
  resetDb,
  type TestClock,
} from './helpers.js';

const prisma = createTestPrisma();
let app: FastifyInstance;
let fpl: FakeFplService;
let clock: TestClock;
let push: FakePushProvider;
const MIN = 60_000;
const HOUR = 60 * MIN;
const ORIGIN = 'http://localhost:3000';

async function start(): Promise<void> {
  ({ app, fpl, clock } = await buildTestApp(prisma, {
    push,
    ...(clock !== undefined ? { clock } : {}),
    ...(fpl !== undefined ? { fpl } : {}),
    config: { vapidPublicKey: 'BKEY' },
  }));
}

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(prisma);
  push = new FakePushProvider();
  (clock as TestClock | undefined) = undefined;
  (fpl as FakeFplService | undefined) = undefined;
  await start();
});
afterEach(async () => {
  await app.close();
});
afterAll(async () => {
  await prisma.$disconnect();
});

const get = (url: string, token?: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url, headers: { ...headers, ...(token === undefined ? {} : bearer(token)) } });

async function newPost(token: string, text = 'Captain?'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/community/posts',
    headers: bearer(token),
    payload: { text },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}

describe('GET /v1/versions', () => {
  it('is answered from memory; communityViewer only for a known session; tokens move with the feeds', async () => {
    const anon = VersionsSchema.parse((await get('/v1/versions')).json());
    expect(anon.communityViewer).toBeNull();
    const fan = await registerUser(app, fpl, 601);
    await get('/v1/me', fan.token);
    const res = await get('/v1/versions', fan.token);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['vary']).toMatch(/authorization/i);
    const before = VersionsSchema.parse(res.json());
    expect(before.communityViewer).not.toBeNull();
    // An unknown token gets the anonymous answer (never a database lookup, never a 401).
    const unknown = await get('/v1/versions', 'not-a-real-token');
    expect(unknown.statusCode).toBe(200);
    expect(VersionsSchema.parse(unknown.json()).communityViewer).toBeNull();

    await get('/v1/community/posts?limit=10', fan.token);
    await newPost(fan.token);
    await get('/v1/community/posts?limit=10', fan.token);
    const after = VersionsSchema.parse((await get('/v1/versions', fan.token)).json());
    expect(after.community).not.toBe(before.community);
    expect(after.news).toBe(before.news);
  });
});

describe('versioned ETags and CORS', () => {
  it('news, config and the community head answer If-None-Match with a bodiless 304 until they change', async () => {
    const fan = await registerUser(app, fpl, 602);
    for (const url of ['/v1/news?limit=10', '/v1/config', '/v1/community/posts?limit=10']) {
      const first = await get(url, fan.token);
      expect(first.statusCode, url).toBe(200);
      const etag = String(first.headers['etag']);
      expect(etag, url).toMatch(/^"[^"]+"$/);
      const again = await get(url, fan.token, { 'if-none-match': etag });
      expect(again.statusCode, url).toBe(304);
      expect(again.body, url).toBe('');
      expect(String(again.headers['etag']), url).toBe(etag);
    }
    const head = await get('/v1/community/posts?limit=10', fan.token);
    const etag = String(head.headers['etag']);
    await newPost(fan.token);
    const changed = await get('/v1/community/posts?limit=10', fan.token, { 'if-none-match': etag });
    expect(changed.statusCode).toBe(200);
    expect(String(changed.headers['etag'])).not.toBe(etag);
    // The community head is per viewer: another fan's ETag differs.
    const other = await registerUser(app, fpl, 603);
    expect(String((await get('/v1/community/posts?limit=10', other.token)).headers['etag'])).not.toBe(
      String(changed.headers['etag']),
    );
  });

  it('CORS lets the web app send If-None-Match and read ETag', async () => {
    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/v1/news',
      headers: {
        origin: ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,if-none-match',
      },
    });
    expect(pre.statusCode).toBe(204);
    expect(String(pre.headers['access-control-allow-headers']).toLowerCase()).toContain('if-none-match');
    const res = await get('/v1/news?limit=10', undefined, { origin: ORIGIN });
    expect(String(res.headers['access-control-expose-headers'])).toContain('ETag');
  });
});

describe('one version bump per real change; the first fetch after it already carries the new ETag', () => {
  const versions = async () => VersionsSchema.parse((await get('/v1/versions')).json());
  const seq = (token: string) => Number(token.split('.').pop());
  /** GETs twice: the ETag of the first response after a change must already be the final one. */
  async function etagTwice(url: string, token?: string): Promise<string> {
    const first = String((await get(url, token)).headers['etag']);
    const second = await get(url, token, { 'if-none-match': first });
    expect(second.statusCode, url).toBe(304);
    return first;
  }

  it('config: an admin write that changes nothing (or an unrelated one) keeps the version; a real change bumps once', async () => {
    const admin = await adminToken(app, prisma);
    const settings = (spotifyUrl: string | null) =>
      app.inject({
        method: 'PUT',
        url: '/v1/admin/settings',
        headers: bearer(admin),
        payload: {
          leagueId: null,
          deadlineReminderMinutes: [1440, 120],
          socials: { spotifyUrl, appleUrl: null, instagramUrl: null, xUrl: null, whatsappUrl: null },
        },
      });
    expect((await settings(null)).statusCode).toBe(200);
    const e0 = await etagTwice('/v1/config');
    const v0 = await versions();

    expect((await settings(null)).statusCode).toBe(200);
    // An admin write that can't touch config or news (an email fix) re-reads neither.
    const fan = await registerUser(app, fpl, 620);
    const email = await app.inject({
      method: 'PUT',
      url: `/v1/admin/users/${fan.user.id}/email`,
      headers: bearer(admin),
      payload: { email: 'new620@example.test' },
    });
    expect(email.statusCode, email.body).toBeLessThan(300);
    expect(await etagTwice('/v1/config')).toBe(e0);
    expect(await versions()).toMatchObject({ config: v0.config, news: v0.news });

    expect((await settings('https://open.spotify.com/show/abc')).statusCode).toBe(200);
    const e1 = await etagTwice('/v1/config');
    expect(e1).not.toBe(e0);
    const v1 = await versions();
    expect(seq(v1.config)).toBe(seq(v0.config) + 1);
    expect(v1.news).toBe(v0.news);
  });

  it('news: a re-read that finds the same items keeps the version; a new item bumps it once', async () => {
    const url = '/v1/news?limit=10';
    const e0 = await etagTwice(url);
    await etagTwice('/v1/news/filters');
    const v0 = await versions();
    app.hot.invalidateNews();
    expect(await etagTwice(url)).toBe(e0);
    expect((await versions()).news).toBe(v0.news);

    await prisma.newsItem.create({
      data: {
        dedupeKey: 'x:1',
        source: 'x_post',
        text: 'New',
        links: { spotify: null, apple: null, instagram: null, x: 'https://x.com/i/1', audio: null },
        publishedAt: clock.now(),
      },
    });
    app.hot.invalidateNews();
    const e1 = await etagTwice(url);
    expect(e1).not.toBe(e0);
    await etagTwice('/v1/news/filters');
    expect(seq((await versions()).news)).toBe(seq(v0.news) + 1);
  });

  it('community: a new post bumps the version once and the next head fetch carries the final ETag', async () => {
    const fan = await registerUser(app, fpl, 621);
    const url = '/v1/community/posts?limit=10';
    const e0 = await etagTwice(url, fan.token);
    const v0 = await versions();
    await newPost(fan.token);
    const e1 = await etagTwice(url, fan.token);
    expect(e1).not.toBe(e0);
    expect(seq((await versions()).community)).toBe(seq(v0.community) + 1);
  });
});

describe('write-behind: likes and notification prefs', () => {
  it('a like while the database sleeps is answered from memory, shown in the feed, and saved within 5 minutes', async () => {
    const author = await registerUser(app, fpl, 604);
    const fan = await registerUser(app, fpl, 605);
    const postId = await newPost(author.token);
    // Past the boot overlap (an old instance may still write during a deploy): the overlay is trusted from here.
    clock.advance(BOOT_OVERLAP_MS);
    await get('/v1/community/posts?limit=10', fan.token);
    clock.advance(10 * MIN);
    const liked = await app.inject({
      method: 'PUT',
      url: `/v1/community/posts/${postId}/like`,
      headers: bearer(fan.token),
    });
    expect(liked.statusCode).toBe(200);
    expect(liked.json()).toEqual({ likeCount: 1, likedByMe: true });
    expect(await prisma.postLike.count()).toBe(0);
    const page = CommunityPageSchema.parse((await get('/v1/community/posts?limit=10', fan.token)).json());
    expect(page.items[0]).toMatchObject({ id: postId, likeCount: 1, likedByMe: true });
    // The post's detail reads the database: the queue is flushed first.
    const detail = await get(`/v1/community/posts/${postId}`, author.token);
    expect(detail.json()).toMatchObject({ likeCount: 1 });
    expect(await prisma.postLike.count()).toBe(1);

    // Unlike, then the scheduler's tick saves it once the window has passed.
    await app.inject({
      method: 'DELETE',
      url: `/v1/community/posts/${postId}/like`,
      headers: bearer(fan.token),
    });
    clock.advance(10 * MIN);
    await app.inject({
      method: 'DELETE',
      url: `/v1/community/posts/${postId}/like`,
      headers: bearer(fan.token),
    });
    expect(app.writeBehind.has('like:')).toBe(true);
    clock.advance(WRITE_BEHIND_FLUSH_EVERY_MS);
    await app.jobs.runDue();
    expect(app.writeBehind.has('like:')).toBe(false);
    expect(await prisma.postLike.count()).toBe(0);
  });

  it('a like on a post deleted before the flush is dropped, never resurrected', async () => {
    const author = await registerUser(app, fpl, 606);
    const fan = await registerUser(app, fpl, 607);
    const postId = await newPost(author.token);
    // Past the boot overlap (an old instance may still write during a deploy): the overlay is trusted from here.
    clock.advance(BOOT_OVERLAP_MS);
    await get('/v1/community/posts?limit=10', fan.token);
    clock.advance(10 * MIN);
    await app.inject({
      method: 'PUT',
      url: `/v1/community/posts/${postId}/like`,
      headers: bearer(fan.token),
    });
    await prisma.communityPost.update({ where: { id: postId }, data: { deletedAt: clock.now() } });
    await app.writeBehind.flush();
    expect(app.writeBehind.size).toBe(0);
    expect(await prisma.postLike.count()).toBe(0);
  });

  it('notification prefs: the toggle is read back at once and saved by the next burst or shutdown', async () => {
    const fan = await registerUser(app, fpl, 608);
    const initial = NotificationPrefsSchema.parse((await get('/v1/me/notification-prefs', fan.token)).json());
    clock.advance(10 * MIN);
    const next = { ...initial, community: !initial.community };
    const put = await app.inject({
      method: 'PUT',
      url: '/v1/me/notification-prefs',
      headers: bearer(fan.token),
      payload: next,
    });
    expect(put.statusCode).toBe(200);
    expect(NotificationPrefsSchema.parse((await get('/v1/me/notification-prefs', fan.token)).json())).toEqual(
      next,
    );
    const invalid = await app.inject({
      method: 'PUT',
      url: '/v1/me/notification-prefs',
      headers: bearer(fan.token),
      payload: { news: 'yes' },
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
    await start();
    expect(NotificationPrefsSchema.parse((await get('/v1/me/notification-prefs', fan.token)).json())).toEqual(
      next,
    );
  });
});

describe('GET /v1/admin/db-usage', () => {
  it('401 signed out, 403 for a fan, the month-to-date report for an admin', async () => {
    expect((await get('/v1/admin/db-usage')).statusCode).toBe(401);
    const fan = await registerUser(app, fpl, 609);
    expect((await get('/v1/admin/db-usage', fan.token)).statusCode).toBe(403);
    const admin = await adminToken(app, prisma);
    const res = await get('/v1/admin/db-usage', admin);
    expect(res.statusCode).toBe(200);
    const report = AdminDbUsageSchema.parse(res.json());
    expect(report).toMatchObject({
      month: clock.now().toISOString().slice(0, 7),
      capCuHours: 100,
      calibration: 1.1,
    });
    expect(report.queries).toBeGreaterThan(0);
    expect(report.wakes).toBeGreaterThanOrEqual(1);
    expect(report.topCauses.length).toBeGreaterThan(0);
    expect(report.lastWakes[0]?.cause).toMatch(/^(POST|GET) \/v1\//);
  });

  it('alerts admins once a month when the projection passes 70 % (deduped across restarts)', async () => {
    const admin = await registerUser(app, fpl, 610);
    await prisma.user.update({ where: { id: admin.user.id }, data: { role: 'ADMIN' } });
    await subscribe(app, admin.token, 'https://push.test/admin');
    const burn = () => app.db.meter.record(clock.now().getTime(), 400 * HOUR, false, 'test');
    burn();
    await app.jobs.runDue();
    const alerts = () => push.sent.filter((s) => s.payload.url === '/admin/?card=db-usage');
    expect(alerts()).toHaveLength(1);
    const body = alerts()[0]?.payload;
    expect(body?.title.startsWith('‏')).toBe(true);
    clock.advance(2 * HOUR);
    await get('/v1/me', admin.token);
    await app.jobs.runDue();
    expect(alerts()).toHaveLength(1);
    // A new process (deploy) does not alert again this month.
    await app.close();
    await start();
    burn();
    await get('/v1/me', admin.token);
    await app.jobs.runDue();
    expect(alerts()).toHaveLength(1);
  });
});

describe('wake attribution', () => {
  it('the hourly db activity log lists each wake with the request / job that caused it', async () => {
    const fan = await registerUser(app, fpl, 611);
    clock.advance(20 * MIN);
    await app.inject({
      method: 'PUT',
      url: '/v1/me/notification-prefs',
      headers: bearer(fan.token),
      payload: { news: true, fpl: true, live: true, community: true },
    });
    clock.advance(HOUR);
    const lines: unknown[] = [];
    const log = { info: (obj: unknown) => lines.push(obj) } as unknown as FastifyBaseLogger;
    expect(app.db.maybeLogHourly(log)).toBe(true);
    const db = (
      lines[0] as {
        db: {
          wakeCount: number;
          wakes: { at: string; cause: string }[];
          awakeByCause: Record<string, number>;
        };
      }
    ).db;
    expect(db.wakeCount).toBe(2);
    expect(db.wakes.map((w) => w.cause)).toEqual(['POST /v1/auth/register', 'PUT /v1/me/notification-prefs']);
    expect(Object.keys(db.awakeByCause)).toContain('PUT /v1/me/notification-prefs');
  });
});
