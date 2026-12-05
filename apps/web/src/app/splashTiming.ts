/**
 * When the launch splash (app/bootSplash.ts) goes. Its own tiny module: providers.tsx (every route's bundle) imports
 * only this, not the splash's CSS string and launch-image lists.
 */

/** Shown at least this long from navigation start (`performance.now()`), even when the app is ready sooner. */
export const SPLASH_MIN_MS = 1800;
/** Never held longer than this from navigation start, whatever the API is doing. */
export const SPLASH_MAX_MS = 4500;
/** The first screen's data is ready once no query has been fetching for this long. */
export const SPLASH_IDLE_MS = 150;

export interface SplashReleaseDeps {
  /** ms since navigation start (`performance.now()`). */
  now(): number;
  setTimer(fn: () => void, ms: number): void;
  /** Data still loading: the persisted cache is being restored or a query is fetching. */
  isBusy(): boolean;
  /** Calls `fn` on a back/forward-cache restore (`pageshow` with `persisted`). */
  onRestore(fn: () => void): void;
  /** Sets `data-booted` (the fade). Called once. */
  hide(): void;
}

/**
 * When the splash goes: once `now() >= SPLASH_MIN_MS` and nothing has been busy for SPLASH_IDLE_MS, or at
 * SPLASH_MAX_MS regardless, or at once on a back/forward-cache restore (no minimum). Pure timing logic (time,
 * timers and the data state are injected) — see providers.tsx. Returns `update`: re-check `isBusy()` (on every
 * query-cache event and when restoring ends). The app root never unmounts, so there is nothing to tear down; a
 * stale timer firing late only re-evaluates.
 */
export function releaseBootSplash(d: SplashReleaseDeps): () => void {
  let done = false;
  let idleSince: number | null = null;
  const finish = () => {
    if (!done) d.hide();
    done = true;
  };
  const update = () => {
    const now = d.now();
    if (done || now >= SPLASH_MAX_MS) return finish();
    if (d.isBusy()) {
      idleSince = null;
      return;
    }
    idleSince ??= now;
    const at = Math.max(SPLASH_MIN_MS, idleSince + SPLASH_IDLE_MS);
    if (now >= at) return finish();
    d.setTimer(update, at - now);
  };
  d.setTimer(finish, SPLASH_MAX_MS - d.now());
  d.onRestore(finish);
  update();
  return update;
}
