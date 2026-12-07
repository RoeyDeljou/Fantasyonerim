'use client';

import { useMemo } from 'react';
import {
  QueryClient,
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  Bootstrap,
  Fixture,
  FplFixtureId,
  FplEntryId,
  FplPlayerId,
  FplTeamId,
  Gameweek,
  GameweekRoundup,
  LeagueStandings,
  LiveLeague,
  Me,
  PlTeam,
  Player,
  UpdateMeBody,
  NewsFilter,
  NewsFilters,
  NewsItemId,
  NewsPage,
  PublicConfig,
  Stories,
  NotificationPrefs,
  Comment,
  CommentId,
  CommentPage,
  CommunityPage,
  CommunityPost,
  CreatePostBody,
  PostId,
  ReportBody,
  UserId,
} from '@fant/shared';
import type { InfiniteData, QueryClient as QC } from '@tanstack/react-query';
import { api, isApiError, isBannedError } from './api';
import { PERSIST_MAX_AGE } from './persist';
import { isGuest } from './guest';
import { MIN_POLL_DELAY_MS, dueIn, lastFetchAt } from './jitter';
import {
  LIVE_POLL_MS,
  anyLive,
  bootstrapPollMs,
  fixturesPollMs,
  liveDataPollMs,
  trackLive,
  type LivePoll,
  type LiveWindow,
} from './livePoll';
import { userAway } from './resume';
import { VERSIONS_KEY, VERSIONS_STALE_MS, changedToken, firstPage, versionedFetch } from './versions';

export { LIVE_POLL_MS, anyLive };
export type { LivePoll, LiveWindow };

/**
 * A background poll of DB-backed data (news / community "new posts", stories…): every `ms` (jittered, aligned on
 * the last fetch so several observers make one request) while the screen is mounted and the app is in the
 * foreground (`refetchIntervalInBackground: false`), and not at all once the user is away (lib/resume.ts) — so a
 * forgotten open tab can't keep the database awake. Returning refetches once (focus / resume).
 */
function backgroundPoll(ms: number) {
  return (q: { state: { dataUpdatedAt: number; errorUpdatedAt: number } }): number | false => {
    const now = Date.now();
    return userAway(now) ? false : dueIn(ms, lastFetchAt(q), now);
  };
}

export const qk = {
  config: ['config'] as const,
  me: ['me'] as const,
  bootstrap: ['fpl', 'bootstrap'] as const,
  fixtures: (event: Gameweek | null) => ['fpl', 'fixtures', event ?? 'none'] as const,
  fixtureDetail: (id: FplFixtureId) => ['fpl', 'fixture', id] as const,
  entry: (id: FplEntryId) => ['fpl', 'entry', id] as const,
  picks: (id: FplEntryId, event: Gameweek | null) => ['fpl', 'picks', id, event ?? 'current'] as const,
  entryLive: (id: FplEntryId, event: Gameweek | null) => ['fpl', 'live', id, event ?? 'current'] as const,
  standings: ['league', 'standings'] as const,
  liveLeague: ['league', 'live'] as const,
  leaguePosition: ['league', 'position'] as const,
  captainBattle: ['captain-battle'] as const,
  seasonCaptains: ['league', 'season-captains'] as const,
  /**
   * Keyed by viewer too: the response carries the viewer's own captain (`captains[kind=mine]`), so one account's
   * copy must never be shown to another on a shared device (on top of the cache being cleared on sign-out).
   */
  roundup: (viewer: string, event: Gameweek | null) =>
    ['league', 'roundup', viewer, event ?? 'latest'] as const,
  adminSettings: ['admin', 'settings'] as const,
  adminCaptainBattle: ['admin', 'captain-battle'] as const,
  admins: ['admin', 'admins'] as const,
  news: ['news', 'feed'] as const,
  /** null = the "All" feed (the original key, so its persisted copy carries over). */
  newsFeed: (filter: NewsFilter | null) => (filter ? (['news', 'feed', filter] as const) : qk.news),
  newsHead: (filter: NewsFilter | null) =>
    filter ? (['news', 'head', filter] as const) : (['news', 'head'] as const),
  newsFilters: ['news', 'filters'] as const,
  pushHealth: ['admin', 'push', 'health'] as const,
  stories: ['news', 'stories'] as const,
  newsItem: (id: NewsItemId) => ['news', 'item', id] as const,
  notificationPrefs: ['me', 'notification-prefs'] as const,
  integrations: ['admin', 'integrations'] as const,
  community: ['community'] as const,
  communityFeeds: ['community', 'feed'] as const,
  communityFeed: (authorId: UserId | null) => ['community', 'feed', authorId ?? 'all'] as const,
  communityHead: ['community', 'head'] as const,
  post: (id: PostId) => ['community', 'post', id] as const,
  comments: (id: PostId) => ['community', 'comments', id] as const,
  adminReports: ['admin', 'reports'] as const,
  adminUsers: (query: string) => ['admin', 'users', query] as const,
  hiddenNews: ['admin', 'news', 'hidden'] as const,
  broadcastTargets: ['admin', 'broadcast', 'targets'] as const,
  broadcasts: ['admin', 'broadcast', 'history'] as const,
  blocks: ['community', 'blocks'] as const,
  invites: ['admin', 'invites'] as const,
};

export const COMMUNITY_PAGE_SIZE = 20;
/** "New posts" check while the Community tab is visible. */
export const COMMUNITY_HEAD_POLL_MS = 2 * 60_000;

export const NEWS_PAGE_SIZE = 15;
/** "New posts" check while the News tab is visible. */
export const NEWS_HEAD_POLL_MS = 5 * 60_000;

/**
 * A sleeping API (free hosting tier) takes up to ~60 s to wake: network errors and proxy 5xx keep retrying with
 * backoff for about that long before a screen shows an error. 4xx are real answers and never retried. A 5xx the API
 * itself answered (its JSON error, e.g. 503 "Database temporarily unavailable") is retried once at most — never before
 * its Retry-After, and not at all when that is further off than a few seconds — so an outage fails fast and calm
 * (cached data or a "temporarily unavailable" state), not in a retry storm; the next poll / focus tries again.
 */
export const QUERY_RETRIES = 6;
export const MAX_RETRY_AFTER_MS = 5_000;
export function queryRetryDelay(attempt: number, error?: unknown): number {
  const backoff = Math.min(1_000 * 2 ** attempt, 10_000);
  return isApiError(error) && error.retryAfterMs ? Math.max(backoff, error.retryAfterMs) : backoff;
}
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (isApiError(error)) {
    if (error.status >= 400 && error.status < 500) return false;
    if (error.answered && error.status >= 500)
      return failureCount < 1 && (error.retryAfterMs ?? 0) <= MAX_RETRY_AFTER_MS;
  }
  return failureCount < QUERY_RETRIES;
}

/** Queries restored from the device cache (lib/persist.ts) must outlive its max age in memory too. */
const PERSISTED_PREFIXES: readonly (readonly string[])[] = [
  ['config'],
  ['me'],
  ['captain-battle'],
  ['fpl'],
  ['league'],
  ['news', 'feed'],
  ['news', 'stories'],
  ['news', 'filters'],
  ['community', 'feed'],
  ['feed-seen'],
];

export function makeQueryClient(): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: true,
        refetchIntervalInBackground: false,
        retry: shouldRetryQuery,
        retryDelay: queryRetryDelay,
      },
      mutations: { retry: false },
    },
  });
  for (const prefix of PERSISTED_PREFIXES) qc.setQueryDefaults(prefix, { gcTime: PERSIST_MAX_AGE });
  return qc;
}

// ---------- public / FPL ----------

// Query options shared by the hooks below and the tab prefetcher (lib/prefetch.ts), so a prefetched entry is
// exactly the one the screen reads.

/**
 * Version-gated (lib/versions.ts): a cached copy is current until GET /v1/versions says otherwise, so it never goes
 * stale by time — the versions check (app open / resume / polls) invalidates it when its token moves.
 */
const GATED_STALE = Infinity;

export const configQuery = () =>
  queryOptions({
    queryKey: qk.config,
    queryFn: (ctx) =>
      versionedFetch(ctx, 'config', ctx.client.getQueryData<PublicConfig>(qk.config), (c) =>
        api.ifChanged.config({ ...c, signal: ctx.signal }),
      ),
    staleTime: GATED_STALE,
  });

/** The feed version tokens (lib/versions.ts): memory-only on the API, one tiny request. */
export const versionsQuery = () =>
  queryOptions({
    queryKey: VERSIONS_KEY,
    queryFn: ({ signal }) => api.versions({ signal }),
    staleTime: VERSIONS_STALE_MS,
    gcTime: Infinity,
  });

/**
 * Observes the versions: fetched on mount and on every app open / resume (focus), and every `pollMs` while the
 * screen asking for it is mounted, in the foreground and the user around — the screens' old feed polls, now one
 * small request for every feed at once.
 */
export function useVersions(pollMs: number | false = false) {
  return useQuery({
    ...versionsQuery(),
    refetchInterval: pollMs === false ? false : backgroundPoll(pollMs),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export const bootstrapQuery = () =>
  queryOptions({
    queryKey: qk.bootstrap,
    queryFn: ({ signal }) => api.bootstrap({ signal }),
    staleTime: 10 * 60_000,
  });

export const meQuery = () =>
  queryOptions({ queryKey: qk.me, queryFn: ({ signal }) => api.me({ signal }), staleTime: 60_000 });

export const fixturesQuery = (event: Gameweek) =>
  queryOptions({ queryKey: qk.fixtures(event), queryFn: ({ signal }) => api.fixtures(event, { signal }) });

export const entryQuery = (id: FplEntryId) =>
  queryOptions({
    queryKey: qk.entry(id),
    queryFn: ({ signal }) => api.entry(id, { signal }),
    staleTime: 60_000,
  });

export const picksQuery = (id: FplEntryId, event: Gameweek) =>
  queryOptions({
    queryKey: qk.picks(id, event),
    queryFn: ({ signal }) => api.picks(id, event, { signal }),
    staleTime: 60_000,
  });

export const standingsQuery = () =>
  infiniteQueryOptions({
    queryKey: qk.standings,
    queryFn: ({ pageParam, signal }) => api.standings(pageParam, { signal }),
    initialPageParam: 1,
    getNextPageParam: (last: LeagueStandings) => (last.hasNext ? last.page + 1 : undefined),
    staleTime: 60_000,
  });

export const liveLeagueQuery = () =>
  infiniteQueryOptions({
    queryKey: qk.liveLeague,
    queryFn: ({ pageParam, signal }) => api.liveLeague(pageParam, { signal }),
    initialPageParam: 1,
    getNextPageParam: (last: LiveLeague) => (last.hasNext ? last.page + 1 : undefined),
    staleTime: 15_000,
  });

/** News feeds (All + each chip): version-gated on their first page; later pages are plain cursor reads. */
export const newsFeedQuery = (filter: NewsFilter | null) =>
  infiniteQueryOptions({
    queryKey: qk.newsFeed(filter),
    queryFn: (ctx) =>
      ctx.pageParam === undefined
        ? versionedFetch(
            ctx,
            'news',
            firstPage(ctx.client.getQueryData<InfiniteData<NewsPage>>(ctx.queryKey)),
            (c) => api.ifChanged.news(NEWS_PAGE_SIZE, filter, { ...c, signal: ctx.signal }),
          )
        : api.news(ctx.pageParam, NEWS_PAGE_SIZE, { signal: ctx.signal }, filter),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: NewsPage) => last.nextCursor ?? undefined,
    staleTime: GATED_STALE,
  });

/** Milliseconds until the first story expires (0 = one already has), or null when none does. */
export function storiesExpireIn(data: Stories | undefined, now: number): number | null {
  let first = Infinity;
  for (const s of data?.items ?? []) {
    const at = s.expiresAt === null ? NaN : Date.parse(s.expiresAt);
    if (Number.isFinite(at)) first = Math.min(first, at);
  }
  return first === Infinity ? null : Math.max(0, first - now);
}

/**
 * Stories: version-gated like the feed, and also stale once the first one expired — an expiry is the one change
 * no version token can announce.
 */
export const storiesQuery = () =>
  queryOptions({
    queryKey: qk.stories,
    queryFn: (ctx) =>
      versionedFetch(ctx, 'news', ctx.client.getQueryData<Stories>(qk.stories), (c) =>
        api.ifChanged.stories({ ...c, signal: ctx.signal }),
      ),
    staleTime: (q) => (storiesExpireIn(q.state.data, Date.now()) === 0 ? 0 : GATED_STALE),
  });

export const newsFiltersQuery = () =>
  queryOptions({
    queryKey: qk.newsFilters,
    queryFn: (ctx) =>
      versionedFetch(ctx, 'news', ctx.client.getQueryData<NewsFilters>(qk.newsFilters), (c) =>
        api.ifChanged.newsFilters({ ...c, signal: ctx.signal }),
      ),
    staleTime: GATED_STALE,
  });

/**
 * The Community feed head (`authorId` null) is version-gated on its first page; one author's posts (Profile → My
 * posts) aren't covered by a version and keep a plain staleTime.
 */
export const communityFeedQuery = (authorId: UserId | null) =>
  infiniteQueryOptions({
    queryKey: qk.communityFeed(authorId),
    queryFn: (ctx) =>
      ctx.pageParam === undefined && authorId === null
        ? versionedFetch(
            ctx,
            'community',
            firstPage(ctx.client.getQueryData<InfiniteData<CommunityPage>>(ctx.queryKey)),
            (c) => api.ifChanged.communityHead(COMMUNITY_PAGE_SIZE, { ...c, signal: ctx.signal }),
          )
        : api.community.posts(
            { cursor: ctx.pageParam, limit: COMMUNITY_PAGE_SIZE, authorId: authorId ?? undefined },
            { signal: ctx.signal },
          ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: CommunityPage) => last.nextCursor ?? undefined,
    staleTime: authorId === null ? GATED_STALE : 30_000,
  });

export function useConfig() {
  return useQuery(configQuery());
}

/** No polling except one re-read just after the next deadline (lib/livePoll.ts `bootstrapPollMs`; FPL/CDN-backed). */
export function useBootstrap() {
  return useQuery({
    ...bootstrapQuery(),
    refetchInterval: (q) => bootstrapPollMs(q.state.data, lastFetchAt(q), Date.now()),
    refetchIntervalInBackground: false,
  });
}

export interface FplIndex {
  players: Map<FplPlayerId, Player>;
  teams: Map<FplTeamId, PlTeam>;
  bootstrap: Bootstrap;
}

/** Bootstrap with O(1) lookups by player and team id. */
export function useFplIndex() {
  const q = useBootstrap();
  const index = useMemo<FplIndex | undefined>(() => {
    if (!q.data) return undefined;
    return {
      players: new Map(q.data.players.map((p) => [p.id, p])),
      teams: new Map(q.data.teams.map((t) => [t.id, t])),
      bootstrap: q.data,
    };
  }, [q.data]);
  return { ...q, index };
}

/**
 * Fixtures of one GW (`null` = not known yet → idle). Always pass the GW explicitly: without `?event=` the
 * API returns the whole season. FPL-backed (no database): this is the app's "is anything live now?" check — ~30 s
 * while a match is live, every couple of minutes around a kickoff, otherwise no polling (lib/livePoll.ts
 * `fixturesPollMs`). Paused when hidden.
 */
export function useFixtures(event: Gameweek | null) {
  return useQuery({
    queryKey: qk.fixtures(event),
    queryFn: event === null ? skipToken : ({ signal }) => api.fixtures(event, { signal }),
    refetchInterval: (q) => fixturesPollMs(q.state.data, lastFetchAt(q), Date.now()),
    refetchIntervalInBackground: false,
  });
}

/** The open match sheet polls every 30 s while the match is in play or its result is still provisional. */
export const FIXTURE_DETAIL_LIVE_POLL_MS = 30_000;

/** Live, or finished but FPL still settling bonus / stats. */
export function fixtureInPlay(status: Fixture['status'] | undefined): boolean {
  return status === 'live' || status === 'finished_provisional';
}

/**
 * One fixture's FPL match sheet (`null` = nothing open → idle). `liveHint` = the fixtures list says it's live
 * or provisional (so a sheet opened at kick-off starts polling before its own copy catches up). Otherwise standard
 * staleness, no polling. Paused while the app is hidden.
 */
export function useFixtureDetail(id: FplFixtureId | null, liveHint = false) {
  return useQuery({
    queryKey: id ? qk.fixtureDetail(id) : ['fpl', 'fixture', 'none'],
    queryFn: id ? ({ signal }) => api.fixtureDetail(id, { signal }) : skipToken,
    refetchInterval: (q) =>
      liveHint || fixtureInPlay(q.state.data?.fixture.status)
        ? dueIn(FIXTURE_DETAIL_LIVE_POLL_MS, lastFetchAt(q), Date.now())
        : false,
    refetchIntervalInBackground: false,
    staleTime: 30_000,
  });
}

/** Fixtures of the current GW (from bootstrap). */
export function useCurrentFixtures() {
  const bootstrap = useBootstrap();
  return useFixtures(bootstrap.data?.currentEvent ?? null);
}

/**
 * The live window of the current GW (lib/livePoll.ts), driven by its fixtures: what the live screens hand to
 * `useLiveLeague` / `useCaptainBattle` / `useEntryLive`. `isLive` = a match is being played right now.
 */
export function useLivePollInterval(): { poll: LiveWindow; isLive: boolean } {
  const bootstrap = useBootstrap();
  const event = bootstrap.data?.currentEvent ?? null;
  const fixtures = useFixtures(event);
  const poll = trackLive(event, fixtures.data, fixtures.dataUpdatedAt, Date.now());
  return { poll, isLive: poll.live };
}

/** The refetchInterval of a live query: by the live window (lib/livePoll.ts `liveDataPollMs`). */
function livePoll(poll: LivePoll) {
  return (q: { state: { dataUpdatedAt: number; errorUpdatedAt: number } }) =>
    liveDataPollMs(poll, lastFetchAt(q), Date.now());
}

export function useEntry(id: FplEntryId | null) {
  return useQuery({
    queryKey: id ? qk.entry(id) : ['fpl', 'entry', 'none'],
    queryFn: id ? ({ signal }) => api.entry(id, { signal }) : skipToken,
    staleTime: 60_000,
  });
}

export function usePicks(id: FplEntryId | null, event: Gameweek | null, enabled = true) {
  return useQuery({
    queryKey: id ? qk.picks(id, event) : ['fpl', 'picks', 'none'],
    queryFn: id && enabled ? ({ signal }) => api.picks(id, event ?? undefined, { signal }) : skipToken,
    staleTime: 60_000,
  });
}

/** `poll`: the current GW's live window (`useLivePollInterval`), or `false` for a GW that is not live (past). */
export function useEntryLive(id: FplEntryId | null, event: Gameweek | null, poll: LivePoll) {
  return useQuery({
    queryKey: id ? qk.entryLive(id, event) : ['fpl', 'live', 'none'],
    queryFn: id ? ({ signal }) => api.entryLive(id, event ?? undefined, { signal }) : skipToken,
    refetchInterval: livePoll(poll),
    refetchIntervalInBackground: false,
    staleTime: 15_000,
  });
}

/** League queries only run once /v1/config says a league is set (avoids 404s on a fresh install). */
export function useStandings(enabled: boolean) {
  const o = standingsQuery();
  return useInfiniteQuery(enabled ? o : { ...o, queryFn: skipToken });
}

export function useLiveLeague(poll: LivePoll, enabled: boolean) {
  const o = liveLeagueQuery();
  return useInfiniteQuery({
    ...(enabled ? o : { ...o, queryFn: skipToken }),
    refetchInterval: livePoll(poll),
    refetchIntervalInBackground: false,
  });
}

/** The viewer's own page/rank in the league ("find my team"). Only while a table is open; cached ~2 min. */
export function useLeaguePosition(enabled: boolean) {
  return useQuery({
    queryKey: qk.leaguePosition,
    // `enabled`, not skipToken: several screens observe this one query with different conditions (find-my-team,
    // the join-league strip), and a refetch must never pick up a disabled observer's skipToken.
    queryFn: ({ signal }) => api.leaguePosition({ signal }),
    enabled: enabled && !isGuest(),
    staleTime: 2 * 60_000,
  });
}

export function useCaptainBattle(poll: LivePoll) {
  return useQuery({
    queryKey: qk.captainBattle,
    queryFn: ({ signal }) => api.captainBattle({ signal }),
    refetchInterval: livePoll(poll),
    refetchIntervalInBackground: false,
    staleTime: 15_000,
  });
}

/**
 * A roundup still being built is re-checked every minute (while the screen is open, the app in the foreground and
 * the user around); a pending or ready one never — it refreshes on mount / focus / pull-to-refresh.
 */
export const ROUNDUP_BUILDING_POLL_MS = 60_000;

export function roundupPollMs(
  data: Pick<GameweekRoundup, 'status'> | undefined,
  lastAt: number,
  now: number,
  away = false,
): number | false {
  return data?.status === 'building' && !away ? dueIn(ROUNDUP_BUILDING_POLL_MS, lastAt, now) : false;
}

/**
 * Gameweek Roundup for `event` (null = the latest official GW). Waits until the viewer is known (signed-in: their
 * user id; guest: 'guest') so the cache entry is per account. Switching GWs keeps the previous roundup on screen
 * as placeholder (the picker stays put) until the new one lands.
 */
export function useLeagueRoundup(event: Gameweek | null, enabled: boolean) {
  const me = useMe();
  const viewer = isGuest() ? 'guest' : (me.data?.id ?? (me.isError ? 'anon' : null));
  return useQuery({
    queryKey: qk.roundup(viewer ?? 'pending', event),
    queryFn:
      enabled && viewer !== null
        ? ({ signal }) => api.leagueRoundup(event ?? undefined, { signal })
        : skipToken,
    placeholderData: keepPreviousData,
    // An official GW's roundup doesn't change once built; pending / building ones are re-checked.
    staleTime: (q) => (q.state.data?.status === 'ready' ? 10 * 60_000 : 30_000),
    refetchInterval: (q) => {
      const now = Date.now();
      return roundupPollMs(q.state.data, lastFetchAt(q), now, userAway(now));
    },
    refetchIntervalInBackground: false,
  });
}

// ---------- me ----------

export function useMe(enabled = true) {
  // Guests have no account: never ask (lib/guest.ts). A copy restored from the device (warm start) is shown as is:
  // no refetch on mount — lib/meRevalidate.ts checks it in the background once the app has painted.
  return useQuery({ ...meQuery(), enabled: enabled && !isGuest(), refetchOnMount: false });
}

export function useUpdateMe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateMeBody) => api.updateMe(body),
    onSuccess: (me: Me) => qc.setQueryData(qk.me, me),
  });
}

// ---------- news ----------

/** The feed: cursor-paginated, newest first. Refetches on focus; the "new posts" pill uses `useNewsHead`. */
export function useNewsFeed(filter: NewsFilter | null = null) {
  return useInfiniteQuery(newsFeedQuery(filter));
}

/**
 * The newest items, compared with the feed to offer "new posts". Polls only the versions (every
 * NEWS_HEAD_POLL_MS while the screen is up, paused when hidden / away): the head itself is fetched once per new
 * news token, and only while the feed shown is older than it (`enabled` = the feed has loaded and isn't fetching).
 */
export function useNewsHead(enabled: boolean, filter: NewsFilter | null = null) {
  const qc = useQueryClient();
  useVersions(NEWS_HEAD_POLL_MS);
  const token = changedToken(qc, qk.newsFeed(filter), 'news');
  return useQuery({
    queryKey: [...qk.newsHead(filter), token ?? 'current'],
    queryFn: ({ signal }) => api.news(undefined, 5, { signal }, filter),
    enabled: enabled && token !== null,
    staleTime: Infinity,
  });
}

/** Which filter chips have content (plus "All", always shown by the screen). */
export function useNewsFilters() {
  return useQuery(newsFiltersQuery());
}

/** Re-read when the first story expires (while the screen is up); new stories come with the news version. */
export function useStories() {
  return useQuery({
    ...storiesQuery(),
    refetchInterval: (q) => {
      const ms = storiesExpireIn(q.state.data, Date.now());
      return ms === null || ms > 24 * 60 * 60_000 ? false : Math.max(ms + 1_000, MIN_POLL_DELAY_MS);
    },
    refetchIntervalInBackground: false,
  });
}

export function useNewsItem(id: NewsItemId | null) {
  return useQuery({
    queryKey: id ? qk.newsItem(id) : ['news', 'item', 'none'],
    queryFn: id ? ({ signal }) => api.newsItem(id, { signal }) : skipToken,
    staleTime: 5 * 60_000,
  });
}

/** Admin: hide an item. Removed from every cached page right away. */
export function useHideNews() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: NewsItemId) => api.admin.hideNews(id),
    onSuccess: (_v, id) => {
      // Every feed (All + each filter) shares the ['news', 'feed'] prefix.
      qc.setQueriesData<InfiniteData<NewsPage, string | undefined>>({ queryKey: qk.news }, (data) =>
        data
          ? { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((i) => i.id !== id) })) }
          : data,
      );
      qc.removeQueries({ queryKey: qk.newsItem(id) });
      void qc.invalidateQueries({ queryKey: ['news'] });
      void qc.invalidateQueries({ queryKey: qk.hiddenNews });
    },
  });
}

// ---------- notification prefs ----------

export function useNotificationPrefs(enabled: boolean) {
  return useQuery({
    queryKey: qk.notificationPrefs,
    queryFn: ({ signal }) => api.notificationPrefs({ signal }),
    enabled: enabled && !isGuest(),
    staleTime: 5 * 60_000,
  });
}

/** Optimistic: the toggle flips immediately and rolls back on failure. */
export function useSaveNotificationPrefs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: NotificationPrefs) => api.saveNotificationPrefs(body),
    onMutate: async (body) => {
      await qc.cancelQueries({ queryKey: qk.notificationPrefs });
      const previous = qc.getQueryData<NotificationPrefs>(qk.notificationPrefs);
      qc.setQueryData(qk.notificationPrefs, body);
      return { previous };
    },
    onError: (_e, _body, ctx) => {
      if (ctx?.previous) qc.setQueryData(qk.notificationPrefs, ctx.previous);
    },
    onSuccess: (prefs) => qc.setQueryData(qk.notificationPrefs, prefs),
  });
}

// ---------- community ----------

type FeedData = InfiniteData<CommunityPage, string | undefined>;
type CommentsData = InfiniteData<CommentPage, string | undefined>;

/** Newest first, cursor-paginated. `authorId` = one author's posts (Profile → My posts). */
export function useCommunityFeed(authorId: UserId | null = null, enabled = true) {
  const o = communityFeedQuery(authorId);
  return useInfiniteQuery(enabled ? o : { ...o, queryFn: skipToken });
}

/** The newest posts, compared with the feed to offer "new posts": like `useNewsHead`, gated on the versions. */
export function useCommunityHead(enabled: boolean) {
  const qc = useQueryClient();
  useVersions(COMMUNITY_HEAD_POLL_MS);
  const token = changedToken(qc, qk.communityFeed(null), 'community');
  return useQuery({
    queryKey: [...qk.communityHead, token ?? 'current'],
    queryFn: ({ signal }) => api.community.posts({ limit: 5 }, { signal }),
    enabled: enabled && token !== null,
    staleTime: Infinity,
  });
}

export function usePost(id: PostId | null) {
  return useQuery({
    queryKey: id ? qk.post(id) : ['community', 'post', 'none'],
    queryFn: id ? ({ signal }) => api.community.post(id, { signal }) : skipToken,
    staleTime: 30_000,
  });
}

/** Oldest first (conversation order); the next page holds newer comments. */
export function useComments(postId: PostId | null) {
  return useInfiniteQuery({
    queryKey: postId ? qk.comments(postId) : ['community', 'comments', 'none'],
    queryFn: postId
      ? ({ pageParam, signal }) => api.community.comments(postId, pageParam, { signal })
      : skipToken,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: CommentPage) => last.nextCursor ?? undefined,
    staleTime: 30_000,
  });
}

/** Applies `fn` to the post wherever it is cached (every feed page + the single-post query). */
export function patchPost(qc: QC, id: PostId, fn: (p: CommunityPost) => CommunityPost | null) {
  qc.setQueriesData<FeedData>({ queryKey: qk.communityFeeds }, (data) =>
    data
      ? {
          ...data,
          pages: data.pages.map((pg) => ({
            ...pg,
            items: pg.items.flatMap((p) => {
              if (p.id !== id) return [p];
              const next = fn(p);
              return next ? [next] : [];
            }),
          })),
        }
      : data,
  );
  const single = qc.getQueryData<CommunityPost>(qk.post(id));
  if (single) {
    const next = fn(single);
    if (next) qc.setQueryData(qk.post(id), next);
  }
}

function findPost(qc: QC, id: PostId): CommunityPost | undefined {
  const single = qc.getQueryData<CommunityPost>(qk.post(id));
  if (single) return single;
  for (const [, data] of qc.getQueriesData<FeedData>({ queryKey: qk.communityFeeds })) {
    const hit = data?.pages.flatMap((p) => p.items).find((p) => p.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** A 403 on a Community write = the account was banned (or unbanned) since `me` was fetched → refresh it. */
function trackBan(qc: QC, error: unknown) {
  if (isBannedError(error)) void qc.invalidateQueries({ queryKey: qk.me, exact: true });
}

export function useCreatePost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreatePostBody) => api.community.create(body),
    onError: (e) => trackBan(qc, e),
    onSuccess: (post) => {
      qc.setQueryData(qk.post(post.id), post);
      // Put it on top of the main feed right away, then reconcile.
      qc.setQueryData<FeedData>(qk.communityFeed(null), (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((pg, i) =>
                i === 0 ? { ...pg, items: [post, ...pg.items.filter((p) => p.id !== post.id)] } : pg,
              ),
            }
          : data,
      );
      void qc.invalidateQueries({ queryKey: qk.communityFeed(post.author.id) });
      void qc.invalidateQueries({ queryKey: qk.communityHead });
    },
  });
}

export function useDeletePost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: PostId) => api.community.remove(id),
    onSuccess: (_v, id) => {
      patchPost(qc, id, () => null);
      qc.removeQueries({ queryKey: qk.post(id) });
      qc.removeQueries({ queryKey: qk.comments(id) });
      void qc.invalidateQueries({ queryKey: qk.communityHead });
    },
  });
}

/** Optimistic like / unlike; rolls back on failure, then takes the server's counts. */
export function useLikePost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, liked }: { id: PostId; liked: boolean }) => api.community.like(id, liked),
    onMutate: ({ id, liked }) => {
      const previous = findPost(qc, id);
      patchPost(qc, id, (p) =>
        p.likedByMe === liked
          ? p
          : { ...p, likedByMe: liked, likeCount: Math.max(0, p.likeCount + (liked ? 1 : -1)) },
      );
      return { previous };
    },
    onError: (e, { id }, ctx) => {
      trackBan(qc, e);
      const prev = ctx?.previous;
      if (prev) patchPost(qc, id, (p) => ({ ...p, likedByMe: prev.likedByMe, likeCount: prev.likeCount }));
    },
    onSuccess: (r, { id }) => {
      patchPost(qc, id, (p) => ({ ...p, likedByMe: r.likedByMe, likeCount: r.likeCount }));
    },
  });
}

export function useCreateComment(postId: PostId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (text: string) => api.community.comment(postId, { text }),
    onError: (e) => trackBan(qc, e),
    onSuccess: (comment: Comment) => {
      patchPost(qc, postId, (p) => ({ ...p, commentCount: p.commentCount + 1 }));
      // Oldest first: a new comment belongs on the last page — append it if that page is loaded.
      qc.setQueryData<CommentsData>(qk.comments(postId), (data) => {
        if (!data) return data;
        const last = data.pages[data.pages.length - 1];
        if (!last || last.nextCursor) return data;
        return {
          ...data,
          pages: data.pages.map((pg, i) =>
            i === data.pages.length - 1 ? { ...pg, items: [...pg.items, comment] } : pg,
          ),
        };
      });
    },
  });
}

export function useDeleteComment(postId: PostId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: CommentId) => api.community.removeComment(id),
    onSuccess: (_v, id) => {
      patchPost(qc, postId, (p) => ({ ...p, commentCount: Math.max(0, p.commentCount - 1) }));
      qc.setQueryData<CommentsData>(qk.comments(postId), (data) =>
        data
          ? {
              ...data,
              pages: data.pages.map((pg) => ({ ...pg, items: pg.items.filter((c) => c.id !== id) })),
            }
          : data,
      );
    },
  });
}

export type ReportTarget = { kind: 'post'; id: PostId } | { kind: 'comment'; id: CommentId };

export function useReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ target, body }: { target: ReportTarget; body: ReportBody }) =>
      target.kind === 'post'
        ? api.community.reportPost(target.id, body)
        : api.community.reportComment(target.id, body),
    onError: (e) => trackBan(qc, e),
  });
}

// ---------- blocking (App Store 1.2) ----------

export function useBlocks(enabled: boolean) {
  return useQuery({
    queryKey: qk.blocks,
    queryFn: ({ signal }) => api.community.blocks({ signal }),
    enabled: enabled && !isGuest(),
  });
}

/** Drops everything by `userId` from the cached feeds and threads right away, then refetches. */
function dropAuthor(qc: QC, userId: UserId) {
  qc.setQueriesData<FeedData>({ queryKey: qk.communityFeeds }, (data) =>
    data
      ? {
          ...data,
          pages: data.pages.map((pg) => ({ ...pg, items: pg.items.filter((p) => p.author.id !== userId) })),
        }
      : data,
  );
  qc.setQueriesData<CommentsData>({ queryKey: ['community', 'comments'] }, (data) =>
    data
      ? {
          ...data,
          pages: data.pages.map((pg) => ({ ...pg, items: pg.items.filter((c) => c.author.id !== userId) })),
        }
      : data,
  );
}

export function useBlockUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, blocked }: { userId: UserId; blocked: boolean }) =>
      api.community.block(userId, blocked),
    onError: (e) => trackBan(qc, e),
    onSuccess: (_v, { userId, blocked }) => {
      if (blocked) dropAuthor(qc, userId);
      void qc.invalidateQueries({ queryKey: qk.community });
    },
  });
}

export function useDeleteAccount() {
  return useMutation({ mutationFn: () => api.deleteAccount({ confirm: 'DELETE' }) });
}

// ---------- admin invites (redeemed from onboarding; the admin console hooks live in lib/adminQueries.ts) ----------

export function useRedeemInvite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (token: string) => api.redeemAdminInvite(token),
    onSuccess: (me) => {
      qc.setQueryData(qk.me, me);
      void qc.invalidateQueries({ queryKey: ['admin'] });
    },
  });
}
