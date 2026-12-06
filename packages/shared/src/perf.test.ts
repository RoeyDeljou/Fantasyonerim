import { describe, expect, it } from 'vitest';
import { AdminDbUsageSchema, VersionsSchema } from './perf.js';

describe('perf contract', () => {
  it('VersionsSchema defaults communityViewer to null (older servers)', () => {
    expect(VersionsSchema.parse({ news: 'a.1', community: 'a.2', config: 'a.3' })).toEqual({
      news: 'a.1',
      community: 'a.2',
      communityViewer: null,
      config: 'a.3',
    });
    expect(() => VersionsSchema.parse({ news: 'a.1', community: 'a.2' })).toThrow();
  });

  it('AdminDbUsageSchema accepts a report and fills the additive defaults', () => {
    const parsed = AdminDbUsageSchema.parse({
      month: '2026-12',
      awakeMinutes: 120,
      estCuHours: 0.55,
      capCuHours: 100,
      percent: 0.6,
      projectedCuHours: 3.1,
      days: [{ date: '2026-12-01', awakeMinutes: 120 }],
      topCauses: [{ cause: 'job:podcast', minutes: 30 }],
      lastWakes: [{ at: '2026-12-01T10:00:00.000Z', cause: 'GET /v1/me' }],
    });
    expect(parsed).toMatchObject({ queries: 0, wakes: 0, projectedPercent: 0, calibration: 1 });
    expect(() =>
      AdminDbUsageSchema.parse({ ...parsed, lastWakes: [{ at: 'yesterday', cause: 'x' }] }),
    ).toThrow();
  });
});
