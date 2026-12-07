'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AdminDbUsageSchema } from '@fant/shared';
import type { AdminDbUsage } from '@fant/shared';
import { fmt, useI18n } from '@/i18n';
import { request } from '@/lib/api';
import type { Signal } from '@/lib/api';
import { writeCardOpen } from '@/lib/localState';
import { useQueryParam } from '@/lib/useQueryParam';
import { useSection } from '@/i18n/section';
import { adminDbUsage } from '@/i18n/sections/adminDbUsage';
import { Collapsible, loadProblem } from '@/components/Collapsible';
import type { SummaryTone } from '@/components/Collapsible';
import { BoltIcon } from '@/components/icons';
import { Skeleton, cx } from '@/components/ui';

/** Above this share of the cap the projection is a warning (the API pushes admins at the same mark). */
export const WARN_PERCENT = 70;
export const CARD_ID = 'db-usage';

/** GET /v1/admin/db-usage (admin): the month-to-date Neon estimate, answered from the API's memory. */
const fetchDbUsage = (o: Signal = {}): Promise<AdminDbUsage> =>
  request('GET', '/v1/admin/db-usage', AdminDbUsageSchema, o);

function useDbUsage() {
  return useQuery({
    queryKey: ['admin', 'db-usage'],
    queryFn: ({ signal }) => fetchDbUsage({ signal }),
    staleTime: 60_000,
  });
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n));

/**
 * Admin → Settings → "Database usage" (`/admin/?card=db-usage`, where the 70 % push lands): this month's estimated
 * Neon compute against the free plan's cap, the month-end projection, awake minutes per day as plain CSS bars,
 * what woke the database and the last wakes. Lazy-loaded inside the admin route only.
 */
export default function DbUsageCard() {
  const s = useSection(adminDbUsage);
  const { t, f } = useI18n();
  const q = useDbUsage();
  const data = q.data;
  const [cardParam] = useQueryParam('card');
  const deepLinked = cardParam === CARD_ID;
  const [highlight, setHighlight] = useState(deepLinked);
  const ref = useRef<HTMLDivElement>(null);

  // `/admin/?card=db-usage`: open this card, bring it into view, focus its header and highlight it briefly.
  useState(() => {
    if (deepLinked) writeCardOpen(CARD_ID, true);
  });
  useEffect(() => {
    if (!deepLinked) return;
    const card = ref.current?.querySelector<HTMLElement>(`[data-card="${CARD_ID}"]`);
    card?.scrollIntoView({ block: 'start' });
    card?.querySelector<HTMLElement>('[data-testid=card-toggle]')?.focus({ preventScroll: true });
    const id = window.setTimeout(() => setHighlight(false), 4_000);
    return () => window.clearTimeout(id);
  }, [deepLinked, data === undefined]);

  const warn = (data?.projectedPercent ?? 0) > WARN_PERCENT;
  const tone: SummaryTone = !data ? 'neutral' : warn ? 'warning' : 'success';

  return (
    <div ref={ref} data-highlight={highlight ? 'true' : undefined}>
      <Collapsible
        id={CARD_ID}
        icon={<BoltIcon size={18} />}
        title={s.title}
        summary={data ? fmt(s.summary, { pct: f.percent(data.percent) }) : undefined}
        tone={tone}
        error={loadProblem(t, q)}
        className={cx(
          'transition-shadow duration-500 motion-reduce:transition-none',
          highlight && 'ring-2 ring-primary',
        )}
      >
        {data ? <Body data={data} warn={warn} /> : !q.isError && <Skeleton className="h-40" />}
      </Collapsible>
    </div>
  );
}

function Body({ data, warn }: { data: AdminDbUsage; warn: boolean }) {
  const s = useSection(adminDbUsage);
  const { f } = useI18n();
  const cu = (n: number) => f.decimal(n, 1);
  const maxDay = Math.max(1, ...data.days.map((d) => d.awakeMinutes));
  const pct = clampPct(data.percent);

  return (
    <div className="flex flex-col gap-4" data-testid="db-usage">
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="text-sm font-semibold text-muted">{s.usedLabel}</span>
          <span className="text-xs text-muted">{fmt(s.month, { month: data.month })}</span>
        </div>
        <p className="flex flex-wrap items-baseline gap-x-2" data-testid="db-usage-used">
          <span className="text-lg font-extrabold text-ink">
            {fmt(s.used, { used: cu(data.estCuHours), cap: cu(data.capCuHours) })}
          </span>
          <span className="text-sm font-semibold text-muted">{f.percent(data.percent)}</span>
        </p>
        <div
          role="progressbar"
          aria-label={s.usedLabel}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct)}
          className="h-3 w-full overflow-hidden rounded-full bg-surface-2"
        >
          <div
            className={cx('h-full rounded-full', warn ? 'bg-warning' : 'bg-primary')}
            style={{ width: `${pct}%` }}
          />
        </div>
        <p
          className={cx('text-sm font-semibold', warn ? 'text-warning' : 'text-ink')}
          data-testid="db-usage-projection"
          data-warn={warn ? 'true' : 'false'}
        >
          {fmt(s.projection, { cu: cu(data.projectedCuHours), pct: f.percent(data.projectedPercent) })}
        </p>
        {warn && <p className="text-sm text-warning">{s.projectionHigh}</p>}
      </div>

      <dl className="grid grid-cols-3 gap-2 text-center">
        {(
          [
            [s.awake, data.awakeMinutes],
            [s.queries, data.queries],
            [s.wakes, data.wakes],
          ] as const
        ).map(([label, n]) => (
          <div key={label} className="flex flex-col-reverse gap-0.5 rounded-xl bg-surface-2 px-2 py-2">
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="text-base font-bold text-ink tabular-nums">{f.num(Math.round(n))}</dd>
          </div>
        ))}
      </dl>

      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-bold text-ink">{s.daysTitle}</h3>
        {data.days.length === 0 ? (
          <p className="text-sm text-muted">{s.noDays}</p>
        ) : (
          <ul className="flex flex-col gap-1" data-testid="db-usage-days">
            {data.days.map((d) => {
              const day = f.date(`${d.date}T12:00:00Z`);
              const min = f.num(Math.round(d.awakeMinutes));
              return (
                <li
                  key={d.date}
                  className="flex items-center gap-2 text-xs"
                  aria-label={fmt(s.dayRow, { day, min })}
                >
                  <span className="w-14 shrink-0 text-muted" aria-hidden="true">
                    {day}
                  </span>
                  <span
                    className="h-2.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-2"
                    aria-hidden="true"
                  >
                    <span
                      className="block h-full rounded-full bg-primary"
                      style={{ width: `${clampPct((d.awakeMinutes / maxDay) * 100)}%` }}
                    />
                  </span>
                  <span className="w-10 shrink-0 text-end text-ink tabular-nums" aria-hidden="true">
                    {min}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-bold text-ink">{s.causesTitle}</h3>
        {data.topCauses.length === 0 ? (
          <p className="text-sm text-muted">{s.noCauses}</p>
        ) : (
          <ul className="flex flex-col gap-1" data-testid="db-usage-causes">
            {data.topCauses.map((c) => (
              <li key={c.cause} className="flex min-h-8 items-center justify-between gap-3 text-sm">
                <bdi dir="ltr" className="min-w-0 truncate font-mono text-xs text-ink">
                  {c.cause}
                </bdi>
                <span className="shrink-0 text-muted tabular-nums">
                  {fmt(s.causeMinutes, { min: f.num(Math.round(c.minutes)) })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {data.lastWakes.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-bold text-ink">{s.lastWakesTitle}</h3>
          <ul className="flex flex-col gap-1" data-testid="db-usage-wakes">
            {data.lastWakes.map((w) => (
              <li
                key={`${w.at}|${w.cause}`}
                className="flex min-h-8 items-center justify-between gap-3 text-sm"
              >
                <span className="shrink-0 text-muted">{f.dateTime(w.at)}</span>
                <bdi dir="ltr" className="min-w-0 truncate font-mono text-xs text-ink">
                  {w.cause}
                </bdi>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex flex-col gap-1 text-xs leading-relaxed text-muted">
        <p>{fmt(s.note, { factor: String(Number(data.calibration.toFixed(2))) })}</p>
        <p>{s.noteUncounted}</p>
      </div>
    </div>
  );
}
