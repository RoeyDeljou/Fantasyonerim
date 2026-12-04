'use client';

import { useMemo } from 'react';
import type { FplEntryId, FplPlayerId, Gameweek, LivePick } from '@fant/shared';
import { fmt, useI18n } from '@/i18n';
import { isApiError } from '@/lib/api';
import { useEntry, useEntryLive, useFixtures, usePicks } from '@/lib/queries';
import { useLeagueAvatars } from '@/lib/avatarApi';
import { UserAvatar } from '../UserAvatar';
import type { FplIndex, LivePoll } from '@/lib/queries';
import { BottomSheet } from '../BottomSheet';
import { EmptyState, ErrorState, Skeleton } from '../ui';
import { Pitch } from './Pitch';
import { TeamHeader, pitchLabel } from './TeamParts';

/** Read-only view of another manager's team for the current GW (Table / Live Action rows). */
export function ManagerSheet({
  entryId,
  title,
  event,
  index,
  liveInterval,
  onClose,
}: {
  entryId: FplEntryId | null;
  title: string;
  event: Gameweek | null;
  index: FplIndex | undefined;
  /** The current GW's live window (`useLivePollInterval`); only applied when `event` is the current GW. */
  liveInterval: LivePoll;
  onClose(): void;
}) {
  const { t } = useI18n();
  return (
    <BottomSheet open={entryId !== null} onClose={onClose} title={fmt(t.table.managerTeam, { name: title })}>
      {entryId !== null && index && event !== null ? (
        <ManagerTeam entryId={entryId} name={title} event={event} index={index} liveInterval={liveInterval} />
      ) : (
        <EmptyState title={t.myTeam.seasonNotStarted} />
      )}
    </BottomSheet>
  );
}

function ManagerTeam({
  entryId,
  name,
  event,
  index,
  liveInterval,
}: {
  entryId: FplEntryId;
  name: string;
  event: Gameweek;
  index: FplIndex;
  liveInterval: LivePoll;
}) {
  const { t } = useI18n();
  const entry = useEntry(entryId);
  const picks = usePicks(entryId, event);
  const live = useEntryLive(entryId, event, event === index.bootstrap.currentEvent ? liveInterval : false);
  const fixtures = useFixtures(event);
  const avatars = useLeagueAvatars();
  const liveByPlayer = useMemo(
    () =>
      live.data ? new Map<FplPlayerId, LivePick>(live.data.picks.map((p) => [p.playerId, p])) : undefined,
    [live.data],
  );

  if (picks.isPending) {
    return (
      <div className="flex flex-col gap-3" role="status" aria-busy="true">
        <Skeleton className="h-40" />
        <Skeleton className="h-96" />
      </div>
    );
  }
  if (!picks.data) {
    return isApiError(picks.error, 'not_found') ? (
      <EmptyState title={t.myTeam.noData} />
    ) : (
      <ErrorState error={picks.error} onRetry={() => picks.refetch()} />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <TeamHeader
        entry={entry.data}
        picks={picks.data}
        pointsOverride={live.data?.livePoints}
        total={live.data?.liveTotal ?? null}
        lead={
          <span data-testid="manager-avatar" className="shrink-0">
            <UserAvatar
              name={entry.data?.managerName ?? name}
              avatarUrl={avatars.get(entryId)}
              className="flex size-12 items-center justify-center rounded-full bg-accent text-base font-bold text-on-accent"
            />
          </span>
        }
      />
      <Pitch
        picks={picks.data.picks}
        index={index}
        liveByPlayer={liveByPlayer}
        renderLabel={(p, player) => pitchLabel(p, player, liveByPlayer, fixtures.data, index, t)}
      />
    </div>
  );
}
