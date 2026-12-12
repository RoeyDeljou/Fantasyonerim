'use client';

import type { FplPlayerId, Gameweek } from '@fant/shared';
import { useI18n } from '@/i18n';
import { adminCaptainVote } from '@/i18n/sections/adminCaptainVote';
import { useSection } from '@/i18n/section';
import { useCaptainVoters } from '@/lib/captainVoteApi';
import { BottomSheet } from '@/components/BottomSheet';
import { UserAvatar } from '@/components/UserAvatar';
import { Button, InlineError, Spinner } from '@/components/ui';

/**
 * Admin → Community captain card: tap a tally row → who voted for that player in that GW (newest first).
 * Its own chunk (CommunityCaptainCard loads it on the first tap). Strings: i18n/sections/adminCaptainVote.ts.
 */
export function CaptainVotersSheet({
  open,
  onClose,
  event,
  playerId,
  title,
}: {
  open: boolean;
  onClose(): void;
  event: Gameweek | null;
  playerId: FplPlayerId | null;
  /** "Haaland · 5 votes". */
  title: string;
}) {
  const s = useSection(adminCaptainVote);
  const { t, f } = useI18n();
  const q = useCaptainVoters(open && event !== null && playerId !== null ? { event, playerId } : null);
  return (
    <BottomSheet open={open} onClose={onClose} title={title}>
      <div data-testid="voters-sheet" className="flex flex-col gap-2 pb-2">
        {q.isPending ? (
          <p role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-muted">
            <Spinner />
            {s.votersLoading}
          </p>
        ) : q.isError ? (
          <div className="flex flex-col gap-2" data-testid="voters-error">
            <InlineError>{s.votersFailed}</InlineError>
            <Button variant="secondary" onClick={() => void q.refetch()} disabled={q.isFetching}>
              {q.isFetching ? <Spinner /> : null}
              {t.common.retry}
            </Button>
          </div>
        ) : q.data.voters.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted" data-testid="voters-empty">
            {s.votersEmpty}
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-line" data-testid="voters-list">
            {q.data.voters.map((v) => (
              <li key={v.userId} className="flex min-h-11 items-center gap-3 py-2" data-testid="voter">
                <UserAvatar
                  name={v.name}
                  avatarUrl={v.avatarUrl}
                  className="flex size-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-sm font-bold text-ink"
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span dir="auto" className="name-start truncate text-sm font-semibold text-ink">
                    {v.name}
                  </span>
                  <span dir="auto" className="name-start truncate text-xs text-muted">
                    {v.teamName ?? s.votersNoTeam}
                  </span>
                </span>
                <time
                  dateTime={v.votedAt}
                  className="shrink-0 text-xs text-muted"
                  title={f.dateTime(v.votedAt)}
                >
                  {f.relative(v.votedAt)}
                </time>
              </li>
            ))}
          </ul>
        )}
      </div>
    </BottomSheet>
  );
}
