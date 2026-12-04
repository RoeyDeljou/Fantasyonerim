import { FplLeagueIdSchema, GameweekSchema, type Gameweek } from '@fant/shared';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { isFplUnavailable } from '../fplErrors.js';
import {
  buildRoundups,
  FRESH,
  ROUNDUP_BUILD_DELAY_MS,
  ROUNDUP_BUILD_VERSION,
  ROUNDUP_HOT_PREFIX,
  roundupEvents,
  supportsRoundup,
  type RoundupEvents,
} from '../league/roundup.js';
import { SEASON_CAPTAINS_HOT_PREFIX } from '../league/seasonCaptains.js';
import { getSettings } from '../settings.js';
import { MINUTE, type Job } from './types.js';

const JOB_NAME = 'gameweek_roundup';

/**
 * When the job first saw the newest buildable GW in its current stage (the 5-minute build delay counts from here):
 * `pre` = every fixture finished, FPL's data check not in yet; `final` = official. Missing stage (older state) =
 * `final`.
 */
const CheckedStateSchema = z.object({
  event: z.number().int(),
  since: z.string(),
  stage: z.enum(['pre', 'final']).default('final'),
});

/**
 * Gameweek Roundup builder. Every run: the buildable GWs (league/roundup.ts `roundupEvents`: FPL made them official,
 * or every fixture is `finished` before FPL's data check) that have no stored roundup for the configured league,
 * newest first, then older ones (back-fill), a bounded number per run (league/roundup.ts ROUNDUP_REQUEST_BUDGET).
 * A roundup built before FPL's data check is stored `preCheck` and rebuilt once (replaced atomically) when FPL marks
 * the GW finished + data-checked. The newest GW waits ROUNDUP_BUILD_DELAY_MS after the job first saw it buildable
 * (and again after it first saw the check), so no history fetched before FPL's update (cached 5 min) ends up in
 * it. Older GWs were official long ago and are built right away. FPL unavailable → nothing partial is stored, the
 * run fails (lastError) and the next run retries.
 */
/** Memo: league + buildable GWs (+ stage) + build version for which every roundup is stored (nothing to do until it changes). */
const DONE_KEY = 'doneKey';
const doneKeyOf = (leagueId: number, buildable: RoundupEvents) =>
  `${leagueId}:${ROUNDUP_BUILD_VERSION}:${buildable.events.map((gw) => (buildable.preCheck.has(gw) ? `${gw}p` : gw)).join(',')}`;

export const gameweekRoundupJob: Job = {
  name: JOB_NAME,
  everyMs: 5 * MINUTE,
  // 171 members × 3 GWs ≈ 1 minute; a 2,000-member league (LEAGUE_MAX_PAGES) still fits.
  leaseMs: 15 * MINUTE,
  // DB-free until FPL's (cached) bootstrap shows an official GW this process hasn't seen built.
  async plan(ctx) {
    const fpl = ctx.app.fpl;
    if (!supportsRoundup(fpl)) return { run: false, summary: 'FplService has no roundup data methods' };
    const league = FplLeagueIdSchema.safeParse((await ctx.settings()).leagueId);
    if (!league.success) return { run: false, summary: 'no league configured' };
    const retryAt = fpl.getHealth?.().retryAt ?? null;
    if (retryAt !== null && Date.parse(retryAt) > ctx.now.getTime()) {
      return { run: false, summary: `FPL backing off until ${retryAt}` };
    }
    const buildable = await roundupEvents(fpl, await fpl.getBootstrap(), ctx.now.getTime());
    if (buildable.events.length === 0) return { run: false, summary: 'no finished gameweek yet' };
    return ctx.memo[DONE_KEY] === doneKeyOf(league.data, buildable)
      ? { run: false, summary: 'every finished gameweek is built' }
      : { run: true, reason: 'finished gameweeks to check' };
  },
  async run(ctx) {
    const { app } = ctx;
    const fpl = app.fpl;
    if (!supportsRoundup(fpl)) return { summary: 'FplService has no roundup data methods' };
    const settings = await getSettings(app.prisma);
    const league = FplLeagueIdSchema.safeParse(settings.leagueId);
    if (settings.leagueId === null || !league.success) return { summary: 'no league configured' };
    const leagueId = league.data;
    const now = app.clock.now();

    const retryAt = fpl.getHealth?.().retryAt ?? null;
    if (retryAt !== null && Date.parse(retryAt) > now.getTime()) {
      return { summary: `FPL backing off until ${retryAt}` };
    }

    const onFixturesError = (err: unknown, event: Gameweek) =>
      ctx.log.info({ err, event }, 'roundup: fixtures unavailable, using FPL flags');
    const bootstrap = await fpl.getBootstrap();
    const buildable = await roundupEvents(fpl, bootstrap, now.getTime(), onFixturesError);
    const official = buildable.events;
    const newest = official[0];
    if (newest === undefined) return { summary: 'no finished gameweek yet' };

    const stage = buildable.preCheck.has(newest) ? 'pre' : 'final';
    const previous = CheckedStateSchema.safeParse(ctx.state['checked']);
    const checked =
      previous.success && previous.data.event === newest && previous.data.stage === stage
        ? previous.data
        : { event: newest as number, since: now.toISOString(), stage };
    const state = { ...ctx.state, checked };
    const newestReady = now.getTime() - Date.parse(checked.since) >= ROUNDUP_BUILD_DELAY_MS;

    const stored = await app.prisma.gameweekRoundup.findMany({
      where: { leagueId, event: { in: official } },
      select: { event: true, buildVersion: true, preCheck: true },
    });
    // Built by the current rules. An older-version row is rebuilt like a missing one (and served until then), and so
    // is a pre-check row once FPL's data check is in.
    const have = new Set(
      stored
        .filter(
          (r) =>
            r.buildVersion >= ROUNDUP_BUILD_VERSION &&
            (!r.preCheck || buildable.preCheck.has(GameweekSchema.parse(r.event))),
        )
        .map((r) => r.event),
    );
    const outdated = stored.length - have.size;
    const missing: Gameweek[] = official.filter((gw) => !have.has(gw) && (gw !== newest || newestReady));
    const waiting = !have.has(newest) && !newestReady;
    if (missing.length === 0) {
      if (!waiting) ctx.memo[DONE_KEY] = doneKeyOf(leagueId, buildable);
      return {
        summary: waiting ? `GW${newest}: waiting for FPL's final data` : 'every finished gameweek is built',
        state,
      };
    }

    try {
      // The cached bootstrap only decides whether there is work; right before building, FPL is asked again
      // (fresh) whether these GWs are still buildable, and which are data-checked by now.
      const confirmed = await fpl.getBootstrap(FRESH);
      const still = await roundupEvents(fpl, confirmed, now.getTime(), onFixturesError);
      const stillBuildable = new Set<number>(still.events);
      const toBuild = missing.filter((gw) => stillBuildable.has(gw));
      const result = await buildRoundups(
        {
          prisma: app.prisma,
          fpl,
          now: () => app.clock.now(),
          onStored: (event) => {
            app.hot.cache.invalidate(`${ROUNDUP_HOT_PREFIX}${leagueId}:${event}:`);
            app.hot.cache.invalidate(SEASON_CAPTAINS_HOT_PREFIX);
          },
        },
        leagueId,
        confirmed,
        toBuild,
        still.preCheck,
      );
      return {
        summary: `league ${leagueId} (${outdated} outdated at start): built ${result.built.map((gw) => `GW${gw}`).join(', ') || 'nothing'}, ${
          result.remaining
        } left${waiting ? `, GW${newest} waiting` : ''}`,
        state,
      };
    } catch (err) {
      // Keep the "first seen official" time even though the run fails (the runner only saves state on success).
      await app.prisma.jobLease
        .update({ where: { name: JOB_NAME }, data: { state: state as Prisma.InputJsonObject } })
        .catch(() => undefined);
      if (isFplUnavailable(err)) {
        throw new Error(`FPL unavailable, nothing stored (retrying next run): ${err.message}`, {
          cause: err,
        });
      }
      throw err;
    }
  },
};
