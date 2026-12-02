/** Backups kept: every backup of the last 14 days, plus one per week (as of each Sunday) for the last 8 weeks. */
export const KEEP_DAILY_DAYS = 14;
export const KEEP_WEEKLY = 8;

export interface StoredBackup {
  key: string;
  /** Israel calendar day of the backup, YYYY-MM-DD. */
  day: string;
  at: string;
  bytes: number;
}

const DAY_MS = 86_400_000;
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * Which stored backups to keep on `today` (Israel day, YYYY-MM-DD). Backups are skipped on days nothing changed,
 * so "the Sunday backup" of a week is the newest backup taken on or before that Sunday (the database's state on
 * that Sunday). The newest backup is always kept.
 */
export function selectRetained(
  backups: readonly StoredBackup[],
  today: string,
): { keep: StoredBackup[]; remove: StoredBackup[] } {
  const sorted = [...backups].sort((a, b) => a.at.localeCompare(b.at));
  const keep = new Set<string>();
  const newest = sorted.at(-1);
  if (newest !== undefined) keep.add(newest.key);

  const todayMs = dayMs(today);
  const firstDaily = dayOf(todayMs - (KEEP_DAILY_DAYS - 1) * DAY_MS);
  for (const b of sorted) if (b.day >= firstDaily && b.day <= today) keep.add(b.key);

  // The most recent Sunday on or before today, then the 7 before it.
  const weekday = new Date(todayMs).getUTCDay(); // 0 = Sunday
  for (let w = 0; w < KEEP_WEEKLY; w += 1) {
    const sunday = dayOf(todayMs - (weekday + 7 * w) * DAY_MS);
    const asOf = sorted.filter((b) => b.day <= sunday).at(-1);
    if (asOf !== undefined) keep.add(asOf.key);
  }
  return {
    keep: sorted.filter((b) => keep.has(b.key)),
    remove: sorted.filter((b) => !keep.has(b.key)),
  };
}
