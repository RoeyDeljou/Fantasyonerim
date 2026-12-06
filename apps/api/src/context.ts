import type { PrismaClient } from '@prisma/client';
import type { FplService } from '@fant/fpl';
import type { IntegrationContext } from '@fant/integrations';
import type { IntegrationFactories } from './integrations/factories.js';
import type { MediaUrlMapper } from './media/publicUrl.js';
import type { MediaStore } from './media/store.js';
import type { DbCircuit } from './db/outage.js';
import type { DbActivity } from './perf/dbActivity.js';
import type { HotData } from './perf/hotData.js';
import type { BurstRiders } from './perf/riders.js';
import type { FeedVersions } from './perf/versions.js';
import type { WriteBehind } from './perf/writeBehind.js';
import type { PushAudience } from './push/audience.js';
import type { PushProvider } from './push/provider.js';
import type { PushBatchRecorder } from './push/stats.js';
import type { SettingsFallback, SettingsFallbackJson } from './settingsFallback.js';

/** Injected clock so tests control session expiry and timestamps. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export interface RateLimitConfig {
  /** Requests per window for every route: per signed-in user (valid bearer token), else per IP. */
  globalMax: number;
  /** Ceiling per IP for anonymous requests (no valid token). Mobile carriers put many users behind one IP. */
  anonymousMax: number;
  /** Requests per window per IP for register / email-login / admin-login. */
  authMax: number;
  /** Requests per window for other writes (push subscriptions/devices, likes, reports; per user when signed in). */
  writeMax: number;
  timeWindowMs: number;
  /** Community posts per user per hour. */
  postsPerHour: number;
  /** Community comments per user per hour. */
  commentsPerHour: number;
  /** Image uploads per user per hour. */
  uploadsPerHour: number;
  /** Admin live broadcasts per admin per hour. */
  broadcastsPerHour: number;
  /** Admin invite links created per admin per hour. */
  invitesPerHour: number;
  /** POST /v1/push/test per user per 10 minutes. */
  pushTestsPer10Min: number;
}

export interface MetaAppConfig {
  appId: string;
  appSecret: string;
}

export interface AppConfig {
  /** Allowed CORS origins; ["*"] allows any (refused in production by env validation). */
  corsOrigins: string[];
  /** 32-byte AES-256-GCM key (SECRETS_KEY). */
  secretsKey: Buffer;
  trustProxy?: boolean;
  rateLimit?: Partial<RateLimitConfig>;
  /** Guards POST /internal/jobs/tick; unset → 503. */
  cronSecret?: string | null;
  /** VAPID public key served to browsers; unset → push disabled (503 on the key route). */
  vapidPublicKey?: string | null;
  /** Meta app for the Instagram OAuth connect flow; unset → 503 on connect-url. */
  meta?: MetaAppConfig | null;
  /** Public base URL of this API (OAuth redirect URI). */
  apiPublicUrl?: string | null;
  /** Public base URL of the web app (OAuth callback redirects here). */
  webAppUrl?: string | null;
  /** Base of the URLs the MediaStore returns (S3_PUBLIC_BASE_URL), as stored in the DB. */
  mediaOriginBaseUrl?: string | null;
  /**
   * Base clients load media from (MEDIA_PUBLIC_BASE_URL, the web app's cached `/media` rewrite). Stored URLs under
   * `mediaOriginBaseUrl` are served under this base instead. Unset → stored URLs are served as-is.
   */
  mediaPublicBaseUrl?: string | null;
  /**
   * `quietHours` [start, end) in Asia/Jerusalem local hours: due jobs run at most every 30 min (and the image
   * back-fill not at all). null = no quiet hours. Nothing keeps the database awake (docs/PERFORMANCE.md).
   */
  keepAlive?: { quietHours: readonly [number, number] | null };
  /** SETTINGS_FALLBACK_JSON: the settings used while the database is down and no last-known copy exists. */
  settingsFallback?: SettingsFallbackJson | null;
  /**
   * The daily encrypted database backup (jobs/backup.ts) to the MediaStore under `backups/`. null/unset = off
   * (tests, local dev without S3). `auto` = daily while the export is small, weekly once it would use more than
   * ~10 % of Neon's monthly transfer; `daily` / `weekly` = fixed.
   */
  backups?: { mode: 'auto' | 'daily' | 'weekly' } | null;
  /** Where the last-known settings are persisted for DB outage mode (boot: under the OS temp dir); null = off. */
  settingsSnapshotFile?: string | null;
  /**
   * The encrypted boot snapshot of the in-memory state in the MediaStore (perf/snapshot.ts): restored at boot,
   * written on shutdown and every 15 min when dirty. null/unset = off (local dev, tests without object storage).
   */
  snapshots?: { enabled: boolean } | null;
  /** Write-behind deadline while the database sleeps (perf/writeBehind.ts; default 5 min). */
  writeBehindFlushMs?: number | null;
  /** The deployed code's id (RENDER_GIT_COMMIT): job memos in a snapshot are only restored by the same code. */
  codeVersion?: string | null;
}

/** Everything a route or job needs. Built once in buildApp and passed to each module. */
export interface AppContext {
  prisma: PrismaClient;
  fpl: FplService;
  clock: Clock;
  config: AppConfig;
  /** @fant/integrations entry points (fakes in tests). */
  integrations: IntegrationFactories;
  /** `{ fetch, now }` handed to every integration call. */
  integrationCtx: IntegrationContext;
  /** fetch used to download media for re-hosting. */
  fetch: typeof fetch;
  /** null when VAPID isn't configured: notifications are skipped. */
  push: PushProvider | null;
  /** Recent notification batches (in memory) + one log line per batch. */
  pushStats: PushBatchRecorder;
  /** Bumped by push subscription / notification-pref writes (in-memory recipient lists re-read on change). */
  audience: PushAudience;
  media: MediaStore;
  /** Stored media URL → client URL (see media/publicUrl.ts). Every serializer of a media URL uses it. */
  mediaUrl: MediaUrlMapper;
  /** Shared precomputed hot responses (live league, fixtures, captain battle, config, news) + settings memo. */
  hot: HotData;
  /** Counts the app's queries and estimates Neon's awake time; jobs batch optional DB work while it is awake. */
  db: DbActivity;
  /** DB outage circuit: open → Prisma calls fail fast with DbUnavailableError (db/outage.ts). */
  dbCircuit: DbCircuit;
  /** Last-known / env settings for DB outage mode. */
  settingsFallback: SettingsFallback;
  /** Evicts a user's cached sessions after a change to the user or their sessions (set by buildApp). */
  forgetUser(userId: string): void;
  /** Small idempotent fan writes saved in bursts (likes, votes, prefs, session touches): perf/writeBehind.ts. */
  writeBehind: WriteBehind;
  /** Version counters behind the strong ETags of memory-served feeds and GET /v1/versions. */
  versions: FeedVersions;
  /** End-of-tick background work that rides database bursts (perf/riders.ts). */
  riders: BurstRiders;
}
