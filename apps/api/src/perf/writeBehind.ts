import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { isDbUnavailableError } from '../db/outage.js';
import { withDbCause } from './dbActivity.js';

const MINUTE = 60_000;

/**
 * While the database sleeps, a queued like/vote/pref waits at most this long (default; env WRITE_BEHIND_FLUSH_MINUTES):
 * at most one wake per window, and the most a crash can lose.
 */
export const WRITE_BEHIND_FLUSH_EVERY_MS = 5 * MINUTE;
/** Lazy ops (session touches) ride bursts only; past this age they are flushed anyway. */
export const WRITE_BEHIND_LAZY_MAX_AGE_MS = 24 * 60 * MINUTE;
/** Queue cap: past it the queue is flushed at once (whatever the database's state). */
export const WRITE_BEHIND_MAX_OPS = 2000;
/** Retry backoff after a failed flush: 30 s, 1 min, 2 min … ≤ 10 min. */
export const WRITE_BEHIND_RETRY_BASE_MS = 30_000;
export const WRITE_BEHIND_RETRY_MAX_MS = 10 * MINUTE;
/** An op failing this many flushes in a row for a reason other than the database being down is logged and dropped. */
export const WRITE_BEHIND_MAX_ATTEMPTS = 8;

export interface WriteOp {
  /** Coalescing key: a newer op with the same key replaces the pending one (last write wins). */
  key: string;
  /**
   * `lazy`: never wakes the database on its own (saved now if it is awake, else rides the next burst, shutdown, or
   * WRITE_BEHIND_LAZY_MAX_AGE_MS).
   * `normal`: flushed now if the database is awake, else within WRITE_BEHIND_FLUSH_EVERY_MS.
   */
  priority: 'normal' | 'lazy';
  /** Applies the op. Must be idempotent (it may run again after a failure) and safe if its rows are gone. */
  apply(db: PrismaClient): Promise<void>;
  /** After a successful apply (e.g. drop an overlay). */
  applied?(): void;
}

interface Pending {
  op: WriteOp;
  enqueuedAt: number;
  attempts: number;
}

export interface WriteBehindDeps {
  prisma: PrismaClient;
  now: () => number;
  isAwake: () => boolean;
  /** Whether the DB outage circuit refuses queries right now (then nothing is attempted). */
  isDbDown?: () => boolean;
  /** Overrides WRITE_BEHIND_FLUSH_EVERY_MS. */
  flushEveryMs?: number | null;
  log?: FastifyBaseLogger | null;
  /** Timer factory (tests inject a fake; default setTimeout, unref'd). */
  setTimer?: (fn: () => void, ms: number) => { clear(): void };
}

/**
 * Write-behind queue for small, idempotent fan actions (likes, community-captain votes, notification-pref toggles,
 * the sessions' sliding-expiry touch): the route validates, updates the in-memory overlay and answers as if saved;
 * the database write happens in ONE burst — at once when the database is awake anyway, otherwise at most every
 * 5 minutes (lazy ops: only with a burst), always on graceful shutdown (SIGTERM/SIGINT, deploys) and before any
 * read of the same data from the database (`flushFor`).
 *
 * Accepted risk (docs/OPERATIONS.md): a crash (not a deploy) loses at most ~5 minutes of likes / votes / pref
 * toggles. Failures are retried with backoff and never dropped silently: an op that keeps failing for a reason other
 * than the database being down is logged (error) and dropped after WRITE_BEHIND_MAX_ATTEMPTS.
 */
export class WriteBehind {
  private readonly pending = new Map<string, Pending>();
  private flushing: Promise<void> | null = null;
  private timer: { clear(): void } | null = null;
  private timerAt = Infinity;
  private failures = 0;
  private retryAt = -Infinity;
  private stopped = false;
  private log: FastifyBaseLogger | null;

  constructor(private readonly deps: WriteBehindDeps) {
    this.log = deps.log ?? null;
  }

  setLogger(log: FastifyBaseLogger): void {
    this.log = log;
  }

  get size(): number {
    return this.pending.size;
  }

  has(prefix: string): boolean {
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }

  /** Keys pending (tests, diagnostics). */
  keys(): string[] {
    return [...this.pending.keys()];
  }

  enqueue(op: WriteOp): void {
    const previous = this.pending.get(op.key);
    this.pending.delete(op.key);
    this.pending.set(op.key, {
      op,
      enqueuedAt: previous?.enqueuedAt ?? this.deps.now(),
      attempts: 0,
    });
    if (this.pending.size >= WRITE_BEHIND_MAX_OPS) {
      void this.flush();
      return;
    }
    if (this.deps.isAwake()) {
      void this.flush();
      return;
    }
    this.schedule();
  }

  /**
   * Called when the database is known to be awake (end of a job tick, after a request burst): rides it.
   * Respects the retry backoff.
   */
  async ride(): Promise<void> {
    if (this.pending.size === 0 || this.deps.now() < this.retryAt) return;
    await this.flush();
  }

  /** Flushes pending ops whose key starts with `prefix` (and everything else with them: one burst). */
  async flushFor(prefix: string): Promise<void> {
    if (this.flushing !== null) await this.flushing.catch(() => undefined);
    if (!this.has(prefix)) return;
    await this.flush();
  }

  /** Flushes everything now (one burst). Concurrent callers share the flush in flight, then flush what's left. */
  async flush(): Promise<void> {
    if (this.flushing !== null) {
      await this.flushing.catch(() => undefined);
      if (this.pending.size === 0) return;
    }
    if (this.pending.size === 0) return;
    this.flushing = withDbCause('write-behind', () => this.drain()).finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  /** Graceful shutdown: flush (retrying a couple of times), no more timers. */
  async close(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    for (let attempt = 0; attempt < 3 && this.pending.size > 0; attempt += 1) {
      await this.flush();
    }
    if (this.pending.size > 0) {
      this.log?.error({ pending: this.pending.size }, 'write-behind: ops not saved at shutdown');
    }
  }

  private async drain(): Promise<void> {
    this.clearTimer();
    if (this.deps.isDbDown?.() === true) {
      this.failed(null);
      return;
    }
    const batch = [...this.pending.values()];
    let failed = 0;
    let dbDown = false;
    for (const item of batch) {
      if (dbDown) break;
      try {
        await item.op.apply(this.deps.prisma);
        // A newer op for the same key may have arrived meanwhile: only remove the one that was applied.
        if (this.pending.get(item.op.key) === item) this.pending.delete(item.op.key);
        item.op.applied?.();
      } catch (err) {
        failed += 1;
        if (isDbUnavailableError(err)) {
          dbDown = true;
          this.log?.warn(
            { pending: this.pending.size },
            'write-behind flush: database unavailable, retried later',
          );
          continue;
        }
        item.attempts += 1;
        if (item.attempts >= WRITE_BEHIND_MAX_ATTEMPTS) {
          this.log?.error({ err, key: item.op.key }, 'write-behind: op keeps failing, dropped');
          if (this.pending.get(item.op.key) === item) this.pending.delete(item.op.key);
        } else {
          this.log?.warn(
            { err, key: item.op.key, attempts: item.attempts },
            'write-behind: op failed, retried',
          );
        }
      }
    }
    if (failed > 0) this.failed(failed);
    else {
      this.failures = 0;
      this.retryAt = -Infinity;
      if (batch.length > 0) this.log?.debug({ ops: batch.length }, 'write-behind flushed');
    }
    this.schedule();
  }

  private failed(count: number | null): void {
    this.failures += 1;
    const backoff = Math.min(
      WRITE_BEHIND_RETRY_MAX_MS,
      WRITE_BEHIND_RETRY_BASE_MS * 2 ** Math.min(10, this.failures - 1),
    );
    this.retryAt = this.deps.now() + backoff;
    if (count === null) this.log?.warn('write-behind flush skipped: database unavailable');
  }

  /** When the queue must be flushed next if the database stays asleep (Infinity = only lazy ops: ride bursts). */
  private nextDueAt(): number {
    const due = this.rawDueAt();
    return due === Infinity ? Infinity : Math.max(due, this.retryAt, this.deps.now() + 1000);
  }

  /** The earliest due time of a pending op (not clamped to the future), respecting the retry backoff. */
  private rawDueAt(): number {
    // A normal op waits up to one window from when it was queued, so everything queued meanwhile shares one wake
    // (and rides any burst that happens first).
    const window = this.deps.flushEveryMs ?? WRITE_BEHIND_FLUSH_EVERY_MS;
    let due = Infinity;
    for (const item of this.pending.values()) {
      const at = item.enqueuedAt + (item.op.priority === 'normal' ? window : WRITE_BEHIND_LAZY_MAX_AGE_MS);
      due = Math.min(due, at);
    }
    return due === Infinity ? Infinity : Math.max(due, this.retryAt);
  }

  private schedule(): void {
    if (this.stopped || this.pending.size === 0) {
      this.clearTimer();
      return;
    }
    const at = this.nextDueAt();
    if (at === Infinity) {
      this.clearTimer();
      return;
    }
    if (this.timer !== null && this.timerAt <= at) return;
    this.clearTimer();
    this.timerAt = at;
    const fn = (): void => {
      this.timer = null;
      this.timerAt = Infinity;
      if (this.deps.now() < this.rawDueAt() && !this.deps.isAwake()) {
        this.schedule();
        return;
      }
      void this.flush();
    };
    const ms = Math.max(0, at - this.deps.now());
    if (this.deps.setTimer !== undefined) {
      this.timer = this.deps.setTimer(fn, ms);
    } else {
      const t = setTimeout(fn, ms);
      t.unref();
      this.timer = { clear: () => clearTimeout(t) };
    }
  }

  /**
   * The scheduler's tick (every 30 s) also checks the due time, so a fake clock in tests (and a host whose timers
   * were frozen while it slept) flushes on time.
   */
  async tick(): Promise<void> {
    if (this.pending.size === 0) return;
    if (this.deps.isAwake() && this.deps.now() >= this.retryAt) {
      await this.flush();
      return;
    }
    if (this.deps.now() >= this.rawDueAt()) await this.flush();
  }

  private clearTimer(): void {
    this.timer?.clear();
    this.timer = null;
    this.timerAt = Infinity;
  }
}
