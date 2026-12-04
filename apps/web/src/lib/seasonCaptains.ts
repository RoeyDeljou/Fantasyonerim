'use client';

import { skipToken, useQuery } from '@tanstack/react-query';
import { SeasonCaptainsSchema } from '@fant/shared';
import { request } from './api';
import { qk } from './queries';

/**
 * Season Captain Battle data. Lives outside api.ts / queries.ts so that only the lazy season chunk
 * (screens/SeasonCaptains.tsx) carries it, not the main bundle every tab loads.
 */
export function useSeasonCaptains(enabled: boolean) {
  return useQuery({
    queryKey: qk.seasonCaptains,
    // Public (no viewer key). DB-backed and changes once per GW: no polling — mount, focus and pull-to-refresh.
    queryFn: enabled
      ? ({ signal }) => request('GET', '/v1/league/season-captains', SeasonCaptainsSchema, { signal })
      : skipToken,
    staleTime: (q) => (q.state.data?.status === 'ready' ? 10 * 60_000 : 30_000),
  });
}
