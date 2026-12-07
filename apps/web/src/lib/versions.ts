'use client';

import { hashKey } from '@tanstack/react-query';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { Versions } from '@fant/shared';
import { NOT_MODIFIED } from './api';
import type { Changed, Conditional } from './api';
import { onResume } from './resume';

/**
 * "Download only when it changed" (docs/PERFORMANCE.md, "Versions and ETags"). New episodes, shorts and posts are
 * events: the API bumps an in-memory version token per feed when its content changes, and GET /v1/versions returns
 * all of them from memory in one tiny response. The app keeps, next to each cached feed, the token it was fetched
 * under (and its ETag), and on app open / resume / the screens' poll cadence it asks for the versions first:
 *
 * - token unchanged → nothing is downloaded (the cached copy is current);
 * - token changed → that feed is refetched, as a conditional GET (If-None-Match: the stored ETag; a 304 keeps
 *   the cached data). On open / resume the feeds on screen refetch at once; during a poll the News / Community
 *   lists show their "new posts" pill instead (their small head query fetches once per new token).
 *
 * The record lives in the query cache under SEEN_KEY, so it is persisted together with the feeds it describes
 * (lib/persist.ts: one write, one buster) and can never claim a version the stored data doesn't have.
 *
 * When /v1/versions can't answer (an older API, an outage) everything behaves as before: the feeds refetch.
 */

export type Feed = 'news' | 'community' | 'config';

export const VERSIONS_KEY = ['versions'] as const;
export const SEEN_KEY = ['feed-seen'] as const;
/** Repeated checks in a burst (open + focus + a screen mounting) share one request. */
export const VERSIONS_STALE_MS = 5_000;

/** The version token a cached copy was fetched under (null = not known then) and its ETag. */
export interface Seen {
  v: string | null;
  e: string | null;
}
export type SeenMap = Readonly<Record<string, Seen>>;

/** Restored SEEN_KEY data (lib/persist.ts re-validates everything it restores). */
export const SeenMapSchema = {
  safeParse(v: unknown): { success: true; data: SeenMap } | { success: false } {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return { success: false };
    for (const r of Object.values(v as Record<string, unknown>)) {
      const s = r as Partial<Seen> | null;
      if (
        typeof s !== 'object' ||
        s === null ||
        !(typeof s.v === 'string' || s.v === null) ||
        !(typeof s.e === 'string' || s.e === null)
      )
        return { success: false };
    }
    return { success: true, data: v as SeenMap };
  },
};

/**
 * Which feed a cached query belongs to (null = not version-gated): the News feeds (All + each filter chip), the
 * filter chips, the stories, the Community feed head (not one author's posts) and the public config.
 */
export function feedOf(key: QueryKey): Feed | null {
  const [a, b, c] = key as readonly unknown[];
  if (a === 'config' && key.length === 1) return 'config';
  if (a === 'news' && (b === 'feed' || ((b === 'filters' || b === 'stories') && key.length === 2)))
    return 'news';
  if (a === 'community' && b === 'feed' && c === 'all') return 'community';
  return null;
}

/** The lists that offer a "new posts" pill while they are being read (instead of jumping under the thumb). */
export function hasPill(key: QueryKey): boolean {
  return key[1] === 'feed';
}

/**
 * The token a feed's copy must carry to be current. The Community feed also shows the viewer's own overlay
 * (likes, blocks, "mine"): it changed if either part did.
 */
export function tokenOf(feed: Feed, v: Versions): string {
  return feed === 'community' ? `${v.community}|${v.communityViewer ?? '-'}` : v[feed];
}

export function readSeen(qc: QueryClient): SeenMap {
  return qc.getQueryData<SeenMap>(SEEN_KEY) ?? {};
}

/** The current token of `feed` when this copy (`key`) is out of date, else null (current, or not known yet). */
export function changedToken(qc: QueryClient, key: QueryKey, feed: Feed): string | null {
  const v = qc.getQueryData<Versions>(VERSIONS_KEY);
  if (!v) return null;
  const token = tokenOf(feed, v);
  return readSeen(qc)[hashKey(key)]?.v === token ? null : token;
}

/** How long a first load waits for the versions request already in flight (both are usually answered at once). */
export const VERSIONS_WAIT_MS = 1_500;

/**
 * The versions this fetch is made under. On a first load they are usually still on their way (both requests start
 * as the app opens): waiting a moment for them lets the copy be recorded with its token, instead of being checked
 * again with a conditional GET as soon as they land.
 */
async function knownVersions(qc: QueryClient): Promise<Versions | undefined> {
  const q = qc.getQueryCache().find<Versions>({ queryKey: VERSIONS_KEY, exact: true });
  if (q && q.state.data === undefined && q.state.fetchStatus === 'fetching') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      q.fetch().catch(() => undefined),
      new Promise((resolve) => (timer = setTimeout(resolve, VERSIONS_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }
  return q?.state.data;
}

/** Fetched records waiting for their data to land in the cache (committed by `wireVersions`). */
const pending = new Map<string, Seen>();

/**
 * A version-gated query function. Notes the feed's token *before* fetching (a change meanwhile just means one more
 * check later, never a missed one), sends the stored ETag when there is a copy to keep, and turns a 304 into that
 * copy. `current` = the data the ETag describes (an infinite feed's first page).
 */
export async function versionedFetch<T>(
  ctx: { client: QueryClient; queryKey: QueryKey },
  feed: Feed,
  current: T | undefined,
  load: (c: Conditional) => Promise<Changed<T>>,
): Promise<T> {
  const qc = ctx.client;
  const hash = hashKey(ctx.queryKey);
  const v = await knownVersions(qc);
  const token = v ? tokenOf(feed, v) : null;
  const etag = current === undefined ? null : (readSeen(qc)[hash]?.e ?? null);
  let r = await load({ etag, fresh: current !== undefined });
  if (r === NOT_MODIFIED) {
    if (current !== undefined) {
      pending.set(hash, { v: token, e: etag });
      return current;
    }
    r = await load({ fresh: true }); // nothing to keep (can't happen without an ETag): ask for the body
    if (r === NOT_MODIFIED) throw new Error('304 without a cached copy');
  }
  pending.set(hash, { v: token, e: r.etag });
  return r.data;
}

/** The first page of an infinite feed (what its conditional GET describes). */
export function firstPage<P>(data: { pages: readonly P[] } | undefined): P | undefined {
  return data?.pages[0];
}

/**
 * What a versions answer means for each cached gated copy. Pure (unit-tested): `opening` = the first answer after
 * the app was opened or resumed. `applied` = tokens a poll already acted on (so a pill isn't re-fetched every poll).
 */
export type Plan = 'keep' | 'refetch' | 'mark';
export function planFor(
  key: QueryKey,
  seen: Seen | undefined,
  token: string,
  opening: boolean,
  appliedToken: string | undefined,
): Plan {
  if (seen?.v === token) return 'keep';
  // Someone else is looking now (sign-in / sign-out / admin switch in the app): their likes, blocks and "mine" must
  // replace the previous viewer's at once, never wait behind a pill.
  if (viewerChanged(key, seen, token)) return 'refetch';
  if (!opening && appliedToken === token) return 'keep';
  // During a poll a list being read gets its pill (the head query fetches); it refetches on the next open / mount.
  return opening || !hasPill(key) ? 'refetch' : 'mark';
}

/** A Community copy fetched for another viewer (the `communityViewer` half of its token moved). */
function viewerChanged(key: QueryKey, seen: Seen | undefined, token: string): boolean {
  return feedOf(key) === 'community' && !!seen?.v && seen.v.split('|')[1] !== token.split('|')[1];
}

const applied = new Map<string, string>();

/** Acts on a versions answer: refetch (when on screen) or mark stale every gated copy whose token moved. */
export function applyVersions(qc: QueryClient, v: Versions, opening: boolean): void {
  const seen = readSeen(qc);
  for (const q of qc.getQueryCache().getAll()) {
    const feed = feedOf(q.queryKey);
    if (!feed || q.state.data === undefined) continue;
    const token = tokenOf(feed, v);
    const plan = planFor(q.queryKey, seen[q.queryHash], token, opening, applied.get(q.queryHash));
    if (plan === 'keep') continue;
    applied.set(q.queryHash, token);
    void qc.invalidateQueries({
      queryKey: q.queryKey,
      exact: true,
      refetchType: plan === 'refetch' ? 'active' : 'none',
    });
  }
}

/** Versions unavailable (an older API, 404) or failing: the gated feeds fall back to refetching as before. */
export function fallBack(qc: QueryClient, opening: boolean): void {
  void qc.invalidateQueries({
    predicate: (q) => feedOf(q.queryKey) !== null && q.state.data !== undefined,
    refetchType: opening ? 'active' : 'none',
  });
}

let opening = true;
/** The current versions request already fell back (its first failure): its retries don't do it again. */
let fellBack = false;
/** App opened or resumed: the next versions answer refetches what is on screen (lib/resume.ts calls this). */
export function noteOpen(): void {
  opening = true;
}

/** Test hook. */
export function resetVersionsState(): void {
  pending.clear();
  applied.clear();
  opening = true;
  fellBack = false;
}

/**
 * Wires the gate into the query cache: commits a fetched record once its data is in the cache (the same
 * notification, so both are persisted together), and acts on every versions answer or failure.
 */
export function wireVersions(qc: QueryClient): () => void {
  const versionsHash = hashKey(VERSIONS_KEY);
  const offResume = onResume(noteOpen);
  const offCache = qc.getQueryCache().subscribe((e) => {
    if (e.type !== 'updated') return;
    const { query, action } = e;
    if (query.queryHash === versionsHash) {
      const t = action.type;
      if (t === 'fetch') fellBack = false;
      // A failure falls back at once (a network / proxy error, a cold API: the feeds are fetched right away), while
      // the versions request keeps retrying (the wake policy) in the background; its retries don't do it again.
      else if (t === 'success' || ((t === 'failed' || t === 'error') && !fellBack)) {
        const was = opening;
        opening = false;
        fellBack = t !== 'success';
        if (t === 'success') applyVersions(qc, action.data as Versions, was);
        else fallBack(qc, was);
      }
      return;
    }
    if (action.type !== 'success' || action.manual) return;
    const rec = pending.get(query.queryHash);
    if (!rec) return;
    pending.delete(query.queryHash);
    const prev = readSeen(qc);
    const next: Record<string, Seen> = { [query.queryHash]: rec };
    // Drop records of copies that are gone from the cache.
    for (const [h, s] of Object.entries(prev))
      if (h !== query.queryHash && qc.getQueryCache().get(h)) next[h] = s;
    qc.setQueryData(SEEN_KEY, next);
  });
  return () => {
    offResume();
    offCache();
  };
}
