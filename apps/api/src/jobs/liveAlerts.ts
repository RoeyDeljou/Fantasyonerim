import { mapWithConcurrency } from '@fant/fpl';
import {
  FplEntryIdSchema,
  FplLeagueIdSchema,
  type FplEntryId,
  type FplLeagueId,
  type Gameweek,
  type LiveLeagueRow,
  type Locale,
  type PushPayload,
} from '@fant/shared';
import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { fetchAllPages, rankLiveLeague } from '../league/pages.js';
import { PUSH_ICON } from '../news/pushNews.js';
import { captainReturnCopy, liveFirstPlaceCopy, liveJumpCopy, type PushText } from '../push/copy.js';
import { notify, prefValues, type PrefKey, type PrefValues } from '../push/notify.js';
import { createYielder } from '../perf/yield.js';
import { getSettings } from '../settings.js';
import { HOUR, MINUTE, type Job, type JobRunContext } from './types.js';

/**
 * Live "big moment" alerts during a GW, balanced to big events only:
 * - your (effective) captain scored / assisted — pref `captain`, every registered user;
 * - you moved into first place of the live league — pref `league`, league members;
 * - you jumped 5+ places in the live league — pref `league`, league members.
 *
 * Runs every 2 minutes while a fixture of the current GW is live (plus one pass after the last one ends, so
 * final-whistle moments aren't lost), otherwise no-ops on two cached FPL reads. Alerts fire only on changes
 * observed between two consecutive runs: the first run of a GW (or the first time a user is seen) only records
 * a baseline, so a deploy mid-GW never replays earlier goals. No negative alerts.
 *
 * Database-light (docs/PERFORMANCE.md "Live alerts"): the whole observation happens in the job's `plan`, from FPL
 * data and memory. Who can get an alert (users with an FPL team, a push device and the pref on, plus how many live
 * alerts each already got this GW) is read once and kept in memory: re-read on a new GW, after a push
 * subscription / pref write in this process (`PushAudience`), every 15 min while the database is awake anyway and
 * at least every 6 h. The previous run's observation (captains' goals / assists, live ranks) lives in memory too.
 * A run where nothing alert-worthy happened sends no query at all; only an actual alert takes the lease, claims
 * the dedupe keys (NotificationLog), sends, and persists the state. After a restart the persisted state (from the
 * last alert) is the baseline: anything observed since then is re-planned and the dedupe keys drop what was
 * already sent.
 */

export const LIVE_ALERTS_EVERY_MS = 2 * MINUTE;
/** Every live alert of a GW, per user (captain + league). */
export const LIVE_ALERTS_MAX_PER_GW = 6;
/** Live-table places climbed (since the baseline or the user's last league alert) that make a "jump". */
export const LIVE_JUMP_PLACES = 5;
export const LIVE_JUMP_MIN_GAP_MS = 2 * HOUR;
export const LIVE_JUMP_MAX_PER_GW = 3;
export const LIVE_FIRST_MIN_GAP_MS = HOUR;
export const LIVE_ENTRY_CONCURRENCY = 5;
/** The in-memory recipient list is re-read after this long, but only while the database is awake anyway... */
export const LIVE_ROSTER_REFRESH_AWAKE_MS = 15 * MINUTE;
/** ...or unconditionally after this long (e.g. another instance took a subscription). */
export const LIVE_ROSTER_MAX_AGE_MS = 6 * HOUR;
/**
 * The final pass after the last live fixture is skipped (no database) when the last observation is older than
 * this: e.g. a restart long after the matches, with a persisted state that still says "live".
 */
export const LIVE_FINAL_PASS_STALE_MS = 15 * MINUTE;
const LIVE_TTL_SEC = HOUR / 1000;

const UserStateSchema = z.object({
  /** Effective captain at the previous run (null = unknown / none). */
  cap: z.number().int().nullable(),
  /** Live league rank at the previous run (null = not seen in the league). */
  rank: z.number().int().nullable(),
  /** Reference for a jump: the GW-baseline (official) rank, then the live rank at the user's last league alert. */
  ref: z.number().int().nullable(),
  firstAt: z.number().nullable(),
  firsts: z.number().int(),
  jumpAt: z.number().nullable(),
  jumps: z.number().int(),
});
type UserState = z.infer<typeof UserStateSchema>;

const LiveStateSchema = z.object({
  gw: z.number().int(),
  /** A fixture was live at the previous run (→ one more pass once they all end). */
  wasLive: z.boolean(),
  /** When this observation was made (ms; absent on states written before Dec 2026). */
  at: z.number().optional(),
  /** Goals / assists of every player who was someone's effective captain at the previous run. */
  players: z.record(z.string(), z.object({ g: z.number().int(), a: z.number().int() })),
  users: z.record(z.string(), UserStateSchema),
});
type LiveState = z.infer<typeof LiveStateSchema>;

const NEW_USER: UserState = {
  cap: null,
  rank: null,
  ref: null,
  firstAt: null,
  firsts: 0,
  jumpAt: null,
  jumps: 0,
};

export function readLiveState(raw: unknown): LiveState | null {
  const parsed = LiveStateSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The more recent of two observations (memory normally; the persisted one if another instance ran later). */
function latest(a: LiveState | null, b: LiveState | null): LiveState | null {
  if (a === null) return b;
  if (b === null) return a;
  return (b.at ?? 0) > (a.at ?? 0) ? b : a;
}

interface Person {
  id: string;
  entryId: FplEntryId;
  prefs: PrefValues;
}

/** Who can get a live alert this GW, as read from the database. */
interface Roster {
  gw: Gameweek;
  deadline: Date | null;
  loadedAt: number;
  /** `PushAudience.version` when it was read. */
  version: number;
  people: Person[];
  /** Live alerts each user already got this GW (the per-GW cap); refreshed after every send. */
  sent: Map<string, number>;
}

/**
 * Job memory (process-local; plain data, so the boot snapshot keeps it across a restart of the same code — see
 * perf/snapshot.ts).
 */
interface LiveMemory {
  kind: 'live-memory';
  roster: Roster | null;
  /** The last observation (also persisted on the lease row whenever an alert run happens). */
  state: LiveState | null;
}

function isRoster(v: unknown): v is Roster {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Partial<Roster>;
  return (
    typeof r.gw === 'number' &&
    typeof r.loadedAt === 'number' &&
    typeof r.version === 'number' &&
    Array.isArray(r.people) &&
    r.sent instanceof Map &&
    (r.deadline === null || r.deadline instanceof Date)
  );
}

function memory(memo: Record<string, unknown>): LiveMemory {
  const existing = memo['live'];
  if (
    typeof existing === 'object' &&
    existing !== null &&
    (existing as { kind?: unknown }).kind === 'live-memory'
  ) {
    const e = existing as { roster?: unknown; state?: unknown };
    // A memo restored from a snapshot is re-checked; anything unexpected starts over (one recipient read).
    const mem: LiveMemory = {
      kind: 'live-memory',
      roster: isRoster(e.roster) ? e.roster : null,
      state: readLiveState(e.state),
    };
    if (mem.roster !== e.roster || (e.state !== null && mem.state === null)) memo['live'] = mem;
    else return existing as LiveMemory;
    return mem;
  }
  const fresh: LiveMemory = { kind: 'live-memory', roster: null, state: null };
  memo['live'] = fresh;
  return fresh;
}

interface CaptainNow {
  playerId: number;
  goals: number;
  assists: number;
  /** basePoints × effective multiplier so far. */
  points: number;
}

type AlertText = (locale: Locale) => PushText;

interface PlannedAlert {
  userId: string;
  key: string;
  pref: PrefKey;
  url: string;
  text: AlertText;
}

/** What `plan` hands to `run` when there is something to send. */
class LiveCarry {
  constructor(
    readonly gw: Gameweek,
    readonly live: boolean,
    readonly baseline: boolean,
    readonly outcome: Observation,
  ) {}
}

interface Situation {
  gw: Gameweek;
  live: boolean;
  deadline: Date | null;
  playerName: (id: number) => string;
}

/** FPL's current GW and whether one of its fixtures is live (both cached FPL reads). */
async function situation(app: AppContext): Promise<Situation | null> {
  const bootstrap = await app.fpl.getBootstrap();
  const gw = bootstrap.currentEvent;
  if (gw === null) return null;
  const live = (await app.fpl.getFixtures(gw)).some((f) => f.status === 'live');
  const deadlineTime = bootstrap.events.find((e) => e.id === gw)?.deadlineTime;
  const names = new Map<number, string>(bootstrap.players.map((p) => [p.id, p.webName]));
  return {
    gw,
    live,
    deadline: deadlineTime === undefined ? null : new Date(deadlineTime),
    playerName: (id) => names.get(id) ?? `#${id}`,
  };
}

function leagueIdOf(settings: { leagueId: number | null }): FplLeagueId | null {
  const parsed = FplLeagueIdSchema.safeParse(settings.leagueId);
  return parsed.success ? parsed.data : null;
}

function summaryOf(gw: Gameweek, live: boolean, baseline: boolean, outcome: Observation, sent: number) {
  return `GW${gw}${live ? '' : ' (final pass)'}: ${baseline ? 'baseline, ' : ''}${
    outcome.alerts.length
  } alerts planned, ${sent} sent, ${outcome.captains} captains, ${outcome.members} league members${
    outcome.leagueFailed ? ', live league unavailable' : ''
  }`;
}

export const liveAlertsJob: Job = {
  name: 'live_alerts',
  everyMs: LIVE_ALERTS_EVERY_MS,
  // DB-free (cached FPL reads + memory) unless an alert must be sent or the recipient list must be (re)read.
  async plan(ctx) {
    const now = await situation(ctx.app);
    if (now === null) return { run: false, summary: 'no current gameweek' };
    const { gw, live } = now;
    const mem = memory(ctx.memo);
    const stored = latest(mem.state, readLiveState(ctx.state['live']));
    const sameGw = stored !== null && stored.gw === gw;
    if (!live && !(sameGw && stored.wasLive)) return { run: false, summary: `GW${gw}: no live fixture` };
    const nowMs = ctx.now.getTime();
    if (!live && sameGw && nowMs - (stored.at ?? 0) > LIVE_FINAL_PASS_STALE_MS) {
      // The final pass is long overdue (e.g. a restart after the matches): nothing recent to compare against.
      mem.state = { ...stored, wasLive: false, at: nowMs };
      return { run: false, summary: `GW${gw}: final pass overdue, skipped` };
    }

    let roster = mem.roster;
    if (
      roster === null ||
      roster.gw !== gw ||
      roster.version !== ctx.app.audience.version ||
      nowMs - roster.loadedAt >= LIVE_ROSTER_MAX_AGE_MS ||
      (ctx.dbAwake && nowMs - roster.loadedAt >= LIVE_ROSTER_REFRESH_AWAKE_MS)
    ) {
      roster = await loadRoster(ctx.app, gw, now.deadline, nowMs);
      mem.roster = roster;
    }
    const previous: LiveState = sameGw ? stored : { gw, wasLive: false, players: {}, users: {} };
    const outcome = await observe(ctx.app, ctx.log, {
      gw,
      previous,
      live,
      people: roster.people,
      sent: roster.sent,
      leagueId: roster.people.some((p) => p.prefs.league) ? leagueIdOf(await ctx.settings()) : null,
      nowMs,
      playerName: now.playerName,
    });
    if (outcome.alerts.length === 0) {
      mem.state = outcome.state;
      return { run: false, summary: summaryOf(gw, live, !sameGw, outcome, 0) };
    }
    return {
      run: true,
      reason: `GW${gw}: ${outcome.alerts.length} live alerts`,
      carry: new LiveCarry(gw, live, !sameGw, outcome),
    };
  },
  async run(ctx) {
    const { app } = ctx;
    const mem = memory(ctx.memo);
    let carried = ctx.carry instanceof LiveCarry ? ctx.carry : null;
    if (carried === null) {
      // Forced (admin / tests) or a run without a plan: observe now, from a fresh read of the recipients.
      const now = await situation(app);
      if (now === null) return { summary: 'no current gameweek' };
      const { gw, live } = now;
      const stored = latest(mem.state, readLiveState(ctx.state['live']));
      const sameGw = stored !== null && stored.gw === gw;
      if (!live && !(sameGw && stored.wasLive)) return { summary: `GW${gw}: no live fixture` };
      const nowMs = ctx.now.getTime();
      const roster = await loadRoster(app, gw, now.deadline, nowMs);
      mem.roster = roster;
      const people = roster.people;
      const leagueId = people.some((p) => p.prefs.league) ? leagueIdOf(await getSettings(app.prisma)) : null;
      const outcome = await observe(app, ctx.log, {
        gw,
        previous: sameGw ? stored : { gw, wasLive: false, players: {}, users: {} },
        live,
        people,
        sent: roster.sent,
        leagueId,
        nowMs,
        playerName: now.playerName,
      });
      carried = new LiveCarry(gw, live, !sameGw, outcome);
    }
    const { gw, live, baseline, outcome } = carried;
    const sent = await send(ctx, gw, outcome.alerts);
    if (outcome.alerts.length > 0 && mem.roster !== null && mem.roster.gw === gw) {
      // The per-GW cap counts what was really logged (dedupe drops repeats after a restart).
      mem.roster.sent = await liveAlertCounts(app.prisma, gw, mem.roster.deadline);
    }
    mem.state = outcome.state;
    return {
      summary: summaryOf(gw, live, baseline, outcome, sent),
      state: { ...ctx.state, live: outcome.state },
    };
  },
};

/** One read of everyone who can get a live alert (FPL team + push device + captain or league pref on). */
async function loadRoster(
  app: AppContext,
  gw: Gameweek,
  deadline: Date | null,
  nowMs: number,
): Promise<Roster> {
  // Queued notification-pref toggles are saved first (they decide who is on the list).
  await app.writeBehind.flushFor('prefs:');
  // Taken before the read: a subscription written while it runs triggers another read.
  const version = app.audience.version;
  const users = await app.prisma.user.findMany({
    where: {
      entryId: { not: null },
      pushSubscriptions: { some: {} },
      OR: [
        { notificationPrefs: { is: null } },
        { notificationPrefs: { is: { captain: true } } },
        { notificationPrefs: { is: { league: true } } },
      ],
    },
    select: { id: true, entryId: true, notificationPrefs: true },
  });
  const people = users.flatMap((u) => {
    const entryId = FplEntryIdSchema.safeParse(u.entryId);
    return entryId.success
      ? [{ id: u.id, entryId: entryId.data, prefs: prefValues(u.notificationPrefs) }]
      : [];
  });
  const sent =
    people.length === 0 ? new Map<string, number>() : await liveAlertCounts(app.prisma, gw, deadline);
  return { gw, deadline, loadedAt: nowMs, version, people, sent };
}

interface Observation {
  state: LiveState;
  alerts: PlannedAlert[];
  captains: number;
  members: number;
  leagueFailed: boolean;
}

interface ObserveInput {
  gw: Gameweek;
  previous: LiveState;
  live: boolean;
  people: readonly Person[];
  sent: ReadonlyMap<string, number>;
  leagueId: FplLeagueId | null;
  nowMs: number;
  playerName: (id: number) => string;
}

/** Compares FPL's live data with the previous observation: no database. */
async function observe(app: AppContext, log: FastifyBaseLogger, input: ObserveInput): Promise<Observation> {
  const { gw, previous, live, people, nowMs, playerName } = input;

  // Captains: the live engine's effective captain (vice when the captain didn't play; TC alike).
  const captains = new Map<string, CaptainNow | null>();
  const yieldNow = createYielder();
  await mapWithConcurrency(
    people.filter((p) => p.prefs.captain),
    LIVE_ENTRY_CONCURRENCY,
    async (person) => {
      await yieldNow();
      try {
        const entry = await app.fpl.getEntryLive(person.entryId, gw);
        const pick = entry.picks.find((p) => p.effectiveMultiplier >= 2);
        captains.set(
          person.id,
          pick === undefined
            ? null
            : { playerId: pick.playerId, goals: pick.goals, assists: pick.assists, points: pick.points },
        );
      } catch (err) {
        // Unknown this run: the user's previous state is kept, nothing is alerted for them.
        log.info({ err, userId: person.id }, 'live alerts: entry live unavailable');
      }
    },
  );

  // League: the whole live table (every page), ranked league-wide.
  const table = new Map<FplEntryId, LiveLeagueRow>();
  let leagueFailed = false;
  const leagueId = input.leagueId;
  if (leagueId !== null && people.some((p) => p.prefs.league)) {
    try {
      const pages = await fetchAllPages((page) => app.fpl.getLiveLeague(leagueId, gw, page));
      for (const row of rankLiveLeague(pages)) table.set(row.entryId, row);
    } catch (err) {
      leagueFailed = true;
      log.warn({ err }, 'live alerts: live league unavailable');
    }
  }

  const alreadySent = input.sent;
  const alerts: PlannedAlert[] = [];
  const nextUsers: Record<string, UserState> = {};
  const nextPlayers: LiveState['players'] = {};

  for (const person of people) {
    const before = previous.users[person.id];
    const state: UserState = { ...(before ?? NEW_USER) };
    let budget = LIVE_ALERTS_MAX_PER_GW - (alreadySent.get(person.id) ?? 0);
    const plan = (alert: Omit<PlannedAlert, 'userId'>): boolean => {
      if (budget <= 0) return false;
      budget -= 1;
      alerts.push({ ...alert, userId: person.id });
      return true;
    };

    // --- captain scored / assisted (one alert per new goal / assist) ---
    const captain = person.prefs.captain ? captains.get(person.id) : null;
    if (captain !== undefined) {
      if (captain !== null) {
        const seen = previous.players[String(captain.playerId)];
        if (before !== undefined && before.cap === captain.playerId && seen !== undefined) {
          const name = playerName(captain.playerId);
          const returns = [
            ...range(seen.g + 1, captain.goals).map((n) => ({ what: 'goal' as const, tag: `g${n}` })),
            ...range(seen.a + 1, captain.assists).map((n) => ({ what: 'assist' as const, tag: `a${n}` })),
          ];
          for (const r of returns) {
            plan({
              key: `live:${gw}:cap:${captain.playerId}:${r.tag}`,
              pref: 'captain',
              url: '/my-team/',
              text: (locale) => captainReturnCopy(locale, r.what, name, gw, captain.points),
            });
          }
        }
        nextPlayers[String(captain.playerId)] = { g: captain.goals, a: captain.assists };
      }
      state.cap = captain?.playerId ?? null;
    } else if (state.cap !== null && previous.players[String(state.cap)] !== undefined) {
      // Not read this run: keep the counts it will be compared against next time.
      nextPlayers[String(state.cap)] ??= previous.players[String(state.cap)] ?? { g: 0, a: 0 };
    }

    // --- live league: into first place / a big jump ---
    const row = person.prefs.league && !leagueFailed ? table.get(person.entryId) : undefined;
    if (row !== undefined) {
      const rank = row.liveRank;
      const prevRank = before?.rank ?? null;
      const ref = state.ref ?? row.officialRank;
      state.ref = ref;
      if (prevRank !== null) {
        const firstOk = state.firstAt === null || nowMs - state.firstAt >= LIVE_FIRST_MIN_GAP_MS;
        const jumpOk =
          state.jumps < LIVE_JUMP_MAX_PER_GW &&
          (state.jumpAt === null || nowMs - state.jumpAt >= LIVE_JUMP_MIN_GAP_MS);
        if (prevRank > 1 && rank === 1 && firstOk) {
          const n = state.firsts + 1;
          const points = row.livePoints;
          if (
            plan({
              key: `live:${gw}:first:${n}`,
              pref: 'league',
              url: '/live/',
              text: (locale) => liveFirstPlaceCopy(locale, gw, points),
            })
          ) {
            state.firsts = n;
            state.firstAt = nowMs;
            state.ref = rank;
          }
        } else if (rank < prevRank && ref - rank >= LIVE_JUMP_PLACES && jumpOk) {
          // Only a climb observed since the previous run triggers it, measured from the reference rank.
          const n = state.jumps + 1;
          const places = ref - rank;
          const points = row.livePoints;
          if (
            plan({
              key: `live:${gw}:jump:${n}`,
              pref: 'league',
              url: '/live/',
              text: (locale) => liveJumpCopy(locale, places, rank, gw, points),
            })
          ) {
            state.jumps = n;
            state.jumpAt = nowMs;
            state.ref = rank;
          }
        }
      }
      state.rank = rank;
    } else if (!leagueFailed) {
      // Not in the league table (or league alerts off): a later appearance starts from a fresh baseline.
      state.rank = null;
    }

    nextUsers[person.id] = state;
  }

  return {
    state: { gw, wasLive: live, at: nowMs, players: nextPlayers, users: nextUsers },
    alerts,
    captains: [...captains.values()].filter((c) => c !== null).length,
    members: people.filter((p) => table.has(p.entryId)).length,
    leagueFailed,
  };
}

/** [from..to] inclusive (empty when to < from). */
function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let n = from; n <= to; n += 1) out.push(n);
  return out;
}

/** Live alerts each user already got this GW (from the dedupe log, so it survives restarts). */
async function liveAlertCounts(
  prisma: PrismaClient,
  gw: Gameweek,
  deadline: Date | null,
): Promise<Map<string, number>> {
  // A GW's live alerts only exist after its deadline: the range on createdAt (indexed) keeps this to the current
  // GW's rows instead of the season-long log. A day of margin for clock skew between the API and the database.
  const since = deadline === null ? null : new Date(deadline.getTime() - 24 * HOUR);
  const rows = await prisma.notificationLog.groupBy({
    by: ['userId'],
    where: { key: { startsWith: `live:${gw}:` }, ...(since === null ? {} : { createdAt: { gte: since } }) },
    _count: { _all: true },
  });
  return new Map(rows.map((r) => [r.userId, r._count._all]));
}

/** One notify batch per dedupe key (e.g. everyone whose captain's 2nd goal just went in). */
async function send(ctx: JobRunContext, gw: Gameweek, alerts: readonly PlannedAlert[]): Promise<number> {
  const byKey = new Map<string, PlannedAlert[]>();
  for (const alert of alerts) byKey.set(alert.key, [...(byKey.get(alert.key) ?? []), alert]);
  let sent = 0;
  for (const [key, group] of byKey) {
    const first = group[0];
    if (first === undefined) continue;
    const perUser = new Map(group.map((a) => [a.userId, a]));
    try {
      const result = await notify(ctx.app, {
        kind: 'live',
        to: [...perUser.keys()],
        pref: first.pref,
        dedupeKeys: [key],
        options: { ttlSec: LIVE_TTL_SEC, urgency: 'high' },
        build: ({ userId, locale }): PushPayload | null => {
          const alert = perUser.get(userId);
          if (alert === undefined) return null;
          return {
            ...alert.text(locale),
            url: alert.url,
            tag: key.replaceAll(':', '-'),
            icon: PUSH_ICON,
            image: null,
          };
        },
      });
      sent += result.recipients;
    } catch (err) {
      ctx.log.warn({ err, gw, key }, 'live alerts: send failed');
    }
  }
  return sent;
}
