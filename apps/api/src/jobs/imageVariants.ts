import { setImmediate as nextTurn } from 'node:timers/promises';
import { Prisma } from '@prisma/client';
import type { AppContext } from '../context.js';
import { downloadMedia, MediaDownloadError } from '../media/download.js';
import { storeVariants } from '../media/variants.js';
import { isQuietHour } from '../perf/keepAlive.js';
import { MINUTE, type Job } from './types.js';

/** Images given variants per run: ~1 s of CPU each at most on a 0.1-CPU host, spread over time. */
export const IMAGE_VARIANTS_BATCH = 10;
export const IMAGE_VARIANTS_EVERY_MS = 10 * MINUTE;
/** Uploads younger than this are left to the upload route's own (after-response) generation. */
export const UPLOAD_VARIANTS_GRACE_MS = 5 * MINUTE;

export interface BackfillResult {
  done: number;
  none: number;
  failed: number;
  skipped: string | null;
}

/** A download that will never succeed (gone, or not an image): don't retry it every run. */
function permanent(err: unknown): boolean {
  return (
    err instanceof MediaDownloadError && /HTTP 4\d\d|content type|empty file|too large/.test(err.message)
  );
}

async function liveFixtureNow(app: AppContext): Promise<boolean> {
  try {
    const event = (await app.fpl.getBootstrap()).currentEvent;
    if (event === null) return false;
    return (await app.fpl.getFixtures(event)).some((f) => f.status === 'live');
  } catch {
    return false; // FPL down doesn't mean users are watching a match
  }
}

/**
 * One backfill batch: re-hosted News images and community uploads that have no variants yet (NULL), newest
 * first. Each is downloaded once through its public URL (the `/media` CDN, else the bucket), its variants are
 * written next to it and the row is updated — so a crash or a later run simply carries on (idempotent: keys are
 * deterministic, a re-run overwrites). A permanent failure marks the row `[]` (no variants), a transient one stops
 * the batch for the next run.
 */
export async function backfillImageVariants(
  app: AppContext,
  now: Date,
  options: { force?: boolean; batch?: number } = {},
): Promise<BackfillResult> {
  const result: BackfillResult = { done: 0, none: 0, failed: 0, skipped: null };
  if (!options.force) {
    if (isQuietHour(now, app.config.keepAlive?.quietHours)) return { ...result, skipped: 'quiet hours' };
    if (await liveFixtureNow(app)) return { ...result, skipped: 'a fixture is live' };
  }
  const limit = options.batch ?? IMAGE_VARIANTS_BATCH;
  const media = await app.prisma.newsMedia.findMany({
    where: { kind: 'image', storageKey: { not: null }, variants: { equals: Prisma.DbNull } },
    orderBy: [{ item: { publishedAt: 'desc' } }, { id: 'asc' }],
    take: limit,
    select: { id: true, url: true, storageKey: true },
  });
  const uploads =
    media.length >= limit
      ? []
      : await app.prisma.upload.findMany({
          where: {
            variants: { equals: Prisma.DbNull },
            createdAt: { lt: new Date(now.getTime() - UPLOAD_VARIANTS_GRACE_MS) },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          take: limit - media.length,
          select: { id: true, url: true, storageKey: true },
        });

  const work = [
    ...media.map((m) => ({
      ...m,
      save: (v: Prisma.InputJsonValue) =>
        app.prisma.newsMedia.updateMany({ where: { id: m.id }, data: { variants: v } }),
    })),
    ...uploads.map((u) => ({
      ...u,
      save: (v: Prisma.InputJsonValue) =>
        app.prisma.upload.updateMany({ where: { id: u.id }, data: { variants: v } }),
    })),
  ];
  for (const item of work) {
    if (item.storageKey === null) continue;
    await nextTurn();
    try {
      const file = await downloadMedia(app.fetch, app.mediaUrl(item.url), 'image');
      const stored = await storeVariants(app.media, item.storageKey, file.bytes);
      await item.save(stored);
      if (stored.length === 0) result.none += 1;
      else result.done += 1;
    } catch (err) {
      result.failed += 1;
      if (!permanent(err)) break;
      await item.save([]);
    }
  }
  // Post images got smaller copies: the community feed head is re-read (News pages: runner.ts NEWS_JOBS).
  if (uploads.length > 0) app.hot.invalidateCommunity();
  return result;
}

/** Memo: when a batch last found nothing (the back-fill then re-checks only while the DB is awake anyway). */
const EMPTY_AT = 'emptyAt';
const WAIT_SINCE = 'waitSince';
const FIRST_CHECK_MAX_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

export const imageVariantsJob: Job = {
  name: 'image_variants',
  everyMs: IMAGE_VARIANTS_EVERY_MS,
  // A safety net (ingest and uploads make variants themselves): once the backlog is empty it never wakes the DB
  // on its own; quiet hours and live matches are decided without the DB too.
  async plan(ctx) {
    if (isQuietHour(ctx.now, ctx.app.config.keepAlive?.quietHours))
      return { run: false, summary: 'quiet hours' };
    if (await liveFixtureNow(ctx.app)) return { run: false, summary: 'a fixture is live' };
    if (typeof ctx.memo[EMPTY_AT] === 'number' && !ctx.dbAwake) {
      return { run: false, summary: 'backlog empty (re-checked while the database is awake)' };
    }
    if (!ctx.dbAwake) {
      // Not checked yet in this process (e.g. right after a restart): ride the next burst, at the latest a week
      // (a safety net: ingest and uploads make their variants themselves).
      const since = typeof ctx.memo[WAIT_SINCE] === 'number' ? ctx.memo[WAIT_SINCE] : ctx.now.getTime();
      ctx.memo[WAIT_SINCE] = since;
      if (ctx.now.getTime() - since < FIRST_CHECK_MAX_WAIT_MS) {
        return { run: false, summary: 'first check rides the next database burst' };
      }
    }
    return { run: true, reason: 'back-fill batch' };
  },
  async run(ctx) {
    const r = await backfillImageVariants(ctx.app, ctx.now, { force: ctx.force });
    if (r.skipped === null) {
      if (r.done + r.none + r.failed === 0) ctx.memo[EMPTY_AT] = ctx.now.getTime();
      else delete ctx.memo[EMPTY_AT];
    }
    return {
      summary:
        r.skipped !== null
          ? `skipped: ${r.skipped}`
          : `${r.done} images got variants, ${r.none} already small, ${r.failed} failed`,
    };
  },
};
