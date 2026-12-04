import { describe, expect, it } from 'vitest';
import { nextAsk, parseTeamId, runTone, shortDateTime } from './fplLadCaptain';

const TZ = 'Asia/Jerusalem';

describe('shortDateTime', () => {
  it('formats as DD.MM HH:mm in Israel time (winter, UTC+2)', () => {
    expect(shortDateTime('2026-12-05T09:00:00.000Z', TZ)).toBe('05.12 11:00');
  });
  it('uses summer time (UTC+3) and a 24 h clock', () => {
    expect(shortDateTime('2026-08-21T14:30:00Z', TZ)).toBe('21.08 17:30');
  });
  it('crosses midnight into the next Israeli day', () => {
    expect(shortDateTime('2026-12-31T22:15:00+00:00', TZ)).toBe('01.01 00:15');
  });
});

describe('nextAsk', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  it('is off when disabled, even with a time', () => {
    expect(nextAsk({ enabled: false, nextAskAt: '2026-12-05T09:00:00Z' }, now, TZ)).toEqual({ kind: 'off' });
  });
  it('is none when on but no gameweek is ahead', () => {
    expect(nextAsk({ enabled: true, nextAskAt: null }, now, TZ)).toEqual({ kind: 'none' });
  });
  it('is a future time', () => {
    expect(nextAsk({ enabled: true, nextAskAt: '2026-12-05T09:00:00Z' }, now, TZ)).toEqual({
      kind: 'at',
      at: '05.12 11:00',
    });
  });
  it('is due once the time has passed (window open)', () => {
    expect(nextAsk({ enabled: true, nextAskAt: '2026-12-04T11:30:00Z' }, now, TZ)).toEqual({
      kind: 'due',
      at: '04.12 13:30',
    });
    expect(nextAsk({ enabled: true, nextAskAt: '2026-12-04T12:00:00Z' }, now, TZ).kind).toBe('due');
  });
});

describe('runTone', () => {
  it('maps every status to a theme tone', () => {
    expect(runTone('picked')).toBe('success');
    expect(runTone('manual')).toBe('primary');
    expect(runTone('failed')).toBe('live');
    expect(runTone('pending')).toBe('warning');
  });
});

describe('parseTeamId', () => {
  it('accepts a positive whole number (trimmed)', () => {
    expect(parseTeamId(' 28060 ')).toBe(28060);
  });
  it.each(['', 'abc', '0', '-5', '12.5', '1e5', '100000000'])('rejects %j', (v) => {
    expect(parseTeamId(v)).toBeNull();
  });
});
