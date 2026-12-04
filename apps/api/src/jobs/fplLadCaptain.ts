import { z } from 'zod';
import { attemptForEvent, dueEventOf, RETRY_EVERY_MS } from '../fplLadCaptain/service.js';
import { MINUTE, type Job } from './types.js';

/** GWs kept in the "done" list of the job state (only the last few matter: the window moves forward). */
const DONE_KEPT = 6;

const StateSchema = z.object({
  /** GWs settled (picked, admin's pick, given up, or disabled past the deadline): never run again. */
  done: z.array(z.number().int()).catch([]),
  /** A failed attempt for `event`: the next one is due at `at` (ms). */
  retry: z.nullable(z.object({ event: z.number().int(), at: z.number() })).catch(null),
});
type State = z.infer<typeof StateSchema>;

function stateOf(raw: Readonly<Record<string, unknown>>): State {
  const parsed = StateSchema.safeParse(raw);
  return parsed.success ? parsed.data : { done: [], retry: null };
}

/**
 * FPL Lad auto captain (fplLadCaptain/service.ts): 2 h before each deadline, ask Alfie and set the FPL Lad captain of
 * the GW's captain battle; retry every 5 min until 10 min before the deadline, then push the admins once.
 *
 * DB-free outside the window: the plan reads only the cached bootstrap and the job state (settled GWs, the next retry
 * time). Not throttled by quiet hours: the deadline sets the time.
 */
export const fplLadCaptainJob: Job = {
  name: 'fpl_lad_captain',
  everyMs: MINUTE,
  ignoresQuietHours: true,
  // Asking Alfie can take up to ~90 s; leave room for the push to every user.
  leaseMs: 5 * MINUTE,
  async plan(ctx) {
    const nowMs = ctx.now.getTime();
    const state = stateOf(ctx.state);
    const gw = dueEventOf((await ctx.app.fpl.getBootstrap()).events, nowMs, new Set(state.done));
    if (gw === null) return { run: false, summary: 'no FPL Lad captain window' };
    if (state.retry !== null && state.retry.event === gw.id && nowMs < state.retry.at) {
      return { run: false, summary: `GW${gw.id}: next try at ${new Date(state.retry.at).toISOString()}` };
    }
    return { run: true, reason: `GW${gw.id} FPL Lad captain` };
  },
  async run(ctx) {
    const { app } = ctx;
    const nowMs = app.clock.now().getTime();
    const state = stateOf(ctx.state);
    const gw = dueEventOf((await app.fpl.getBootstrap()).events, nowMs, new Set(state.done));
    if (gw === null) return { summary: 'no FPL Lad captain window', state };
    const outcome = await attemptForEvent(app, gw, { trigger: 'job', notifyUsers: true, log: ctx.log });
    const next: State = outcome.settled
      ? { done: [...state.done.filter((e) => e !== gw.id), gw.id].slice(-DONE_KEPT), retry: null }
      : { done: state.done, retry: { event: gw.id, at: nowMs + RETRY_EVERY_MS } };
    const summary =
      outcome.kind === 'picked'
        ? `GW${gw.id}: picked ${outcome.playerName}`
        : outcome.kind === 'failed'
          ? `GW${gw.id}: ${outcome.gaveUp ? 'gave up' : 'retrying'} (${outcome.error})`
          : outcome.kind === 'already'
            ? `GW${gw.id}: already ${outcome.status}`
            : `GW${gw.id}: ${outcome.kind}`;
    return { summary, state: next };
  },
};
