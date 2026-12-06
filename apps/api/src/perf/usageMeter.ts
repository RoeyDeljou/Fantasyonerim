import { z } from 'zod';

/**
 * Month-to-date database usage, as seen by the app's own query clock (perf/dbActivity.ts): awake minutes (union of
 * [query, query + 5 min) windows), queries, wakes (a query after ≥ 5 min of silence) and which request / job opened
 * each awake window. Neon's free plan resets every calendar month (UTC) and counts compute hours: at the minimum
 * 0.25 CU an awake hour costs 0.25 CU-h.
 *
 * It is an ESTIMATE: Neon also bills its own start-up / suspend overhead and anything that queries the database
 * outside this process (psql, the Neon console, a second instance). Compared with the Neon console in Dec 2026
 * (13.41 CU-h vs ~12.2 by this clock) the app clock under-counts by ~10 %, so the estimate is multiplied by
 * NEON_CALIBRATION.
 *
 * Counters = `base` (adopted from the boot snapshot or the persisted `db_usage` row, whichever is newer) + `delta`
 * (counted by this process since boot), so a restart never loses or double-counts what was persisted.
 */
export const NEON_CU = 0.25;
export const NEON_CAP_CU_HOURS = 100;
/** Neon console / app clock, measured Dec 2026 (start-up and suspend overhead the app can't see). */
export const NEON_CALIBRATION = 1.1;
/** Admins are pushed once a month when the projection crosses this share of the cap. */
export const USAGE_ALERT_PERCENT = 70;
export const LAST_WAKES_KEPT = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export const MeterCountersSchema = z.object({
  /** UTC calendar month, YYYY-MM. */
  month: z.string().regex(/^\d{4}-\d{2}$/),
  awakeMs: z.number().nonnegative(),
  queries: z.number().int().nonnegative(),
  wakes: z.number().int().nonnegative(),
  byCause: z.record(z.string(), z.number().nonnegative()),
  /** UTC day (YYYY-MM-DD) → awake ms. */
  days: z.record(z.string(), z.number().nonnegative()),
  lastWakes: z.array(z.object({ at: z.string(), cause: z.string() })),
});
export type MeterCounters = z.infer<typeof MeterCountersSchema>;

/** What is persisted (boot snapshot, `db_usage` JobLease state). */
export const MeterStateSchema = z.object({
  counters: MeterCountersSchema,
  /** When these totals were taken (ms). The newer of snapshot / row wins at boot. */
  savedAt: z.number(),
  /** The process that wrote it (never re-adopt your own write). */
  writer: z.string(),
});
export type MeterState = z.infer<typeof MeterStateSchema>;

export const monthOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function empty(month: string): MeterCounters {
  return { month, awakeMs: 0, queries: 0, wakes: 0, byCause: {}, days: {}, lastWakes: [] };
}

function addRecords(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] ?? 0) + v;
  return out;
}

export interface DbUsageReport {
  month: string;
  awakeMinutes: number;
  queries: number;
  wakes: number;
  estCuHours: number;
  capCuHours: number;
  percent: number;
  projectedCuHours: number;
  projectedPercent: number;
  calibration: number;
  days: { date: string; awakeMinutes: number }[];
  topCauses: { cause: string; minutes: number }[];
  lastWakes: { at: string; cause: string }[];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** CU-hours for `awakeMs` of awake time, calibrated to Neon's own count. */
export const cuHoursOf = (awakeMs: number): number => (awakeMs / 3_600_000) * NEON_CU * NEON_CALIBRATION;

export class UsageMeter {
  private base: MeterCounters;
  private baseSavedAt: number | null = null;
  private delta: MeterCounters;
  /** Bumped on every change (snapshot / persistence dirtiness). */
  private changes = 0;

  constructor(
    private readonly now: () => number,
    /** This process (stored as `writer`). */
    readonly processId: string,
  ) {
    const month = monthOf(now());
    this.base = empty(month);
    this.delta = empty(month);
  }

  get version(): number {
    return this.changes;
  }

  private roll(at: number): void {
    const month = monthOf(at);
    if (this.delta.month === month && this.base.month === month) return;
    // A new month (Neon resets the allowance): start from zero.
    if (this.delta.month !== month) this.delta = empty(month);
    if (this.base.month !== month) {
      this.base = empty(month);
      this.baseSavedAt = null;
    }
    this.changes += 1;
  }

  /** One statement: `addedMs` of new awake time attributed to `cause` (the window's opener); `wake` = it woke Neon. */
  record(at: number, addedMs: number, wake: boolean, cause: string): void {
    this.roll(at);
    const d = this.delta;
    d.queries += 1;
    if (addedMs > 0) {
      d.awakeMs += addedMs;
      d.byCause[cause] = (d.byCause[cause] ?? 0) + addedMs;
      const day = dayOf(at);
      d.days[day] = (d.days[day] ?? 0) + addedMs;
    }
    if (wake) {
      d.wakes += 1;
      d.lastWakes.push({ at: new Date(at).toISOString(), cause });
      if (d.lastWakes.length > LAST_WAKES_KEPT) d.lastWakes.splice(0, d.lastWakes.length - LAST_WAKES_KEPT);
    }
    this.changes += 1;
  }

  /** base + delta for the current month. */
  totals(): MeterCounters {
    this.roll(this.now());
    const b = this.base;
    const d = this.delta;
    return {
      month: d.month,
      awakeMs: b.awakeMs + d.awakeMs,
      queries: b.queries + d.queries,
      wakes: b.wakes + d.wakes,
      byCause: addRecords(b.byCause, d.byCause),
      days: addRecords(b.days, d.days),
      lastWakes: [...b.lastWakes, ...d.lastWakes].slice(-LAST_WAKES_KEPT),
    };
  }

  state(): MeterState {
    return { counters: this.totals(), savedAt: this.now(), writer: this.processId };
  }

  /**
   * Adopts a persisted copy (boot snapshot, or the `db_usage` row) as the base when it is for this month, newer than
   * the current base and not written by this process. Returns whether it was adopted.
   */
  adopt(raw: unknown): boolean {
    const parsed = MeterStateSchema.safeParse(raw);
    if (!parsed.success) return false;
    const { counters, savedAt, writer } = parsed.data;
    if (writer === this.processId) return false;
    if (counters.month !== monthOf(this.now())) return false;
    if (this.baseSavedAt !== null && savedAt <= this.baseSavedAt) return false;
    this.base = counters;
    this.baseSavedAt = savedAt;
    this.changes += 1;
    return true;
  }

  report(): DbUsageReport {
    const now = this.now();
    const t = this.totals();
    const est = cuHoursOf(t.awakeMs);
    const monthStart = Date.parse(`${t.month}-01T00:00:00.000Z`);
    const next = new Date(monthStart);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const monthMs = next.getTime() - monthStart;
    const elapsedMs = Math.max(now - monthStart, 60 * 60 * 1000);
    const remainingMs = Math.max(0, next.getTime() - now);
    // Linear on the month so far…
    const linear = (est / elapsedMs) * monthMs;
    // …blended with the last 7 days' rate (a busy week weighs more than a quiet start of the month).
    const weekFrom = now - 7 * DAY_MS;
    let weekMs = 0;
    for (const [day, ms] of Object.entries(t.days)) {
      if (Date.parse(`${day}T00:00:00.000Z`) + DAY_MS > weekFrom) weekMs += ms;
    }
    const weekSpan = Math.max(Math.min(7 * DAY_MS, now - monthStart), 60 * 60 * 1000);
    const weekRate = cuHoursOf(weekMs) / weekSpan;
    const recent = est + weekRate * remainingMs;
    const projected = (linear + recent) / 2;
    const days = Object.entries(t.days)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, ms]) => ({ date, awakeMinutes: round1(ms / 60_000) }));
    const topCauses = Object.entries(t.byCause)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([cause, ms]) => ({ cause, minutes: round1(ms / 60_000) }));
    return {
      month: t.month,
      awakeMinutes: round1(t.awakeMs / 60_000),
      queries: t.queries,
      wakes: t.wakes,
      estCuHours: round2(est),
      capCuHours: NEON_CAP_CU_HOURS,
      percent: round1((est / NEON_CAP_CU_HOURS) * 100),
      projectedCuHours: round2(projected),
      projectedPercent: round1((projected / NEON_CAP_CU_HOURS) * 100),
      calibration: NEON_CALIBRATION,
      days,
      topCauses,
      lastWakes: [...t.lastWakes].reverse(),
    };
  }
}
