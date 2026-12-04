/**
 * Spreading a crowd's requests. Everyone opens the app at kickoff and every client polls on the same clock, so
 * without this the API sees waves: all the 30-s live polls landing in the same second, all the resume refetches
 * firing the instant phones unlock after a goal.
 */

/** ±15 % around `ms`, drawn per poll (so clients drift apart instead of staying in lockstep). */
export const POLL_JITTER = 0.15;
export function jittered(ms: number): number {
  return Math.round(ms * (1 - POLL_JITTER + Math.random() * 2 * POLL_JITTER));
}

/** A resume's refetches start somewhere in 0–3 s instead of all at once (the refresh button stays immediate). */
export const RESUME_SPREAD_MS = 3_000;
export function resumeDelay(): number {
  return Math.round(Math.random() * RESUME_SPREAD_MS);
}

// ---------- stable, age-based poll timers ----------

/** A per-device salt, so two phones that fetched in the same millisecond still drift apart. */
const SALT = Math.random() * 1e6;

/** A cheap hash of `seed` (plus the device salt) into [0, 1). */
function unit(seed: number): number {
  const x = Math.sin((seed % 1e6) + SALT) * 1e4;
  return x - Math.floor(x);
}

/**
 * ±15 % around `ms`, the same for the same `seed`. TanStack Query re-reads `refetchInterval` on every render and
 * restarts its timer whenever the number changes, so a fresh random draw per render could keep pushing a poll back
 * forever; seeded with the last fetch time it only changes when a fetch lands.
 */
export function jitteredFor(ms: number, seed: number): number {
  return Math.round(ms * (1 - POLL_JITTER + unit(seed) * 2 * POLL_JITTER));
}

/** Never re-arm a poll timer shorter than this (a stale copy just fetches a moment later). */
export const MIN_POLL_DELAY_MS = 5_000;

/**
 * Milliseconds until a copy fetched at `lastAt` is `ms` (jittered) old: the timer every observer of one query
 * agrees on, so N screens watching the same data still make one request per cycle, not N.
 */
export function dueIn(ms: number, lastAt: number, now: number): number {
  const wait = lastAt > 0 ? lastAt + jitteredFor(ms, lastAt) - now : jitteredFor(ms, now);
  return Math.max(Math.round(wait), MIN_POLL_DELAY_MS);
}

/** When a query last answered (data or error); 0 = never. */
export function lastFetchAt(q: { state: { dataUpdatedAt: number; errorUpdatedAt: number } }): number {
  return Math.max(q.state.dataUpdatedAt, q.state.errorUpdatedAt);
}
