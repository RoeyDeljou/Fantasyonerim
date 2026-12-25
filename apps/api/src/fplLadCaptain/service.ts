import {
  AdminFplLadCaptainSchema,
  FplLadCaptainRunStatusSchema,
  FplPlayerIdSchema,
  type AdminFplLadCaptain,
  type Bootstrap,
  type FplPlayerId,
  type Gameweek,
  type GameweekInfo,
} from '@fant/shared';
import type { FplLadCaptainConfig, FplLadCaptainRun, Prisma, PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import type { AppContext } from '../context.js';
import { battleLockKey, invalidateCaptainCaches, setPermanentPlayer } from '../communityCaptain/service.js';
import { PUSH_ICON } from '../news/pushNews.js';
import { fplLadCaptainFailedCopy, fplLadCaptainPickedCopy } from '../push/copy.js';
import { notify } from '../push/notify.js';
import { decryptSecret, encryptSecret } from '../secrets.js';
import { serialize } from '../validate.js';
import { matchCaptain } from './match.js';

/**
 * FPL Lad auto captain (owner's rule): 2 hours before each deadline the app asks FPL Lad's "Alfie" — through the
 * app's own FPL Lad guest account — who the best captain for the coming GW is, matches the answer to a bootstrap
 * player and sets it as the FPL Lad captain of that GW's captain battle; every user is pushed "Alfie picked his GW
 * captain!". A failure (upstream error, out of credits, no / ambiguous match) is retried every 5 minutes until 10
 * minutes before the deadline, then the admins are pushed once (they can "ask now").
 *
 * The FPL Lad captain is automatic-only (owner's rule, Dec 2026): an admin can't choose it in the battle editor
 * (PUT /v1/admin/captain-battle stores this pick, or "not picked yet", whatever the body says), and whatever the FPL
 * Lad row holds is overwritten by the next pick. Legacy "manual" runs (an admin's pick from before that rule) are
 * read without error and don't stop the job.
 */

const MINUTE = 60_000;
/** The question is asked this long before the deadline. */
export const ASK_BEFORE_MS = 120 * MINUTE;
export const RETRY_EVERY_MS = 5 * MINUTE;
/** Failed attempts stop (and the admins are pushed) this long before the deadline. */
export const GIVE_UP_BEFORE_MS = 10 * MINUTE;
/** A GW still unsettled this long after its deadline (the host slept through the window) is closed as failed. */
export const LATE_MS = 6 * 60 * MINUTE;
export const ANSWER_MAX_CHARS = 200;

export const PLAYER_PUSH_PREF = 'fpl' as const;
export const BATTLE_URL = '/live/?view=captains';
/** The admin card with Alfie's captain pick and "Ask now" (web AssistantCard, `?card=assistant`). */
export const ADMIN_ALFIE_URL = '/admin/?card=assistant';
export const pickedDedupeKey = (event: number) => `fpl_lad_captain:${event}:picked`;
export const failedDedupeKey = (event: number) => `fpl_lad_captain:${event}:failed`;

/** Who had Alfie pick the GW's FPL Lad captain: the job or an admin's "ask now" (legacy rows may say "admin"). */
export type RunSource = 'auto' | 'admin_ask';

const CONFIG_ID = 1;

export function loadConfig(prisma: PrismaClient): Promise<FplLadCaptainConfig> {
  return prisma.fplLadCaptainConfig.upsert({
    where: { id: CONFIG_ID },
    update: {},
    create: { id: CONFIG_ID },
  });
}

/** The stored guest token; null when none or undecryptable (rotated SECRETS_KEY: a new guest is created). */
function guestTokenOf(key: Buffer, config: FplLadCaptainConfig): string | null {
  if (config.guestTokenEnc === null) return null;
  try {
    return decryptSecret(key, config.guestTokenEnc);
  } catch {
    return null;
  }
}

/** The GW the question is for at `nowMs`: the first GW whose deadline is still ahead. */
export function nextEventOf(events: readonly GameweekInfo[], nowMs: number): GameweekInfo | null {
  return [...events].sort((a, b) => a.id - b.id).find((e) => Date.parse(e.deadlineTime) > nowMs) ?? null;
}

/** The GW the job has work for: inside its ask window (or just after a deadline it never settled). */
export function dueEventOf(
  events: readonly GameweekInfo[],
  nowMs: number,
  done: ReadonlySet<number>,
): GameweekInfo | null {
  return (
    [...events]
      .sort((a, b) => a.id - b.id)
      .find((e) => {
        const deadline = Date.parse(e.deadlineTime);
        return !done.has(e.id) && nowMs >= deadline - ASK_BEFORE_MS && nowMs < deadline + LATE_MS;
      }) ?? null
  );
}

/** GW `event`'s automatic FPL Lad captain (Alfie's matched answer), or null while there is none. */
export async function fplLadAutoPickOf(db: Db, event: number): Promise<FplPlayerId | null> {
  const run = await db.fplLadCaptainRun.findUnique({
    where: { event },
    select: { status: true, playerId: true },
  });
  return run?.status === 'picked' && run.playerId !== null ? FplPlayerIdSchema.parse(run.playerId) : null;
}

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

export async function adminStatus(app: AppContext): Promise<AdminFplLadCaptain> {
  const config = await loadConfig(app.prisma);
  const run = await app.prisma.fplLadCaptainRun.findFirst({ orderBy: { event: 'desc' } });
  let nextAskAt: string | null = null;
  if (config.enabled) {
    const next = nextEventOf((await app.fpl.getBootstrap()).events, app.clock.now().getTime());
    if (next !== null) nextAskAt = new Date(Date.parse(next.deadlineTime) - ASK_BEFORE_MS).toISOString();
  }
  const status = run === null ? null : FplLadCaptainRunStatusSchema.safeParse(run.status);
  return serialize(
    AdminFplLadCaptainSchema,
    {
      enabled: config.enabled,
      teamId: config.teamId,
      hasGuestToken: config.guestTokenEnc !== null,
      lastRun:
        run === null || status === null || !status.success
          ? null
          : {
              event: run.event,
              status: status.data,
              askedAt: iso(run.askedAt),
              answer: run.answer,
              playerId: run.playerId,
              playerName: run.playerName,
              creditsBalance: run.creditsBalance,
              attempts: run.attempts,
              error: run.lastError,
            },
      nextAskAt,
    },
    'AdminFplLadCaptain',
  );
}

export interface AttemptOptions {
  trigger: 'job' | 'admin_ask';
  /** Push every user once the captain is set (deduped per GW). */
  notifyUsers: boolean;
  log: FastifyBaseLogger;
}

/** What one attempt for a GW came to. `settled` = nothing more for the job to do for this GW. */
export type AttemptOutcome =
  | { kind: 'picked'; settled: true; playerId: number; playerName: string }
  | { kind: 'already'; settled: true; status: string }
  | { kind: 'disabled'; settled: boolean }
  | { kind: 'failed'; settled: boolean; error: string; gaveUp: boolean };

/** Error text an admin can act on (never the token: the client redacts upstream bodies). */
function errorOf(err: unknown): { message: string; balance: number | null | undefined } {
  if (err instanceof Error && err.name === 'FplLadOutOfCreditsError') {
    const balance = (err as Error & { balance?: unknown }).balance;
    return {
      message: 'FPL Lad: out of credits for this gameweek',
      balance: typeof balance === 'number' ? balance : 0,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { message: message.slice(0, 300), balance: undefined };
}

function playerLabel(bootstrap: Pick<Bootstrap, 'teams'>, p: { webName: string; teamId: number }): string {
  const team = bootstrap.teams.find((t) => t.id === p.teamId);
  return team === undefined ? p.webName : `${p.webName} (${team.shortName})`;
}

/**
 * One attempt for GW `gw`: asks Alfie, matches and assigns (overwriting whatever the FPL Lad row holds). The job calls it inside the
 * window (and gives up 10 minutes before the deadline); an admin's "ask now" calls it for the next GW at any time.
 */
export async function attemptForEvent(
  app: AppContext,
  gw: GameweekInfo,
  options: AttemptOptions,
): Promise<AttemptOutcome> {
  const { prisma } = app;
  const event = gw.id;
  const now = app.clock.now();
  const nowMs = now.getTime();
  const deadline = Date.parse(gw.deadlineTime);
  const giveUpAt = deadline - GIVE_UP_BEFORE_MS;
  const isJob = options.trigger === 'job';

  const config = await loadConfig(prisma);
  let run = await prisma.fplLadCaptainRun.findUnique({ where: { event } });

  if (isJob && run !== null) {
    // The job's own pick or a give-up are final; an admin's "ask now" is re-asked in the window. A legacy "manual"
    // run (an admin's hand pick from before the captain became automatic-only) doesn't stop the job before the
    // deadline; after it, it is left alone (no give-up push for a GW that had a captain).
    if (
      run.status === 'failed' ||
      (run.status === 'picked' && run.source === 'auto') ||
      (run.status === 'manual' && nowMs >= deadline)
    ) {
      if (run.status === 'picked' && options.notifyUsers && run.usersNotifiedAt === null) {
        await pushUsers(app, run.event);
      }
      if (run.status === 'failed' && run.adminNotifiedAt === null) await pushAdmins(app, run.event);
      return { kind: 'already', settled: true, status: run.status };
    }
  }

  if (!config.enabled && isJob) return { kind: 'disabled', settled: nowMs >= deadline };

  const bootstrap = await app.fpl.getBootstrap();

  if (isJob) {
    const attempts = run?.attempts ?? 0;
    // Past the give-up point after failed attempts, or the whole window was slept through: give up (no question
    // after the deadline: "the coming gameweek" would be the next one).
    if ((nowMs > giveUpAt && attempts > 0) || nowMs >= deadline) {
      return closeWindow(
        app,
        run,
        event,
        run?.lastError ?? 'Alfie was not asked before the deadline (the server was asleep)',
        options,
        now,
      );
    }
  }

  // Ask.
  let text: string | null = null;
  let credits: number | null | undefined;
  let failure: string | null = null;
  let matched: { id: number; label: string } | null = null;
  try {
    const answer = await app.integrations.askFplLadCaptain({
      fetch: app.integrationCtx.fetch,
      guestToken: guestTokenOf(app.config.secretsKey, config),
      teamId: config.teamId,
      event,
    });
    text = answer.text;
    credits = answer.creditsBalance;
    if (answer.guestToken !== guestTokenOf(app.config.secretsKey, config)) {
      await prisma.fplLadCaptainConfig.update({
        where: { id: CONFIG_ID },
        data: { guestTokenEnc: encryptSecret(app.config.secretsKey, answer.guestToken) },
      });
    }
    const parsed = app.integrations.parseCaptainAnswer(answer.text);
    if (parsed === null) {
      failure = "Couldn't read a player from Alfie's answer";
    } else {
      const result = matchCaptain(bootstrap, parsed);
      const asked = `${parsed.name}${parsed.club === null ? '' : ` (${parsed.club})`}`;
      if (result.ok) {
        matched = { id: result.player.id, label: playerLabel(bootstrap, result.player) };
      } else if (result.reason === 'ambiguous') {
        const names = result.candidates.slice(0, 5).map((p) => playerLabel(bootstrap, p));
        failure = `Several players match "${asked}": ${names.join(', ')}`;
      } else {
        failure = `No FPL player matches "${asked}"`;
      }
    }
  } catch (err) {
    const { message, balance } = errorOf(err);
    failure = message;
    credits = balance;
  }
  const answer = text === null ? null : text.slice(0, ANSWER_MAX_CHARS);
  const source: RunSource = isJob ? 'auto' : 'admin_ask';

  if (matched !== null) {
    const player = matched;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${battleLockKey(event)})`;
      const inTx = await tx.fplLadCaptainRun.findUnique({ where: { event } });
      // The FPL Lad row is the job's alone: whatever it holds (a pre-rule admin pick included) is replaced.
      await setPermanentPlayer(tx, 'FPL_LAD', event as Gameweek, player.id, now, () => true);
      await upsertRun(tx, event, {
        status: 'picked',
        source,
        askedAt: now,
        attempts: (inTx?.attempts ?? 0) + 1,
        answer,
        playerId: player.id,
        playerName: player.label,
        creditsBalance: credits ?? null,
        lastError: null,
      });
    });
    invalidateCaptainCaches(app);
    options.log.info({ event, playerId: player.id, source }, 'FPL Lad captain picked');
    if (options.notifyUsers) await pushUsers(app, event);
    return { kind: 'picked', settled: true, playerId: player.id, playerName: player.label };
  }

  const error = failure ?? 'Unknown failure';
  // The raw answer is Alfie's text (no secret): logged so a parse / match failure can be diagnosed.
  options.log.warn({ event, answer, error }, 'FPL Lad captain: no usable answer');
  const attempt = {
    askedAt: now,
    attempts: (run?.attempts ?? 0) + 1,
    answer,
    ...(credits === undefined ? {} : { creditsBalance: credits }),
    lastError: error,
  };
  if (run?.status === 'picked') {
    // A re-ask that failed keeps the captain already set from an earlier answer.
    run = await prisma.fplLadCaptainRun.update({ where: { event }, data: attempt });
  } else {
    run = await upsertRun(prisma, event, {
      status: 'pending',
      source,
      playerId: null,
      playerName: null,
      ...attempt,
    });
    // No automatic pick yet: a captain the FPL Lad row still holds (an admin's, from before the rule) isn't shown.
    if (await clearFplLadRow(prisma, event)) invalidateCaptainCaches(app);
  }
  if (isJob && nowMs + RETRY_EVERY_MS > giveUpAt) return closeWindow(app, run, event, error, options, now);
  return { kind: 'failed', settled: false, error, gaveUp: false };
}

/**
 * The job's last word on a GW whose attempts ran out: a captain already set from an earlier answer (an admin's
 * "ask now") stands and is announced; otherwise the GW is failed and the admins are pushed once.
 */
async function closeWindow(
  app: AppContext,
  run: FplLadCaptainRun | null,
  event: number,
  error: string,
  options: AttemptOptions,
  now: Date,
): Promise<AttemptOutcome> {
  if (run?.status === 'picked') {
    if (options.notifyUsers && run.usersNotifiedAt === null) await pushUsers(app, event);
    return { kind: 'already', settled: true, status: run.status };
  }
  await giveUp(app, event, error, now);
  return { kind: 'failed', settled: true, error, gaveUp: true };
}

type Db = PrismaClient | Prisma.TransactionClient;

type RunFields = Omit<
  Prisma.FplLadCaptainRunUncheckedCreateInput,
  'event' | 'createdAt' | 'updatedAt' | 'usersNotifiedAt' | 'adminNotifiedAt'
>;

function upsertRun(db: Db, event: number, data: RunFields): Promise<FplLadCaptainRun> {
  return db.fplLadCaptainRun.upsert({ where: { event }, update: data, create: { event, ...data } });
}

/** Empties GW `event`'s FPL Lad row ("not picked yet") if it holds a player or team. True when it changed. */
async function clearFplLadRow(prisma: PrismaClient, event: number): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${battleLockKey(event)})`;
    // Re-checked under the lock: an "ask now" may have picked meanwhile.
    if ((await fplLadAutoPickOf(tx, event)) !== null) return false;
    const { count } = await tx.captainBattleEntry.updateMany({
      where: {
        kind: 'FPL_LAD',
        battle: { event },
        OR: [{ source: 'ENTRY' }, { playerId: { not: null } }],
      },
      data: { source: 'PLAYER', playerId: null, entryId: null },
    });
    return count > 0;
  });
}

async function giveUp(app: AppContext, event: number, error: string, now: Date): Promise<void> {
  await app.prisma.fplLadCaptainRun.upsert({
    where: { event },
    update: { status: 'failed', lastError: error },
    create: { event, status: 'failed', source: 'auto', lastError: error, updatedAt: now },
  });
  await pushAdmins(app, event);
}

/** Every user with push (and the FPL pref on): once per GW, across restarts and instances (NotificationLog). */
async function pushUsers(app: AppContext, event: number): Promise<void> {
  await notify(app, {
    kind: 'captain',
    to: 'all',
    pref: PLAYER_PUSH_PREF,
    dedupeKeys: [pickedDedupeKey(event)],
    build: ({ locale }) => ({
      ...fplLadCaptainPickedCopy(locale, event),
      url: BATTLE_URL,
      tag: `fpl-lad-captain-${event}`,
      icon: PUSH_ICON,
      image: null,
    }),
  });
  await app.prisma.fplLadCaptainRun.updateMany({
    where: { event, usersNotifiedAt: null },
    data: { usersNotifiedAt: app.clock.now() },
  });
}

/** Every admin: no captain could be picked for GW `event` — once per admin and GW. */
async function pushAdmins(app: AppContext, event: number): Promise<void> {
  const admins = await app.prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
  await notify(app, {
    kind: 'admin',
    to: admins.map((a) => a.id),
    pref: null,
    dedupeKeys: [failedDedupeKey(event)],
    build: ({ locale }) => ({
      ...fplLadCaptainFailedCopy(locale, event),
      url: ADMIN_ALFIE_URL,
      tag: `fpl-lad-captain-failed-${event}`,
      icon: PUSH_ICON,
      image: null,
    }),
  });
  await app.prisma.fplLadCaptainRun.updateMany({
    where: { event, adminNotifiedAt: null },
    data: { adminNotifiedAt: app.clock.now() },
  });
}
