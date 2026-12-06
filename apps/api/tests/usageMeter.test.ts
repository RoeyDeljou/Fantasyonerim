import { describe, expect, it } from 'vitest';
import { NEON_CALIBRATION, UsageMeter } from '../src/perf/usageMeter.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function meterAt(iso: string, id = 'proc-a') {
  const clock = { t: Date.parse(iso) };
  return { clock, meter: new UsageMeter(() => clock.t, id) };
}

describe('usage meter', () => {
  it('counts awake time, wakes and causes; applies the Neon calibration factor', () => {
    const { clock, meter } = meterAt('2026-12-10T12:00:00.000Z');
    // 10 awake hours: 2.5 CU-h raw, × 1.1 calibration.
    for (let i = 0; i < 10; i++) {
      meter.record(clock.t, HOUR, true, i % 2 === 0 ? 'job:podcast' : 'GET /v1/me');
      clock.t += HOUR;
    }
    const report = meter.report();
    expect(NEON_CALIBRATION).toBe(1.1);
    expect(report).toMatchObject({
      month: '2026-12',
      awakeMinutes: 600,
      queries: 10,
      wakes: 10,
      estCuHours: 2.75,
      capCuHours: 100,
      calibration: 1.1,
    });
    expect(report.topCauses.map((c) => c.cause).sort()).toEqual(['GET /v1/me', 'job:podcast']);
    // Newest first.
    expect(report.lastWakes[0]?.cause).toBe('GET /v1/me');
    expect(report.days).toEqual([{ date: '2026-12-10', awakeMinutes: 600 }]);
  });

  it('projects to month end (linear blended with the last 7 days) and keeps ≤ 20 wakes', () => {
    const { clock, meter } = meterAt('2026-12-01T00:00:00.000Z');
    // 1 awake hour every day for 10 days → ~31 h by month end → ~8.5 CU-h.
    for (let day = 0; day < 10; day++) {
      meter.record(clock.t, HOUR, true, 'job:x');
      clock.t += 24 * HOUR;
    }
    const report = meter.report();
    expect(report.projectedCuHours).toBeGreaterThan(8);
    expect(report.projectedCuHours).toBeLessThan(9);
    expect(report.projectedPercent).toBeCloseTo(report.projectedCuHours, 0);
    for (let i = 0; i < 30; i++) meter.record(clock.t + i, 0, true, `c${i}`);
    expect(meter.report().lastWakes).toHaveLength(20);
    expect(meter.report().lastWakes[0]?.cause).toBe('c29');
  });

  it('starts from zero in a new UTC month', () => {
    const { clock, meter } = meterAt('2026-11-30T23:00:00.000Z');
    meter.record(clock.t, 30 * MINUTE, true, 'boot');
    clock.t = Date.parse('2026-12-01T00:30:00.000Z');
    expect(meter.report()).toMatchObject({ month: '2026-12', awakeMinutes: 0, wakes: 0 });
  });

  it('adopts a newer persisted copy of this month from another process (never its own, never stale)', () => {
    const { clock, meter: a } = meterAt('2026-12-10T12:00:00.000Z', 'proc-a');
    a.record(clock.t, HOUR, true, 'boot');
    const saved = a.state();
    const b = new UsageMeter(() => clock.t, 'proc-b');
    expect(a.adopt(saved)).toBe(false);
    expect(b.adopt({ nonsense: true })).toBe(false);
    expect(b.adopt(saved)).toBe(true);
    expect(b.adopt(saved)).toBe(false);
    b.record(clock.t, 30 * MINUTE, false, 'GET /v1/me');
    expect(b.report()).toMatchObject({ awakeMinutes: 90, wakes: 1 });
    const lastMonth = { ...saved, counters: { ...saved.counters, month: '2026-11' }, savedAt: clock.t + 1 };
    expect(b.adopt(lastMonth)).toBe(false);
  });
});
