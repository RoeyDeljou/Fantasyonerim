import {
  AdminAccountSchema,
  AdminSettingsSchema,
  ApiErrorSchema,
  AuthResponseSchema,
  BootstrapSchema,
  CaptainBattleSchema,
  EntryLiveSchema,
  EntryPicksSchema,
  EntrySummarySchema,
  FixtureDetailSchema,
  FixtureSchema,
  GameweekRoundupSchema,
  LeagueStandingsSchema,
  LeaguePositionSchema,
  LiveLeagueSchema,
  MeSchema,
  PublicConfigSchema,
  AdminPushResultSchema,
  IntegrationListSchema,
  IntegrationStatusSchema,
  NewsItemSchema,
  NewsFiltersSchema,
  PushTestResultSchema,
  AdminPushHealthSchema,
  NewsPageSchema,
  NotificationPrefsSchema,
  OAuthStartSchema,
  StoriesSchema,
  VapidKeySchema,
  AdminUserListSchema,
  AdminUserSchema,
  EMAIL_TAKEN_MESSAGE,
  CommentPageSchema,
  CommentSchema,
  CommunityPageSchema,
  CommunityPostSchema,
  HiddenNewsListSchema,
  LikeResultSchema,
  ReportListSchema,
  UploadResponseSchema,
  BroadcastHistorySchema,
  BroadcastResultSchema,
  BroadcastTargetsStatusSchema,
  BlockListSchema,
  AdminInviteCreatedSchema,
  AdminInviteListSchema,
  AdminInvitePreviewSchema,
  VersionsSchema,
} from '@fant/shared';
import type { CreateAdminBodySchema } from '@fant/shared';
import type {
  AdminLoginBody,
  AdminSettings,
  ApiErrorCode,
  AuthResponse,
  Bootstrap,
  CaptainBattle,
  EntryLive,
  EntryPicks,
  EntrySummary,
  Fixture,
  FixtureDetail,
  FplFixtureId,
  FplEntryId,
  Gameweek,
  GameweekRoundup,
  LeagueStandings,
  LeaguePosition,
  LiveLeague,
  Me,
  PublicConfig,
  EmailLoginBody,
  AdminUserEmailBody,
  RegisterBody,
  UpdateMeBody,
  AdminNewsBody,
  AdminPushBody,
  AdminPushResult,
  NewsFilter,
  NewsFilters,
  PushTestResult,
  AdminPushHealth,
  IntegrationId,
  IntegrationList,
  IntegrationStatus,
  IntegrationUpdateBody,
  NewsItem,
  NewsItemId,
  NewsPage,
  NotificationPrefs,
  Stories,
  WebPushSubscriptionBody,
  AdminUser,
  Comment,
  CommentId,
  CommentPage,
  CommunityPage,
  CommunityPost,
  CreateCommentBody,
  CreatePostBody,
  HiddenNewsList,
  PostId,
  ReportBody,
  ReportGroup,
  UploadResponse,
  UserId,
  BroadcastBody,
  BroadcastHistory,
  BroadcastResult,
  BroadcastTargetsStatus,
  ChangePasswordBody,
  BlockedUser,
  DeleteAccountBody,
  AdminInvite,
  AdminInviteCreated,
  AdminInvitePreview,
  CreateAdminInviteBody,
  Versions,
} from '@fant/shared';
import { tokenStore } from './tokenStore';
import { takeEarlyResponse } from './earlyResponse';
import { cdnUrl } from './cdn';
import { noteDb } from './outage';

/** `@fant/shared` exports these schemas but not their inferred types. */
export type AdminAccount = ReturnType<typeof AdminAccountSchema.parse>;
export type LikeResult = ReturnType<typeof LikeResultSchema.parse>;
export type ResolveAction = 'remove' | 'dismiss';
export type CreateAdminBody = ReturnType<typeof CreateAdminBodySchema.parse>;

export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');

export type ClientErrorCode = ApiErrorCode | 'network' | 'invalid_response';

/** Every failed call rejects with this — server `ApiError` codes plus two client-side ones. */
export class ApiRequestError extends Error {
  readonly code: ClientErrorCode;
  readonly status: number;
  /**
   * The API itself answered with its JSON error body: it is awake, so a 5xx is a real answer (retried once at most),
   * not a sleeping host or a proxy page (those keep the long wake-up retries).
   */
  readonly answered: boolean;
  /** `Retry-After` in ms, when the API sent one and CORS lets us read it. */
  readonly retryAfterMs: number | null;
  constructor(
    code: ClientErrorCode,
    status: number,
    message: string,
    answered = false,
    retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
    this.status = status;
    this.answered = answered;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The database is down (e.g. the hosting quota ran out): the API answers DB-backed routes with 503
 * `upstream_unavailable` "Database temporarily unavailable" — the FPL-backed ones keep working. Never a sign-out.
 */
export function isDbDown(e: unknown): boolean {
  return (
    isApiError(e, 'upstream_unavailable') && e.status === 503 && e.answered && /database/i.test(e.message)
  );
}

/** Routes that only answer when the database does: a success there means it is back. */
const DB_PATH = /^\/v1\/(me|news|community)\b/;

/** Builds the error for a non-2xx answer (`json` = its parsed body, if any). */
function errorOf(
  status: number,
  statusText: string,
  json: unknown,
  retryAfter: string | null,
): ApiRequestError {
  const parsed = ApiErrorSchema.safeParse(json);
  const secs = retryAfter === null ? NaN : Number(retryAfter);
  const err = parsed.success
    ? new ApiRequestError(
        parsed.data.error.code,
        status,
        parsed.data.error.message,
        true,
        secs >= 0 ? secs * 1000 : null,
      )
    : new ApiRequestError(statusToCode(status), status, statusText);
  if (isDbDown(err)) noteDb(true);
  return err;
}

export function isApiError(e: unknown, code?: ClientErrorCode): e is ApiRequestError {
  return e instanceof ApiRequestError && (code === undefined || e.code === code);
}

/**
 * A 409 about the email (register / PATCH /v1/me / admin email edit): "This email is already used by another
 * account." Register can also 409 for an already-registered Team ID (whose message also mentions email), so this
 * compares with the exact shared message.
 */
export function isEmailTaken(e: unknown): boolean {
  return isApiError(e, 'conflict') && e.message === EMAIL_TAKEN_MESSAGE;
}

interface Parser<T> {
  parse(data: unknown): T;
}

function listOf<T>(item: Parser<T>): Parser<T[]> {
  return {
    parse(data) {
      if (!Array.isArray(data)) throw new Error('expected an array');
      return data.map((d: unknown) => item.parse(d));
    },
  };
}

export function nullable<T>(item: Parser<T>): Parser<T | null> {
  return { parse: (data) => (data === null ? null : item.parse(data)) };
}

/** A 403 on a Community write by a signed-in fan = suspended from posting. */
export function isBannedError(e: unknown): boolean {
  return isApiError(e) && e.status === 403;
}

const noContent: Parser<void> = { parse: () => undefined };

let unauthorizedHandler: (() => void) | null = null;
/** Called when an authenticated request comes back 401 (token revoked/expired). */
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

type Query = Record<string, string | number | undefined>;

interface RequestOptions {
  body?: unknown;
  query?: Query;
  signal?: AbortSignal | undefined;
  /**
   * A 401 here means "wrong credentials in the body" (e.g. the current password), not "session ended" — don't
   * clear the token or run the sign-out handler.
   */
  credentialCheck?: boolean;
  /**
   * Conditional GET (lib/versions.ts): the ETag of the copy we already hold, sent as If-None-Match. Only
   * `requestIfChanged` sends it (a bodiless 304 must never reach a parser).
   */
  etag?: string | null;
  /**
   * Revalidate instead of trusting a cached copy: no shared CDN copy (lib/cdn.ts — it may lag behind a version
   * change) and `cache: 'no-cache'`, so a browser-cached response is revalidated with its own ETag, never reused as is.
   */
  fresh?: boolean;
}

/** `requestIfChanged`: the server answered 304 — the copy we hold (its `etag`) is current. */
export const NOT_MODIFIED = 'not-modified' as const;
export type Changed<T> = { data: T; etag: string | null } | typeof NOT_MODIFIED;
/** What lib/versions.ts hands to a conditional fetch. */
export type Conditional = Pick<RequestOptions, 'etag' | 'fresh'>;

export async function request<T>(
  method: string,
  path: string,
  parser: Parser<T>,
  opts: RequestOptions = {},
): Promise<T> {
  const { res, token } = await send(method, path, { ...opts, etag: null });
  return finish(res, token, path, parser, opts);
}

/**
 * A conditional GET: sends If-None-Match with `opts.etag` (when given) and resolves to NOT_MODIFIED on a 304 —
 * the caller keeps the copy it has. Otherwise the parsed body and the response's ETag (CORS exposes it).
 */
export async function requestIfChanged<T>(
  path: string,
  parser: Parser<T>,
  opts: RequestOptions = {},
): Promise<Changed<T>> {
  const { res, token } = await send('GET', path, opts);
  if (res.status === 304) {
    if (DB_PATH.test(path)) noteDb(false);
    return NOT_MODIFIED;
  }
  const data = await finish(res, token, path, parser, opts);
  return { data, etag: res.headers.get('etag') };
}

async function send(
  method: string,
  path: string,
  opts: RequestOptions,
): Promise<{ res: Response; token: string | null }> {
  const url = new URL(API_BASE_URL + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const token = await tokenStore.get();
  const key = url.pathname + url.search;
  // Public JSON from the same-origin CDN on the Vercel web build (lib/cdn.ts) — shared, so never authenticated.
  const cdn = method === 'GET' && !opts.fresh ? cdnUrl(key) : null;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (token && !cdn) headers.authorization = `Bearer ${token}`;
  // Our own If-None-Match makes the browser bypass its HTTP cache for this request (Fetch spec), so a 304 reaches us.
  if (opts.etag) headers['if-none-match'] = opts.etag;
  // Never 'no-store': without our own ETag, 'no-cache' still lets the browser revalidate its copy (a bodiless 304).
  const cache: RequestCache | undefined = opts.fresh && !opts.etag ? 'no-cache' : undefined;

  let res: Response | null = null;
  // Already requested by the inline <head> script while the bundle was downloading (lib/earlyFetch.ts)?
  const early = method === 'GET' ? takeEarlyResponse(key, token) : null;
  if (early) res = await early.catch(() => null); // failed early → fetched normally below
  try {
    res ??= await fetch(cdn ?? url, {
      method,
      headers,
      body: opts.body === undefined ? null : JSON.stringify(opts.body),
      signal: opts.signal ?? null,
      ...(cache ? { cache } : {}),
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    if (!cdn) throw new ApiRequestError('network', 0, e instanceof Error ? e.message : 'network error');
    res = null; // the CDN path failed — fall back to the API below
  }

  // Safety net: if the same-origin CDN route fails or doesn't answer with JSON (e.g. a misrouted rewrite serving
  // the app's HTML), ask the API directly. Still unauthenticated: these paths are public.
  if (
    cdn &&
    (res === null ||
      (res.status !== 304 &&
        (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json'))))
  ) {
    try {
      res = await fetch(url, { method, headers, signal: opts.signal ?? null });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;
      throw new ApiRequestError('network', 0, e instanceof Error ? e.message : 'network error');
    }
  }
  if (res === null) throw new ApiRequestError('network', 0, 'network error');
  return { res, token };
}

async function finish<T>(
  res: Response,
  token: string | null,
  path: string,
  parser: Parser<T>,
  opts: RequestOptions,
): Promise<T> {
  if (res.status === 204) return parser.parse(undefined);

  let json: unknown = undefined;
  const text = await res.text();
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }

  if (!res.ok) {
    const err = errorOf(res.status, res.statusText, json, res.headers.get('retry-after'));
    // Only a real 401 ends the session — never a 5xx / 503 / network error (the user stays signed in, read-only).
    if (res.status === 401 && token && !opts.credentialCheck) {
      await tokenStore.clear();
      unauthorizedHandler?.();
    }
    throw err;
  }

  if (DB_PATH.test(path)) noteDb(false);
  try {
    return parser.parse(json);
  } catch (e) {
    console.error('API response failed contract validation', path, e);
    throw new ApiRequestError('invalid_response', res.status, 'invalid response');
  }
}

function statusToCode(status: number): ApiErrorCode {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 429:
      return 'rate_limited';
    case 502:
    case 503:
    case 504:
      return 'upstream_unavailable';
    default:
      return 'internal';
  }
}

export type Signal = { signal?: AbortSignal | undefined };

/** The typed REST client. One function per route in docs/API.md. */
export const api = {
  config: (o: Signal = {}): Promise<PublicConfig> => request('GET', '/v1/config', PublicConfigSchema, o),
  /** Memory-only version tokens of the feeds (lib/versions.ts): one tiny request instead of refetching each feed. */
  versions: (o: Signal = {}): Promise<Versions> => request('GET', '/v1/versions', VersionsSchema, o),

  /**
   * The version-gated feeds (lib/versions.ts), as conditional GETs: `c.etag` = the ETag of the copy we hold, and a
   * 304 resolves to NOT_MODIFIED. Same paths and queries as `config` / `news` / `newsFilters` / `stories` /
   * `community.posts` (the feed head) — earlyFetch.test.ts relies on that.
   */
  ifChanged: {
    config: (c: Conditional & Signal): Promise<Changed<PublicConfig>> =>
      requestIfChanged('/v1/config', PublicConfigSchema, c),
    news: (limit: number, filter: NewsFilter | null, c: Conditional & Signal): Promise<Changed<NewsPage>> =>
      requestIfChanged('/v1/news', NewsPageSchema, { ...c, query: { limit, filter: filter ?? undefined } }),
    newsFilters: (c: Conditional & Signal): Promise<Changed<NewsFilters>> =>
      requestIfChanged('/v1/news/filters', NewsFiltersSchema, c),
    stories: (c: Conditional & Signal): Promise<Changed<Stories>> =>
      requestIfChanged('/v1/news/stories', StoriesSchema, c),
    communityHead: (limit: number, c: Conditional & Signal): Promise<Changed<CommunityPage>> =>
      requestIfChanged('/v1/community/posts', CommunityPageSchema, { ...c, query: { limit } }),
  },

  register: (body: RegisterBody): Promise<AuthResponse> =>
    request('POST', '/v1/auth/register', AuthResponseSchema, { body }),
  /** Sign back in with the account's email + Team ID. 401 = no account with that pair (not "session ended"). */
  emailLogin: (body: EmailLoginBody): Promise<AuthResponse> =>
    request('POST', '/v1/auth/email-login', AuthResponseSchema, { body, credentialCheck: true }),
  adminLogin: (body: AdminLoginBody): Promise<AuthResponse> =>
    request('POST', '/v1/auth/admin-login', AuthResponseSchema, { body }),
  logout: (): Promise<void> => request('POST', '/v1/auth/logout', noContent),

  me: (o: Signal = {}): Promise<Me> => request('GET', '/v1/me', MeSchema, o),
  updateMe: (body: UpdateMeBody): Promise<Me> => request('PATCH', '/v1/me', MeSchema, { body }),
  /** DELETE /v1/me — permanent. 204; the token stops working immediately. 409 = the last admin. */
  deleteAccount: (body: DeleteAccountBody): Promise<void> => request('DELETE', '/v1/me', noContent, { body }),
  /** Public: who an admin invite is for (POST /v1/admin-invites/preview). 404 = unknown / used / expired / revoked. */
  adminInvitePreview: (token: string, o: Signal = {}): Promise<AdminInvitePreview> =>
    // POST with the token in the body, so it never lands in a URL / access log.
    request('POST', '/v1/admin-invites/preview', AdminInvitePreviewSchema, { ...o, body: { token } }),
  /** A signed-in user redeems an invite → the upgraded Me. 400 invalid · 409 already an admin. */
  redeemAdminInvite: (token: string): Promise<Me> =>
    request('POST', '/v1/me/admin-invite', MeSchema, { body: { token } }),

  bootstrap: (o: Signal = {}): Promise<Bootstrap> => request('GET', '/v1/fpl/bootstrap', BootstrapSchema, o),
  fixtures: (event: Gameweek, o: Signal = {}): Promise<Fixture[]> =>
    request('GET', '/v1/fpl/fixtures', listOf(FixtureSchema), { ...o, query: { event } }),
  /** The FPL match sheet: stat blocks + per-player points for one fixture. */
  fixtureDetail: (fixtureId: FplFixtureId, o: Signal = {}): Promise<FixtureDetail> =>
    request('GET', `/v1/fpl/fixtures/${fixtureId}`, FixtureDetailSchema, o),
  entry: (entryId: FplEntryId, o: Signal = {}): Promise<EntrySummary> =>
    request('GET', `/v1/fpl/entries/${entryId}`, EntrySummarySchema, o),
  picks: (entryId: FplEntryId, event: Gameweek | undefined, o: Signal = {}): Promise<EntryPicks> =>
    request('GET', `/v1/fpl/entries/${entryId}/picks`, EntryPicksSchema, { ...o, query: { event } }),
  entryLive: (entryId: FplEntryId, event: Gameweek | undefined, o: Signal = {}): Promise<EntryLive> =>
    request('GET', `/v1/fpl/entries/${entryId}/live`, EntryLiveSchema, { ...o, query: { event } }),

  standings: (page: number, o: Signal = {}): Promise<LeagueStandings> =>
    request('GET', '/v1/league/standings', LeagueStandingsSchema, { ...o, query: { page } }),
  /** Where the signed-in user's team sits in the league (page/rank null when it isn't in it). */
  leaguePosition: (o: Signal = {}): Promise<LeaguePosition> =>
    request('GET', '/v1/league/position', LeaguePositionSchema, o),
  liveLeague: (page: number, o: Signal = {}): Promise<LiveLeague> =>
    request('GET', '/v1/league/live', LiveLeagueSchema, { ...o, query: { page } }),
  captainBattle: (o: Signal = {}): Promise<CaptainBattle> =>
    request('GET', '/v1/captain-battle', CaptainBattleSchema, o),
  /**
   * Gameweek Roundup ("סיכום מחזור"). `event` omitted = the latest official GW. Public, but the `mine` captain row
   * is added for a signed-in fan (the bearer token goes along as on every call).
   */
  leagueRoundup: (event?: Gameweek, o: Signal = {}): Promise<GameweekRoundup> =>
    request('GET', '/v1/league/roundup', GameweekRoundupSchema, { ...o, query: { event } }),
  /** `filter` omitted = everything (the "All" chip). */
  news: (
    cursor: string | undefined,
    limit: number,
    o: Signal = {},
    filter?: NewsFilter | null,
  ): Promise<NewsPage> =>
    request('GET', '/v1/news', NewsPageSchema, {
      ...o,
      query: { cursor, limit, filter: filter ?? undefined },
    }),
  newsFilters: (o: Signal = {}): Promise<NewsFilters> =>
    request('GET', '/v1/news/filters', NewsFiltersSchema, o),
  stories: (o: Signal = {}): Promise<Stories> => request('GET', '/v1/news/stories', StoriesSchema, o),
  newsItem: (id: NewsItemId, o: Signal = {}): Promise<NewsItem> =>
    request('GET', `/v1/news/${encodeURIComponent(id)}`, NewsItemSchema, o),

  vapidPublicKey: (o: Signal = {}): Promise<string> =>
    request('GET', '/v1/push/vapid-public-key', VapidKeySchema, o).then((r) => r.publicKey),
  savePushSubscription: (body: WebPushSubscriptionBody): Promise<void> =>
    request('POST', '/v1/push/subscriptions', noContent, { body }),
  deletePushSubscription: (endpoint: string): Promise<void> =>
    request('DELETE', '/v1/push/subscriptions', noContent, { body: { endpoint } }),
  /** A test notification to the caller's own devices. */
  testPush: (): Promise<PushTestResult> =>
    request('POST', '/v1/push/test', PushTestResultSchema, { body: {} }),
  notificationPrefs: (o: Signal = {}): Promise<NotificationPrefs> =>
    request('GET', '/v1/me/notification-prefs', NotificationPrefsSchema, o),
  saveNotificationPrefs: (body: NotificationPrefs): Promise<NotificationPrefs> =>
    request('PUT', '/v1/me/notification-prefs', NotificationPrefsSchema, { body }),

  admin: {
    integrations: (o: Signal = {}): Promise<IntegrationList> =>
      request('GET', '/v1/admin/integrations', IntegrationListSchema, o),
    updateIntegration: (id: IntegrationId, body: IntegrationUpdateBody): Promise<IntegrationStatus> =>
      request('PUT', `/v1/admin/integrations/${id}`, IntegrationStatusSchema, { body }),
    syncIntegration: (id: IntegrationId): Promise<IntegrationStatus> =>
      request('POST', `/v1/admin/integrations/${id}/sync`, IntegrationStatusSchema),
    instagramConnectUrl: (): Promise<string> =>
      request('GET', '/v1/admin/integrations/instagram/connect-url', OAuthStartSchema).then((r) => r.url),
    disconnectInstagram: (): Promise<void> =>
      request('DELETE', '/v1/admin/integrations/instagram', noContent),
    postNews: (body: AdminNewsBody): Promise<NewsItem> =>
      request('POST', '/v1/admin/news', NewsItemSchema, { body }),
    hideNews: (id: NewsItemId): Promise<void> =>
      request('DELETE', `/v1/admin/news/${encodeURIComponent(id)}`, noContent),
    push: (body: AdminPushBody): Promise<AdminPushResult> =>
      request('POST', '/v1/admin/push', AdminPushResultSchema, { body }),
    pushHealth: (o: Signal = {}): Promise<AdminPushHealth> =>
      request('GET', '/v1/admin/push/health', AdminPushHealthSchema, o),
    settings: (o: Signal = {}): Promise<AdminSettings> =>
      request('GET', '/v1/admin/settings', AdminSettingsSchema, o),
    saveSettings: (body: AdminSettings): Promise<AdminSettings> =>
      request('PUT', '/v1/admin/settings', AdminSettingsSchema, { body }),
    admins: (o: Signal = {}): Promise<AdminAccount[]> =>
      request('GET', '/v1/admin/admins', listOf(AdminAccountSchema), o),
    createAdmin: (body: CreateAdminBody): Promise<AdminAccount> =>
      request('POST', '/v1/admin/admins', AdminAccountSchema, { body }),

    reports: (o: Signal = {}): Promise<ReportGroup[]> =>
      request('GET', '/v1/admin/reports', ReportListSchema, { ...o, query: { status: 'open' } }).then(
        (r) => r.items,
      ),
    resolveReport: (targetId: string, action: ResolveAction): Promise<void> =>
      request('POST', `/v1/admin/reports/${encodeURIComponent(targetId)}/resolve`, noContent, {
        body: { action },
      }),
    users: (query: string, o: Signal = {}): Promise<AdminUser[]> =>
      request('GET', '/v1/admin/users', AdminUserListSchema, {
        ...o,
        query: { query: query || undefined },
      }).then((r) => r.items),
    ban: (id: UserId, reason: string): Promise<void> =>
      request('POST', `/v1/admin/users/${encodeURIComponent(id)}/ban`, noContent, { body: { reason } }),
    /** Fix a user's sign-in email (null clears it); returns the updated user. 409 = taken. */
    setUserEmail: (id: UserId, body: AdminUserEmailBody): Promise<AdminUser> =>
      request('PUT', `/v1/admin/users/${encodeURIComponent(id)}/email`, AdminUserSchema, { body }),
    unban: (id: UserId): Promise<void> =>
      request('DELETE', `/v1/admin/users/${encodeURIComponent(id)}/ban`, noContent),
    hiddenNews: (o: Signal = {}): Promise<HiddenNewsList> =>
      request('GET', '/v1/admin/news/hidden', HiddenNewsListSchema, o),
    restoreNews: (id: NewsItemId): Promise<void> =>
      request('POST', `/v1/admin/news/${encodeURIComponent(id)}/restore`, noContent),

    invites: (o: Signal = {}): Promise<AdminInvite[]> =>
      request('GET', '/v1/admin/invites', AdminInviteListSchema, o).then((r) => r.items),
    createInvite: (body: CreateAdminInviteBody): Promise<AdminInviteCreated> =>
      request('POST', '/v1/admin/invites', AdminInviteCreatedSchema, { body }),
    revokeInvite: (id: string): Promise<void> =>
      request('DELETE', `/v1/admin/invites/${encodeURIComponent(id)}`, noContent),

    broadcastTargets: (o: Signal = {}): Promise<BroadcastTargetsStatus> =>
      request('GET', '/v1/admin/broadcast/targets', BroadcastTargetsStatusSchema, o),
    broadcast: (body: BroadcastBody): Promise<BroadcastResult> =>
      request('POST', '/v1/admin/broadcast', BroadcastResultSchema, { body }),
    broadcasts: (o: Signal = {}): Promise<BroadcastHistory> =>
      request('GET', '/v1/admin/broadcasts', BroadcastHistorySchema, o),
    /** 204 · 401 = the current password is wrong (the session itself stays valid). */
    changePassword: (body: ChangePasswordBody): Promise<void> =>
      request('POST', '/v1/admin/me/password', noContent, { body, credentialCheck: true }),
  },

  community: {
    posts: (
      q: { cursor?: string | undefined; limit: number; authorId?: UserId | undefined },
      o: Signal = {},
    ): Promise<CommunityPage> =>
      request('GET', '/v1/community/posts', CommunityPageSchema, {
        ...o,
        query: { cursor: q.cursor, limit: q.limit, authorId: q.authorId },
      }),
    post: (id: PostId, o: Signal = {}): Promise<CommunityPost> =>
      request('GET', `/v1/community/posts/${encodeURIComponent(id)}`, CommunityPostSchema, o),
    create: (body: CreatePostBody): Promise<CommunityPost> =>
      request('POST', '/v1/community/posts', CommunityPostSchema, { body }),
    remove: (id: PostId): Promise<void> =>
      request('DELETE', `/v1/community/posts/${encodeURIComponent(id)}`, noContent),
    like: (id: PostId, liked: boolean): Promise<LikeResult> =>
      request(
        liked ? 'PUT' : 'DELETE',
        `/v1/community/posts/${encodeURIComponent(id)}/like`,
        LikeResultSchema,
      ),
    comments: (id: PostId, cursor: string | undefined, o: Signal = {}): Promise<CommentPage> =>
      request('GET', `/v1/community/posts/${encodeURIComponent(id)}/comments`, CommentPageSchema, {
        ...o,
        query: { cursor },
      }),
    comment: (id: PostId, body: CreateCommentBody): Promise<Comment> =>
      request('POST', `/v1/community/posts/${encodeURIComponent(id)}/comments`, CommentSchema, { body }),
    removeComment: (id: CommentId): Promise<void> =>
      request('DELETE', `/v1/community/comments/${encodeURIComponent(id)}`, noContent),
    reportPost: (id: PostId, body: ReportBody): Promise<void> =>
      request('POST', `/v1/community/posts/${encodeURIComponent(id)}/report`, noContent, { body }),
    blocks: (o: Signal = {}): Promise<BlockedUser[]> =>
      request('GET', '/v1/community/blocks', BlockListSchema, o).then((r) => r.items),
    block: (id: UserId, blocked: boolean): Promise<void> =>
      request(blocked ? 'PUT' : 'DELETE', `/v1/community/blocks/${encodeURIComponent(id)}`, noContent),
    reportComment: (id: CommentId, body: ReportBody): Promise<void> =>
      request('POST', `/v1/community/comments/${encodeURIComponent(id)}/report`, noContent, { body }),
  },

  /** POST /v1/uploads (multipart "file"), with upload progress (uploadFile). */
  upload: (
    file: Blob,
    opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {},
  ): Promise<UploadResponse> => uploadFile('/v1/uploads', file, UploadResponseSchema, opts),
};

/**
 * A multipart POST (field "file"). XMLHttpRequest rather than fetch because only XHR reports upload progress. Same
 * error model as `request()`: rejects with ApiRequestError (413 / 415 keep their status).
 */
export function uploadFile<T>(
  path: string,
  file: Blob,
  parser: Parser<T>,
  opts: { onProgress?: (fraction: number) => void; signal?: AbortSignal | undefined } = {},
): Promise<T> {
  return tokenStore.get().then(
    (token) =>
      new Promise<T>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', API_BASE_URL + path);
        xhr.setRequestHeader('accept', 'application/json');
        if (token) xhr.setRequestHeader('authorization', `Bearer ${token}`);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
        };
        xhr.onerror = () => reject(new ApiRequestError('network', 0, 'network error'));
        xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
        xhr.onload = () => {
          let json: unknown = undefined;
          try {
            json = xhr.responseText ? JSON.parse(xhr.responseText) : undefined;
          } catch {
            json = undefined;
          }
          if (xhr.status < 200 || xhr.status >= 300) {
            if (xhr.status === 401 && token) {
              void tokenStore.clear().then(() => unauthorizedHandler?.());
            }
            // No Retry-After here: reading a header CORS doesn't expose makes XHR log an error.
            reject(errorOf(xhr.status, xhr.statusText, json, null));
            return;
          }
          try {
            resolve(parser.parse(json));
          } catch (e) {
            console.error('API response failed contract validation', path, e);
            reject(new ApiRequestError('invalid_response', xhr.status, 'invalid response'));
          }
        };
        opts.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
        const form = new FormData();
        form.append('file', file, file instanceof File ? file.name : 'image');
        xhr.send(form);
      }),
  );
}
