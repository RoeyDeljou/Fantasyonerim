import { beforeEach, describe, expect, it } from 'vitest';
import { BootstrapSchema, FixtureSchema } from '@fant/shared';
import type { Bootstrap, Fixture } from '@fant/shared';
import { MIN_POLL_DELAY_MS, POLL_JITTER } from './jitter';
import {
  DEADLINE_GRACE_MS,
  DEADLINE_SETTLE_MS,
  FINAL_REFETCH_DELAY_MS,
  KICKOFF_GRACE_MS,
  KICKOFF_LEAD_MS,
  KICKOFF_POLL_MS,
  LIVE_DATA_MAX_AGE_MS,
  LIVE_POLL_MS,
  MAX_WAKE_MS,
  NOT_LIVE,
  anyLive,
  bootstrapPollMs,
  fixturesPollMs,
  liveDataPollMs,
  resetLiveWindows,
  trackLive,
} from './livePoll';
import { roundupPollMs, ROUNDUP_BUILDING_POLL_MS } from './queries';

const T0 = Date.parse('2026-12-05T15:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

let seq = 0;
function fx(status: Fixture['status'], kickoff: number | null = T0): Fixture {
  seq++;
  return FixtureSchema.parse({
    id: seq,
    event: 14,
    kickoffTime: kickoff === null ? null : new Date(kickoff).toISOString(),
    teamH: 1,
    teamA: 2,
    teamHScore: status === 'not_started' ? null : 1,
    teamAScore: status === 'not_started' ? null : 0,
    minutes: status === 'not_started' ? 0 : 90,
    status,
  });
}

/** A ±15 % jittered value of `ms`. */
function near(value: number | false, ms: number) {
  expect(value).not.toBe(false);
  expect(value).toBeGreaterThanOrEqual(Math.floor(ms * (1 - POLL_JITTER)) - 1);
  expect(value).toBeLessThanOrEqual(Math.ceil(ms * (1 + POLL_JITTER)) + 1);
}

describe('"is anything live now?"', () => {
  it('only a started fixture that is not provisionally finished counts as live', () => {
    expect(anyLive(undefined)).toBe(false);
    expect(anyLive([fx('not_started'), fx('finished_provisional'), fx('finished')])).toBe(false);
    expect(anyLive([fx('finished'), fx('live')])).toBe(true);
  });
});

describe('fixtures poll (FPL-backed: the live check)', () => {
  it('polls ~30 s while a match is live', () => {
    near(
      fixturesPollMs([fx('finished'), fx('live'), fx('not_started', T0 + 2 * HOUR)], T0, T0),
      LIVE_POLL_MS,
    );
  });

  it('GW over → next deadline: no polling at all', () => {
    expect(fixturesPollMs([fx('finished'), fx('finished_provisional')], T0, T0)).toBe(false);
    expect(fixturesPollMs([], T0, T0)).toBe(false);
    expect(fixturesPollMs(undefined, 0, T0)).toBe(false);
  });

  it('before the first kickoff: one timer for when the kickoff window opens, no interval polling', () => {
    const kickoff = T0 + 3 * HOUR;
    expect(fixturesPollMs([fx('not_started', kickoff)], T0, T0)).toBe(kickoff - KICKOFF_LEAD_MS - T0);
    // A kickoff days away: nothing is armed (the app is reopened → refetched by then).
    expect(fixturesPollMs([fx('not_started', T0 + 3 * 24 * HOUR)], T0, T0)).toBe(false);
    expect(MAX_WAKE_MS).toBeLessThan(2 ** 31);
  });

  it('around a kickoff: checks every couple of minutes until FPL flags it started', () => {
    const fixtures = [fx('finished', T0 - 3 * HOUR), fx('not_started', T0 + 2 * MIN)];
    near(fixturesPollMs(fixtures, T0, T0), KICKOFF_POLL_MS);
    // FPL late to flag it: keeps checking for a while after the kickoff time…
    near(fixturesPollMs([fx('not_started', T0 - 20 * MIN)], T0, T0), KICKOFF_POLL_MS);
    // …but not forever (a stale kickoff time of a postponed match).
    expect(fixturesPollMs([fx('not_started', T0 - KICKOFF_GRACE_MS - MIN)], T0, T0)).toBe(false);
    // No kickoff time (postponed / unscheduled) is ignored.
    expect(fixturesPollMs([fx('not_started', null)], T0, T0)).toBe(false);
  });

  it('is aligned on the last fetch: a stale copy fetches soon, never in a tight loop', () => {
    const live = [fx('live')];
    const at = fixturesPollMs(live, T0 - 20_000, T0);
    expect(at).toBeGreaterThanOrEqual(MIN_POLL_DELAY_MS);
    expect(at).toBeLessThanOrEqual(LIVE_POLL_MS * (1 + POLL_JITTER) - 20_000 + 1);
    expect(fixturesPollMs(live, T0 - HOUR, T0)).toBe(MIN_POLL_DELAY_MS);
  });

  it('the same answer on every render until a fetch lands (no timer reset by re-renders)', () => {
    const live = [fx('live')];
    const a = fixturesPollMs(live, T0, T0 + 1_000);
    const b = fixturesPollMs(live, T0, T0 + 4_000);
    expect(typeof a === 'number' && typeof b === 'number' && a - b).toBe(3_000);
  });
});

function bootstrap(nextDeadline: number | null): Bootstrap {
  const ev = (id: number, deadline: number, extra: Record<string, boolean>) => ({
    id,
    name: `Gameweek ${id}`,
    deadlineTime: new Date(deadline).toISOString(),
    finished: false,
    dataChecked: false,
    isCurrent: false,
    isNext: false,
    averageScore: null,
    highestScore: null,
    ...extra,
  });
  return BootstrapSchema.parse({
    currentEvent: 13,
    nextEvent: nextDeadline === null ? null : 14,
    events: [
      ev(13, T0 - 7 * 24 * HOUR, { isCurrent: true, finished: true }),
      ...(nextDeadline === null ? [] : [ev(14, nextDeadline, { isNext: true })]),
    ],
    teams: [],
    players: [],
    fetchedAt: new Date(T0).toISOString(),
  });
}

describe('bootstrap poll (CDN / FPL-backed)', () => {
  it('no polling between GWs, one wake-up just after the next deadline', () => {
    const deadline = T0 + 5 * HOUR;
    expect(bootstrapPollMs(bootstrap(deadline), T0, T0)).toBe(deadline + DEADLINE_SETTLE_MS - T0);
    expect(bootstrapPollMs(bootstrap(T0 + 4 * 24 * HOUR), T0, T0)).toBe(false);
    expect(bootstrapPollMs(bootstrap(null), T0, T0)).toBe(false);
    expect(bootstrapPollMs(undefined, 0, T0)).toBe(false);
  });

  it('checks every couple of minutes while FPL still shows the old GW after the deadline, then gives up', () => {
    near(bootstrapPollMs(bootstrap(T0 - 10 * MIN), T0, T0), KICKOFF_POLL_MS);
    expect(bootstrapPollMs(bootstrap(T0 - DEADLINE_GRACE_MS - 10 * MIN), T0, T0)).toBe(false);
  });
});

describe('live window + live data poll (DB-backed live table, captain battle, live points)', () => {
  beforeEach(() => resetLiveWindows());

  it('no polling between GWs or before the first kickoff', () => {
    const w = trackLive(13, [fx('finished')], T0, T0);
    expect(w).toEqual({ live: false, endedAt: null });
    expect(liveDataPollMs(w, T0 - HOUR, T0)).toBe(false);
    expect(liveDataPollMs(trackLive(14, [fx('not_started', T0 + HOUR)], T0, T0), 0, T0)).toBe(false);
    expect(liveDataPollMs(NOT_LIVE, T0, T0)).toBe(false);
    expect(liveDataPollMs(false, T0, T0)).toBe(false);
  });

  it('live cadence while a fixture is live', () => {
    const w = trackLive(14, [fx('finished'), fx('live')], T0, T0);
    expect(w.live).toBe(true);
    near(liveDataPollMs(w, T0, T0), LIVE_POLL_MS);
    // A past GW handed `false` never polls, even during a live window.
    expect(liveDataPollMs(false, T0, T0)).toBe(false);
  });

  it('one final refetch shortly after the last live fixture ends, then nothing', () => {
    trackLive(14, [fx('live'), fx('live')], T0, T0);
    // One of two ends: still live.
    expect(trackLive(14, [fx('finished_provisional'), fx('live')], T0 + MIN, T0 + MIN).live).toBe(true);
    const end = T0 + 10 * MIN;
    const w = trackLive(14, [fx('finished_provisional'), fx('finished_provisional')], end, end);
    expect(w).toEqual({ live: false, endedAt: end });
    // Re-rendering later doesn't move the end (stable object).
    expect(trackLive(14, [fx('finished_provisional')], end, end + 30_000)).toBe(w);
    const lastFetch = end - 5_000;
    expect(liveDataPollMs(w, lastFetch, end)).toBe(FINAL_REFETCH_DELAY_MS);
    expect(liveDataPollMs(w, lastFetch, end + 60_000)).toBe(FINAL_REFETCH_DELAY_MS - 60_000);
    // The final refetch landed: no more polling.
    expect(liveDataPollMs(w, end + FINAL_REFETCH_DELAY_MS + 300, end + FINAL_REFETCH_DELAY_MS + 400)).toBe(
      false,
    );
    expect(liveDataPollMs(w, end + 3 * HOUR, end + 3 * HOUR + 1)).toBe(false);
  });

  it('a new kickoff opens the window again', () => {
    trackLive(14, [fx('live')], T0, T0);
    trackLive(14, [fx('finished_provisional')], T0 + HOUR, T0 + HOUR);
    const w = trackLive(14, [fx('finished_provisional'), fx('live')], T0 + 2 * HOUR, T0 + 2 * HOUR);
    expect(w).toEqual({ live: true, endedAt: null });
  });

  it('an old copy (restored from the device) cannot open a live window', () => {
    const w = trackLive(14, [fx('live')], T0 - LIVE_DATA_MAX_AGE_MS - 1, T0);
    expect(w.live).toBe(false);
    expect(liveDataPollMs(w, 0, T0)).toBe(false);
    // …and when the fresh copy says "over", that is not a "last match just ended" either.
    expect(trackLive(14, [fx('finished')], T0, T0).endedAt).toBeNull();
    expect(trackLive(null, [fx('live')], T0, T0)).toBe(NOT_LIVE);
  });
});

describe('roundup poll', () => {
  it('only while the roundup is being built (and the user is around)', () => {
    near(roundupPollMs({ status: 'building' }, T0, T0), ROUNDUP_BUILDING_POLL_MS);
    expect(roundupPollMs({ status: 'building' }, T0, T0, true)).toBe(false);
    expect(roundupPollMs({ status: 'pending' }, T0, T0)).toBe(false);
    expect(roundupPollMs({ status: 'ready' }, T0, T0)).toBe(false);
    expect(roundupPollMs(undefined, 0, T0)).toBe(false);
  });
});
