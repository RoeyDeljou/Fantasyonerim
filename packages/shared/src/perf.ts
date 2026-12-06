import * as z from 'zod/mini';

const IsoSchema = z.string().check(z.iso.datetime({ offset: true }));

/**
 * GET /v1/versions — memory only, never touches the database. One opaque token per feed; it changes whenever that
 * feed's content may have changed (and after every API restart). The web app compares them with the tokens it saw
 * last and skips refetching feeds whose token is unchanged on app open.
 *
 * - `news`: GET /v1/news (every page / filter), /v1/news/filters, /v1/news/:id. Stories also change when the
 *   first one expires (`expiresAt`), which no token can announce: refetch /v1/news/stories when it did.
 * - `community`: the community feed head (GET /v1/community/posts without cursor/author).
 * - `communityViewer`: the signed-in viewer's own overlay on that feed (likes, blocks, "mine"); null when the
 *   request carries no (cached) session. The feed changed for this viewer if `community` OR this changed.
 * - `config`: GET /v1/config.
 *
 * The same responses carry a strong ETag built from these versions: send it back as If-None-Match to get a bodiless
 * 304 straight from memory (browsers do this by themselves for cached responses).
 */
export const VersionsSchema = z.object({
  news: z.string(),
  community: z.string(),
  communityViewer: z._default(z.nullable(z.string()), null),
  config: z.string(),
});
export type Versions = z.infer<typeof VersionsSchema>;

/**
 * GET /v1/admin/db-usage (admin) — Neon compute usage this calendar month (UTC; Neon's free plan resets monthly),
 * ESTIMATED from the API's own query clock: awake minutes = union of [query, query + 5 min) windows (Neon suspends
 * ~5 min after the last query), CU-hours = awake hours × 0.25 CU × `calibration` (1.1: Neon also bills start-up /
 * suspend overhead the app can't see; measured Dec 2026). Queries from outside the API (psql, the Neon console) are
 * not counted.
 */
export const AdminDbUsageSchema = z.object({
  /** YYYY-MM (UTC). */
  month: z.string(),
  awakeMinutes: z.number(),
  queries: z._default(z.number(), 0),
  wakes: z._default(z.number(), 0),
  estCuHours: z.number(),
  capCuHours: z.number(),
  /** estCuHours / capCuHours, in %. */
  percent: z.number(),
  /** Month-end projection: linear on the days elapsed, blended 50/50 with the last 7 days' rate. */
  projectedCuHours: z.number(),
  projectedPercent: z._default(z.number(), 0),
  calibration: z._default(z.number(), 1),
  /** Per UTC day of the month. */
  days: z.array(z.object({ date: z.string(), awakeMinutes: z.number() })),
  /** What opened the awake windows ("GET /v1/me", "job:podcast", "boot", …), most minutes first. */
  topCauses: z.array(z.object({ cause: z.string(), minutes: z.number() })),
  /** The most recent wakes (newest first, ≤ 20). */
  lastWakes: z.array(z.object({ at: IsoSchema, cause: z.string() })),
});
export type AdminDbUsage = z.infer<typeof AdminDbUsageSchema>;
