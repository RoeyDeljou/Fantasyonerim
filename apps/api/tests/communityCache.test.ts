import { CommunityCaptainStateSchema, CommunityPageSchema, type CommunityPage } from '@fant/shared';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BOOT_DRIFT_TTL_MS, BOOT_OVERLAP_MS, DRIFT_TTL_MS } from '../src/perf/drift.js';
import { createPost } from './communityFixtures.js';
import { makeBootstrap, makeEvents, type FakeFplService } from './fakeFpl.js';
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
 * The polled community reads (feed head, vote state) are answered from memory while nothing changes
 * (community/cache.ts + perf/drift.ts): every write made by this process shows at once, the acting user's likes and
 * blocks included; a write made by another process (a deploy's overlapping instance) shows within the drift TTL.
 */

const setup = createTestPrisma();
let app: FastifyInstance;
let fpl: FakeFplService;
let clock: TestClock;
let appPrisma: PrismaClient;
let queries = 0;

function countingPrisma(): PrismaClient {
  const client = new PrismaClient({
    datasourceUrl: TEST_DATABASE_URL,
    log: [{ emit: 'event', level: 'query' }],
  });
  client.$on('query', (e) => {
    if (!/^(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query.trim())) queries += 1;
  });
  return client;
}

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(setup);
  appPrisma = countingPrisma();
  ({ app, fpl, clock } = await buildTestApp(appPrisma));
});
afterEach(async () => {
  await app.close();
  await appPrisma.$disconnect();
});
afterAll(async () => {
  await setup.$disconnect();
});

/** Past the deploy-overlap window: copies live DRIFT_TTL_MS. */
const afterBoot = () => clock.advance(BOOT_OVERLAP_MS);

async function feed(token: string | null, limit = 5): Promise<CommunityPage> {
  const res = await app.inject({
    method: 'GET',
    url: `/v1/community/posts?limit=${limit}`,
    ...(token === null ? {} : { headers: bearer(token) }),
  });
  expect(res.statusCode, res.body).toBe(200);
  return CommunityPageSchema.parse(res.json());
}

/** Queries the app sent while running `fn`. */
async function counted<T>(fn: () => Promise<T>): Promise<{ value: T; queries: number }> {
  await new Promise((r) => setTimeout(r, 20));
  const before = queries;
  const value = await fn();
  await new Promise((r) => setTimeout(r, 20));
  return { value, queries: queries - before };
}

const call = (method: 'PUT' | 'DELETE' | 'POST' | 'PATCH', url: string, token: string, payload?: object) =>
  app.inject({ method, url, headers: bearer(token), ...(payload === undefined ? {} : { payload }) });

describe('community feed head cache', () => {
  it('a repeat poll with nothing new sends no query; personalised fields stay per viewer', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const post = await createPost(app, ann.token, { text: 'first' });
    await createPost(app, ben.token, { text: 'second' });
    expect((await call('PUT', `/v1/community/posts/${post.id}/like`, ben.token)).statusCode).toBe(200);

    // First polls warm the head and each viewer's likes / blocks.
    await feed(ann.token);
    await feed(ben.token);
    await feed(null);
    for (const token of [ann.token, ben.token, null]) {
      const { value, queries: n } = await counted(() => feed(token));
      expect(n).toBe(0);
      const first = value.items.find((p) => p.id === post.id);
      expect(first?.likeCount).toBe(1);
      expect(first?.likedByMe).toBe(token === ben.token);
      expect(first?.mine).toBe(token === ann.token);
    }
    // Still none hours later (only another process's writes are bounded by the TTL).
    clock.advance(DRIFT_TTL_MS - 60_000);
    expect((await counted(() => feed(ben.token))).queries).toBe(0);
    // Other pages and author filters keep reading the database.
    expect((await counted(() => feed(ben.token, 1))).queries).toBeGreaterThan(0);
  });

  it('like / unlike shows immediately for the liker and the count for everybody', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const post = await createPost(app, ann.token);
    expect((await feed(ben.token)).items[0]).toMatchObject({ likeCount: 0, likedByMe: false });
    expect((await feed(ann.token)).items[0]).toMatchObject({ likeCount: 0, likedByMe: false });

    await call('PUT', `/v1/community/posts/${post.id}/like`, ben.token);
    expect((await feed(ben.token)).items[0]).toMatchObject({ likeCount: 1, likedByMe: true });
    expect((await feed(ann.token)).items[0]).toMatchObject({ likeCount: 1, likedByMe: false });

    await call('DELETE', `/v1/community/posts/${post.id}/like`, ben.token);
    expect((await feed(ben.token)).items[0]).toMatchObject({ likeCount: 0, likedByMe: false });
    expect((await feed(ann.token)).items[0]).toMatchObject({ likeCount: 0, likedByMe: false });
  });

  it('new posts, comments, deletes and moderation show at once; profile changes too', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const admin = await adminToken(app, setup);
    const a = await createPost(app, ann.token, { text: 'a' });
    expect((await feed(ben.token)).items.map((p) => p.id)).toEqual([a.id]);

    const b = await createPost(app, ann.token, { text: 'b' });
    expect((await feed(ben.token)).items.map((p) => p.id)).toEqual([b.id, a.id]);

    const comment = await call('POST', `/v1/community/posts/${a.id}/comments`, ben.token, { text: 'yes' });
    expect(comment.statusCode).toBe(201);
    expect((await feed(ann.token)).items.find((p) => p.id === a.id)?.commentCount).toBe(1);

    // The author deletes one, an admin removes the other.
    expect((await call('DELETE', `/v1/community/posts/${b.id}`, ann.token)).statusCode).toBe(204);
    expect((await feed(ben.token)).items.map((p) => p.id)).toEqual([a.id]);
    expect((await call('DELETE', `/v1/community/posts/${a.id}`, admin)).statusCode).toBe(204);
    expect((await feed(ben.token)).items).toEqual([]);

    // Moderation through the report queue.
    const c = await createPost(app, ann.token, { text: 'c' });
    await call('POST', `/v1/community/posts/${c.id}/report`, ben.token, { reason: 'spam' });
    expect((await feed(ben.token)).items.map((p) => p.id)).toEqual([c.id]);
    const resolved = await call('POST', `/v1/admin/reports/post:${c.id}/resolve`, admin, {
      action: 'remove',
    });
    expect(resolved.statusCode, resolved.body).toBeLessThan(300);
    expect((await feed(ben.token)).items).toEqual([]);

    // An author renames themselves.
    await createPost(app, ann.token, { text: 'd' });
    expect((await feed(ben.token)).items[0]?.author.name).toBe('Ann');
    expect((await call('PATCH', '/v1/me', ann.token, { name: 'Annie' })).statusCode).toBe(200);
    expect((await feed(ben.token)).items[0]?.author.name).toBe('Annie');
  });

  it('blocking hides the author at once for the blocker only, also when they fill the whole head', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const cat = await registerUser(app, fpl, 503, 'Cat');
    const old = [];
    for (let i = 0; i < 3; i += 1) old.push(await createPost(app, cat.token, { text: `cat ${i}` }));
    // 20 newer posts by Ann: more than the shared head holds (limit + 1 + HEAD_SLACK).
    for (let i = 0; i < 20; i += 1) {
      clock.advance(1000);
      await createPost(app, ann.token, { text: `ann ${i}` });
    }
    expect((await feed(ben.token)).items.every((p) => p.author.name === 'Ann')).toBe(true);

    expect((await call('PUT', `/v1/community/blocks/${ann.user.id}`, ben.token)).statusCode).toBe(204);
    const page = await feed(ben.token, 2);
    expect(page.items.map((p) => p.id)).toEqual([old[2]?.id, old[1]?.id]);
    expect(page.nextCursor).not.toBeNull();
    expect((await feed(ben.token)).items.map((p) => p.id)).toEqual(old.map((p) => p.id).reverse());
    expect((await feed(ben.token)).nextCursor).toBeNull();
    // Cat still sees Ann.
    expect((await feed(cat.token)).items[0]?.author.name).toBe('Ann');

    // A block of an author with only a couple of posts on the head is served from the head.
    expect((await call('DELETE', `/v1/community/blocks/${ann.user.id}`, ben.token)).statusCode).toBe(204);
    expect((await feed(ben.token)).items[0]?.author.name).toBe('Ann');
    expect((await call('PUT', `/v1/community/blocks/${cat.user.id}`, ann.token)).statusCode).toBe(204);
    await feed(ann.token, 20);
    const { value, queries: n } = await counted(() => feed(ann.token, 20));
    expect(n).toBe(0);
    expect(value.items).toHaveLength(20);
    expect(value.items.some((p) => p.author.name === 'Cat')).toBe(false);
    expect(value.nextCursor).toBeNull();
  });

  it('a write through a percent-encoded path still drops the head (matched on the route, not the raw URL)', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    expect((await feed(ben.token)).items).toEqual([]);
    const created = await call('POST', '/v1/%63ommunity/posts', ann.token, { text: 'encoded' });
    expect(created.statusCode, created.body).toBe(201);
    expect((await feed(ben.token)).items.map((p) => p.text)).toEqual(['encoded']);
    const id = (created.json() as { id: string }).id;
    expect((await call('PUT', `/v1/c%6Fmmunity/posts/${id}/like`, ben.token)).statusCode).toBe(200);
    expect((await feed(ann.token)).items[0]?.likeCount).toBe(1);
  });

  it('a captain vote or an admin write that cannot change the feed keeps the head', async () => {
    clock.advance(Date.parse('2026-10-28T12:00:00.000Z') - clock.now().getTime());
    fpl.bootstrap = { ...makeBootstrap(12, 13), events: makeEvents(12, 11) };
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const admin = await adminToken(app, setup);
    await createPost(app, ann.token, { text: 'hi' });
    // Ben only reads (a writer's own session is re-read on their next request).
    await feed(ben.token);
    expect((await counted(() => feed(ben.token))).queries).toBe(0);

    const playerId = fpl.bootstrap.players[0]?.id ?? 0;
    expect((await call('PUT', '/v1/community-captain', ann.token, { event: 12, playerId })).statusCode).toBe(
      200,
    );
    expect((await counted(() => feed(ben.token))).queries).toBe(0);

    const settings = await app.inject({ method: 'GET', url: '/v1/admin/settings', headers: bearer(admin) });
    const saved = await call('PUT', '/v1/admin/settings', admin, settings.json() as object);
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await counted(() => feed(ben.token))).queries).toBe(0);

    // A user / moderation write still drops it.
    expect((await call('PATCH', '/v1/me', ann.token, { name: 'Annie' })).statusCode).toBe(200);
    expect((await feed(ben.token)).items[0]?.author.name).toBe('Annie');
  });

  it('a banned author stays on the feed as before; the ban applies to their writes at once', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const admin = await adminToken(app, setup);
    const post = await createPost(app, ann.token);
    await feed(ann.token);
    await call('POST', `/v1/admin/users/${ann.user.id}/ban`, admin, { reason: 'spam' });
    expect((await feed(ben.token)).items.map((p) => p.id)).toEqual([post.id]);
    expect((await call('PUT', `/v1/community/posts/${post.id}/like`, ann.token)).statusCode).toBe(403);
    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: bearer(ann.token) });
    expect(me.json()).toMatchObject({ canPost: false });
  });

  it('a write made by another process shows within the drift TTL (a minute right after boot)', async () => {
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    await createPost(app, ann.token, { text: 'here' });
    expect((await feed(ben.token)).items).toHaveLength(1);
    // The old instance of a deploy takes a post: copies stored right after boot live a minute.
    await setup.communityPost.create({
      data: { authorId: ann.user.id, text: 'elsewhere', createdAt: clock.now() },
    });
    expect((await feed(ben.token)).items).toHaveLength(1);
    clock.advance(BOOT_DRIFT_TTL_MS);
    expect((await feed(ben.token)).items).toHaveLength(2);

    // Later copies live DRIFT_TTL_MS.
    clock.advance(BOOT_OVERLAP_MS);
    await feed(ben.token);
    await setup.communityPost.create({
      data: { authorId: ann.user.id, text: 'later', createdAt: clock.now() },
    });
    clock.advance(DRIFT_TTL_MS - 1000);
    expect((await feed(ben.token)).items).toHaveLength(2);
    clock.advance(1000);
    expect((await feed(ben.token)).items).toHaveLength(3);
  });
});

describe('polled reads without the database', () => {
  it('vote state: repeat polls send no query; a vote and a ban show at once', async () => {
    // Oct 28: GW11 is finished, GW12 (deadline Oct 31) is the one being voted for.
    clock.advance(Date.parse('2026-10-28T12:00:00.000Z') - clock.now().getTime());
    fpl.bootstrap = { ...makeBootstrap(12, 13), events: makeEvents(12, 11) };
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const ben = await registerUser(app, fpl, 502, 'Ben');
    const admin = await adminToken(app, setup);
    const state = async (token: string) => {
      const res = await app.inject({ method: 'GET', url: '/v1/community-captain', headers: bearer(token) });
      expect(res.statusCode, res.body).toBe(200);
      return CommunityCaptainStateSchema.parse(res.json());
    };
    expect(await state(ann.token)).toMatchObject({ event: 12, status: 'open', voters: 0, myPick: null });
    const playerId = fpl.bootstrap.players[0]?.id ?? 0;
    expect((await call('PUT', '/v1/community-captain', ann.token, { event: 12, playerId })).statusCode).toBe(
      200,
    );
    expect(await state(ann.token)).toMatchObject({ voters: 1, myPick: playerId });
    expect(await state(ben.token)).toMatchObject({ voters: 1, myPick: null });
    for (const token of [ann.token, ben.token]) {
      expect((await counted(() => state(token))).queries).toBe(0);
    }
    // Banned voters aren't counted.
    await call('POST', `/v1/admin/users/${ann.user.id}/ban`, admin, { reason: 'spam' });
    expect(await state(ben.token)).toMatchObject({ voters: 0 });
  });

  it('news page / stories, captain battle and a cached session: repeat polls send no query', async () => {
    afterBoot();
    const ann = await registerUser(app, fpl, 501, 'Ann');
    const urls = ['/v1/news?limit=5', '/v1/news/stories', '/v1/captain-battle', '/v1/me'];
    for (const url of urls) {
      expect((await app.inject({ method: 'GET', url, headers: bearer(ann.token) })).statusCode).toBe(200);
    }
    clock.advance(60 * 60_000);
    for (const url of urls) {
      const { value: res, queries: n } = await counted(() =>
        app.inject({ method: 'GET', url, headers: bearer(ann.token) }),
      );
      expect(res.statusCode).toBe(200);
      expect(n, url).toBe(0);
    }
  });
});
