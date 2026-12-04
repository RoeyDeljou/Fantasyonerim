import { describe, expect, it } from 'vitest';
import {
  MIN_POLL_DELAY_MS,
  POLL_JITTER,
  RESUME_SPREAD_MS,
  dueIn,
  jittered,
  jitteredFor,
  lastFetchAt,
  resumeDelay,
} from './jitter';

describe('poll jitter', () => {
  it('stays within ±15 % and actually varies', () => {
    const samples = Array.from({ length: 500 }, () => jittered(30_000));
    for (const s of samples) {
      expect(s).toBeGreaterThanOrEqual(30_000 * (1 - POLL_JITTER));
      expect(s).toBeLessThanOrEqual(30_000 * (1 + POLL_JITTER));
    }
    expect(new Set(samples).size).toBeGreaterThan(100);
    expect(Math.min(...samples)).toBeLessThan(27_000);
    expect(Math.max(...samples)).toBeGreaterThan(33_000);
  });

  it('spreads resume refetches over 0–3 s', () => {
    const d = Array.from({ length: 300 }, resumeDelay);
    expect(Math.min(...d)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...d)).toBeLessThanOrEqual(RESUME_SPREAD_MS);
    expect(Math.max(...d) - Math.min(...d)).toBeGreaterThan(2_000);
  });

  it('seeded jitter: stable for one fetch, varied across fetches, within ±15 %', () => {
    expect(jitteredFor(30_000, 1234)).toBe(jitteredFor(30_000, 1234));
    const samples = Array.from({ length: 300 }, (_, i) =>
      jitteredFor(30_000, 1_700_000_000_000 + i * 31_000),
    );
    for (const s of samples) {
      expect(s).toBeGreaterThanOrEqual(30_000 * (1 - POLL_JITTER));
      expect(s).toBeLessThanOrEqual(30_000 * (1 + POLL_JITTER));
    }
    expect(new Set(samples).size).toBeGreaterThan(100);
  });

  it('dueIn counts from the last fetch and never re-arms below the minimum', () => {
    const last = 1_700_000_000_000;
    const full = dueIn(30_000, last, last);
    expect(dueIn(30_000, last, last + 10_000)).toBe(full - 10_000);
    expect(dueIn(30_000, last, last + 60_000)).toBe(MIN_POLL_DELAY_MS);
    expect(lastFetchAt({ state: { dataUpdatedAt: 5, errorUpdatedAt: 9 } })).toBe(9);
  });
});
