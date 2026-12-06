import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { DbUnavailableError, type DbCircuit } from '../db/outage.js';
import { UsageMeter } from './usageMeter.js';

/** Neon suspends its compute after ~5 minutes without a query: every query keeps it awake this long. */
export const DB_AWAKE_AFTER_MS = 5 * 60 * 1000;
/**
 * Jobs treat the database as "awake" (optional work joins in) only right after a query: a query at +1 min extends
 * the compute's awake time by 1 min, one at +4 min by 4 — so the window is short (two scheduler ticks).
 */
export const DB_AWAKE_MARGIN_MS = 60 * 1000;
export const DB_ACTIVITY_LOG_EVERY_MS = 60 * 60 * 1000;
/** Wakes listed per hourly log line. */
export const WAKES_LOGGED_PER_HOUR = 20;

/**
 * Who is talking to the database: the route ("GET /v1/me", set by an onRequest hook in app.ts), the job
 * ("job:podcast", set by the job runner), "boot", … Read when a query wakes the database (wake attribution).
 */
const causeStore = new AsyncLocalStorage<string>();

/** Runs `fn` (and everything it awaits / schedules) with `cause` as the database cause. */
export function withDbCause<T>(cause: string, fn: () => T): T {
  return causeStore.run(cause, fn);
}

export function currentDbCause(): string {
  return causeStore.getStore() ?? 'other';
}

export interface DbActivitySnapshot {
  queries: number;
  /** Estimated compute-awake minutes (union of [query, query + 5 min) windows). */
  awakeMinutes: number;
  since: string;
  lastQueryAt: string | null;
}

/** Write generation: bumped by every mutating statement (bookkeeping excluded), see `isMutating`. */
export interface WriteGeneration {
  /** Identifies the counter's lineage (restored from the boot snapshot; random otherwise). */
  epoch: string;
  gen: number;
}

/**
 * In-memory DB activity tracker: counts every statement the app sends and estimates how long Neon stayed awake
 * because of them. Jobs ask `isAwake()` to batch their optional work into periods the database is running anyway.
 *
 * Wake attribution: a statement that arrives after ≥ DB_AWAKE_AFTER_MS of silence "wakes" Neon; the cause in
 * effect (withDbCause) opened that awake window, and every awake minute of the window is attributed to it. One
 * summary line per hour (pino info) with the wakes and awake minutes per cause; the month-to-date `meter`
 * (perf/usageMeter.ts) keeps the same numbers across restarts.
 */
export class DbActivity {
  private queries = 0;
  private awakeMs = 0;
  private awakeUntil = -Infinity;
  private lastAt = -Infinity;
  private windowCause = 'other';
  private readonly startedAt: number;
  private hour: {
    at: number;
    queries: number;
    awakeMs: number;
    wakes: { at: string; cause: string }[];
    wakeCount: number;
    byCause: Map<string, number>;
  };
  private generation: WriteGeneration = { epoch: randomBytes(6).toString('base64url'), gen: 0 };
  readonly meter: UsageMeter;
  /** Random id of this process (snapshot writer, usage-meter writer). */
  readonly processId: string;

  constructor(private readonly now: () => number) {
    this.startedAt = now();
    this.hour = this.freshHour(this.startedAt);
    this.processId = randomBytes(6).toString('base64url');
    this.meter = new UsageMeter(now, this.processId);
  }

  private freshHour(at: number) {
    return { at, queries: 0, awakeMs: 0, wakes: [], wakeCount: 0, byCause: new Map<string, number>() };
  }

  record(cause: string = currentDbCause()): void {
    const t = this.now();
    const end = t + DB_AWAKE_AFTER_MS;
    const wake = t >= this.awakeUntil;
    if (wake) {
      this.windowCause = cause;
      this.hour.wakeCount += 1;
      if (this.hour.wakes.length < WAKES_LOGGED_PER_HOUR) {
        this.hour.wakes.push({ at: new Date(t).toISOString(), cause });
      }
    }
    const added = Math.max(0, end - Math.max(t, this.awakeUntil));
    this.awakeMs += added;
    this.hour.awakeMs += added;
    if (added > 0) {
      this.hour.byCause.set(this.windowCause, (this.hour.byCause.get(this.windowCause) ?? 0) + added);
    }
    this.awakeUntil = Math.max(this.awakeUntil, end);
    this.lastAt = t;
    this.queries += 1;
    this.hour.queries += 1;
    this.meter.record(t, added, wake, this.windowCause);
  }

  /** The database ran a query recently enough that one more costs (almost) no extra compute time. */
  isAwake(at = this.now()): boolean {
    return at - this.lastAt < DB_AWAKE_MARGIN_MS;
  }

  get lastQueryAt(): number | null {
    return Number.isFinite(this.lastAt) ? this.lastAt : null;
  }

  /** A statement changed application data (see `isMutating` / `changedRows`). */
  wrote(): void {
    this.generation.gen += 1;
  }

  /** Mutating statements so far (backups are skipped while it hasn't moved, jobs/backup.ts). */
  get writeGeneration(): WriteGeneration {
    return { ...this.generation };
  }

  /** Boot snapshot: continue the previous process's write generation (same epoch → comparable). */
  restoreWriteGeneration(value: WriteGeneration): void {
    this.generation = { epoch: value.epoch, gen: value.gen + this.generation.gen };
  }

  snapshot(): DbActivitySnapshot {
    return {
      queries: this.queries,
      awakeMinutes: Math.round(this.awakeMs / 60_000),
      since: new Date(this.startedAt).toISOString(),
      lastQueryAt: Number.isFinite(this.lastAt) ? new Date(this.lastAt).toISOString() : null,
    };
  }

  /** Logs (and resets) the hourly counters once an hour has passed. Called from the job scheduler's tick. */
  maybeLogHourly(log: FastifyBaseLogger): boolean {
    const t = this.now();
    if (t - this.hour.at < DB_ACTIVITY_LOG_EVERY_MS) return false;
    const awakeByCause = Object.fromEntries(
      [...this.hour.byCause]
        .sort((a, b) => b[1] - a[1])
        .map(([cause, ms]) => [cause, Math.round(ms / 6_000) / 10]),
    );
    log.info(
      {
        db: {
          queries: this.hour.queries,
          awakeMinutes: Math.round(this.hour.awakeMs / 60_000),
          minutes: Math.round((t - this.hour.at) / 60_000),
          wakeCount: this.hour.wakeCount,
          wakes: this.hour.wakes,
          awakeByCause,
          total: this.snapshot(),
        },
      },
      'db activity (last hour)',
    );
    this.hour = this.freshHour(t);
    return true;
  }
}

const WRITE_OPERATIONS = new Set([
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'upsert',
  'delete',
  'deleteMany',
]);
const HEARTBEAT_FIELDS = new Set(['lastRunAt', 'lastSuccessAt', 'updatedAt']);
const RAW_OPERATIONS = new Set(['$executeRaw', '$executeRawUnsafe', '$queryRaw', '$queryRawUnsafe']);

/** The SQL text of a raw operation's args, when it can be found. */
function rawSqlOf(args: unknown): string | null {
  const first: unknown = Array.isArray(args) ? args[0] : args;
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first !== null) {
    if (Array.isArray(first) && first.every((p) => typeof p === 'string')) return first.join('?');
    const o = first as { sql?: unknown; strings?: unknown; text?: unknown };
    if (typeof o.sql === 'string') return o.sql;
    if (typeof o.text === 'string') return o.text;
    if (Array.isArray(o.strings)) return o.strings.join('?');
  }
  return null;
}

/** Whether a mutating statement's result says it changed nothing (an updateMany / deleteMany / raw count of 0). */
export function changedNothing(result: unknown): boolean {
  if (result === 0) return true;
  if (typeof result === 'object' && result !== null && 'count' in result) {
    return (result as { count: unknown }).count === 0;
  }
  return false;
}

/**
 * Whether a statement changes application data (the backup's write generation). Bookkeeping is not: job leases
 * (also the raw lease SQL), the sessions' sliding-expiry touch.
 */
export function isMutating(model: string | undefined, operation: string, args: unknown): boolean {
  if (model === 'JobLease') return false;
  if (WRITE_OPERATIONS.has(operation)) {
    if (model === 'Session' && (operation === 'update' || operation === 'updateMany')) return false;
    // The job runner's heartbeat: "last checked" times only.
    if (model === 'IntegrationConfig' && (operation === 'update' || operation === 'updateMany')) {
      const data = (args as { data?: unknown } | undefined)?.data;
      if (typeof data === 'object' && data !== null) {
        const keys = Object.keys(data);
        if (keys.length > 0 && keys.every((k) => HEARTBEAT_FIELDS.has(k))) return false;
      }
    }
    return true;
  }
  if (!RAW_OPERATIONS.has(operation)) return false;
  const sql = rawSqlOf(args);
  if (sql === null) return operation.startsWith('$execute');
  if (/"JobLease"/.test(sql)) return false;
  return /^\s*(INSERT|UPDATE|DELETE|WITH|MERGE|TRUNCATE)\b/i.test(sql);
}

/**
 * The app's PrismaClient with every operation (model calls, raw SQL, transactions' statements) counted and, with a
 * circuit, guarded: while the database is known to be down (db/outage.ts) an operation fails at once with
 * DbUnavailableError without touching Prisma (and isn't counted). Interactive `$transaction(fn)` calls are guarded
 * the same way (their connection is taken before the first statement). The extended client is a drop-in
 * PrismaClient at runtime; the cast keeps the rest of the code on the plain type.
 */
export function trackPrisma(prisma: PrismaClient, activity: DbActivity, circuit?: DbCircuit): PrismaClient {
  const extended = prisma.$extends({
    query: {
      $allOperations({ model, operation, args, query }) {
        const mutating = isMutating(model, operation, args);
        const run = (): Promise<unknown> => {
          activity.record(currentDbCause());
          const pending = query(args);
          if (!mutating) return pending;
          return pending.then((result) => {
            if (!changedNothing(result)) activity.wrote();
            return result;
          });
        };
        if (circuit === undefined) return run();
        return circuit.run(run);
      },
    },
  }) as unknown as PrismaClient;
  if (circuit === undefined) return extended;
  return new Proxy(extended, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (prop !== '$transaction' || typeof value !== 'function') return value;
      // Never the probe itself (its own statements would be refused while it holds the probe): refused while the
      // database is down, a connection failure opens the circuit.
      return async (...args: unknown[]): Promise<unknown> => {
        if (circuit.isDown) throw new DbUnavailableError();
        try {
          return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        } catch (err) {
          circuit.failed(err);
          throw err;
        }
      };
    },
  });
}
