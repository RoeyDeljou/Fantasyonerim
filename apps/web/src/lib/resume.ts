'use client';

import { focusManager } from '@tanstack/react-query';
import { resumeDelay } from './jitter';

/**
 * "The app was reopened." A standalone PWA on iOS can sit frozen in memory for days and does not fire
 * `visibilitychange` reliably when it comes back, so every signal counts: `visibilitychange` → visible, `pageshow`
 * from the back/forward cache, window `focus`, and a heartbeat that notices the JS clock jumped (the page was
 * frozen). Bursts (they usually arrive together) are coalesced into one event.
 */
type Listener = () => void;

const resumeListeners = new Set<Listener>();
const hiddenListeners = new Set<Listener>();
const COALESCE_MS = 1_000;
const HEARTBEAT_MS = 5_000;
/** The heartbeat came back this late → the page was frozen, not just busy. */
const FROZEN_GAP_MS = 30_000;

let wired = false;
let lastResume = 0;

/**
 * No touch, key, scroll or wheel for this long → the user is away (a desktop tab left open on a screen, a phone on
 * the table with auto-lock off). Background polls that reach the database stop then (`userAway`), so a forgotten
 * tab can't keep it awake around the clock; the first interaction back counts as a resume (one refetch).
 */
export const AWAY_MS = 15 * 60_000;
let lastInput = Date.now();

function visible(): boolean {
  return document.visibilityState !== 'hidden';
}

function emitResume(): void {
  const now = Date.now();
  if (now - lastResume < COALESCE_MS) return;
  lastResume = now;
  resumeListeners.forEach((l) => l());
}

/** True when nobody has touched (or reopened) the app for AWAY_MS (see above). */
export function userAway(now = Date.now()): boolean {
  wire();
  return now - Math.max(lastInput, lastResume) > AWAY_MS;
}

function input(): void {
  const away = userAway();
  lastInput = Date.now();
  if (away && visible()) emitResume();
}

/** When the user last touched, typed or scrolled (lib/updates.ts: never reload under their fingers). */
export function lastInputAt(): number {
  wire();
  return lastInput;
}

function wire(): void {
  if (wired || typeof window === 'undefined') return;
  wired = true;
  document.addEventListener('visibilitychange', () => {
    if (visible()) emitResume();
    else hiddenListeners.forEach((l) => l());
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) emitResume();
  });
  window.addEventListener('focus', () => {
    if (visible()) emitResume();
  });
  // Capture: scroll doesn't bubble, but this still sees the tab shell's inner scroller (lib/scroller.ts).
  for (const type of ['pointerdown', 'keydown', 'input', 'wheel', 'touchmove', 'scroll'] as const) {
    window.addEventListener(type, input, { capture: true, passive: true });
  }
  let beat = Date.now();
  window.setInterval(() => {
    const now = Date.now();
    const gap = now - beat;
    beat = now;
    if (gap > FROZEN_GAP_MS && visible()) emitResume();
  }, HEARTBEAT_MS);
}

export function onResume(cb: Listener): () => void {
  wire();
  resumeListeners.add(cb);
  return () => resumeListeners.delete(cb);
}

export function onHidden(cb: Listener): () => void {
  wire();
  hiddenListeners.add(cb);
  return () => hiddenListeners.delete(cb);
}

/**
 * TanStack Query's own focus listener only watches `visibilitychange`. Feed it every resume signal instead, so
 * News, live scores, the Table, My Team, Community and stories refetch (when stale) within a second of reopening,
 * and pause their polling while hidden (`refetchIntervalInBackground: false` reads `focusManager.isFocused()`,
 * which falls back to `document.visibilityState`). Calling `handleFocus()` with no argument re-evaluates and
 * notifies even when the state did not change — exactly what a frozen-then-resumed iOS page needs.
 */
export function wireQueryFocus(): void {
  if (typeof window === 'undefined') return;
  focusManager.setEventListener((handleFocus) => {
    // Spread over 0–3 s (lib/jitter.ts) so a crowd unlocking phones together doesn't refetch in the same instant.
    const offResume = onResume(() => window.setTimeout(() => handleFocus(), resumeDelay()));
    const offHidden = onHidden(() => handleFocus());
    return () => {
      offResume();
      offHidden();
    };
  });
}
