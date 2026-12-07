import type { Clock } from '../context.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * DB-derived in-memory copies that every write made by this process updates or drops at once (sessions, settings,
 * news pages, the community feed head, viewers' likes/blocks, the captain vote tally) only need a TTL to bound
 * drift from writes made by ANOTHER process. Render runs one instance; two overlap only for a deploy. So a copy
 * stored in the first BOOT_OVERLAP_MS after boot (the old instance may still be taking writes) lives only a short
 * boot TTL (BOOT_DRIFT_TTL_MS, or the TTL a cache always had: sessions 30 min, settings / news 10 min); any later
 * copy lives DRIFT_TTL_MS. Long TTLs are what lets a screen left open keep polling
 * without waking Neon (docs/PERFORMANCE.md "Keeping Neon asleep").
 */
export const DRIFT_TTL_MS = 6 * HOUR;
export const BOOT_OVERLAP_MS = 10 * MINUTE;
export const BOOT_DRIFT_TTL_MS = MINUTE;

export class DriftTtl {
  readonly startedAt: number;
  private overlapEndsAt: number;

  constructor(
    private readonly clock: Clock,
    startedAt?: number,
  ) {
    this.startedAt = startedAt ?? clock.now().getTime();
    this.overlapEndsAt = this.startedAt + BOOT_OVERLAP_MS;
  }

  /**
   * Ends the boot overlap early (the post-boot reconcile after a snapshot restore, once the old instance is gone):
   * copies stored from now on get the long TTL.
   */
  endOverlap(at: number): void {
    this.overlapEndsAt = Math.min(this.overlapEndsAt, at);
  }

  now(): number {
    return this.clock.now().getTime();
  }

  /**
   * How long a copy stored at `storedAt` may be used: `bootMs` while the boot overlap lasts, `longMs` after it.
   */
  ttl(storedAt: number, longMs = DRIFT_TTL_MS, bootMs = BOOT_DRIFT_TTL_MS): number {
    return storedAt < this.overlapEndsAt ? Math.min(longMs, bootMs) : longMs;
  }

  /** Whether a copy stored at `storedAt` is still usable now. */
  fresh(storedAt: number, longMs = DRIFT_TTL_MS, bootMs = BOOT_DRIFT_TTL_MS): boolean {
    return this.clock.now().getTime() - storedAt < this.ttl(storedAt, longMs, bootMs);
  }
}

/**
 * Promise memo with drift-bounded entries (see DriftTtl): concurrent misses share one load, a failed load is not
 * kept, `delete` / `clear` drop entries at once (a load in flight when dropped is never stored), LRU-bounded.
 */
export class DriftMemo<V> {
  private readonly entries = new Map<string, { at: number; value: Promise<V>; settled?: { v: V } }>();

  constructor(
    private readonly drift: DriftTtl,
    private readonly max = 5000,
    private readonly longMs = DRIFT_TTL_MS,
  ) {}

  get(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit !== undefined && this.drift.fresh(hit.at, this.longMs)) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.value;
    }
    const entry: { at: number; value: Promise<V>; settled?: { v: V } } = {
      at: this.drift.now(),
      value: load(),
    };
    this.put(key, entry);
    entry.value.then(
      (v) => {
        entry.settled = { v };
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry.value;
  }

  /** Stores a value known from a write made by this process (or restored: `at` = when it counts as stored). */
  set(key: string, value: V, at = this.drift.now()): void {
    this.put(key, { at, value: Promise.resolve(value), settled: { v: value } });
  }

  /** The value of a key if it is loaded (any age), without loading. */
  peek(key: string): V | undefined {
    return this.entries.get(key)?.settled?.v;
  }

  /** Every loaded entry (boot snapshot). */
  settledEntries(): { key: string; at: number; value: V }[] {
    const out: { key: string; at: number; value: V }[] = [];
    for (const [key, e] of this.entries)
      if (e.settled !== undefined) out.push({ key, at: e.at, value: e.settled.v });
    return out;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private put(key: string, entry: { at: number; value: Promise<V>; settled?: { v: V } }): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}
