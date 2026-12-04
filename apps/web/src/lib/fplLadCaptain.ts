import { FplEntryIdSchema } from '@fant/shared';
import type { AdminFplLadCaptain, FplEntryId, FplLadCaptainRunStatus } from '@fant/shared';

/**
 * Admin → Settings → "Ask Alfie" → "Alfie's captain pick (automatic)" (screens/admin/FplLadCaptainSection.tsx):
 * pure helpers. Admin-only — imported by the admin chunk alone.
 */

const formats = new Map<string, Intl.DateTimeFormat>();

/**
 * "05.12 11:00" (day.month hours:minutes, 24 h) in `timeZone` (the app's DISPLAY_TIME_ZONE, Israel time), the same in
 * both languages.
 */
export function shortDateTime(iso: string, timeZone: string): string {
  let f = formats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone,
    });
    formats.set(timeZone, f);
  }
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const p of f.formatToParts(new Date(iso))) parts[p.type] = p.value;
  return `${parts.day ?? ''}.${parts.month ?? ''} ${parts.hour ?? ''}:${parts.minute ?? ''}`;
}

export type NextAsk =
  | { kind: 'off' }
  /** On, but no gameweek ahead (season over / not started). */
  | { kind: 'none' }
  /** The question is due at `at` (deadline − 2 h). */
  | { kind: 'at'; at: string }
  /** The window is open now (the job asks / retries every 5 minutes until 10 minutes before the deadline). */
  | { kind: 'due'; at: string };

/** What the "next ask" line says. */
export function nextAsk(
  d: Pick<AdminFplLadCaptain, 'enabled' | 'nextAskAt'>,
  now: number,
  timeZone: string,
): NextAsk {
  if (!d.enabled) return { kind: 'off' };
  if (d.nextAskAt === null) return { kind: 'none' };
  const at = shortDateTime(d.nextAskAt, timeZone);
  return Date.parse(d.nextAskAt) <= now ? { kind: 'due', at } : { kind: 'at', at };
}

export type RunTone = 'success' | 'primary' | 'live' | 'warning';

/** The status chip's colour (theme tokens via Badge tones). */
export function runTone(status: FplLadCaptainRunStatus): RunTone {
  switch (status) {
    case 'picked':
      return 'success';
    case 'manual':
      return 'primary';
    case 'failed':
      return 'live';
    case 'pending':
      return 'warning';
  }
}

/** The advanced "Team ID" input → an FPL Team ID (positive whole number), or null when invalid. */
export function parseTeamId(input: string): FplEntryId | null {
  const raw = input.trim();
  if (!/^\d+$/.test(raw)) return null;
  const parsed = FplEntryIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
