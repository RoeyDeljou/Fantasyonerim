import {
  AdminAccountSchema,
  AdminSettingsSchema,
  CaptainBattleConfigSchema,
  ChangePasswordBodySchema,
  CreateAdminBodySchema,
  GameweekSchema,
  type CaptainBattleEntryInput,
} from '@fant/shared';
import { mapWithConcurrency } from '@fant/fpl';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hashSecret, verifySecret } from '../auth/passwords.js';
import type { Auth } from '../auth/session.js';
import type { AppContext } from '../context.js';
import { badRequest, conflict, notFound, unauthorized } from '../errors.js';
import { battleLockKey } from '../communityCaptain/service.js';
import { fplLadAutoPickOf } from '../fplLadCaptain/service.js';
import { isFplNotFound } from '../fplErrors.js';
import {
  derivedSocials,
  getLatestBattle,
  getSettings,
  toAdminSettings,
  toBattleConfig,
} from '../settings.js';
import { cleanTag, kindToDb, withPermanentEntries } from '../league/captains.js';
import { normalizeLeagueCode } from '../league/config.js';
import { parseInput, serialize } from '../validate.js';

export class AdminUsernameTakenError extends Error {
  constructor(username: string) {
    super(`Admin username "${username}" is already taken`);
    this.name = 'AdminUsernameTakenError';
  }
}

/** Creates an ADMIN user + argon2id credential. Shared by POST /v1/admin/admins and the env bootstrap. */
export async function createAdmin(
  prisma: PrismaClient,
  input: { username: string; password: string; name: string },
): Promise<{ userId: string; username: string; name: string }> {
  const passwordHash = await hashSecret(input.password);
  try {
    const user = await prisma.user.create({
      data: {
        name: input.name,
        role: 'ADMIN',
        adminCredential: { create: { username: input.username, passwordHash } },
      },
    });
    return { userId: user.id, username: input.username, name: user.name };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AdminUsernameTakenError(input.username);
    }
    throw err;
  }
}

/**
 * Every route in this scope re-checks the ADMIN role before anything else (incl. body parsing).
 * `passwordLimit` is the login rate limit (per IP), applied to the password change too.
 */
export function adminRoutes(app: FastifyInstance, ctx: AppContext, auth: Auth, passwordLimit: object): void {
  const { prisma } = ctx;

  void app.register(async (admin) => {
    admin.addHook('onRequest', async (request) => {
      await auth.requireAdmin(request);
    });

    admin.get('/v1/admin/settings', async () =>
      toAdminSettings(await getSettings(prisma), await derivedSocials(prisma)),
    );

    admin.put('/v1/admin/settings', async (request) => {
      const body = parseInput(AdminSettingsSchema, request.body);
      const current = await getSettings(prisma);
      let leagueName = body.leagueId === null ? null : current.leagueName;
      if (body.leagueId !== null && (body.leagueId !== current.leagueId || current.leagueName === null)) {
        try {
          const standings = await ctx.fpl.getLeagueStandings(body.leagueId, 1);
          leagueName = standings.league.name;
        } catch (err) {
          if (isFplNotFound(err)) throw notFound(`FPL league ${body.leagueId} was not found`);
          throw err;
        }
      }
      const updated = await prisma.appSettings.update({
        where: { id: current.id },
        data: {
          leagueId: body.leagueId,
          leagueName,
          deadlineReminderMinutes: [...new Set(body.deadlineReminderMinutes)].sort((a, b) => b - a),
          spotifyUrl: body.socials.spotifyUrl,
          appleUrl: body.socials.appleUrl,
          instagramUrl: body.socials.instagramUrl,
          xUrl: body.socials.xUrl,
          whatsappUrl: body.socials.whatsappUrl,
          // Omitted keeps the stored code; null clears it (the league's default code applies again).
          ...(body.leagueCode === undefined
            ? {}
            : { leagueCode: body.leagueCode === null ? null : normalizeLeagueCode(body.leagueCode) }),
          // Omitted keeps the stored assistant config; the parsed (trimmed) value is stored as-is.
          ...(body.assistant === undefined ? {} : { assistant: body.assistant }),
        },
      });
      return toAdminSettings(updated, await derivedSocials(prisma));
    });

    admin.get('/v1/admin/captain-battle', async (_request, reply) => {
      const battle = await getLatestBattle(prisma);
      // Explicit JSON null: Fastify would otherwise send an empty body for `null`.
      if (!battle) return reply.type('application/json').send('null');
      const config = toBattleConfig(battle);
      // As soon as the GW is over the board shows the next GW (gwOver.ts): the editor opens on it too, carried over
      // from the latest battle like the board shows it — team-linked rows keep their team, the permanent rows start
      // "not picked yet", custom rows keep their player (the contract requires one). Saving creates that GW's battle.
      const shown = await ctx.hot.battleEvent(GameweekSchema.parse(battle.event));
      const event = shown > config.event ? shown : config.event;
      // The FPL Lad row always shows the automatic pick (Alfie's) for that GW, or "not picked yet": never a player
      // or team an admin set before the captain became automatic-only.
      const autoPick = await fplLadAutoPickOf(prisma, event);
      return serialize(
        CaptainBattleConfigSchema,
        {
          event,
          entries: config.entries.map((e): CaptainBattleEntryInput => {
            if (e.kind === 'fpl_lad') {
              return { label: e.label, kind: e.kind, tag: e.tag, source: 'player', playerId: autoPick };
            }
            return event !== config.event && e.source === 'player' && e.kind !== 'custom'
              ? { ...e, playerId: null }
              : e;
          }),
        },
        'CaptainBattleConfig',
      );
    });

    admin.put('/v1/admin/captain-battle', async (request) => {
      const body = parseInput(CaptainBattleConfigSchema, request.body);
      // The FPL Lad captain is never the admin's to choose (owner's rule): it is always Alfie's automatic pick
      // (fplLadCaptain/service.ts). Whatever the editor sent for that row's captain is ignored below; only its
      // label / tag are the admin's. So its player / team is not validated either.
      const editable = body.entries.filter((e) => e.kind !== 'fpl_lad');
      const playerIds = editable.flatMap((e) =>
        e.source === 'player' && e.playerId !== null ? [e.playerId] : [],
      );
      const entryIds = [...new Set(editable.flatMap((e) => (e.source === 'entry' ? [e.entryId] : [])))];
      if (playerIds.length > 0) {
        const bootstrap = await ctx.fpl.getBootstrap();
        const known = new Set<number>(bootstrap.players.map((p) => p.id));
        const unknown = playerIds.filter((id) => !known.has(id));
        if (unknown.length > 0) throw badRequest(`Unknown player id(s): ${unknown.join(', ')}`);
      }
      // Linked teams must exist. FPL down → FplUnavailableError → 503 via the error handler.
      const missing = (
        await mapWithConcurrency(entryIds, 5, async (entryId) => {
          try {
            await ctx.fpl.getEntry(entryId);
            return null;
          } catch (err) {
            if (isFplNotFound(err)) return entryId;
            throw err;
          }
        })
      ).filter((id) => id !== null);
      if (missing.length > 0) throw badRequest(`Unknown FPL Team ID(s): ${missing.join(', ')}`);

      const now = ctx.clock.now();
      const battle = await prisma.$transaction(async (tx) => {
        // Same lock as the automatic writers of this GW's battle (community vote, FPL Lad auto captain): the auto
        // pick read here can't change before this save lands.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${battleLockKey(body.event)})`;
        const autoPick = await fplLadAutoPickOf(tx, body.event);
        const saved = await tx.captainBattle.upsert({
          where: { event: body.event },
          update: { updatedAt: now },
          create: { event: body.event, createdAt: now, updatedAt: now },
        });
        await tx.captainBattleEntry.deleteMany({ where: { battleId: saved.id } });
        await tx.captainBattleEntry.createMany({
          data: withPermanentEntries(body.entries).map((e, order) => ({
            battleId: saved.id,
            order,
            label: e.label,
            kind: kindToDb(e.kind),
            tag: cleanTag(e.tag),
            ...(e.kind === 'fpl_lad'
              ? { source: 'PLAYER' as const, playerId: autoPick, entryId: null }
              : e.source === 'entry'
                ? { source: 'ENTRY' as const, entryId: e.entryId, playerId: null }
                : { source: 'PLAYER' as const, playerId: e.playerId, entryId: null }),
          })),
        });
        return tx.captainBattle.findUniqueOrThrow({
          where: { id: saved.id },
          include: { entries: { orderBy: { order: 'asc' } } },
        });
      });
      return toBattleConfig(battle);
    });

    admin.get('/v1/admin/admins', async () => {
      // Every role-ADMIN user: password admins (username) and invite-made admins (app account, username null).
      const admins = await prisma.user.findMany({
        where: { role: 'ADMIN' },
        include: { adminCredential: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return serialize(
        z.array(AdminAccountSchema),
        admins.map((u) => ({ userId: u.id, username: u.adminCredential?.username ?? null, name: u.name })),
        'AdminAccount[]',
      );
    });

    // The signed-in admin changes their own password; every other session of theirs is signed out.
    admin.post('/v1/admin/me/password', { config: { rateLimit: passwordLimit } }, async (request, reply) => {
      const { user, session } = await auth.requireAdmin(request);
      const body = parseInput(ChangePasswordBodySchema, request.body);
      const credential = await prisma.adminCredential.findUnique({ where: { userId: user.id } });
      if (credential === null)
        throw badRequest('This admin signs in with their app account and has no password');
      if (!(await verifySecret(credential.passwordHash, body.currentPassword))) {
        throw unauthorized('The current password is incorrect');
      }
      const passwordHash = await hashSecret(body.newPassword);
      await prisma.$transaction([
        prisma.adminCredential.update({ where: { id: credential.id }, data: { passwordHash } }),
        prisma.session.deleteMany({ where: { userId: user.id, id: { not: session.id } } }),
      ]);
      ctx.forgetUser(user.id);
      return reply.code(204).send();
    });

    admin.post('/v1/admin/admins', async (request, reply) => {
      const body = parseInput(CreateAdminBodySchema, request.body);
      try {
        const account = await createAdmin(prisma, body);
        return reply.code(201).send(serialize(AdminAccountSchema, account, 'AdminAccount'));
      } catch (err) {
        if (err instanceof AdminUsernameTakenError) throw conflict(err.message);
        throw err;
      }
    });
  });
}
