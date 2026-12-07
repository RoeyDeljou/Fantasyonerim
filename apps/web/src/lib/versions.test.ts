import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver, hashKey } from '@tanstack/react-query';
import type { Versions } from '@fant/shared';
import {
  SEEN_KEY,
  SeenMapSchema,
  VERSIONS_KEY,
  applyVersions,
  changedToken,
  feedOf,
  planFor,
  readSeen,
  resetVersionsState,
  tokenOf,
  versionedFetch,
  wireVersions,
} from './versions';
import { NOT_MODIFIED } from './api';
import type { Changed, Conditional } from './api';

const V1: Versions = { news: 'e.1', community: 'e.1', communityViewer: null, config: 'e.1' };
const V2: Versions = { ...V1, news: 'e.2' };

const CONFIG = ['config'] as const;
const NEWS = ['news', 'feed'] as const;

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
}

/** A fake conditional endpoint: answers 304 when the sent ETag is the current one. */
function endpoint<T>(initial: T, etag = '"a"') {
  const state = { body: initial, etag, calls: [] as Conditional[] };
  const load = vi.fn(async (c: Conditional): Promise<Changed<T>> => {
    state.calls.push(c);
    return c.etag === state.etag ? NOT_MODIFIED : { data: state.body, etag: state.etag };
  });
  return { state, load };
}

/** Mounts an observer (an "active" query, like a screen showing it) and waits for its first data. */
async function observe<T>(
  qc: QueryClient,
  queryKey: readonly unknown[],
  load: (c: Conditional) => Promise<Changed<T>>,
) {
  const obs = new QueryObserver(qc, {
    queryKey,
    queryFn: (ctx) => versionedFetch(ctx, 'config', ctx.client.getQueryData<T>(queryKey), load),
    staleTime: Infinity,
  });
  const off = obs.subscribe(() => undefined);
  await vi.waitFor(() => expect(obs.getCurrentResult().isSuccess).toBe(true));
  return { obs, off };
}

beforeEach(() => resetVersionsState());
afterEach(() => vi.restoreAllMocks());

describe('feedOf / tokenOf', () => {
  it('gates the feeds the API versions, and nothing else', () => {
    expect(feedOf(['config'])).toBe('config');
    expect(feedOf(['news', 'feed'])).toBe('news');
    expect(feedOf(['news', 'feed', 'shorts'])).toBe('news');
    expect(feedOf(['news', 'filters'])).toBe('news');
    expect(feedOf(['news', 'stories'])).toBe('news');
    expect(feedOf(['community', 'feed', 'all'])).toBe('community');
    // One author's posts, a news item, the heads, live data: not covered by a version.
    expect(feedOf(['community', 'feed', 'u_1'])).toBeNull();
    expect(feedOf(['news', 'item', 'n1'])).toBeNull();
    expect(feedOf(['news', 'head'])).toBeNull();
    expect(feedOf(['league', 'live'])).toBeNull();
    expect(feedOf(['me'])).toBeNull();
  });

  it('the community copy changes with the feed or with the viewer’s own overlay', () => {
    const a = tokenOf('community', { ...V1, communityViewer: 'e.v3' });
    expect(tokenOf('community', { ...V1, communityViewer: 'e.v4' })).not.toBe(a);
    expect(tokenOf('community', { ...V1, community: 'e.9', communityViewer: 'e.v3' })).not.toBe(a);
    expect(tokenOf('news', V2)).toBe('e.2');
  });
});

describe('planFor (what a versions answer does to one cached copy)', () => {
  it('unchanged token → keep (nothing is downloaded)', () => {
    expect(planFor(NEWS, { v: 'e.1', e: '"x"' }, 'e.1', true, undefined)).toBe('keep');
    expect(planFor(CONFIG, { v: 'e.1', e: null }, 'e.1', false, undefined)).toBe('keep');
  });

  it('changed on open / resume → refetch; during a poll a list gets its pill (mark), the rest refetch', () => {
    expect(planFor(NEWS, { v: 'e.1', e: null }, 'e.2', true, undefined)).toBe('refetch');
    expect(planFor(NEWS, { v: 'e.1', e: null }, 'e.2', false, undefined)).toBe('mark');
    expect(planFor(['news', 'filters'], { v: 'e.1', e: null }, 'e.2', false, undefined)).toBe('refetch');
    expect(planFor(CONFIG, undefined, 'e.2', false, undefined)).toBe('refetch');
  });

  it('the Community viewer changed (sign-in / sign-out / switch) → refetch at once, even during a poll', () => {
    const ALL = ['community', 'feed', 'all'] as const;
    expect(planFor(ALL, { v: 'e.1|e.fan', e: null }, 'e.1|e.admin', false, undefined)).toBe('refetch');
    expect(planFor(ALL, { v: 'e.1|e.fan', e: null }, 'e.1|-', false, 'e.1|-')).toBe('refetch');
    // Only the feed moved: still the pill.
    expect(planFor(ALL, { v: 'e.1|e.fan', e: null }, 'e.2|e.fan', false, undefined)).toBe('mark');
  });

  it('a poll acts once per new token', () => {
    expect(planFor(NEWS, { v: 'e.1', e: null }, 'e.2', false, 'e.2')).toBe('keep');
    expect(planFor(NEWS, { v: 'e.1', e: null }, 'e.2', true, 'e.2')).toBe('refetch'); // reopened: now refetch
  });
});

describe('versionedFetch + wireVersions', () => {
  it('records the token and ETag next to the data, in the same cache update', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    expect(ep.state.calls).toEqual([{ etag: null, fresh: false }]); // first load: a plain GET
    expect(readSeen(qc)[hashKey(CONFIG)]).toEqual({ v: 'e.1', e: '"a"' });
    expect(changedToken(qc, CONFIG, 'config')).toBeNull();
    unobserve();
    off();
  });

  it('app reopen with unchanged versions: no feed request at all', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    ep.load.mockClear();
    applyVersions(qc, V1, true);
    applyVersions(qc, V1, false);
    await new Promise((r) => setTimeout(r, 10));
    expect(ep.load).not.toHaveBeenCalled();
    unobserve();
    off();
  });

  it('a changed version refetches with If-None-Match; a 304 keeps the very same cached object', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { obs, off: unobserve } = await observe(qc, CONFIG, ep.load);
    const before = obs.getCurrentResult().data;

    const V3 = { ...V1, config: 'e.3' };
    qc.setQueryData(VERSIONS_KEY, V3); // wireVersions acts on it (a poll: config isn't a pill list → refetch)
    applyVersions(qc, V3, false); // the same answer again: acted on once
    await vi.waitFor(() => expect(ep.load).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(obs.getCurrentResult().isFetching).toBe(false));
    expect(ep.state.calls[1]).toEqual({ etag: '"a"', fresh: true });
    expect(obs.getCurrentResult().data).toBe(before); // 304 → kept, same reference
    expect(readSeen(qc)[hashKey(CONFIG)]).toEqual({ v: 'e.3', e: '"a"' });
    unobserve();
    off();
  });

  it('a changed version with new content: 200 replaces the data and the ETag', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { obs, off: unobserve } = await observe(qc, CONFIG, ep.load);
    ep.state.body = { league: 2 };
    ep.state.etag = '"b"';
    const V3 = { ...V1, config: 'e.3' };
    qc.setQueryData(VERSIONS_KEY, V3); // an answer of the versions query (wireVersions acts on it)
    await vi.waitFor(() => expect(obs.getCurrentResult().data).toEqual({ league: 2 }));
    expect(ep.load).toHaveBeenCalledTimes(2);
    expect(readSeen(qc)[hashKey(CONFIG)]).toEqual({ v: 'e.3', e: '"b"' });
    unobserve();
    off();
  });

  it('a copy fetched before the versions were known is checked once they are (a 304 when unchanged)', async () => {
    const qc = client();
    const off = wireVersions(qc);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    expect(readSeen(qc)[hashKey(CONFIG)]).toEqual({ v: null, e: '"a"' });
    qc.setQueryData(VERSIONS_KEY, V1); // an answer of the versions query (wireVersions acts on it)
    await vi.waitFor(() => expect(ep.load).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(readSeen(qc)[hashKey(CONFIG)]?.v).toBe('e.1'));
    expect(ep.state.calls[1]?.etag).toBe('"a"');
    unobserve();
    off();
  });

  it('an inactive copy is only marked stale (refetched when a screen mounts it)', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    unobserve(); // the screen went away
    ep.load.mockClear();
    const V3 = { ...V1, config: 'e.3' };
    applyVersions(qc, V3, true);
    await new Promise((r) => setTimeout(r, 10));
    expect(ep.load).not.toHaveBeenCalled();
    expect(qc.getQueryState(CONFIG)?.isInvalidated).toBe(true);
    off();
  });

  it('versions query answers drive the gate; a failure falls back to refetching', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    ep.load.mockClear();

    // Unchanged answer from the versions query itself: nothing.
    await qc.fetchQuery({ queryKey: VERSIONS_KEY, queryFn: async () => V1, staleTime: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(ep.load).not.toHaveBeenCalled();

    // The API can't answer /v1/versions (e.g. an older API): the feed is refetched as before.
    resetVersionsState(); // = app (re)opened
    await qc
      .fetchQuery({
        queryKey: VERSIONS_KEY,
        queryFn: async () => Promise.reject(new Error('404')),
        staleTime: 0,
      })
      .catch(() => undefined);
    await vi.waitFor(() => expect(ep.load).toHaveBeenCalledTimes(1));
    unobserve();
    off();
  });
});

describe('a failing /v1/versions', () => {
  it('falls back to fetching the feeds on its first failure, not after the retries', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    ep.load.mockClear();
    resetVersionsState(); // = app (re)opened
    let attempts = 0;
    const failing = qc
      .fetchQuery({
        queryKey: VERSIONS_KEY,
        queryFn: async () => {
          attempts++;
          throw new Error('network');
        },
        staleTime: 0,
        retry: 3,
        retryDelay: 60_000, // retrying in the background, long after the fallback
      })
      .catch(() => undefined);
    await vi.waitFor(() => expect(ep.load).toHaveBeenCalledTimes(1));
    expect(attempts).toBe(1);
    void qc.cancelQueries({ queryKey: VERSIONS_KEY });
    await failing;
    expect(ep.load).toHaveBeenCalledTimes(1); // the later error doesn't fall back a second time
    unobserve();
    off();
  });
});

describe('the record is persisted with the feeds', () => {
  it('SeenMapSchema accepts records and rejects anything else', () => {
    expect(SeenMapSchema.safeParse({ '["config"]': { v: 'e.1', e: '"a"' } }).success).toBe(true);
    expect(SeenMapSchema.safeParse({ '["config"]': { v: null, e: null } }).success).toBe(true);
    expect(SeenMapSchema.safeParse({ '["config"]': { v: 1, e: null } }).success).toBe(false);
    expect(SeenMapSchema.safeParse([]).success).toBe(false);
    expect(SeenMapSchema.safeParse(null).success).toBe(false);
  });

  it('records of copies that left the cache are dropped', async () => {
    const qc = client();
    const off = wireVersions(qc);
    qc.setQueryData(SEEN_KEY, { '["gone"]': { v: 'x', e: null } });
    qc.setQueryData(VERSIONS_KEY, V1);
    const ep = endpoint({ league: 1 });
    const { off: unobserve } = await observe(qc, CONFIG, ep.load);
    expect(Object.keys(readSeen(qc))).toEqual([hashKey(CONFIG)]);
    unobserve();
    off();
  });
});
