import compress from '@fastify/compress';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import type { ApiError, ApiErrorCode } from '@fant/shared';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { ZodError } from 'zod';
import { createAuth } from './auth/session.js';
import { systemClock, type AppConfig, type AppContext, type Clock, type RateLimitConfig } from './context.js';
import { ApiHttpError } from './errors.js';
import { isFplNotFound, isFplUnavailable } from './fplErrors.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { captainBattleRoutes } from './routes/captainBattle.js';
import { configRoutes } from './routes/config.js';
import { fplRoutes } from './routes/fpl.js';
import { leagueRoutes } from './routes/league.js';
import { meRoutes } from './routes/me.js';
import { roundupRoutes } from './routes/roundup.js';
import { redactUrl, withSafeLogging } from './logging.js';
import { formatZodIssues } from './validate.js';
import { realIntegrations, type IntegrationFactories } from './integrations/factories.js';
import { JOBS } from './jobs/index.js';
import { JobRunner } from './jobs/runner.js';
import type { Job } from './jobs/types.js';
import { createMediaUrlMapper } from './media/publicUrl.js';
import { LocalDiskMediaStore, type MediaStore } from './media/store.js';
import type { PushProvider } from './push/provider.js';
import { PushAudience } from './push/audience.js';
import { PushBatchRecorder } from './push/stats.js';
import { DbActivity, trackPrisma, withDbCause } from './perf/dbActivity.js';
import { BurstRiders } from './perf/riders.js';
import { AppSnapshots, BootReconciler } from './perf/snapshot.js';
import { UsagePersistence } from './perf/usagePersistence.js';
import { FeedVersions } from './perf/versions.js';
import { WriteBehind } from './perf/writeBehind.js';
import { DRIFT_TTL_MS } from './perf/drift.js';
import { versionRoutes } from './routes/versions.js';
import { DB_RETRY_AFTER_SECONDS, DbCircuit, DbUnavailableError, isDbUnavailableError } from './db/outage.js';
import { SettingsFallback } from './settingsFallback.js';
import { HotData } from './perf/hotData.js';
import { registerConditionalGet } from './perf/http.js';
import { COMPRESS_THRESHOLD_BYTES } from './perf/hotCache.js';
import { MAX_UPLOAD_BYTES } from './community/images.js';
import { cachedUserRateLimitKey, userRateLimitKey } from './community/guard.js';
import { adminBroadcastRoutes } from './routes/adminBroadcast.js';
import { adminCommunityRoutes } from './routes/adminCommunity.js';
import { adminInviteRoutes } from './routes/adminInvites.js';
import { adminNewsRoutes } from './routes/adminNews.js';
import { blockRoutes } from './routes/blocks.js';
import { communityRoutes } from './routes/community.js';
import { communityCaptainRoutes } from './routes/communityCaptain.js';
import { fplLadCaptainRoutes } from './routes/fplLadCaptain.js';
import { uploadRoutes } from './routes/uploads.js';
import { avatarRoutes } from './routes/avatar.js';
import { integrationRoutes } from './routes/integrations.js';
import { internalRoutes } from './routes/internal.js';
import { newsRoutes } from './routes/news.js';
import { pushRoutes } from './routes/push.js';
import type { FplService } from '@fant/fpl';
import type { PrismaClient } from '@prisma/client';

declare module 'fastify' {
  interface FastifyInstance {
    /** Background job runner (scheduler, cron tick, admin "sync now"; tests call it directly). */
    jobs: JobRunner;
    /** Shared hot responses + the live pre-warmer (started by boot.ts). */
    hot: HotData;
    /** DB activity tracker (query count, Neon awake-time estimate). */
    db: DbActivity;
    /** DB outage circuit (in memory, never queries): /health reports `status().db`. */
    dbStatus: DbCircuit;
    /** Write-behind queue (likes, votes, prefs, session touches). */
    writeBehind: WriteBehind;
    /** The encrypted boot snapshot (restored by buildApp when enabled; written on close and every 15 min). */
    snapshots: AppSnapshots;
    /** Feed versions behind the strong ETags and GET /v1/versions. */
    versions: FeedVersions;
    /** The post-boot reconcile (rider). */
    reconciler: BootReconciler;
  }
}

export interface AppDeps {
  prisma: PrismaClient;
  fpl: FplService;
  config: AppConfig;
  clock?: Clock;
  logger?: FastifyServerOptions['logger'];
  /** Platform layer; defaults to the real @fant/integrations functions. Tests override pieces. */
  integrations?: Partial<IntegrationFactories>;
  /** fetch for integrations + media downloads (default: global fetch). */
  fetch?: typeof fetch;
  /** null/undefined = push disabled (no VAPID keys). */
  push?: PushProvider | null;
  /** Default: LocalDiskMediaStore in ./.media. */
  media?: MediaStore;
  /** Job registry override (tests). */
  jobs?: readonly Job[];
}

const DEFAULT_RATE_LIMIT: RateLimitConfig = {
  // A user polling every live screen at once makes ~15 requests a minute; 600 leaves room for bursts.
  globalMax: 600,
  // Anonymous traffic shares carrier/stadium IPs (CGNAT): a generous per-IP ceiling, real limits are per user.
  anonymousMax: 1200,
  authMax: 10,
  writeMax: 30,
  timeWindowMs: 60_000,
  postsPerHour: 10,
  commentsPerHour: 60,
  uploadsPerHour: 30,
  broadcastsPerHour: 30,
  invitesPerHour: 20,
  pushTestsPer10Min: 5,
};

const HOUR_MS = 60 * 60 * 1000;

const STATUS_CODES: Record<number, ApiErrorCode> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  429: 'rate_limited',
};

function body(code: ApiErrorCode, message: string): ApiError {
  return { error: { code, message } };
}

function statusOf(err: unknown): number | null {
  if (typeof err === 'object' && err !== null && 'statusCode' in err) {
    const status = (err as { statusCode: unknown }).statusCode;
    if (typeof status === 'number') return status;
  }
  return null;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const clock = deps.clock ?? systemClock;
  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  // Every query the app sends is counted (DB activity / Neon awake-time estimate). Test setup code keeps using
  // its own untracked client.
  const db = new DbActivity(() => clock.now().getTime());
  // DB outage mode (db/outage.ts): a connection failure opens the circuit, Prisma calls then fail fast.
  const dbCircuit = new DbCircuit(() => clock.now().getTime());
  const prisma = trackPrisma(deps.prisma, db, dbCircuit);
  const versions = new FeedVersions();
  const writeBehind = new WriteBehind({
    prisma,
    now: () => clock.now().getTime(),
    isAwake: () => db.isAwake(),
    isDbDown: () => dbCircuit.isRefusing,
    flushEveryMs: deps.config.writeBehindFlushMs ?? null,
  });
  const riders = new BurstRiders();
  const settingsFallback = new SettingsFallback({
    json: deps.config.settingsFallback ?? null,
    snapshotFile: deps.config.settingsSnapshotFile ?? null,
    onWarn: (message, err) => app.log.warn({ err }, message),
  });
  const ctx: AppContext = {
    prisma,
    fpl: deps.fpl,
    clock,
    config: deps.config,
    integrations: { ...realIntegrations, ...deps.integrations },
    integrationCtx: { fetch: fetchImpl, now: () => clock.now().getTime() },
    fetch: fetchImpl,
    push: deps.push ?? null,
    pushStats: new PushBatchRecorder(),
    audience: new PushAudience(),
    media:
      deps.media ?? new LocalDiskMediaStore('./.media', deps.config.apiPublicUrl ?? 'http://localhost:4000'),
    mediaUrl: createMediaUrlMapper(deps.config.mediaOriginBaseUrl, deps.config.mediaPublicBaseUrl),
    hot: new HotData({
      prisma,
      fpl: deps.fpl,
      clock,
      fallback: settingsFallback,
      isDbDown: () => dbCircuit.isDown,
      versions,
    }),
    db,
    dbCircuit,
    settingsFallback,
    forgetUser: () => undefined,
    writeBehind,
    versions,
    riders,
  };
  ctx.hot.community.setFlush((prefix) => writeBehind.flushFor(prefix));
  const limits: RateLimitConfig = { ...DEFAULT_RATE_LIMIT, ...deps.config.rateLimit };

  const app = Fastify({
    // Every logger gets the safe `req` serializer (no query strings, no invite tokens in URLs).
    logger: withSafeLogging(deps.logger),
    trustProxy: deps.config.trustProxy ?? false,
    bodyLimit: 256 * 1024,
  });

  // Wake attribution (perf/dbActivity.ts): every query a request causes is tagged with its route.
  app.addHook('onRequest', (request, _reply, done) => {
    withDbCause(`${request.method} ${routePath(request)}`, done);
  });

  // Accept an empty JSON body (e.g. POST /v1/auth/logout from a fetch wrapper that always sets the header).
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, raw, done) => {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    if (text.trim() === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text) as unknown);
    } catch {
      done(new ApiHttpError(400, 'bad_request', 'Request body is not valid JSON'), undefined);
    }
  });

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof ApiHttpError) {
      return reply.code(err.statusCode).send(body(err.code, err.message));
    }
    if (err instanceof ZodError) {
      return reply.code(400).send(body('bad_request', formatZodIssues(err.issues)));
    }
    if (err instanceof DbUnavailableError || isDbUnavailableError(err)) {
      // A raw connection error that didn't pass through the guarded client (e.g. a transaction's connect) opens
      // the circuit too. Never cached anywhere (a CDN must not keep the outage), never a 401 (clients keep their
      // session). Only real connection errors are logged; the circuit logs the outage itself once.
      if (!(err instanceof DbUnavailableError)) {
        dbCircuit.failed(err);
        request.log.warn({ err }, 'database unavailable');
      }
      return reply
        .code(503)
        .header('retry-after', String(DB_RETRY_AFTER_SECONDS))
        .header('cache-control', 'no-store')
        .removeHeader('etag')
        .send(body('upstream_unavailable', 'Database temporarily unavailable'));
    }
    if (isFplNotFound(err)) {
      return reply.code(404).send(body('not_found', 'That FPL resource does not exist'));
    }
    if (isFplUnavailable(err)) {
      request.log.warn({ err }, 'FPL upstream unavailable');
      return reply
        .code(503)
        .send(
          body('upstream_unavailable', 'Fantasy Premier League is not responding right now. Try again soon.'),
        );
    }
    const status = statusOf(err);
    if (status !== null && status >= 400 && status < 500) {
      const message = err instanceof Error ? err.message : 'Bad request';
      return reply.code(status).send(body(STATUS_CODES[status] ?? 'bad_request', message));
    }
    request.log.error({ err }, 'unhandled error');
    return reply.code(500).send(body('internal', 'Something went wrong on our side'));
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send(body('not_found', `Route ${request.method} ${redactUrl(request.url)} not found`));
  });

  const origins = deps.config.corsOrigins;
  await app.register(cors, {
    origin: origins.includes('*') ? true : origins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'If-None-Match'],
    // The web app reads Retry-After on 503 `upstream_unavailable` (DB outage) to avoid retrying too soon, and the
    // ETag of feed responses (sent back as If-None-Match for a bodiless 304 from memory).
    exposedHeaders: ['Retry-After', 'ETag'],
    maxAge: 86_400,
  });

  const jobsRef: { current: JobRunner | null } = { current: null };
  ctx.hot.setLogger(app.log);
  writeBehind.setLogger(app.log);
  riders.setLogger(app.log);
  app.decorate('writeBehind', writeBehind);
  app.decorate('versions', versions);

  // Queued fan writes are saved before anything that writes for real (the database wakes for it anyway) or reads
  // admin views of the same data (tallies, users): one burst, and the database's truth includes them.
  app.addHook('preHandler', async (request) => {
    if (writeBehind.size === 0) return;
    const path = routePath(request);
    const write = request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS';
    // Not the cron tick (POST /internal/jobs/tick): it only queries when a job has work, and the runner flushes
    // before every job run anyway.
    if (path.startsWith('/internal/')) return;
    if ((write && request.routeOptions.config.cachedAuth !== true) || /^\/v1\/admin\//.test(path)) {
      await writeBehind.flush();
    }
  });
  app.decorate('hot', ctx.hot);
  app.decorate('db', db);
  dbCircuit.setLogger(app.log);
  app.decorate('dbStatus', dbCircuit);

  // Any successful admin write (settings, captain battle, integrations, news moderation) can change the shared
  // hot responses: drop them before the response goes out, so the admin's next read is already fresh.
  // Paths are matched on the route that handled the request (Fastify decodes `%63ommunity` before routing).
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'GET' || request.method === 'HEAD') return payload;
    const path = routePath(request);
    if (reply.statusCode < 400 && /^\/v1\/(admin|integrations)\//.test(path)) {
      // Only the feeds the write can affect are re-read (and their versions move only if the body changed).
      if (CONFIG_WRITES.test(path)) ctx.hot.invalidateConfig();
      if (NEWS_WRITES.test(path)) ctx.hot.invalidateNews();
      // The job runner's cached settings / integration rows (its DB-free checks read them).
      jobsRef.current?.invalidateCaches();
    }
    // Community, profile and moderation writes can change the community feed head or the captain vote (posts,
    // likes, comments, names, avatars, roles, bans, account deletion): their in-memory copies are re-read on the
    // next poll, which is answered from memory until then (community/cache.ts).
    if (
      // A 5xx may follow a committed write (e.g. a failed image purge after a delete); 4xx changed nothing.
      (reply.statusCode < 400 || reply.statusCode >= 500) &&
      changesCommunity(path) &&
      // Write-behind routes keep the in-memory copies current themselves (no re-read from the database).
      request.routeOptions.config.cachedAuth !== true
    ) {
      ctx.hot.invalidateCommunity();
    }
    return payload;
  });

  // ETag + 304 for every JSON GET (before compression, so it hashes the JSON). Hot routes set their own.
  registerConditionalGet(app);
  // Dynamic responses ≥ 1 KB. Hot responses arrive precompressed (once per body) and are passed through.
  await app.register(compress, {
    global: true,
    threshold: COMPRESS_THRESHOLD_BYTES,
    encodings: ['br', 'gzip'],
  });

  const auth = createAuth(ctx);
  ctx.forgetUser = (userId) => {
    auth.forgetUser(userId);
    ctx.hot.community.forgetViewer(userId);
  };
  // Polling from 150 phones must never trip the global limit: a signed-in request counts against its user (CGNAT
  // puts whole carriers / a pub's Wi-Fi behind one IP). The key never costs a DB query: it uses the session cache
  // only, so public routes (config, bootstrap, fixtures, news, league…) don't resolve the session at all; a token
  // not cached yet counts per IP until a route that needs the user resolves it.
  await app.register(rateLimit, {
    global: true,
    max: async (_request, key) => (key.startsWith('user:') ? limits.globalMax : limits.anonymousMax),
    keyGenerator: cachedUserRateLimitKey(auth),
    timeWindow: limits.timeWindowMs,
    errorResponseBuilder: (_request, context) =>
      new ApiHttpError(429, 'rate_limited', `Too many requests — try again in ${context.after}`),
  });

  // Only POST /v1/uploads and POST /v1/me/avatar read multipart; the per-request limits there are the real ones.
  await app.register(multipart, {
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, parts: 6 },
  });

  const strictLimit = { max: limits.authMax, timeWindow: limits.timeWindowMs };
  const writeLimit = { max: limits.writeMax, timeWindow: limits.timeWindowMs };
  // Community writes are limited per account (not per IP: a whole stadium can share one IP).
  const perUser = userRateLimitKey(auth);
  const communityLimits = {
    posts: { max: limits.postsPerHour, timeWindow: HOUR_MS, keyGenerator: perUser },
    comments: { max: limits.commentsPerHour, timeWindow: HOUR_MS, keyGenerator: perUser },
    writes: { ...writeLimit, keyGenerator: perUser },
  };
  const uploadLimit = { max: limits.uploadsPerHour, timeWindow: HOUR_MS, keyGenerator: perUser };
  const broadcastLimit = { max: limits.broadcastsPerHour, timeWindow: HOUR_MS, keyGenerator: perUser };
  const jobs = new JobRunner(ctx, deps.jobs ?? JOBS, app.log);
  jobsRef.current = jobs;
  app.decorate('jobs', jobs);
  ctx.pushStats.setLogger(app.log);

  configRoutes(app, ctx);
  meRoutes(app, ctx, auth, communityLimits.writes, strictLimit);
  authRoutes(app, ctx, auth, strictLimit);
  fplRoutes(app, ctx);
  leagueRoutes(app, ctx, auth);
  roundupRoutes(app, ctx, auth);
  captainBattleRoutes(app, ctx, auth);
  adminRoutes(app, ctx, auth, strictLimit);
  newsRoutes(app, ctx);
  pushRoutes(app, ctx, auth, writeLimit, {
    max: limits.pushTestsPer10Min,
    timeWindow: 10 * 60 * 1000,
    keyGenerator: perUser,
  });
  integrationRoutes(app, ctx, auth, jobs);
  adminNewsRoutes(app, ctx, auth);
  communityRoutes(app, ctx, auth, communityLimits);
  communityCaptainRoutes(app, ctx, auth, communityLimits.writes);
  fplLadCaptainRoutes(app, ctx, auth);
  blockRoutes(app, ctx, auth, communityLimits.writes);
  uploadRoutes(app, ctx, auth, uploadLimit);
  avatarRoutes(app, ctx, auth, uploadLimit);
  adminCommunityRoutes(app, ctx, auth);
  adminBroadcastRoutes(app, ctx, auth, broadcastLimit);
  adminInviteRoutes(app, ctx, auth, {
    create: { max: limits.invitesPerHour, timeWindow: HOUR_MS, keyGenerator: perUser },
    preview: strictLimit,
  });
  internalRoutes(app, ctx, jobs);
  versionRoutes(app, ctx, auth);

  // ---- background riders (end of every scheduler / cron tick), boot snapshot, post-boot reconcile ----
  const snapshots = new AppSnapshots({
    ctx,
    auth,
    runner: jobs,
    enabled: deps.config.snapshots?.enabled === true,
  });
  snapshots.setLogger(app.log);
  app.decorate('snapshots', snapshots);
  const reconciler = new BootReconciler(
    ctx,
    jobs,
    auth,
    ctx.hot.drift.startedAt,
    () => snapshots.lastRestore,
    () => app.log,
  );
  app.decorate('reconciler', reconciler);
  const usage = new UsagePersistence(ctx);
  riders.add('write-behind', () => writeBehind.tick());
  riders.add('reconcile', ({ now, awake }) => reconciler.maybeRun(now, awake).then(() => undefined));
  riders.add('sessions', async ({ now, awake }) => {
    // Cached sessions are re-checked against the database every ~6 h, only while it is awake anyway.
    if (!awake || reconciler.pending || dbCircuit.isRefusing) return;
    if (auth.staleCount(now - DRIFT_TTL_MS) > 0) await auth.revalidate(now - DRIFT_TTL_MS);
  });
  riders.add('usage', ({ now, awake }) => usage.maybePersist(now, awake));
  riders.add('snapshot', ({ now }) => snapshots.maybeWrite(now));

  // Graceful shutdown (Render sends SIGTERM on deploy; boot.ts closes the app): save the queued fan writes, then
  // write the snapshot so the next boot starts without the database.
  app.addHook('onClose', async () => {
    await writeBehind.close();
    try {
      await snapshots.write({ clean: true, force: true });
    } catch (err) {
      app.log.warn({ err }, 'boot snapshot write on shutdown failed');
    }
  });

  if (snapshots.enabled) {
    await withDbCause('boot', () => snapshots.restore());
    await snapshots.claim();
  }

  return app;
}

/**
 * Admin writes that can change GET /v1/config (settings, league, socials, assistant, the captain battle and the
 * community captain shown in it, integrations' public links), and those that can change the news feed (moderation,
 * an integration sync / reconnect, a broadcast). Anything else (admins, invites, push, reports, users, password)
 * leaves both feeds alone.
 */
const CONFIG_WRITES =
  /^\/v1\/(admin\/(settings|captain-battle|community-captain|fpl-lad-captain|integrations)|integrations)(\/|$)/;
const NEWS_WRITES = /^\/v1\/(admin\/(news|integrations|broadcast)|integrations)(\/|$)/;

/**
 * The path pattern of the route that handled `request` (e.g. `/v1/community/posts/:id`): Fastify routes on the
 * decoded path, so the raw `request.url` may be spelled differently (`/v1/%63ommunity/posts`). Unrouted requests
 * (404s) fall back to the decoded pathname.
 */
export function routePath(request: FastifyRequest): string {
  const pattern = request.routeOptions.url;
  if (pattern !== undefined && pattern !== '') return pattern;
  const raw = request.url.split('?', 1)[0] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Admin writes that can't change anything the community feed or vote tally shows (the vote route and the captain
 * result drop the tally themselves). Everything else under these prefixes invalidates: when in doubt, invalidate.
 */
const COMMUNITY_NEUTRAL_WRITES =
  /^\/v1\/(admin\/(settings|news|push|integrations|invites|captain-battle|community-captain|fpl-lad-captain|broadcast|me\/password)|admin-invites\/|community-captain$|me\/notification-prefs$)/;

/** Whether a successful (or 5xx) non-GET to `path` may have changed the community feed head or vote tally. */
export function changesCommunity(path: string): boolean {
  return /^\/v1\/(community|me|admin)([/-]|$)/.test(path) && !COMMUNITY_NEUTRAL_WRITES.test(path);
}
