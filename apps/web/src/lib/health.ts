import { API_BASE_URL } from './api';
import { dbDownAt, noteDb } from './outage';

/** No `db` field on `/health` (older API) and no outage answer for this long: assume it is over. */
export const OUTAGE_STALE_MS = 3 * 60_000;

/** `/health` body (`db: 'ok' | 'down'`) → true (DB down) / false (DB up) / null (the API doesn't say). */
export function healthDb(body: unknown): boolean | null {
  if (typeof body !== 'object' || body === null) return null;
  const db = (body as { db?: unknown }).db;
  return db === 'down' ? true : db === 'ok' || db === 'up' ? false : null;
}

/** Asks `/health` whether the database is back (used by the outage banner while it is up). */
export async function checkDbHealth(now = Date.now()): Promise<void> {
  try {
    const res = await fetch(`${API_BASE_URL}/health`, { cache: 'no-store', credentials: 'omit' });
    const down = res.ok ? healthDb(await res.json()) : null;
    if (down !== null) noteDb(down);
    else if (now - dbDownAt() > OUTAGE_STALE_MS) noteDb(false);
  } catch {
    // offline / API asleep: keep what we know
  }
}
