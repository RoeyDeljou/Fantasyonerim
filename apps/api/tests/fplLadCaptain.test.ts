import {
  FplLadOutOfCreditsError,
  FplLadUpstreamError,
  parseCaptainAnswer,
  type FplLadCaptainAnswer,
  type FplLadCaptainAsk,
} from '@fant/integrations';
import { AdminFplLadCaptainSchema, BootstrapSchema, type Bootstrap } from '@fant/shared';
import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { matchCaptain, normalizeName } from '../src/fplLadCaptain/match.js';
import type { IntegrationFactories } from '../src/integrations/factories.js';
import { fplLadCaptainJob } from '../src/jobs/fplLadCaptain.js';
import { FakePushProvider, subscribe } from './fakes.js';
import { makeEvents, type FakeFplService } from './fakeFpl.js';
import {
  adminToken,
  bearer,
  buildTestApp,
  createTestPrisma,
  migrateTestDb,
  registerUser,
  resetDb,
  type TestAppOptions,
  type TestClock,
} from './helpers.js';

const prisma = createTestPrisma();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// makeEvents: GW n's deadline is 2026-08-15T10:00Z + (n-1) weeks. GW12 = Oct 31 10:00Z.
const GW12_DEADLINE = Date.parse('2026-10-31T10:00:00.000Z');
const ASK_AT = GW12_DEADLINE - 2 * HOUR;
const TOKEN = 'guest-token-0123456789-secret';

// Players: Harvey Barnes (NEW, 10), Ashley Barnes (BUR, 11), Saka (ARS, 12), Ødegaard (ARS, 13).
const HARVEY = 10;
const ASHLEY = 11;
const SAKA = 12;

function bootstrap(): Bootstrap {
  const player = (id: number, webName: string, firstName: string, secondName: string, teamId: number) => ({
    id,
    webName,
    firstName,
    secondName,
    teamId,
    position: 'MID',
    nowCost: 70,
    photoCode: String(1000 + id),
    status: 'a',
    news: '',
    chanceOfPlayingNextRound: null,
    selectedByPercent: 5,
    totalPoints: 40,
    eventPoints: 2,
    form: 3,
  });
  return BootstrapSchema.parse({
    currentEvent: 11,
    nextEvent: 12,
    events: makeEvents(11, 11),
    teams: [
      { id: 1, name: 'Arsenal', shortName: 'ARS', code: 3 },
      { id: 2, name: 'Newcastle', shortName: 'NEW', code: 4 },
      { id: 3, name: 'Burnley', shortName: 'BUR', code: 90 },
      { id: 4, name: 'Man City', shortName: 'MCI', code: 43 },
    ],
    players: [
      player(HARVEY, 'Barnes', 'Harvey', 'Barnes', 2),
      player(ASHLEY, 'Barnes', 'Ashley', 'Barnes', 3),
      player(SAKA, 'Saka', 'Bukayo', 'Saka', 1),
      player(13, 'Ødegaard', 'Martin', 'Ødegaard', 1),
      player(14, 'B.Fernandes', 'Bruno', 'Borges Fernandes', 4),
    ],
    fetchedAt: '2026-10-25T12:00:00.000Z',
  });
}

/** Scripted Alfie: each call takes the next step (default: the last one again). */
class FakeAlfie {
  calls: Omit<FplLadCaptainAsk, 'fetch' | 'signal'>[] = [];
  steps: (string | Error)[] = ['Barnes (NEW)'];
  returnToken = TOKEN;
  credits: number | null = 17;
  readonly ask: IntegrationFactories['askFplLadCaptain'] = async (input) => {
    const { fetch: _f, signal: _s, ...rest } = input;
    this.calls.push(rest);
    const step = this.steps.length > 1 ? this.steps.shift()! : this.steps[0]!;
    if (step instanceof Error) throw step;
    const answer: FplLadCaptainAnswer = {
      text: step,
      guestToken: this.returnToken,
      creditsBalance: this.credits,
    };
    return answer;
  };
}

let app: FastifyInstance;
let booted = false;
let fpl: FakeFplService;
let clock: TestClock;
let push: FakePushProvider;
let alfie: FakeAlfie;

async function boot(config: TestAppOptions['config'] = {}) {
  alfie = new FakeAlfie();
  booted = true;
  push = new FakePushProvider();
  ({ app, fpl, clock } = await buildTestApp(prisma, {
    push,
    integrations: { askFplLadCaptain: alfie.ask, parseCaptainAnswer },
    // Only this job: the other jobs' pushes (e.g. the 2 h deadline reminder) and queries stay out of the counts.
    jobs: [fplLadCaptainJob],
    config: { vapidPublicKey: 'BKEY', ...config },
  }));
  fpl.bootstrap = bootstrap();
  setNow(ASK_AT - 3 * HOUR);
}

function setNow(ms: number) {
  clock.advance(ms - clock.now().getTime());
}

/** Scheduler ticks every 30 s until `ms` (absolute); returns the app's query count meanwhile. */
async function ticksUntil(ms: number): Promise<number> {
  const before = app.db.snapshot().queries;
  while (clock.now().getTime() < ms) {
    clock.advance(30_000);
    await app.jobs.runDue();
  }
  return app.db.snapshot().queries - before;
}

const fplLadPlayer = async (event: number) => {
  const battle = await prisma.captainBattle.findUnique({
    where: { event },
    include: { entries: { orderBy: { order: 'asc' } } },
  });
  return battle?.entries.find((e) => e.kind === 'FPL_LAD')?.playerId ?? null;
};

/** Two fans with push (he + en) and an admin with push. */
async function audience() {
  const he = await registerUser(app, fpl, 101);
  const en = await registerUser(app, fpl, 102);
  await prisma.user.update({ where: { id: en.user.id }, data: { locale: 'en' } });
  await subscribe(app, he.token, 'https://push.test/he');
  await subscribe(app, en.token, 'https://push.test/en');
  const admin = await adminToken(app, prisma);
  const adminUser = await prisma.user.findFirstOrThrow({ where: { role: 'ADMIN' } });
  await prisma.pushSubscription.create({
    data: {
      endpoint: 'https://push.test/admin',
      userId: adminUser.id,
      p256dh: 'p256dh-key-0123456789',
      auth: 'a',
    },
  });
  return { he, en, admin };
}

const sentTo = (endpoint: string) => push.sent.filter((s) => s.endpoint === endpoint);

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(prisma);
});
afterEach(async () => {
  if (booted) await app.close();
  booted = false;
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('matching Alfie’s answer to a player', () => {
  const b = bootstrap();
  it('normalises case, accents and punctuation', () => {
    expect(normalizeName('Ødegaard')).toBe('odegaard');
    expect(normalizeName('  B.Fernandes ')).toBe('b fernandes');
    expect(normalizeName('Alexander-Arnold')).toBe('alexander arnold');
    expect(normalizeName("O'Reilly")).toBe('oreilly');
  });

  it('Barnes (NEW) → Harvey Barnes; the club disambiguates', () => {
    expect(matchCaptain(b, { name: 'Barnes', club: 'NEW' })).toMatchObject({
      ok: true,
      player: { id: HARVEY },
    });
    expect(matchCaptain(b, { name: 'Barnes', club: 'Newcastle' })).toMatchObject({
      ok: true,
      player: { id: HARVEY },
    });
    expect(matchCaptain(b, { name: 'barnes', club: 'bur' })).toMatchObject({
      ok: true,
      player: { id: ASHLEY },
    });
  });

  it('ambiguous without a club (or with an unknown one): never guessed', () => {
    const none = matchCaptain(b, { name: 'Barnes', club: null });
    expect(none).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(matchCaptain(b, { name: 'Barnes', club: 'ניוקאסל' })).toMatchObject({
      ok: false,
      reason: 'ambiguous',
    });
  });

  it('wrong club: no match', () => {
    expect(matchCaptain(b, { name: 'Barnes', club: 'ARS' })).toEqual({
      ok: false,
      reason: 'no_match',
      candidates: [],
    });
    expect(matchCaptain(b, { name: 'Haaland', club: null })).toMatchObject({ ok: false, reason: 'no_match' });
  });

  it('full name, accents, aliases, web-name initials; unknown club falls back to the name', () => {
    expect(matchCaptain(b, { name: 'Harvey Barnes', club: null })).toMatchObject({ player: { id: HARVEY } });
    expect(matchCaptain(b, { name: 'Odegaard', club: 'ARS' })).toMatchObject({ player: { id: 13 } });
    expect(matchCaptain(b, { name: 'Fernandes', club: 'Manchester City' })).toMatchObject({
      player: { id: 14 },
    });
    expect(matchCaptain(b, { name: 'Saka', club: 'ארסנל' })).toMatchObject({ player: { id: SAKA } });
  });

  describe('first name + surname when FPL’s second name is the longer legal name', () => {
    // Real 2026/27 bootstrap names.
    const realBootstrap = (extra: [number, string, string, string, number][] = []) => {
      const base = bootstrap();
      const template = base.players.find((x) => x.id === SAKA);
      const p = ([id, webName, firstName, secondName, teamId]: [number, string, string, string, number]) => ({
        ...template,
        id,
        webName,
        firstName,
        secondName,
        teamId,
      });
      return BootstrapSchema.parse({
        ...base,
        teams: [...base.teams, { id: 5, name: 'Man Utd', shortName: 'MUN', code: 1 }],
        players: (
          [
            [20, 'B.Fernandes', 'Bruno', 'Borges Fernandes', 5],
            [21, 'Cunha', 'Matheus', 'Santos Carneiro da Cunha', 5],
            [22, 'Gabriel', 'Gabriel', 'dos Santos Magalhães', 1],
            [23, 'Martinelli', 'Gabriel', 'Martinelli Silva', 1],
            [24, 'Barnes', 'Harvey', 'Barnes', 2],
            [25, 'Barnes', 'Ashley', 'Barnes', 3],
            [26, 'Saka', 'Bukayo', 'Saka', 1],
            ...extra,
          ] satisfies [number, string, string, string, number][]
        ).map(p),
      });
    };
    const real = realBootstrap();
    const id = (name: string, club: string | null) => {
      const r = matchCaptain(real, { name, club });
      return r.ok ? r.player.id : r.reason;
    };

    it('the QA failures now match', () => {
      expect(id('Bruno Fernandes', 'MUN')).toBe(20);
      expect(id('Matheus Cunha', 'MUN')).toBe(21);
      expect(id('Gabriel Magalhães', 'ARS')).toBe(22);
      expect(id('Gabriel Magalhaes', 'Arsenal')).toBe(22);
      expect(id('Bruno B.Fernandes', 'MUN')).toBe(20);
      expect(id('Matheus Carneiro', 'MUN')).toBe(21);
    });

    it('what worked still works', () => {
      expect(id('Fernandes', 'MUN')).toBe(20);
      expect(id('B.Fernandes', 'Man Utd')).toBe(20);
      expect(id('Cunha', 'MUN')).toBe(21);
      expect(id('Gabriel', 'ARS')).toBe(22);
      expect(id('Harvey Barnes', 'NEW')).toBe(24);
      expect(id('Barnes', 'NEW')).toBe(24);
      expect(id('Bukayo Saka', 'ARS')).toBe(26);
    });

    it('two Gabriels at Arsenal: the web name / the surname decides, never a guess', () => {
      expect(id('Gabriel', 'ARS')).toBe(22);
      expect(id('Gabriel Martinelli', 'ARS')).toBe(23);
      expect(id('Martinelli', 'ARS')).toBe(23);
      // First name alone with a word in neither surname: no match rather than a wrong pick.
      expect(id('Gabriel Jesus', 'ARS')).toBe('no_match');
      // "Gabriel Santos": a word of the second name only → stage 6, one Gabriel has it.
      expect(id('Gabriel Santos', 'ARS')).toBe(22);
    });

    it('first-name stages are club-filtered and fail on ambiguity', () => {
      expect(id('Bruno Fernandes', 'ARS')).toBe('no_match');
      expect(id('Gabriel Silva', null)).toBe(23);
      const twins = realBootstrap([[27, 'G.Silva', 'Gabriel', 'Costa Silva', 1]]);
      expect(matchCaptain(twins, { name: 'Gabriel Silva', club: 'ARS' })).toMatchObject({
        ok: false,
        reason: 'ambiguous',
      });
    });
  });
});

describe('job fpl_lad_captain', () => {
  it('asks 2 h before the deadline, sets the battle, pushes every user once in their language; DB-free outside', async () => {
    await boot();
    const { he, en } = await audience();
    await app.jobs.runDue();
    // Up to 30 s before the window: no question, no query.
    expect(await ticksUntil(ASK_AT - 30_000)).toBe(0);
    expect(alfie.calls).toHaveLength(0);

    await ticksUntil(ASK_AT + 30_000);
    expect(alfie.calls).toEqual([{ guestToken: null, teamId: 28060, event: 12 }]);
    expect(await fplLadPlayer(12)).toBe(HARVEY);
    const run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run).toMatchObject({
      status: 'picked',
      source: 'auto',
      playerId: HARVEY,
      playerName: 'Barnes (NEW)',
      answer: 'Barnes (NEW)',
      creditsBalance: 17,
      attempts: 1,
    });
    expect(run.usersNotifiedAt).not.toBeNull();

    const [heMsg] = sentTo('https://push.test/he');
    const [enMsg] = sentTo('https://push.test/en');
    expect(heMsg?.payload).toMatchObject({
      title: '\u200Fאלפי בחר את הקפטן למחזור 12 !',
      url: '/live/?view=captains',
    });
    expect(enMsg?.payload).toMatchObject({
      title: 'Alfie picked his GW12 captain!',
      url: '/live/?view=captains',
    });
    // Admins are users too: they get the fan push, but no failure push.
    expect(sentTo('https://push.test/admin').map((s) => s.payload.title)).toEqual([
      '\u200Fאלפי בחר את הקפטן למחזור 12 !',
    ]);
    expect(he.user.id).not.toBe(en.user.id);

    // Settled: no second question or push, and the rest of the window is DB-free.
    await ticksUntil(ASK_AT + 2 * MINUTE);
    expect(await ticksUntil(GW12_DEADLINE + HOUR)).toBe(0);
    expect(alfie.calls).toHaveLength(1);
    expect(sentTo('https://push.test/en')).toHaveLength(1);
  });

  it('the user push is deduped per GW across restarts (NotificationLog)', async () => {
    await boot();
    await audience();
    setNow(ASK_AT + MINUTE);
    await app.jobs.run('fpl_lad_captain', { force: true });
    expect(sentTo('https://push.test/en')).toHaveLength(1);
    // A crash between the push and its bookkeeping: the next run (another instance) tries again, deduped.
    await prisma.fplLadCaptainRun.update({ where: { event: 12 }, data: { usersNotifiedAt: null } });
    await prisma.jobLease.update({ where: { name: 'fpl_lad_captain' }, data: { state: Prisma.DbNull } });
    await app.close();
    await boot();
    setNow(ASK_AT + 2 * MINUTE);
    await app.jobs.run('fpl_lad_captain', { force: true });
    expect(alfie.calls).toHaveLength(0); // already picked: not asked again
    expect(push.sent).toHaveLength(0);
    const run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run.usersNotifiedAt).not.toBeNull();
  });

  it('retries every 5 min on failures; gives up 10 min before the deadline with ONE admin push', async () => {
    await boot();
    await audience();
    alfie.steps = [new FplLadUpstreamError('FPL Lad /api/chat returned HTTP 502', 502)];
    await ticksUntil(GW12_DEADLINE - 20 * MINUTE);
    // The job runs once a minute (here at :30 s): T-119.5, -114.5, …, -24.5.
    const times = () => alfie.calls.length;
    expect(times()).toBe(20);
    let run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run).toMatchObject({ status: 'pending', playerId: null });
    expect(run.lastError).toMatch(/502/);
    expect(sentTo('https://push.test/admin')).toHaveLength(0);

    await ticksUntil(GW12_DEADLINE + 30 * MINUTE);
    run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run.status).toBe('failed');
    expect(run.adminNotifiedAt).not.toBeNull();
    // T-19.5 and T-14.5 asked too; at T-9.5 (past T-10) the job gives up without asking.
    expect(times()).toBe(22);
    const adminPushes = sentTo('https://push.test/admin');
    expect(adminPushes).toHaveLength(1);
    expect(adminPushes[0]?.payload).toMatchObject({
      title: '\u200F⚠️ הקפטן של FPL Lad לא נבחר (מחזור 12)',
      url: '/admin/?card=assistant',
    });
    // No fan push, nothing in the battle.
    expect(sentTo('https://push.test/en')).toHaveLength(0);
    expect(await fplLadPlayer(12)).toBeNull();
  });

  it('a failure then success; out of credits is recorded; ambiguous answers are retried and logged', async () => {
    await boot();
    await audience();
    alfie.steps = [
      new FplLadOutOfCreditsError('FPL Lad: out of credits (balance 0)', 0),
      'Barnes',
      'I would captain Barnes (NEW) this week.',
    ];
    setNow(ASK_AT);
    await app.jobs.run('fpl_lad_captain', { force: true });
    let run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run).toMatchObject({ status: 'pending', creditsBalance: 0, attempts: 1 });
    expect(run.lastError).toMatch(/out of credits/);

    await ticksUntil(ASK_AT + 5 * MINUTE + 30_000);
    run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run).toMatchObject({ status: 'pending', answer: 'Barnes', attempts: 2 });
    expect(run.lastError).toMatch(/Several players match "Barnes": Barnes \(NEW\), Barnes \(BUR\)/);

    await ticksUntil(ASK_AT + 10 * MINUTE + 30_000);
    run = await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } });
    expect(run).toMatchObject({ status: 'picked', playerId: HARVEY, attempts: 3, lastError: null });
    expect(alfie.calls).toHaveLength(3);
    expect(sentTo('https://push.test/en')).toHaveLength(1);
  });

  it('creates the GW battle from the latest earlier one (FPL Lad + community not picked yet), or updates it', async () => {
    await boot();
    const admin = await adminToken(app, prisma);
    fpl.addEntry(555);
    const saved = await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(admin),
      payload: {
        event: 11,
        entries: [
          { label: 'Crowd', source: 'player', playerId: SAKA, kind: 'community', tag: null },
          { label: 'Lad', source: 'player', playerId: SAKA, kind: 'fpl_lad', tag: 'lad' },
          { label: 'Dor', source: 'entry', entryId: 555, kind: 'custom', tag: null },
          { label: 'Guest', source: 'player', playerId: 13, kind: 'custom', tag: null },
        ],
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    setNow(ASK_AT);
    await app.jobs.run('fpl_lad_captain', { force: true });
    const battle = await prisma.captainBattle.findUniqueOrThrow({
      where: { event: 12 },
      include: { entries: { orderBy: { order: 'asc' } } },
    });
    expect(battle.entries.map((e) => [e.label, e.kind, e.tag, e.source, e.entryId, e.playerId])).toEqual([
      ['Crowd', 'COMMUNITY', null, 'PLAYER', null, null],
      ['Lad', 'FPL_LAD', 'lad', 'PLAYER', null, HARVEY],
      ['Dor', 'CUSTOM', null, 'ENTRY', 555, null],
      ['Guest', 'CUSTOM', null, 'PLAYER', null, 13],
    ]);
    // The admin's FPL Lad player for GW11 was ignored (automatic-only); GW11 is untouched by the GW12 pick.
    expect(await fplLadPlayer(11)).toBeNull();
    // The public battle shows GW12 (latest saved).
    const pub = await app.inject({ method: 'GET', url: '/v1/captain-battle' });
    expect(pub.json()).toMatchObject({ event: 12 });

    // An existing GW battle with the FPL Lad row "not picked yet" is updated in place (admin "ask now").
    await prisma.fplLadCaptainRun.deleteMany();
    await prisma.captainBattleEntry.updateMany({
      where: { kind: 'FPL_LAD', battle: { event: 12 } },
      data: { playerId: null },
    });
    alfie.steps = ['Saka (ARS)'];
    const ask = await app.inject({
      method: 'POST',
      url: '/v1/admin/fpl-lad-captain/ask',
      headers: bearer(admin),
      payload: {},
    });
    expect(ask.statusCode, ask.body).toBe(200);
    expect(await fplLadPlayer(12)).toBe(SAKA);
    expect(await prisma.captainBattle.count({ where: { event: 12 } })).toBe(1);
  });

  it('automatic-only: an admin PUT with a FPL Lad player is ignored; the job still assigns Alfie’s pick', async () => {
    await boot();
    const { admin } = await audience();
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(admin),
      payload: {
        event: 12,
        entries: [
          { label: 'Lad', source: 'player', playerId: SAKA, kind: 'fpl_lad', tag: 'Alfie' },
          { label: 'Guest', source: 'player', playerId: 13, kind: 'custom', tag: null },
        ],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    // Label and tag are the admin's; the captain is not.
    expect(res.json().entries).toContainEqual({
      label: 'Lad',
      kind: 'fpl_lad',
      tag: 'Alfie',
      source: 'player',
      playerId: null,
    });
    expect(await fplLadPlayer(12)).toBeNull();
    expect(await prisma.fplLadCaptainRun.findUnique({ where: { event: 12 } })).toBeNull();

    await ticksUntil(ASK_AT + MINUTE);
    expect(alfie.calls).toHaveLength(1);
    expect(await fplLadPlayer(12)).toBe(HARVEY);
    expect(await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } })).toMatchObject({
      status: 'picked',
      source: 'auto',
      playerId: HARVEY,
    });
    expect(sentTo('https://push.test/en')).toHaveLength(1);

    // After the auto pick, a PUT with another player (or "not picked yet") keeps Alfie's pick; nothing is manual.
    for (const playerId of [SAKA, null]) {
      const again = await app.inject({
        method: 'PUT',
        url: '/v1/admin/captain-battle',
        headers: bearer(admin),
        payload: {
          event: 12,
          entries: [{ label: 'Lad 2', source: 'player', playerId, kind: 'fpl_lad', tag: null }],
        },
      });
      expect(again.statusCode, again.body).toBe(200);
      expect(await fplLadPlayer(12)).toBe(HARVEY);
    }
    // Omitting the row keeps the auto pick too.
    const omitted = await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(admin),
      payload: { event: 12, entries: [] },
    });
    expect(omitted.statusCode, omitted.body).toBe(200);
    expect(await fplLadPlayer(12)).toBe(HARVEY);
    expect((await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } })).status).toBe('picked');
    const editor = await app.inject({
      method: 'GET',
      url: '/v1/admin/captain-battle',
      headers: bearer(admin),
    });
    expect(editor.json().entries.find((e: { kind: string }) => e.kind === 'fpl_lad')).toMatchObject({
      source: 'player',
      playerId: HARVEY,
    });
    await ticksUntil(GW12_DEADLINE);
    expect(alfie.calls).toHaveLength(1);
    expect(await fplLadPlayer(12)).toBe(HARVEY);
  });

  it('automatic-only: a team linked to the FPL Lad row (source entry) is ignored, never even looked up', async () => {
    await boot();
    const { admin } = await audience();
    // 999 is no FPL team: it would be a 400 if the row were validated.
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(admin),
      payload: {
        event: 12,
        entries: [{ label: 'Lad', source: 'entry', entryId: 999, kind: 'fpl_lad', tag: null }],
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().entries).toContainEqual({
      label: 'Lad',
      kind: 'fpl_lad',
      tag: null,
      source: 'player',
      playerId: null,
    });
    const row = (
      await prisma.captainBattle.findUniqueOrThrow({ where: { event: 12 }, include: { entries: true } })
    ).entries.find((e) => e.kind === 'FPL_LAD');
    expect(row).toMatchObject({ source: 'PLAYER', playerId: null, entryId: null });
    expect(await prisma.fplLadCaptainRun.findUnique({ where: { event: 12 } })).toBeNull();
    setNow(ASK_AT);
    await app.jobs.run('fpl_lad_captain', { force: true });
    expect(await fplLadPlayer(12)).toBe(HARVEY);
  });

  it('a legacy admin pick (run "manual", saved before the rule) no longer blocks the job or "ask now"', async () => {
    await boot();
    const { admin } = await audience();
    await prisma.captainBattle.create({
      data: {
        event: 12,
        entries: { create: [{ order: 0, label: 'Lad', kind: 'FPL_LAD', source: 'PLAYER', playerId: SAKA }] },
      },
    });
    await prisma.fplLadCaptainRun.create({
      data: { event: 12, status: 'manual', source: 'admin', playerId: SAKA, updatedAt: new Date() },
    });
    // The admin card still reads the old row.
    const card = await app.inject({
      method: 'GET',
      url: '/v1/admin/fpl-lad-captain',
      headers: bearer(admin),
    });
    expect(card.statusCode, card.body).toBe(200);
    expect(AdminFplLadCaptainSchema.parse(card.json()).lastRun).toMatchObject({ status: 'manual' });
    // The editor shows no automatic pick yet, not the admin's player.
    const editor = await app.inject({
      method: 'GET',
      url: '/v1/admin/captain-battle',
      headers: bearer(admin),
    });
    expect(editor.json().entries.find((e: { kind: string }) => e.kind === 'fpl_lad')).toMatchObject({
      playerId: null,
    });

    alfie.steps = ['Saka (ARS)'];
    const ask = await app.inject({
      method: 'POST',
      url: '/v1/admin/fpl-lad-captain/ask',
      headers: bearer(admin),
      payload: {},
    });
    expect(ask.statusCode, ask.body).toBe(200);
    expect(alfie.calls).toHaveLength(1);
    expect(AdminFplLadCaptainSchema.parse(ask.json()).lastRun).toMatchObject({
      status: 'picked',
      playerId: SAKA,
    });

    // A legacy manual pick that differs is replaced by the job in the window.
    await prisma.fplLadCaptainRun.update({
      where: { event: 12 },
      data: { status: 'manual', source: 'admin' },
    });
    alfie.steps = ['Barnes (NEW)'];
    setNow(ASK_AT);
    await app.jobs.run('fpl_lad_captain', { force: true });
    expect(alfie.calls).toHaveLength(2);
    expect(await fplLadPlayer(12)).toBe(HARVEY);
    expect(await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } })).toMatchObject({
      status: 'picked',
      source: 'auto',
    });
  });

  it('a player saved directly in the FPL Lad row (no run) is replaced by the job, or cleared on a failed ask', async () => {
    await boot();
    await audience();
    await prisma.captainBattle.create({
      data: {
        event: 12,
        entries: { create: [{ order: 0, label: 'Lad', kind: 'FPL_LAD', source: 'PLAYER', playerId: SAKA }] },
      },
    });
    alfie.steps = [new Error('upstream down'), 'Barnes (NEW)'];
    setNow(ASK_AT);
    await app.jobs.run('fpl_lad_captain', { force: true });
    expect(alfie.calls).toHaveLength(1);
    expect(await fplLadPlayer(12)).toBeNull();
    expect((await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } })).status).toBe(
      'pending',
    );
    await ticksUntil(ASK_AT + 6 * MINUTE);
    expect(await fplLadPlayer(12)).toBe(HARVEY);
  });

  it('a legacy "manual" run after the deadline is left alone (no give-up push)', async () => {
    await boot();
    await audience();
    await prisma.fplLadCaptainRun.create({
      data: { event: 12, status: 'manual', source: 'admin', playerId: SAKA, updatedAt: new Date() },
    });
    setNow(GW12_DEADLINE + MINUTE);
    await app.jobs.run('fpl_lad_captain', { force: true });
    expect(alfie.calls).toHaveLength(0);
    expect(push.sent).toHaveLength(0);
    expect((await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } })).status).toBe('manual');
  });

  it('disabled: never asks', async () => {
    await boot();
    const { admin } = await audience();
    const put = await app.inject({
      method: 'PUT',
      url: '/v1/admin/fpl-lad-captain',
      headers: bearer(admin),
      payload: { enabled: false, teamId: 28060 },
    });
    expect(put.statusCode).toBe(200);
    expect(AdminFplLadCaptainSchema.parse(put.json())).toMatchObject({ enabled: false, nextAskAt: null });
    await ticksUntil(GW12_DEADLINE + MINUTE);
    expect(alfie.calls).toHaveLength(0);
    expect(push.sent).toHaveLength(0);
  });

  it('runs on time during quiet hours (deadline-driven)', async () => {
    // Oct 31 08:00Z = 10:00 in Israel: make 09–12 quiet. Quiet ticks run the other jobs every 30 min from 07:45:10Z,
    // i.e. not at 08:00 — the FPL Lad job still asks on time.
    await boot({ keepAlive: { quietHours: [9, 12] } });
    setNow(ASK_AT - 15 * MINUTE + 10_000);
    await app.jobs.runDue();
    await ticksUntil(ASK_AT + MINUTE);
    expect(alfie.calls).toHaveLength(1);
  });

  it('is skipped while the database is down (outage circuit)', async () => {
    await boot();
    await app.jobs.runDue();
    setNow(ASK_AT + MINUTE);
    const err = new Error("Can't reach database server at `ep-test.neon.tech:5432`");
    err.name = 'PrismaClientInitializationError';
    Object.assign(err, { errorCode: 'P1001' });
    app.dbStatus.failed(err);
    expect(await app.jobs.runDue()).toEqual([]);
    expect(alfie.calls).toHaveLength(0);
  });
});

describe('the FPL Lad guest token', () => {
  it('is stored encrypted, reused, replaced when it changes, and never returned', async () => {
    await boot();
    const { admin } = await audience();
    setNow(ASK_AT);
    await app.jobs.run('fpl_lad_captain', { force: true });
    const config = await prisma.fplLadCaptainConfig.findUniqueOrThrow({ where: { id: 1 } });
    expect(config.guestTokenEnc).not.toBeNull();
    expect(config.guestTokenEnc).not.toContain(TOKEN);

    alfie.returnToken = 'guest-token-replaced-987654321';
    const responses = [
      await app.inject({ method: 'GET', url: '/v1/admin/fpl-lad-captain', headers: bearer(admin) }),
      await app.inject({
        method: 'PUT',
        url: '/v1/admin/fpl-lad-captain',
        headers: bearer(admin),
        payload: { enabled: true, teamId: 4242 },
      }),
      await app.inject({
        method: 'POST',
        url: '/v1/admin/fpl-lad-captain/ask',
        headers: bearer(admin),
        payload: {},
      }),
      await app.inject({ method: 'GET', url: '/v1/admin/fpl-lad-captain', headers: bearer(admin) }),
    ];
    for (const res of responses) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain(TOKEN);
      expect(res.body).not.toContain('guest-token-replaced');
      expect(res.body).not.toContain('guestToken"');
    }
    // The "ask now" reused the stored token with the new Team ID; the replaced token is stored for the next call.
    expect(alfie.calls[1]).toEqual({ guestToken: TOKEN, teamId: 4242, event: 12 });
    alfie.steps = ['Saka (ARS)'];
    await app.inject({
      method: 'POST',
      url: '/v1/admin/fpl-lad-captain/ask',
      headers: bearer(admin),
      payload: {},
    });
    expect(alfie.calls[2]?.guestToken).toBe('guest-token-replaced-987654321');
    const status = AdminFplLadCaptainSchema.parse(responses[3]!.json());
    expect(status).toMatchObject({ enabled: true, teamId: 4242, hasGuestToken: true });
  });
});

describe('admin routes', () => {
  it('401 without a token and 403 for a fan, on every route', async () => {
    await boot();
    const fan = await registerUser(app, fpl, 300);
    const routes = [
      { method: 'GET' as const, url: '/v1/admin/fpl-lad-captain' },
      { method: 'PUT' as const, url: '/v1/admin/fpl-lad-captain', payload: { enabled: true, teamId: 1 } },
      { method: 'POST' as const, url: '/v1/admin/fpl-lad-captain/ask', payload: {} },
    ];
    for (const route of routes) {
      expect((await app.inject(route)).statusCode).toBe(401);
      expect((await app.inject({ ...route, headers: bearer(fan.token) })).statusCode).toBe(403);
    }
    expect(alfie.calls).toHaveLength(0);
  });

  it('validates bodies (400)', async () => {
    await boot();
    const admin = await adminToken(app, prisma);
    const bad = [
      { method: 'PUT' as const, url: '/v1/admin/fpl-lad-captain', payload: {} },
      { method: 'PUT' as const, url: '/v1/admin/fpl-lad-captain', payload: { enabled: 'yes', teamId: 1 } },
      { method: 'PUT' as const, url: '/v1/admin/fpl-lad-captain', payload: { enabled: true, teamId: 0 } },
      { method: 'PUT' as const, url: '/v1/admin/fpl-lad-captain', payload: { enabled: true, teamId: 'abc' } },
      { method: 'POST' as const, url: '/v1/admin/fpl-lad-captain/ask', payload: { notify: 'yes' } },
    ];
    for (const route of bad) {
      const res = await app.inject({ ...route, headers: bearer(admin) });
      expect(res.statusCode, JSON.stringify(route.payload)).toBe(400);
    }
    expect(alfie.calls).toHaveLength(0);
  });

  it('GET: defaults (on, Team ID 28060, no token, next ask at deadline − 2 h)', async () => {
    await boot();
    const admin = await adminToken(app, prisma);
    const res = await app.inject({ method: 'GET', url: '/v1/admin/fpl-lad-captain', headers: bearer(admin) });
    expect(res.statusCode).toBe(200);
    expect(AdminFplLadCaptainSchema.parse(res.json())).toEqual({
      enabled: true,
      teamId: 28060,
      hasGuestToken: false,
      lastRun: null,
      nextAskAt: new Date(ASK_AT).toISOString(),
    });
  });

  it('ask now: no fan push by default, pushes with notify: true (once per GW); 409 when no GW is ahead', async () => {
    await boot();
    const { admin } = await audience();
    const ask = (payload: object) =>
      app.inject({ method: 'POST', url: '/v1/admin/fpl-lad-captain/ask', headers: bearer(admin), payload });
    const first = await ask({});
    expect(first.statusCode, first.body).toBe(200);
    expect(AdminFplLadCaptainSchema.parse(first.json()).lastRun).toMatchObject({
      event: 12,
      status: 'picked',
      playerId: HARVEY,
      playerName: 'Barnes (NEW)',
      answer: 'Barnes (NEW)',
      creditsBalance: 17,
      error: null,
    });
    expect(push.sent).toHaveLength(0);
    expect((await ask({ notify: true })).statusCode).toBe(200);
    expect(sentTo('https://push.test/en')).toHaveLength(1);
    expect((await ask({ notify: true })).statusCode).toBe(200);
    expect(sentTo('https://push.test/en')).toHaveLength(1);

    // The job re-asks a test-run pick in the window (fresh answer), and doesn't push again.
    alfie.steps = ['Saka (Arsenal)'];
    await ticksUntil(ASK_AT + MINUTE);
    expect(await fplLadPlayer(12)).toBe(SAKA);
    expect(await prisma.fplLadCaptainRun.findUniqueOrThrow({ where: { event: 12 } })).toMatchObject({
      status: 'picked',
      source: 'auto',
    });
    expect(sentTo('https://push.test/en')).toHaveLength(1);

    fpl.bootstrap = { ...bootstrap(), events: makeEvents(null, 38) };
    setNow(Date.parse('2027-06-01T00:00:00.000Z'));
    expect((await ask({})).statusCode).toBe(409);
  });
});
