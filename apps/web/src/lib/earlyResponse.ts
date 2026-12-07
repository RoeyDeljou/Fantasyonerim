/**
 * The client half of lib/earlyFetch.ts: adopting a response the inline <head> script already requested. Kept apart
 * so lib/api.ts doesn't pull the script builder (and the functions serialized into it) into every route's bundle.
 */
export const EARLY_KEY = '__fantEarly';
export const EARLY_MAX_AGE_MS = 15_000;

interface EarlyEntry {
  at: number;
  token: string;
  res: Promise<Response>;
}

/**
 * The response the inline script already requested for this exact path (`/v1/news?limit=15`) and token, at most
 * once; null when there is none (or it is stale) — the caller then fetches normally.
 */
export function takeEarlyResponse(pathWithSearch: string, token: string | null): Promise<Response> | null {
  if (typeof window === 'undefined' || !token) return null;
  const all = (window as unknown as Record<string, Record<string, EarlyEntry> | undefined>)[EARLY_KEY];
  const hit = all?.[pathWithSearch];
  if (!all || !hit) return null;
  delete all[pathWithSearch];
  if (hit.token !== token || Date.now() - hit.at > EARLY_MAX_AGE_MS) return null;
  return hit.res;
}
