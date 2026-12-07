import type { Session, User } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { forbidden, unauthorized } from '../errors.js';
import { DRIFT_TTL_MS } from '../perf/drift.js';
import { generateSessionToken, hashToken } from './tokens.js';

/** Sliding expiry: every authenticated request pushes expiry to now + 1 year. */
export const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/**
 * The sliding-expiry touch (lastUsedAt / expiresAt) happens at most this often per session. A session read from the
 * database is touched in the same burst; a session served from the cache is extended in memory and its touch goes
 * to the write-behind queue as a LAZY op (perf/writeBehind.ts): it never wakes Neon on its own, it rides the next
 * burst or the graceful shutdown. A session is only ever extended, so deferring is safe.
 */
export const SESSION_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
/**
 * Known sessions are kept in memory for as long as they are valid (bounded LRU): signed-in browsing never needs the
 * database (docs/PERFORMANCE.md "Keeping Neon asleep"). Everything this process changes about a user or a session
 * evicts at once (`auth.forgetUser`: sign-out, ban/unban, profile / email / role / avatar changes, admin edits,
 * password change, account deletion). Drift from another process (a deploy's old instance, a boot snapshot) is
 * reconciled by `revalidate`, which only runs while the database is awake anyway (DbReconciler, perf/reconcile.ts):
 * entries verified more than SESSION_REVERIFY_MS ago, or before the boot overlap ended, are re-read in one query.
 * Writes and admin routes always re-read the user + session (except write-behind routes, `cachedAuth`).
 */
export const SESSION_REVERIFY_MS = DRIFT_TTL_MS;
export const SESSION_CACHE_MAX = 5000;
/**
 * First-time read lookups are coalesced: every token asked for within this window (or until the batch is full)
 * is read with ONE query. On a 0.1-CPU host each Prisma query costs ~0.3–1.2 ms of CPU (its engine threads count
 * against the quota); a batch of 50 costs ~0.06 ms per session. A 500-user app-open spike is ~500 lookups.
 */
export const SESSION_BATCH_WINDOW_MS = 10;
export const SESSION_BATCH_MAX = 50;
/** Sessions re-verified per query by `revalidate`. */
export const SESSION_REVERIFY_BATCH = 500;

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Write-behind routes (likes, votes, notification prefs): the session may come from the cache like a read; the
     * write itself is validated against cached data and queued (perf/writeBehind.ts).
     */
    cachedAuth?: boolean;
  }
}

export interface AuthContext {
  user: User;
  session: Session;
}

/**
 * The user / session fields the cached auth paths need, and the only ones written to the boot snapshot (a whitelist:
 * never credentials — no deprecated recovery-code fields, no ban reason, no user agent, never the raw token).
 */
export const SNAPSHOT_USER_FIELDS = [
  'id',
  'name',
  'entryId',
  'teamName',
  'role',
  'locale',
  'email',
  'createdAt',
  'updatedAt',
  'bannedAt',
  'avatarUrl',
  'avatarKey',
] as const satisfies readonly (keyof User)[];
export const SNAPSHOT_SESSION_FIELDS = [
  'id',
  'userId',
  'tokenHash',
  'createdAt',
  'lastUsedAt',
  'expiresAt',
] as const satisfies readonly (keyof Session)[];
export type SnapshotUser = Pick<User, (typeof SNAPSHOT_USER_FIELDS)[number]>;
export type SnapshotSession = Pick<Session, (typeof SNAPSHOT_SESSION_FIELDS)[number]>;
/** A cached session as stored in the boot snapshot. */
export interface SnapshotSessionEntry {
  tokenHash: string;
  verifiedAt: number;
  user: SnapshotUser;
  session: SnapshotSession;
}

function pick<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = value[k];
  return out;
}

/** One cached session, as kept in memory (token HASH only, never the token). */
export interface CachedSession {
  tokenHash: string;
  /** When the row was last read from (or confirmed by) the database. */
  verifiedAt: number;
  value: AuthContext;
}

export interface Auth {
  /** Resolves the bearer token (if any). Invalid/expired tokens resolve to null. Cached per request. */
  resolve(request: FastifyRequest): Promise<AuthContext | null>;
  requireUser(request: FastifyRequest): Promise<AuthContext>;
  requireAdmin(request: FastifyRequest): Promise<AuthContext>;
  issueSession(userId: string, request: FastifyRequest): Promise<string>;
  /** Evicts every cached session of a user (after a change to the user or their sessions). */
  forgetUser(userId: string): void;
  /**
   * The user id of an already-cached session for this request's token, else null. Never touches the database:
   * the global rate limiter keys on it, so public routes don't pay for a session lookup.
   */
  cachedUserId(request: FastifyRequest): string | null;
  /** The cached sessions for the boot snapshot: whitelisted fields only (SNAPSHOT_USER_FIELDS). */
  exportSessions(): SnapshotSessionEntry[];
  /** Restores cached sessions from the boot snapshot (expired ones are skipped). */
  importSessions(entries: readonly SnapshotSessionEntry[]): number;
  /**
   * Re-reads (one query per SESSION_REVERIFY_BATCH) every cached session verified before `before`: updated, or
   * evicted when gone / expired. Only called while the database is awake anyway.
   */
  revalidate(before: number): Promise<number>;
  /** Cached sessions verified before `before` (revalidate would read them). */
  staleCount(before: number): number;
  readonly size: number;
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

export function createAuth(ctx: AppContext): Auth {
  const cache = new WeakMap<FastifyRequest, Promise<AuthContext | null>>();
  // tokenHash → resolved session (bounded LRU by insertion order; a hit moves it to the end).
  const sessions = new Map<string, CachedSession>();
  // One database lookup per token at a time (a poll round fires 2–3 requests at once).
  const loading = new Map<string, Promise<AuthContext | null>>();
  // Bumped by forgetUser: a lookup that started before an eviction must not put the old session back.
  let generation = 0;

  function remember(entry: CachedSession): void {
    sessions.delete(entry.tokenHash);
    sessions.set(entry.tokenHash, entry);
    while (sessions.size > SESSION_CACHE_MAX) {
      const oldest = sessions.keys().next();
      if (oldest.done) break;
      sessions.delete(oldest.value);
    }
  }

  /** A cached hit: still valid? Extends the sliding expiry in memory and queues the (lazy) touch. */
  function useCached(entry: CachedSession, nowMs: number): AuthContext | null {
    const { session } = entry.value;
    if (session.expiresAt.getTime() <= nowMs) {
      sessions.delete(entry.tokenHash);
      return null;
    }
    sessions.delete(entry.tokenHash);
    sessions.set(entry.tokenHash, entry);
    if (nowMs - session.lastUsedAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
      const lastUsedAt = new Date(nowMs);
      const expiresAt = new Date(nowMs + SESSION_TTL_MS);
      entry.value = { ...entry.value, session: { ...session, lastUsedAt, expiresAt } };
      const id = session.id;
      ctx.writeBehind.enqueue({
        key: `session-touch:${id}`,
        priority: 'lazy',
        // Only ever extends (a newer touch, e.g. by a write in another process, is kept).
        apply: async (db) => {
          await db.session.updateMany({
            where: { id, expiresAt: { lt: expiresAt } },
            data: { lastUsedAt, expiresAt },
          });
        },
      });
    }
    return entry.value;
  }

  async function lookup(request: FastifyRequest, fresh = false): Promise<AuthContext | null> {
    const token = bearerToken(request);
    if (!token) return null;
    const tokenHash = hashToken(token);
    const nowMs = ctx.clock.now().getTime();
    // Reads (the polled traffic) and write-behind routes may use the cached session; other writes always re-read the
    // user and session, so a ban, logout or role change applies to them immediately even if it was made outside
    // this process.
    const cacheable =
      !fresh &&
      (request.method === 'GET' ||
        request.method === 'HEAD' ||
        request.routeOptions.config.cachedAuth === true);
    const hit = cacheable ? sessions.get(tokenHash) : undefined;
    if (hit !== undefined) {
      const value = useCached(hit, nowMs);
      if (value !== null) return value;
    }
    const startedAt = generation;
    let pending = cacheable ? loading.get(tokenHash) : undefined;
    if (pending === undefined) {
      // Reads go through the batch (one query for many tokens); writes/admin read their own row right away.
      const load = cacheable ? batchedLoad(tokenHash) : loadSession(tokenHash);
      pending = load;
      if (cacheable) {
        loading.set(tokenHash, load);
        void load
          .finally(() => {
            if (loading.get(tokenHash) === load) loading.delete(tokenHash);
          })
          .catch(() => undefined);
      }
    }
    const found = await pending;
    if (found === null) {
      sessions.delete(tokenHash);
    } else if (cacheable && generation === startedAt) {
      remember({ tokenHash, verifiedAt: nowMs, value: found });
    }
    return found;
  }

  async function loadSession(tokenHash: string): Promise<AuthContext | null> {
    const session = await ctx.prisma.session.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    return session === null ? null : finish(session);
  }

  // ---- coalesced first-time lookups (reads) ----
  let batch: Map<
    string,
    { resolve: (v: AuthContext | null) => void; reject: (e: unknown) => void }[]
  > | null = null;
  let batchTimer: NodeJS.Timeout | null = null;

  function batchedLoad(tokenHash: string): Promise<AuthContext | null> {
    return new Promise((resolve, reject) => {
      batch ??= new Map();
      const waiters = batch.get(tokenHash);
      if (waiters) waiters.push({ resolve, reject });
      else batch.set(tokenHash, [{ resolve, reject }]);
      if (batch.size >= SESSION_BATCH_MAX) flushBatch();
      else batchTimer ??= setTimeout(flushBatch, SESSION_BATCH_WINDOW_MS);
    });
  }

  function flushBatch(): void {
    if (batchTimer !== null) clearTimeout(batchTimer);
    batchTimer = null;
    const current = batch;
    batch = null;
    if (current === null || current.size === 0) return;
    void (async () => {
      try {
        const rows = await ctx.prisma.session.findMany({
          where: { tokenHash: { in: [...current.keys()] } },
          include: { user: true },
        });
        const byHash = new Map(rows.map((r) => [r.tokenHash, r]));
        for (const [tokenHash, waiters] of current) {
          const row = byHash.get(tokenHash);
          const result = row === undefined ? Promise.resolve(null) : finish(row);
          result.then(
            (v) => waiters.forEach((w) => w.resolve(v)),
            (e: unknown) => waiters.forEach((w) => w.reject(e)),
          );
        }
      } catch (err) {
        for (const waiters of current.values()) waiters.forEach((w) => w.reject(err));
      }
    })();
  }

  /** Expiry (expired → deleted, null) and the sliding-expiry touch (SESSION_TOUCH_INTERVAL_MS) of a session row read with its user. */
  async function finish(session: Session & { user: User }): Promise<AuthContext | null> {
    const now = ctx.clock.now();
    if (session.expiresAt.getTime() <= now.getTime()) {
      await ctx.prisma.session.deleteMany({ where: { id: session.id } });
      return null;
    }
    const { user, ...rest } = session;
    let current: Session = rest;
    if (now.getTime() - session.lastUsedAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
      // The database is awake (it just answered): touch in the same burst.
      current = await ctx.prisma.session.update({
        where: { id: session.id },
        data: { lastUsedAt: now, expiresAt: new Date(now.getTime() + SESSION_TTL_MS) },
      });
    }
    return { user, session: current };
  }

  const auth: Auth = {
    resolve(request) {
      let pending = cache.get(request);
      if (!pending) {
        pending = lookup(request);
        cache.set(request, pending);
      }
      return pending;
    },
    async requireUser(request) {
      const hasToken = bearerToken(request) !== null;
      const result = await auth.resolve(request);
      if (!result)
        throw unauthorized(hasToken ? 'Session expired or invalid — please sign in again' : undefined);
      return result;
    },
    async requireAdmin(request) {
      // Always from the database: a revoked admin loses access on their very next request.
      const hasToken = bearerToken(request) !== null;
      const result = await lookup(request, true);
      if (!result)
        throw unauthorized(hasToken ? 'Session expired or invalid — please sign in again' : undefined);
      cache.set(request, Promise.resolve(result));
      if (result.user.role !== 'ADMIN') throw forbidden();
      return result;
    },
    cachedUserId(request) {
      const token = bearerToken(request);
      if (!token) return null;
      const hit = sessions.get(hashToken(token));
      if (hit === undefined) return null;
      if (hit.value.session.expiresAt.getTime() <= ctx.clock.now().getTime()) return null;
      return hit.value.user.id;
    },
    forgetUser(userId) {
      generation += 1;
      loading.clear();
      for (const [key, entry] of sessions) if (entry.value.user.id === userId) sessions.delete(key);
    },
    async issueSession(userId, request) {
      const token = generateSessionToken();
      const now = ctx.clock.now();
      const userAgent = request.headers['user-agent']?.slice(0, 300) ?? null;
      await ctx.prisma.session.create({
        data: {
          userId,
          tokenHash: hashToken(token),
          createdAt: now,
          lastUsedAt: now,
          expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
          userAgent,
        },
      });
      return token;
    },
    exportSessions() {
      return [...sessions.values()].map((e) => ({
        tokenHash: e.tokenHash,
        verifiedAt: e.verifiedAt,
        user: pick(e.value.user, SNAPSHOT_USER_FIELDS),
        session: pick(e.value.session, SNAPSHOT_SESSION_FIELDS),
      }));
    },
    importSessions(entries) {
      const nowMs = ctx.clock.now().getTime();
      let n = 0;
      for (const entry of entries) {
        if (entry.session.expiresAt.getTime() <= nowMs) continue;
        if (sessions.has(entry.tokenHash)) continue; // a fresher copy read since boot wins
        // Fields not in the snapshot are never read from a cached session (admin screens read the database).
        const user: User = { ...entry.user, recoveryCodeHash: null, recoveryCodeEnc: null, banReason: null };
        const session: Session = { ...entry.session, userAgent: null };
        remember({ tokenHash: entry.tokenHash, verifiedAt: entry.verifiedAt, value: { user, session } });
        n += 1;
      }
      return n;
    },
    staleCount(before) {
      let n = 0;
      for (const e of sessions.values()) if (e.verifiedAt < before) n += 1;
      return n;
    },
    async revalidate(before) {
      const stale = [...sessions.values()].filter((e) => e.verifiedAt < before);
      let checked = 0;
      for (let i = 0; i < stale.length; i += SESSION_REVERIFY_BATCH) {
        const chunk = stale.slice(i, i + SESSION_REVERIFY_BATCH);
        const startedAt = generation;
        const nowMs = ctx.clock.now().getTime();
        const rows = await ctx.prisma.session.findMany({
          where: { tokenHash: { in: chunk.map((e) => e.tokenHash) } },
          include: { user: true },
        });
        if (generation !== startedAt) continue; // evicted meanwhile: never put an old copy back
        const byHash = new Map(rows.map((r) => [r.tokenHash, r]));
        for (const entry of chunk) {
          if (sessions.get(entry.tokenHash) !== entry) continue; // replaced meanwhile
          const row = byHash.get(entry.tokenHash);
          if (row === undefined || row.expiresAt.getTime() <= nowMs) {
            sessions.delete(entry.tokenHash);
            continue;
          }
          const { user, ...session } = row;
          // Keep the newer in-memory sliding expiry (its touch may still be queued).
          const mem = entry.value.session;
          const merged: Session =
            mem.expiresAt.getTime() > session.expiresAt.getTime()
              ? { ...session, lastUsedAt: mem.lastUsedAt, expiresAt: mem.expiresAt }
              : session;
          entry.value = { user, session: merged };
          entry.verifiedAt = nowMs;
        }
        checked += chunk.length;
      }
      return checked;
    },
    get size() {
      return sessions.size;
    },
  };
  return auth;
}
