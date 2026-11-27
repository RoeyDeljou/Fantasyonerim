'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSection } from '@/i18n/section';
import { outage } from '@/i18n/sections/outage';
import { checkDbHealth } from '@/lib/health';
import { CloseIcon } from './icons';

/** While the banner is up, `/health` is asked this often whether the database is back. */
export const HEALTH_POLL_MS = 60_000;
const DISMISSED_KEY = 'fant.outage.dismissed';

function wasDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * "Some features are temporarily unavailable…": a slim strip under the header of every tab while the API reports the
 * database down (a 503 `upstream_unavailable` answer, or `/health` `{db:'down'}`). Dismissible for the browser
 * session; goes away by itself once the database answers again. Its own chunk, mounted only during an outage.
 */
export function OutageBanner({ open }: { open: boolean }) {
  const s = useSection(outage);
  const [dismissed, setDismissed] = useState(wasDismissed);

  // The database is back: what failed meanwhile (news, community, captain battle, me…) reloads by itself.
  const qc = useQueryClient();
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) void qc.invalidateQueries({ predicate: (q) => q.state.status === 'error' });
    wasOpen.current = open;
  }, [open, qc]);

  useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void checkDbHealth();
    }, HEALTH_POLL_MS);
    return () => window.clearInterval(id);
  }, [open]);

  if (!open || dismissed) return null;
  return (
    <div
      role="status"
      data-testid="outage-banner"
      className="shrink-0 border-b border-line bg-warning-soft text-ink"
    >
      <div className="mx-auto flex max-w-xl items-center gap-1 ps-4 pe-1">
        <p className="min-w-0 flex-1 py-1.5 text-xs leading-snug font-semibold">{s.text}</p>
        <button
          type="button"
          aria-label={s.dismiss}
          className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted hover:text-ink"
          onClick={() => {
            try {
              window.sessionStorage.setItem(DISMISSED_KEY, '1');
            } catch {
              // private mode: dismissed for this page only
            }
            setDismissed(true);
          }}
        >
          <CloseIcon size={18} />
        </button>
      </div>
    </div>
  );
}
