import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver, hashKey } from '@tanstack/react-query';

const API = 'http://localhost:4000';
const TOKEN = 'tok_0123456789abcdefghij';
const FILTERS = { filters: ['episodes'] };

/** A browser-ish global whose fetch is `respond` (recording what was sent). */
function fakeBrowser(respond: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit; headers: Headers }> = [];
  const store: Record<string, string> = { 'fant.token': TOKEN, 'fant.handoff.checked': '1' };
  const fetchFn = vi.fn(async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    return respond(String(url), init);
  });
  const win = {
    localStorage: {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => void (store[k] = v),
      removeItem: (k: string) => void delete store[k],
    },
    location: { pathname: '/news/', search: '', origin: 'http://localhost:3000' },
    document: { cookie: '', visibilityState: 'visible', addEventListener: () => undefined },
    addEventListener: () => undefined,
    setInterval: () => 0,
    fetch: fetchFn,
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', win.document);
  vi.stubGlobal('localStorage', win.localStorage);
  vi.stubGlobal('fetch', fetchFn);
  return { calls };
}

const json = (body: unknown, etag: string | null = '"e1"') =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(etag ? { etag } : {}) },
  });
const notModified = () => new Response(null, { status: 304, headers: { etag: '"e1"' } });

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe('requestIfChanged (conditional GET)', () => {
  it('first load: a plain GET (no If-None-Match), never cache: no-store; returns the body and its ETag', async () => {
    const { calls } = fakeBrowser(() => json(FILTERS));
    const { api } = await import('./api');
    const r = await api.ifChanged.newsFilters({ etag: null, fresh: false });
    expect(r).toEqual({ data: FILTERS, etag: '"e1"' });
    expect(calls[0]?.headers.get('if-none-match')).toBeNull();
    expect(calls[0]?.init.cache).not.toBe('no-store');
  });

  it('with a stored ETag: sends If-None-Match and turns a 304 into NOT_MODIFIED (no parse, no error)', async () => {
    const { calls } = fakeBrowser(() => notModified());
    const { api, NOT_MODIFIED } = await import('./api');
    const r = await api.ifChanged.news(15, null, { etag: '"e1"', fresh: true });
    expect(r).toBe(NOT_MODIFIED);
    expect(calls[0]?.url).toBe(`${API}/v1/news?limit=15`);
    expect(calls[0]?.headers.get('if-none-match')).toBe('"e1"');
    expect(calls[0]?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    // Our own If-None-Match already bypasses the HTTP cache (Fetch spec): no cache mode forced on top.
    expect(calls[0]?.init.cache).toBeUndefined();
  });

  it('a refetch without an ETag revalidates the browser cache (no-cache), never no-store', async () => {
    const { calls } = fakeBrowser(() => json({ filters: [] }));
    const { api } = await import('./api');
    await api.ifChanged.newsFilters({ etag: null, fresh: true });
    expect(calls[0]?.init.cache).toBe('no-cache');
  });

  it('plain request() never sends If-None-Match and treats errors as before', async () => {
    const { calls } = fakeBrowser(
      () =>
        new Response(JSON.stringify({ error: { code: 'not_found', message: 'nope' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const { api, isApiError } = await import('./api');
    const e = await api.versions().catch((x: unknown) => x);
    expect(isApiError(e, 'not_found')).toBe(true);
    expect(calls[0]?.url).toBe(`${API}/v1/versions`);
    expect(calls[0]?.headers.get('if-none-match')).toBeNull();
  });
});

describe('version-gated query + 304: keep the cached data', () => {
  it('a 304 refetch resolves to the very same cached object and records the token', async () => {
    let n = 0;
    const { calls } = fakeBrowser((url) => {
      if (url.endsWith('/v1/versions'))
        return json({ news: 'e.1', community: 'e.1', communityViewer: null, config: 'e.1' }, null);
      return n++ === 0 ? json(FILTERS) : notModified();
    });
    const { newsFiltersQuery, versionsQuery } = await import('./queries');
    const { readSeen, wireVersions } = await import('./versions');
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const off = wireVersions(qc);
    // The versions request is in flight when the feed fetch starts: the first load waits for it.
    void qc.fetchQuery(versionsQuery());
    const obs = new QueryObserver(qc, newsFiltersQuery());
    const unsub = obs.subscribe(() => undefined);
    await vi.waitFor(() => expect(obs.getCurrentResult().isSuccess).toBe(true));
    const first = obs.getCurrentResult().data;
    expect(readSeen(qc)[hashKey(['news', 'filters'])]).toEqual({ v: 'e.1', e: '"e1"' });

    await obs.refetch(); // e.g. pull-to-refresh: a conditional GET, answered 304
    expect(
      calls.filter((c) => c.url.includes('/v1/news/filters')).map((c) => c.headers.get('if-none-match')),
    ).toEqual([null, '"e1"']);
    expect(obs.getCurrentResult().data).toBe(first);
    unsub();
    off();
  });
});
