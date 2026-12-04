import type { Bootstrap, Fixture } from '@fant/shared';
import { MIN_POLL_DELAY_MS, dueIn } from './jitter';

/**
 * When live data is polled. The database (free tier, billed by awake time) sleeps after a few minutes without
 * queries, and every poll from any open phone that reaches a DB-backed endpoint keeps it awake. So:
 *
 * - **Live window** (a fixture of the current GW is being played: FPL `started && !finished_provisional`): live
 *   table, captain battle, live points and fixtures poll every ~30 s.
 * - **Last match ends**: one final refetch of the live data a couple of minutes later, then nothing.
 * - **Outside live windows** (GW over → next deadline, and before the first kickoff): no interval polling of live
 *   data at all — it refreshes on screen mount, app resume/focus, pull-to-refresh and the refresh button.
 * - **"Is anything live now?"** is answered by the cheap FPL-backed (never DB-backed) fixtures and bootstrap: one
 *   timer that wakes as a kickoff window opens, then a check every couple of minutes until FPL says it started; and
 *   one bootstrap check just after the next deadline (when FPL moves the current GW on).
 *
 * All functions are pure (time passed in) so the decisions are unit-tested (livePoll.test.ts).
 */

export const LIVE_POLL_MS = 30_000;
/** The fixtures check around a kickoff (cheap: FPL-backed, cached by the API). */
export const KICKOFF_POLL_MS = 2 * 60_000;
/** The kickoff checks start this long before the first kickoff still to come. */
export const KICKOFF_LEAD_MS = 5 * 60_000;
/** …and go on this long after it while FPL still says "not started" (it flags `started` with some delay). */
export const KICKOFF_GRACE_MS = 60 * 60_000;
/** The live data is fetched once more this long after the last live match ends (final whistle, bonus). */
export const FINAL_REFETCH_DELAY_MS = 2 * 60_000;
/** After the next deadline, bootstrap is re-read this much later (FPL moves its current GW on at the deadline). */
export const DEADLINE_SETTLE_MS = 2 * 60_000;
/** …and re-checked every KICKOFF_POLL_MS for this long while it still shows the old GW (FPL "updating"). */
export const DEADLINE_GRACE_MS = 2 * 60 * 60_000;
/** A wake-up further off than this is not armed: the app will have been reopened (→ refetch) by then. */
export const MAX_WAKE_MS = 24 * 60 * 60_000;
/** A fixtures copy older than this can't say a match is live *now* (a persisted copy from an earlier session). */
export const LIVE_DATA_MAX_AGE_MS = 10 * 60_000;

/** True while any fixture in the list is being played (FPL `started && !finished_provisional`). */
export function anyLive(fixtures: readonly Fixture[] | undefined): boolean {
  return !!fixtures?.some((f) => f.status === 'live');
}

/** A one-shot wake-up `ms` from now, or none when it is too far off. */
function wakeIn(ms: number): number | false {
  return ms > MAX_WAKE_MS ? false : Math.max(Math.round(ms), MIN_POLL_DELAY_MS);
}

/**
 * The current GW's fixtures (FPL-backed): ~30 s while a match is live; around a kickoff every couple of minutes
 * (from KICKOFF_LEAD_MS before it until FPL flags it started); otherwise one timer that wakes as the next kickoff
 * window opens, or nothing when no kickoff is left (GW over → next deadline).
 */
export function fixturesPollMs(
  fixtures: readonly Fixture[] | undefined,
  lastAt: number,
  now: number,
): number | false {
  if (!fixtures || fixtures.length === 0) return false;
  if (anyLive(fixtures)) return dueIn(LIVE_POLL_MS, lastAt, now);
  let next = Infinity;
  for (const f of fixtures) {
    if (f.status !== 'not_started' || f.kickoffTime === null) continue;
    const k = Date.parse(f.kickoffTime);
    if (Number.isFinite(k) && k + KICKOFF_GRACE_MS >= now) next = Math.min(next, k);
  }
  if (next === Infinity) return false;
  const wake = next - KICKOFF_LEAD_MS - now;
  return wake <= 0 ? dueIn(KICKOFF_POLL_MS, lastAt, now) : wakeIn(wake);
}

/**
 * Bootstrap (FPL-backed, served through the CDN on the web): no polling, except one re-read just after the next
 * GW's deadline — so an app left open across it learns the new current GW (and from it, its kickoffs) — and a
 * check every few minutes while FPL still shows the old one.
 */
export function bootstrapPollMs(
  bootstrap: Bootstrap | undefined,
  lastAt: number,
  now: number,
): number | false {
  const next = bootstrap?.events.find((e) => e.isNext);
  if (!next) return false;
  const deadline = Date.parse(next.deadlineTime);
  if (!Number.isFinite(deadline)) return false;
  const at = deadline + DEADLINE_SETTLE_MS - now;
  if (at > 0) return wakeIn(at);
  return -at < DEADLINE_GRACE_MS ? dueIn(KICKOFF_POLL_MS, lastAt, now) : false;
}

/** The live-window state of one GW, as seen by this app session. */
export interface LiveWindow {
  /** A fixture of the GW is being played right now. */
  live: boolean;
  /** When this session saw the last live match end (live → nothing live); null = it didn't. */
  endedAt: number | null;
}
/** How a live query polls: by the live window, or `false` = never (e.g. a past GW). */
export type LivePoll = LiveWindow | false;

export const NOT_LIVE: LiveWindow = Object.freeze({ live: false, endedAt: null });

const windows = new Map<number, LiveWindow>();

/**
 * Notes what the GW's fixtures say now and returns its live window (the same object while nothing changes, so it
 * is safe to call while rendering, from any number of screens). `dataAt` = when those fixtures were fetched: an old
 * copy (restored from the device) can't start a live window.
 */
export function trackLive(
  event: number | null,
  fixtures: readonly Fixture[] | undefined,
  dataAt: number,
  now: number,
): LiveWindow {
  if (event === null) return NOT_LIVE;
  const live = anyLive(fixtures) && now - dataAt < LIVE_DATA_MAX_AGE_MS;
  const prev = windows.get(event);
  const endedAt = live ? null : prev?.live ? now : (prev?.endedAt ?? null);
  if (prev && prev.live === live && prev.endedAt === endedAt) return prev;
  const next: LiveWindow = { live, endedAt };
  windows.set(event, next);
  return next;
}

/** Test hook: forget every GW's live window. */
export function resetLiveWindows(): void {
  windows.clear();
}

/**
 * Live data (DB-backed live table and captain battle, live points): ~30 s while the window is live; once more
 * FINAL_REFETCH_DELAY_MS after the last match ends (unless it was fetched since); otherwise never.
 */
export function liveDataPollMs(poll: LivePoll, lastAt: number, now: number): number | false {
  if (poll === false) return false;
  if (poll.live) return dueIn(LIVE_POLL_MS, lastAt, now);
  if (poll.endedAt !== null) {
    const due = poll.endedAt + FINAL_REFETCH_DELAY_MS;
    if (lastAt < due) return Math.max(due - now, MIN_POLL_DELAY_MS);
  }
  return false;
}
