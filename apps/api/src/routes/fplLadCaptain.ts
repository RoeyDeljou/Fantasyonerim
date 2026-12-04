import { AdminFplLadCaptainAskBodySchema, AdminFplLadCaptainUpdateBodySchema } from '@fant/shared';
import type { FastifyInstance } from 'fastify';
import type { Auth } from '../auth/session.js';
import type { AppContext } from '../context.js';
import { conflict } from '../errors.js';
import { adminStatus, attemptForEvent, loadConfig, nextEventOf } from '../fplLadCaptain/service.js';
import { parseInput } from '../validate.js';

/**
 * Admin card of the FPL Lad auto captain (job `fpl_lad_captain`, fplLadCaptain/service.ts): status, on/off + the
 * Team ID the app's FPL Lad guest account asks about, and "ask now" for the next GW. The guest token is never
 * returned (only `hasGuestToken`).
 */
export function fplLadCaptainRoutes(app: FastifyInstance, ctx: AppContext, auth: Auth): void {
  const { prisma } = ctx;

  void app.register(async (admin) => {
    admin.addHook('onRequest', async (request) => {
      await auth.requireAdmin(request);
    });

    admin.get('/v1/admin/fpl-lad-captain', async () => adminStatus(ctx));

    admin.put('/v1/admin/fpl-lad-captain', async (request) => {
      const body = parseInput(AdminFplLadCaptainUpdateBodySchema, request.body);
      await loadConfig(prisma);
      await prisma.fplLadCaptainConfig.update({
        where: { id: 1 },
        data: { enabled: body.enabled, teamId: body.teamId },
      });
      return adminStatus(ctx);
    });

    // Asks Alfie now for the next GW (one credit). An admin's own pick for that GW is never overwritten; the fans
    // are pushed only with `notify: true` (once per GW either way).
    admin.post('/v1/admin/fpl-lad-captain/ask', async (request) => {
      const body = parseInput(AdminFplLadCaptainAskBodySchema, request.body ?? {});
      const next = nextEventOf((await ctx.fpl.getBootstrap()).events, ctx.clock.now().getTime());
      if (next === null) throw conflict('No gameweek ahead to ask about');
      await attemptForEvent(ctx, next, {
        trigger: 'admin_ask',
        notifyUsers: body.notify ?? false,
        log: request.log,
      });
      return adminStatus(ctx);
    });
  });
}
