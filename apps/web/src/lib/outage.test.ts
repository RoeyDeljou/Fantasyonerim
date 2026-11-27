import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { ApiRequestError, isDbDown, request } from './api';
import { MAX_RETRY_AFTER_MS, QUERY_RETRIES, queryRetryDelay, shouldRetryQuery } from './queries';
import { dbDownAt, noteDb } from './outage';
import { OUTAGE_STALE_MS, checkDbHealth, healthDb } from './health';
import { deserialize } from './persist';
import type { PersistedClient } from '@tanstack/react-query-persist-client';

const dbDown = (retryAfterMs: number | null = null) =>
  new ApiRequestError('upstream_unavailable', 503, 'Database temporarily unavailable', true, retryAfterMs);

const passthrough = { parse: (d: unknown) => d };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  noteDb(false);
});

describe('error classification', () => {
  it('a 503 upstream_unavailable "Database …" answered by the API is a DB outage', () => {
    expect(isDbDown(dbDown())).toBe(true);
  });

  it('FPL being down, a proxy 503 page, a 500 or a network error are not', () => {
    const fpl = new ApiRequestError(
      'upstream_unavailable',
      503,
      'Fantasy Premier League is not responding',
      true,
    );
    const proxy = new ApiRequestError('upstream_unavailable', 503, 'Service Unavailable', false);
    const internal = new ApiRequestError('internal', 500, 'Something went wrong on our side', true);
    const network = new ApiRequestError('network', 0, 'network error');
    for (const e of [fpl, proxy, internal, network, new Error('Database')]) expect(isDbDown(e)).toBe(false);
  });

  it('request(): reads the error body and Retry-After, and reports the outage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          503,
          { error: { code: 'upstream_unavailable', message: 'Database temporarily unavailable' } },
          { 'retry-after': '20' },
        ),
      ),
    );
    const err = await request('GET', '/v1/news', passthrough).catch((e: unknown) => e);
    expect(isDbDown(err)).toBe(true);
    expect(err instanceof ApiRequestError && err.retryAfterMs).toBe(20_000);
    expect(dbDownAt()).toBeGreaterThan(0);
  });

  it('request(): a non-JSON 503 (sleeping host / proxy) is not "answered"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>busy</html>', { status: 503 })),
    );
    const err = await request('GET', '/v1/news', passthrough).catch((e: unknown) => e);
    expect(err instanceof ApiRequestError && err.answered).toBe(false);
    expect(isDbDown(err)).toBe(false);
    expect(dbDownAt()).toBe(0);
  });

  it('a DB-backed route answering again clears the outage; an FPL one does not', async () => {
    noteDb(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { ok: 1 })),
    );
    await request('GET', '/v1/fpl/bootstrap', passthrough);
    expect(dbDownAt()).toBeGreaterThan(0);
    await request('GET', '/v1/news', passthrough);
    expect(dbDownAt()).toBe(0);
  });
});

describe('retry policy', () => {
  it('4xx are never retried', () => {
    expect(shouldRetryQuery(0, new ApiRequestError('not_found', 404, 'x', true))).toBe(false);
    expect(shouldRetryQuery(0, new ApiRequestError('unauthorized', 401, 'x', true))).toBe(false);
  });

  it('a DB outage (or any 5xx the API answered) is retried once at most — no storm', () => {
    expect(shouldRetryQuery(0, dbDown())).toBe(true);
    expect(shouldRetryQuery(1, dbDown())).toBe(false);
    const internal = new ApiRequestError('internal', 500, 'x', true);
    expect(shouldRetryQuery(0, internal)).toBe(true);
    expect(shouldRetryQuery(1, internal)).toBe(false);
  });

  it('respects Retry-After: waits at least that long, and skips the retry when it is far off', () => {
    expect(queryRetryDelay(0, dbDown(5_000))).toBe(5_000);
    expect(queryRetryDelay(0, dbDown())).toBe(1_000);
    expect(queryRetryDelay(3, dbDown(2_000))).toBe(8_000);
    expect(shouldRetryQuery(0, dbDown(MAX_RETRY_AFTER_MS))).toBe(true);
    expect(shouldRetryQuery(0, dbDown(MAX_RETRY_AFTER_MS + 1))).toBe(false);
  });

  it('a sleeping API (network error / proxy 5xx) keeps the long wake-up retries', () => {
    const network = new ApiRequestError('network', 0, 'network error');
    const proxy = new ApiRequestError('upstream_unavailable', 502, 'Bad Gateway', false);
    for (const e of [network, proxy]) {
      expect(shouldRetryQuery(QUERY_RETRIES - 1, e)).toBe(true);
      expect(shouldRetryQuery(QUERY_RETRIES, e)).toBe(false);
    }
  });
});

describe('/health', () => {
  it('db up / down / not reported', () => {
    expect(healthDb({ ok: true, db: 'down' })).toBe(true);
    expect(healthDb({ ok: true, db: 'ok' })).toBe(false);
    expect(healthDb({ ok: true, db: 'up' })).toBe(false);
    expect(healthDb({ ok: true })).toBe(null);
    expect(healthDb(null)).toBe(null);
  });

  it('hides the banner when /health says the DB is up, or (no `db` field) after a quiet while', async () => {
    noteDb(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { ok: true, db: 'down' })),
    );
    await checkDbHealth();
    expect(dbDownAt()).toBeGreaterThan(0);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { ok: true })),
    );
    await checkDbHealth();
    expect(dbDownAt()).toBeGreaterThan(0); // seen just now
    await checkDbHealth(Date.now() + OUTAGE_STALE_MS + 1);
    expect(dbDownAt()).toBe(0);
    noteDb(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { ok: true, db: 'ok' })),
    );
    await checkDbHealth();
    expect(dbDownAt()).toBe(0);
  });
});

const ME = {
  id: 'u1',
  name: 'Fan',
  entryId: 1000003,
  teamName: 'Team',
  email: 'fan@example.com',
  role: 'user',
  locale: 'he',
  canPost: true,
  avatarUrl: null,
  createdAt: '2026-08-01T10:00:00Z',
};

describe('the last good copy survives an outage', () => {
  it('a `me` whose refetch failed is restored as data (not dropped)', () => {
    const client: PersistedClient = {
      buster: 'b',
      timestamp: 1,
      clientState: {
        mutations: [],
        queries: [
          {
            queryKey: ['me'],
            queryHash: '["me"]',
            dehydratedAt: 1,
            state: {
              data: ME,
              dataUpdateCount: 1,
              dataUpdatedAt: 5,
              error: { code: 'upstream_unavailable' } as unknown as Error,
              errorUpdateCount: 1,
              errorUpdatedAt: 9,
              fetchFailureCount: 2,
              fetchFailureReason: null,
              fetchMeta: null,
              isInvalidated: false,
              status: 'error',
              fetchStatus: 'idle',
            },
          },
        ],
      },
    };
    const [q] = deserialize(JSON.stringify(client)).clientState.queries;
    expect(q?.state.data).toEqual(ME);
    expect(q?.state.status).toBe('success');
    expect(q?.state.error).toBe(null);
  });

  it('`me` / config are kept apart from the per-deploy cache and put back when it is empty', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        get length() {
          return store.size;
        },
        key: (i: number) => [...store.keys()][i] ?? null,
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
    });
    vi.resetModules();
    const persist = await import('./persist');
    const a = new QueryClient();
    const off = persist.wireLastGood(a);
    a.setQueryData(['me'], ME);
    off();
    expect(JSON.parse(store.get('fant.last.me') ?? 'null')).toEqual(ME);

    // A new deploy: the query cache is empty, the copy comes back (old timestamp, so it is revalidated).
    const b = new QueryClient();
    persist.seedLastGood(b);
    expect(b.getQueryData(['me'])).toEqual(ME);
    expect(b.getQueryState(['me'])?.dataUpdatedAt).toBe(1);

    // Signing out forgets it.
    persist.clearPersistedQueries();
    expect(store.has('fant.last.me')).toBe(false);

    // Something that no longer parses is ignored.
    store.set('fant.last.me', JSON.stringify({ id: 'u1' }));
    const c = new QueryClient();
    persist.seedLastGood(c);
    expect(c.getQueryData(['me'])).toBeUndefined();

    // First start of this build on a device the previous build wrote (no fant.last.* yet, another buster): `me` and
    // config are carried over from its cache before the buster check discards it — `me` only with a token.
    const oldCache = JSON.stringify({
      buster: 'old-build',
      timestamp: 1,
      clientState: {
        mutations: [],
        queries: [
          { queryKey: ['me'], queryHash: '["me"]', state: { data: ME, status: 'success', dataUpdatedAt: 5 } },
        ],
      },
    });
    store.clear();
    store.set('fant.queryCache', oldCache);
    await persist.persister.restoreClient();
    expect(store.has('fant.last.me')).toBe(false); // signed out: never resurrected
    store.set('fant.token', 'tok');
    await persist.persister.restoreClient();
    expect(JSON.parse(store.get('fant.last.me') ?? 'null')).toEqual(ME);
    store.set('fant.queryCache', '{not json');
    expect(() => persist.persister.restoreClient()).toThrow(); // as before: the provider drops a broken cache
    expect(JSON.parse(store.get('fant.last.me') ?? 'null')).toEqual(ME);
  });
});
