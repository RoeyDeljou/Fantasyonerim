'use client';

import { useState } from 'react';
import type { AdminFplLadCaptain } from '@fant/shared';
import { DISPLAY_TIME_ZONE, fmt, useI18n } from '@/i18n';
import { useSection } from '@/i18n/section';
import { adminAssistant } from '@/i18n/sections/adminAssistant';
import { isApiError } from '@/lib/api';
import { useAskFplLadCaptain, useFplLadCaptain, useSaveFplLadCaptain } from '@/lib/adminQueries';
import { nextAsk, parseTeamId, runTone, shortDateTime } from '@/lib/fplLadCaptain';
import { useFplIndex } from '@/lib/queries';
import { isolate } from '@/lib/text';
import { ImageWithFallback, fplImage } from '@/components/FplImages';
import { CheckIcon, ChevronDownIcon, ClockIcon, CrownIcon, RefreshIcon } from '@/components/icons';
import {
  Badge,
  Button,
  InlineError,
  Skeleton,
  Spinner,
  Switch,
  TextField,
  cx,
  errorMessage,
} from '@/components/ui';

type Run = NonNullable<AdminFplLadCaptain['lastRun']>;
type AskMode = 'test' | 'notify';

/**
 * Admin → Settings → "Ask Alfie (FPL Lad)" → "Alfie's captain pick (automatic)": on/off, when Alfie is asked next,
 * the latest run (GW, status, his answer as received, the matched player, credits, error) and "Ask now" (a test that
 * doesn't notify the fans, or one that does — both behind a confirm). The Team ID is behind "Advanced".
 * Data: GET/PUT /v1/admin/fpl-lad-captain, POST …/ask (lib/adminQueries.ts). Not a <form>: it sits next to the card's.
 */
export function FplLadCaptainSection() {
  const s = useSection(adminAssistant);
  const { t } = useI18n();
  const query = useFplLadCaptain(true);
  const save = useSaveFplLadCaptain();
  const data = query.data;

  return (
    <section
      className="flex flex-col gap-3 border-t border-line pt-3"
      aria-labelledby="alfie-captain-title"
      data-testid="alfie-captain"
    >
      <h3 id="alfie-captain-title" className="flex items-center gap-2 text-base font-bold text-ink">
        <CrownIcon size={18} className="shrink-0 text-primary" />
        {s.capTitle}
      </h3>
      <p className="text-sm text-muted">{s.capHelp}</p>
      {data ? (
        <>
          <Switch
            label={s.capSwitch}
            description={data.enabled ? s.capSwitchOn : s.capSwitchOff}
            checked={save.isPending ? save.variables.enabled : data.enabled}
            disabled={save.isPending}
            onChange={(enabled) => save.mutate({ enabled, teamId: data.teamId })}
          />
          {save.isError && <InlineError>{errorMessage(t, save.error)}</InlineError>}
          <NextAskLine data={data} now={query.dataUpdatedAt} />
          {!data.hasGuestToken && <p className="text-sm text-muted">{s.capNoGuest}</p>}
          <LastRun run={data.lastRun} />
          <AskNow />
          <TeamIdField data={data} />
        </>
      ) : query.isError ? (
        <div className="flex flex-col gap-2" data-testid="alfie-captain-error">
          <InlineError>{errorMessage(t, query.error)}</InlineError>
          <Button variant="secondary" className="self-start" onClick={() => void query.refetch()}>
            <RefreshIcon size={16} />
            {t.common.retry}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2" aria-busy="true" data-testid="alfie-captain-loading">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}
    </section>
  );
}

function NextAskLine({ data, now }: { data: AdminFplLadCaptain; now: number }) {
  const s = useSection(adminAssistant);
  const next = nextAsk(data, now, DISPLAY_TIME_ZONE);
  const text =
    next.kind === 'off'
      ? s.capNextOff
      : next.kind === 'none'
        ? s.capNextNone
        : fmt(next.kind === 'at' ? s.capNextAt : s.capNextDue, { time: next.at });
  return (
    <p
      className={cx(
        'flex items-center gap-2 text-sm font-semibold',
        next.kind === 'off' || next.kind === 'none' ? 'text-muted' : 'text-ink',
      )}
      data-testid="alfie-captain-next"
      data-kind={next.kind}
    >
      <ClockIcon size={16} className="shrink-0" />
      <span>{text}</span>
    </p>
  );
}

function LastRun({ run }: { run: Run | null }) {
  const s = useSection(adminAssistant);
  const { f } = useI18n();
  const index = useFplIndex().index;
  if (!run) {
    return (
      <p className="text-sm text-muted" data-testid="alfie-captain-run" data-status="none">
        {s.capNoRun}
      </p>
    );
  }
  const label = { picked: s.capPicked, manual: s.capManual, failed: s.capFailed, pending: s.capPending };
  const player = run.playerId === null ? undefined : index?.players.get(run.playerId);
  const team = player ? index?.teams.get(player.teamId) : undefined;
  const name = player?.webName ?? run.playerName;
  return (
    <div
      className="flex flex-col gap-2 rounded-xl border border-line p-3"
      data-testid="alfie-captain-run"
      data-status={run.status}
      data-event={run.event}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-sm font-bold text-ink">
          {fmt(s.capLastRun, { gw: run.event })}
        </span>
        <Badge tone={runTone(run.status)}>{label[run.status]}</Badge>
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-semibold text-muted">{s.capAnswer}</span>
        {run.answer ? (
          <q
            dir="auto"
            className="rounded-lg bg-surface-2 px-2 py-1.5 text-sm break-words text-ink"
            data-testid="alfie-captain-answer"
          >
            {run.answer}
          </q>
        ) : (
          <span className="text-sm text-muted">{s.capNotAsked}</span>
        )}
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-xs font-semibold text-muted">{s.capPlayer}</span>
        {name ? (
          <span
            className="flex items-center gap-2"
            data-testid="alfie-captain-player"
            data-player={run.playerId}
          >
            <ImageWithFallback
              src={player ? fplImage.photo(player.photoCode) : null}
              name={name}
              className="h-10 w-8 shrink-0 rounded bg-surface-2 object-cover object-top"
              fallbackClassName="size-8 text-[10px]"
            />
            <span dir="auto" className="name-start min-w-0 flex-1 truncate text-sm font-semibold text-ink">
              {name}
            </span>
            {team && <Badge>{team.shortName}</Badge>}
          </span>
        ) : (
          <span className="text-sm text-muted">{s.capNoPlayer}</span>
        )}
      </div>
      <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
        {run.askedAt && (
          <span data-testid="alfie-captain-asked">
            {fmt(s.capAskedAt, { time: shortDateTime(run.askedAt, DISPLAY_TIME_ZONE) })}
          </span>
        )}
        {run.creditsBalance !== null && (
          <span data-testid="alfie-captain-credits">
            {fmt(s.capCredits, { n: f.num(run.creditsBalance) })}
          </span>
        )}
        <span>{fmt(s.capAttempts, { n: f.num(run.attempts) })}</span>
      </p>
      {run.error && (
        <p
          className="rounded-lg bg-live-soft px-2 py-1.5 text-sm text-live"
          data-testid="alfie-captain-error-text"
        >
          <span className="font-semibold">{s.capError}: </span>
          <bdi dir="auto" className="break-words">
            {run.error}
          </bdi>
        </p>
      )}
    </div>
  );
}

/** "Ask now" (no push) and "Ask now and notify fans", each behind an inline confirm; the outcome below. */
function AskNow() {
  const s = useSection(adminAssistant);
  const { t } = useI18n();
  const ask = useAskFplLadCaptain();
  const [confirm, setConfirm] = useState<AskMode | null>(null);
  const [result, setResult] = useState<Run | null>(null);

  function run(mode: AskMode) {
    setResult(null);
    ask.mutate(
      { notify: mode === 'notify' },
      {
        onSuccess: (d) => setResult(d.lastRun),
        onSettled: () => setConfirm(null),
      },
    );
  }

  const outcome = result
    ? result.status === 'picked'
      ? fmt(s.capResultPicked, { name: isolate(result.playerName ?? '?'), gw: result.event })
      : result.status === 'manual'
        ? fmt(s.capResultManual, { gw: result.event })
        : fmt(s.capResultNone, { gw: result.event })
    : null;

  return (
    <div className="flex flex-col gap-2" data-testid="alfie-captain-ask">
      {confirm ? (
        <div
          role="group"
          aria-label={confirm === 'notify' ? s.capAskNotify : s.capAskNow}
          className="flex flex-col gap-2 rounded-xl bg-surface-2 p-3"
          data-testid="alfie-captain-confirm"
          data-mode={confirm}
        >
          <p className="text-sm text-ink">{confirm === 'notify' ? s.capConfirmNotify : s.capConfirmTest}</p>
          {ask.isPending && (
            <p role="status" className="flex items-center gap-2 text-sm font-semibold text-muted">
              <Spinner />
              {s.capAsking}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              className="flex-1"
              disabled={ask.isPending}
              onClick={() => run(confirm)}
              data-testid="alfie-captain-confirm-yes"
            >
              {ask.isPending && <Spinner />}
              {confirm === 'notify' ? s.capConfirmNotifyYes : s.capConfirmYes}
            </Button>
            <Button
              variant="ghost"
              className="flex-1"
              disabled={ask.isPending}
              onClick={() => setConfirm(null)}
            >
              {t.common.cancel}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setConfirm('test')} data-testid="alfie-captain-ask-now">
            {s.capAskNow}
          </Button>
          <Button
            variant="ghost"
            className="border border-line"
            onClick={() => setConfirm('notify')}
            data-testid="alfie-captain-ask-notify"
          >
            {s.capAskNotify}
          </Button>
        </div>
      )}
      {ask.isError && (
        <div data-testid="alfie-captain-ask-error">
          <InlineError>
            {isApiError(ask.error, 'conflict') ? s.capNoGwAhead : errorMessage(t, ask.error)}
          </InlineError>
        </div>
      )}
      {outcome && result && (
        <p
          role="status"
          className={cx(
            'rounded-xl px-3 py-2 text-sm font-semibold',
            result.status === 'picked' ? 'bg-success-soft text-success' : 'bg-surface-2 text-ink',
          )}
          data-testid="alfie-captain-result"
          data-status={result.status}
        >
          {outcome}
        </p>
      )}
    </div>
  );
}

/** Advanced, collapsed: the Team ID the app's FPL Lad account asks about. */
function TeamIdField({ data }: { data: AdminFplLadCaptain }) {
  const s = useSection(adminAssistant);
  const { t } = useI18n();
  const save = useSaveFplLadCaptain();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState(String(data.teamId));
  const [invalid, setInvalid] = useState(false);
  const [flash, setFlash] = useState(false);

  function submit() {
    const teamId = parseTeamId(input);
    if (teamId === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setFlash(false);
    save.mutate({ enabled: data.enabled, teamId }, { onSuccess: () => setFlash(true) });
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="alfie-captain-advanced"
        onClick={() => setOpen((o) => !o)}
        className="-ms-2 inline-flex min-h-11 items-center gap-1.5 self-start rounded-lg px-2 text-sm font-semibold text-primary hover:bg-surface-2"
        data-testid="alfie-captain-advanced"
      >
        <ChevronDownIcon
          size={16}
          aria-hidden="true"
          className={cx('shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-180')}
        />
        {s.capAdvanced}
      </button>
      <div id="alfie-captain-advanced" hidden={!open} className="flex flex-col gap-2">
        <TextField
          label={s.capTeamId}
          hint={s.capTeamHint}
          inputMode="numeric"
          dir="ltr"
          autoComplete="off"
          value={input}
          error={invalid ? s.testerInvalid : null}
          onChange={(e) => {
            setInput(e.target.value);
            setInvalid(false);
            setFlash(false);
          }}
          onKeyDown={(e) => {
            // Enter saves the Team ID, never the Ask Alfie settings form around this section.
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
          data-testid="alfie-captain-team"
        />
        {save.isError && <InlineError>{errorMessage(t, save.error)}</InlineError>}
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="secondary"
            disabled={save.isPending}
            onClick={submit}
            data-testid="alfie-captain-team-save"
          >
            {save.isPending && <Spinner />}
            {s.capTeamSave}
          </Button>
          {flash && (
            <span role="status" className="flex items-center gap-1 text-sm font-semibold text-success">
              <CheckIcon size={16} />
              {t.common.saved}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
