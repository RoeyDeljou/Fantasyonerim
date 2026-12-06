import {
  AdminPushHealthSchema,
  DeleteWebPushSubscriptionBodySchema,
  PushServiceSchema,
  PushTestResultSchema,
  type PushService,
  NativePushDeviceBodySchema,
  NotificationPrefsSchema,
  VapidKeySchema,
  WebPushSubscriptionBodySchema,
} from '@fant/shared';
import type { FastifyInstance } from 'fastify';
import type { Auth } from '../auth/session.js';
import type { AppContext } from '../context.js';
import { ApiHttpError } from '../errors.js';
import { PUSH_ICON } from '../news/pushNews.js';
import { testPushCopy } from '../push/copy.js';
import { notify, type PrefValues } from '../push/notify.js';
import { DriftMemo } from '../perf/drift.js';
import type { WriteOp } from '../perf/writeBehind.js';
import { pushServiceOf } from '../push/stats.js';
import { parseInput, serialize } from '../validate.js';

export function pushRoutes(
  app: FastifyInstance,
  ctx: AppContext,
  auth: Auth,
  writeLimit: object,
  testLimit: object,
): void {
  const { prisma } = ctx;

  // A test notification to the caller's OWN devices only (same provider path as every other push).
  app.post('/v1/push/test', { config: { rateLimit: testLimit } }, async (request) => {
    const { user } = await auth.requireUser(request);
    if (ctx.push === null) {
      throw new ApiHttpError(503, 'upstream_unavailable', 'Push notifications are not configured');
    }
    const result = await notify(ctx, {
      kind: 'test',
      to: [user.id],
      pref: null,
      options: { ttlSec: 10 * 60, urgency: 'high' },
      build: ({ locale }) => ({
        ...testPushCopy(locale),
        url: '/profile/',
        tag: 'push-test',
        icon: PUSH_ICON,
        image: null,
      }),
    });
    return serialize(PushTestResultSchema, {
      devices: result.devices,
      delivered: result.devicesDelivered,
      gone: result.gone,
      failed: result.failed,
    });
  });

  // Counts only: no endpoint, key or user id leaves the server.
  void app.register(async (admin) => {
    admin.addHook('onRequest', async (request) => {
      await auth.requireAdmin(request);
    });
    admin.get('/v1/admin/push/health', async () => {
      const [users, subs] = await Promise.all([
        prisma.user.count({ where: { pushSubscriptions: { some: {} } } }),
        prisma.pushSubscription.findMany({ select: { endpoint: true } }),
      ]);
      const counts = new Map<PushService, number>();
      for (const s of subs)
        counts.set(pushServiceOf(s.endpoint), (counts.get(pushServiceOf(s.endpoint)) ?? 0) + 1);
      return serialize(AdminPushHealthSchema, {
        users,
        devices: PushServiceSchema.options
          .filter((service) => (counts.get(service) ?? 0) > 0)
          .map((service) => ({ service, count: counts.get(service) ?? 0 })),
        recent: ctx.pushStats.recent(),
      });
    });
  });

  app.get('/v1/push/vapid-public-key', async () => {
    const key = ctx.config.vapidPublicKey;
    if (!key) throw new ApiHttpError(503, 'upstream_unavailable', 'Push notifications are not configured');
    return serialize(VapidKeySchema, { publicKey: key });
  });

  app.post('/v1/push/subscriptions', { config: { rateLimit: writeLimit } }, async (request, reply) => {
    const { user } = await auth.requireUser(request);
    const body = parseInput(WebPushSubscriptionBodySchema, request.body);
    // Upsert by endpoint: a browser re-subscribing (or another account on the same device) re-binds it.
    const before = await prisma.pushSubscription.findUnique({
      where: { endpoint: body.endpoint },
      select: { userId: true },
    });
    await prisma.pushSubscription.upsert({
      where: { endpoint: body.endpoint },
      update: { userId: user.id, p256dh: body.keys.p256dh, auth: body.keys.auth, failureCount: 0 },
      create: { endpoint: body.endpoint, userId: user.id, p256dh: body.keys.p256dh, auth: body.keys.auth },
    });
    // The audience is "who has a device": the client's periodic re-sync of an unchanged subscription (same
    // endpoint, same user) doesn't change it, so it must not force live alerts to re-read their recipient list.
    if (before === null || before.userId !== user.id) ctx.audience.changed();
    return reply.code(204).send();
  });

  app.delete('/v1/push/subscriptions', { config: { rateLimit: writeLimit } }, async (request, reply) => {
    const { user } = await auth.requireUser(request);
    const body = parseInput(DeleteWebPushSubscriptionBodySchema, request.body);
    await prisma.pushSubscription.deleteMany({ where: { endpoint: body.endpoint, userId: user.id } });
    ctx.audience.changed();
    return reply.code(204).send();
  });

  app.post('/v1/push/devices', { config: { rateLimit: writeLimit } }, async (request, reply) => {
    const { user } = await auth.requireUser(request);
    const body = parseInput(NativePushDeviceBodySchema, request.body);
    await prisma.nativePushDevice.upsert({
      where: { token: body.token },
      update: { userId: user.id, platform: body.platform },
      create: { token: body.token, userId: user.id, platform: body.platform },
    });
    return reply.code(204).send();
  });

  // The viewer's prefs in memory (DriftTtl): the toggles are write-behind, the screen reads them from here.
  const prefsMemo = new DriftMemo<PrefValues>(ctx.hot.drift, 5000);
  const readPrefs = (userId: string) =>
    prefsMemo.get(userId, async () => {
      await ctx.writeBehind.flushFor(`prefs:${userId}`);
      const prefs = await prisma.notificationPrefs.findUnique({ where: { userId } });
      return {
        news: prefs?.news ?? true,
        fpl: prefs?.fpl ?? true,
        live: prefs?.live ?? true,
        community: prefs?.community ?? true,
        league: prefs?.league ?? true,
        captain: prefs?.captain ?? true,
      };
    });

  app.get('/v1/me/notification-prefs', async (request) => {
    const { user } = await auth.requireUser(request);
    return serialize(NotificationPrefsSchema, await readPrefs(user.id));
  });

  app.put(
    '/v1/me/notification-prefs',
    { config: { rateLimit: writeLimit, cachedAuth: true } },
    async (request) => {
      const { user } = await auth.requireUser(request);
      const body = parseInput(NotificationPrefsSchema, request.body);
      // `league` / `captain` are optional on input (older clients don't send them): the schema defaults them to
      // true, so only a value the client actually sent overwrites the stored one.
      const before = await readPrefs(user.id);
      const saved: PrefValues = {
        news: body.news,
        fpl: body.fpl,
        live: body.live,
        community: body.community,
        league: sent(request.body, 'league') ? body.league : before.league,
        captain: sent(request.body, 'captain') ? body.captain : before.captain,
      };
      prefsMemo.set(user.id, saved);
      // Write-behind: saved with the next burst (and before anything that reads prefs from the database — the
      // live alerts' recipient list, every notification — see perf/writeBehind.ts).
      ctx.writeBehind.enqueue(prefsOp(user.id, saved));
      // No row behaves as all-on; only an effective change of a pref changes who gets what.
      if (PREF_KEYS.some((k) => before[k] !== saved[k])) ctx.audience.changed();
      return serialize(NotificationPrefsSchema, saved);
    },
  );
}

/** A queued prefs save (absolute: last write wins); a user deleted meanwhile makes it a no-op. */
export function prefsOp(userId: string, prefs: PrefValues): WriteOp {
  return {
    key: `prefs:${userId}`,
    priority: 'normal',
    apply: async (db) => {
      if ((await db.user.count({ where: { id: userId } })) === 0) return;
      await db.notificationPrefs.upsert({ where: { userId }, update: prefs, create: { userId, ...prefs } });
    },
  };
}

const PREF_KEYS = ['news', 'fpl', 'live', 'community', 'league', 'captain'] as const;

/** Whether a (schema-validated) JSON body carried `key` explicitly. */
function sent(body: unknown, key: string): boolean {
  return typeof body === 'object' && body !== null && Object.hasOwn(body, key);
}
