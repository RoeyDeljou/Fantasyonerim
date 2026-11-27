'use client';

import { useSyncExternalStore } from 'react';

/**
 * "The database is down" as last seen by this tab: the time of the latest DB-outage answer (lib/api.ts `isDbDown`
 * or `/health` `{db:'down'}`), 0 when it isn't (or a DB-backed route answered again). Drives the slim outage banner
 * (components/OutageBanner.tsx, its own chunk); kept tiny because lib/api.ts — on every route — reports into it.
 */
let seenAt = 0;
const listeners = new Set<() => void>();

export function noteDb(down: boolean): void {
  if (!down && seenAt === 0) return;
  seenAt = down ? Date.now() : 0;
  listeners.forEach((l) => l());
}

/** When the outage was last seen (ms epoch), 0 = none. */
export function dbDownAt(): number {
  return seenAt;
}

export function useDbDownAt(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    dbDownAt,
    () => 0,
  );
}
