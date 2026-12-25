import * as z from 'zod/mini';
import { FplEntryIdSchema, FplPlayerIdSchema, GameweekSchema } from './ids.js';

/**
 * FPL Lad auto captain: 2 hours before each deadline the API asks FPL Lad's "Alfie" (through the app's own FPL Lad
 * guest account) who the best captain for the coming GW is, matches the answer to an FPL player and sets it as the
 * FPL Lad captain of that GW's captain battle — no admin involved. Admins cannot pick it by hand.
 */

const iso = () => z.string().check(z.iso.datetime({ offset: true }));

export const FplLadCaptainRunStatusSchema = z.enum([
  /** Asked (or about to be asked) and not settled yet: retried every 5 minutes until 10 minutes before the deadline. */
  'pending',
  /** Alfie's answer was matched and set as the FPL Lad captain automatically. */
  'picked',
  /** Legacy (before Dec 2026, when admins could pick by hand): read-only, never written, never blocks the automatic pick. */
  'manual',
  /** No usable answer by 10 minutes before the deadline: the admins were pushed to ask again. */
  'failed',
]);
export type FplLadCaptainRunStatus = z.infer<typeof FplLadCaptainRunStatusSchema>;

/** GET/PUT /v1/admin/fpl-lad-captain, POST /v1/admin/fpl-lad-captain/ask — the admin card. Never holds the token. */
export const AdminFplLadCaptainSchema = z.object({
  enabled: z.boolean(),
  /** The FPL Team ID the app's FPL Lad guest account asks about (Alfie answers in the context of a team). */
  teamId: FplEntryIdSchema,
  /** The app's FPL Lad guest account exists (its token is stored encrypted and never returned). */
  hasGuestToken: z.boolean(),
  /** The latest GW the automatic captain ran for; null before the first run. */
  lastRun: z.nullable(
    z.object({
      event: GameweekSchema,
      status: FplLadCaptainRunStatusSchema,
      /** When Alfie was last asked for this GW (null = not asked: e.g. an admin had already picked). */
      askedAt: z.nullable(iso()),
      /** Alfie's raw answer, cut to 200 characters. */
      answer: z.nullable(z.string()),
      playerId: z.nullable(FplPlayerIdSchema),
      playerName: z.nullable(z.string()),
      /** FPL Lad credits left after the last question (20 free per GW, 1 per question); null = unknown. */
      creditsBalance: z.nullable(z.number().check(z.int())),
      attempts: z.number().check(z.int(), z.gte(0)),
      /** Why the last attempt failed (upstream error, out of credits, no / ambiguous match); null after success. */
      error: z.nullable(z.string()),
    }),
  ),
  /** When the next GW's question is due (its deadline − 2 h); null when disabled or no GW is ahead. */
  nextAskAt: z.nullable(iso()),
});
export type AdminFplLadCaptain = z.infer<typeof AdminFplLadCaptainSchema>;

/** PUT /v1/admin/fpl-lad-captain */
export const AdminFplLadCaptainUpdateBodySchema = z.object({
  enabled: z.boolean(),
  teamId: FplEntryIdSchema,
});
export type AdminFplLadCaptainUpdateBody = z.infer<typeof AdminFplLadCaptainUpdateBodySchema>;

/**
 * POST /v1/admin/fpl-lad-captain/ask — ask Alfie now for the next GW (a test run; uses one credit). An admin's own
 * pick for that GW is never overwritten. `notify` = also push every user "Alfie picked his GW captain" (default
 * false, so test runs don't spam the fans).
 */
export const AdminFplLadCaptainAskBodySchema = z.object({
  notify: z.optional(z.boolean()),
});
export type AdminFplLadCaptainAskBody = z.infer<typeof AdminFplLadCaptainAskBodySchema>;
