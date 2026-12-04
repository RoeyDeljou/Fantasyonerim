import type { FplService } from '@fant/fpl';
import type { Bootstrap, Fixture, Gameweek, GameweekInfo } from '@fant/shared';

/**
 * "Is this gameweek over?" — one notion shared by the community captain vote, the captain battle and the roundup.
 *
 * FPL flips `event.finished` / `data_checked` late (hours, sometimes a day on a quick midweek turnaround), long after
 * the last match ended. So a GW also counts as over when every one of its fixtures (at least one) is over:
 *
 * - `provisional`: each fixture `finished_provisional` or `finished` (the final whistle) — enough to move the vote
 *   window and the captain battle on to the next GW;
 * - `final`: each fixture `finished` (FPL confirmed its bonus) — enough to build the roundup (rebuilt once FPL marks
 *   the event data-checked).
 */
export type GwOverLevel = 'provisional' | 'final';

/** Every fixture (≥ 1) is over at `level`. An empty list (no fixtures known) is never over. */
export function fixturesOver(fixtures: readonly Pick<Fixture, 'status'>[], level: GwOverLevel): boolean {
  if (fixtures.length === 0) return false;
  return fixtures.every((f) =>
    level === 'final'
      ? f.status === 'finished'
      : f.status === 'finished' || f.status === 'finished_provisional',
  );
}

/** FPL says the GW is finished, or every fixture of the GW (in `fixtures`, any GW mix) is over at `level`. */
export function gwOver(
  event: Pick<GameweekInfo, 'id' | 'finished'>,
  fixtures: readonly Pick<Fixture, 'event' | 'status'>[],
  level: GwOverLevel,
): boolean {
  if (event.finished) return true;
  return fixturesOver(
    fixtures.filter((f) => f.event === event.id),
    level,
  );
}

/**
 * The GWs that are over (gwOver at `level`). Fixtures are read only for the GWs that started (deadline passed) and
 * that FPL has not marked finished — in practice the current GW, whose fixtures FplService already caches for the
 * live data. A fixtures read failing leaves that GW on FPL's own flag (never throws).
 */
export async function overGameweeks(
  fpl: Pick<FplService, 'getFixtures'>,
  bootstrap: Pick<Bootstrap, 'events'>,
  nowMs: number,
  level: GwOverLevel,
  onError?: (err: unknown, event: Gameweek) => void,
): Promise<Set<Gameweek>> {
  const over = new Set<Gameweek>();
  await Promise.all(
    bootstrap.events.map(async (e) => {
      if (e.finished) {
        over.add(e.id);
        return;
      }
      const deadline = Date.parse(e.deadlineTime);
      if (Number.isNaN(deadline) || deadline > nowMs) return;
      try {
        if (gwOver(e, await fpl.getFixtures(e.id), level)) over.add(e.id);
      } catch (err) {
        onError?.(err, e.id);
      }
    }),
  );
  return over;
}

/**
 * The bootstrap's GW list with `finished` meaning "over" (provisional level): what the community captain vote window
 * reads, so GW N opens — and the screen moves on from GW N-1 — as soon as GW N-1's last match has ended.
 */
export async function eventsWithOver(
  fpl: Pick<FplService, 'getFixtures'>,
  bootstrap: Pick<Bootstrap, 'events'>,
  nowMs: number,
  onError?: (err: unknown, event: Gameweek) => void,
): Promise<GameweekInfo[]> {
  const over = await overGameweeks(fpl, bootstrap, nowMs, 'provisional', onError);
  return bootstrap.events.map((e) => (e.finished || !over.has(e.id) ? e : { ...e, finished: true }));
}

/**
 * The GW the captain battle is about (before any admin-saved later GW): FPL's current GW, or the next GW as soon as
 * the current one is over (provisional level) — the board and the admin editor move on with the vote window. Before
 * the season's first deadline: the next GW.
 */
export async function battleGameweek(
  fpl: Pick<FplService, 'getFixtures'>,
  bootstrap: Pick<Bootstrap, 'currentEvent' | 'nextEvent' | 'events'>,
  onError?: (err: unknown, event: Gameweek) => void,
): Promise<Gameweek | null> {
  const current = bootstrap.currentEvent;
  if (current === null) return bootstrap.nextEvent;
  const next = bootstrap.nextEvent;
  if (next === null || next <= current) return current;
  const info = bootstrap.events.find((e) => e.id === current);
  if (info === undefined) return current;
  if (info.finished) return next;
  try {
    return gwOver(info, await fpl.getFixtures(current), 'provisional') ? next : current;
  } catch (err) {
    onError?.(err, current);
    return current;
  }
}
