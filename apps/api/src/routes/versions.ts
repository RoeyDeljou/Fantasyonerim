import { AdminDbUsageSchema, VersionsSchema } from '@fant/shared';
import type { FastifyInstance } from 'fastify';
import type { Auth } from '../auth/session.js';
import type { AppContext } from '../context.js';
import { CACHE_CONTROL } from '../perf/http.js';
import { serialize } from '../validate.js';

export function versionRoutes(app: FastifyInstance, ctx: AppContext, auth: Auth): void {
  // Memory only (never the database, not even for an unknown token): the web app skips refetching unchanged feeds.
  app.get('/v1/versions', async (request, reply) => {
    const viewer = auth.cachedUserId(request);
    reply.header('cache-control', 'private, no-store').header('vary', 'authorization');
    return serialize(VersionsSchema, {
      news: ctx.versions.token('news'),
      community: ctx.versions.token('community'),
      communityViewer: viewer === null ? null : ctx.versions.viewerToken(viewer),
      config: ctx.versions.token('config'),
    });
  });

  void app.register(async (admin) => {
    admin.addHook('onRequest', async (request) => {
      await auth.requireAdmin(request);
    });
    // The month-to-date Neon usage estimate (perf/usageMeter.ts): from memory.
    admin.get('/v1/admin/db-usage', async (_request, reply) => {
      reply.header('cache-control', CACHE_CONTROL.private);
      return serialize(AdminDbUsageSchema, ctx.db.meter.report());
    });
  });
}
