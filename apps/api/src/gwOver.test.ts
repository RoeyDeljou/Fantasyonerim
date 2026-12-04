import { GameweekSchema, type Fixture, type GameweekInfo } from '@fant/shared';
import { describe, expect, it } from 'vitest';
import { battleGameweek, eventsWithOver, fixturesOver, gwOver, overGameweeks } from './gwOver.js';

type Status = Fixture['status'];
const fx = (event: number, status: Status) => ({ event, status }) as Fixture;
const ev = (id: number, finished: boolean, deadline: string, dataChecked = finished): GameweekInfo =>
  ({
    id,
    name: `Gameweek ${id}`,
    deadlineTime: deadline,
    finished,
    dataChecked,
    isCurrent: false,
    isNext: false,
    averageScore: null,
    highestScore: null,
  }) as GameweekInfo;

const NOW = Date.parse('2026-12-04T11:24:00Z');
// The real situation of 2026-12-04: GW13 played out, FPL still says not finished; GW14 deadline tomorrow.
const events = [
  ev(12, true, '2026-11-28T11:00:00Z'),
  ev(13, false, '2026-12-02T18:00:00Z'),
  ev(14, false, '2026-12-05T11:00:00Z'),
];

function fakeFpl(byEvent: Record<number, Fixture[]>, fail = false) {
  const calls: number[] = [];
  return {
    calls,
    async getFixtures(event?: number): Promise<Fixture[]> {
      calls.push(event ?? 0);
      if (fail) throw new Error('FPL down');
      return byEvent[event ?? 0] ?? [];
    },
  };
}

describe('fixturesOver / gwOver', () => {
  it('provisional: every fixture finished or finished_provisional; final: every fixture finished', () => {
    const mixed = [fx(13, 'finished'), fx(13, 'finished_provisional')];
    expect(fixturesOver(mixed, 'provisional')).toBe(true);
    expect(fixturesOver(mixed, 'final')).toBe(false);
    expect(fixturesOver([fx(13, 'finished'), fx(13, 'finished')], 'final')).toBe(true);
  });

  it('is never over mid-GW or without fixtures', () => {
    expect(fixturesOver([fx(13, 'finished'), fx(13, 'live')], 'provisional')).toBe(false);
    expect(fixturesOver([fx(13, 'finished'), fx(13, 'not_started')], 'provisional')).toBe(false);
    expect(fixturesOver([], 'provisional')).toBe(false);
    expect(gwOver(ev(13, false, '2026-12-02T18:00:00Z'), [], 'provisional')).toBe(false);
  });

  it("FPL's finished flag wins; only the GW's own fixtures count", () => {
    expect(gwOver(ev(13, true, '2026-12-02T18:00:00Z'), [], 'final')).toBe(true);
    const list = [fx(13, 'finished'), fx(14, 'not_started')];
    expect(gwOver(ev(13, false, '2026-12-02T18:00:00Z'), list, 'final')).toBe(true);
    expect(gwOver(ev(14, false, '2026-12-05T11:00:00Z'), list, 'provisional')).toBe(false);
  });
});

describe('overGameweeks / eventsWithOver', () => {
  it('reads fixtures only for started GWs FPL has not finished, and marks them over', async () => {
    const fpl = fakeFpl({ 13: [fx(13, 'finished'), fx(13, 'finished_provisional')] });
    expect([...(await overGameweeks(fpl, { events }, NOW, 'provisional'))].sort()).toEqual([12, 13]);
    expect([...(await overGameweeks(fpl, { events }, NOW, 'final'))]).toEqual([12]);
    expect(fpl.calls).toEqual([13, 13]);
    const list = await eventsWithOver(fpl, { events }, NOW);
    expect(list.map((e) => [e.id, e.finished, e.dataChecked])).toEqual([
      [12, true, true],
      [13, true, false],
      [14, false, false],
    ]);
  });

  it('a fixtures failure falls back to the FPL flag (and reports it)', async () => {
    const errors: number[] = [];
    const over = await overGameweeks(fakeFpl({}, true), { events }, NOW, 'provisional', (_e, gw) =>
      errors.push(gw),
    );
    expect([...over]).toEqual([12]);
    expect(errors).toEqual([13]);
  });
});

describe('battleGameweek', () => {
  const bootstrap = { currentEvent: GameweekSchema.parse(13), nextEvent: GameweekSchema.parse(14), events };

  it('moves to the next GW once the current one is over', async () => {
    expect(
      await battleGameweek(fakeFpl({ 13: [fx(13, 'finished'), fx(13, 'finished_provisional')] }), bootstrap),
    ).toBe(14);
  });

  it('stays on the current GW mid-GW, without fixtures, or when FPL fails', async () => {
    expect(await battleGameweek(fakeFpl({ 13: [fx(13, 'finished'), fx(13, 'live')] }), bootstrap)).toBe(13);
    expect(await battleGameweek(fakeFpl({}), bootstrap)).toBe(13);
    expect(await battleGameweek(fakeFpl({}, true), bootstrap)).toBe(13);
  });

  it('next GW before the season; current GW at the season end; FPL finished → next', async () => {
    expect(await battleGameweek(fakeFpl({}), { ...bootstrap, currentEvent: null })).toBe(14);
    expect(await battleGameweek(fakeFpl({}), { ...bootstrap, nextEvent: null })).toBe(13);
    const finished = events.map((e) => (e.id === 13 ? { ...e, finished: true } : e));
    expect(await battleGameweek(fakeFpl({}), { ...bootstrap, events: finished })).toBe(14);
  });
});
