import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CaptainBattleConfigSchema, CaptainBattleSchema } from '@fant/shared';
import { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  makeBootstrap,
  makeEvents,
  makeFixture,
  makePicks,
  upstreamDown,
  type FakeFplService,
} from './fakeFpl.js';
import {
  adminToken,
  bearer,
  buildTestApp,
  createTestPrisma,
  migrateTestDb,
  registerUser,
  resetDb,
  TEST_DATABASE_URL,
  type TestClock,
} from './helpers.js';
import { HOT_POLICY } from '../src/perf/hotData.js';

const prisma = createTestPrisma();
let app: FastifyInstance;
let fpl: FakeFplService;
let clock: TestClock;

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(prisma);
  ({ app, fpl, clock } = await buildTestApp(prisma));
  fpl.playerPoints.set(1, 6).set(2, 13).set(3, 2).set(4, 9);
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

async function configureBattle(event = 9, extra: object[] = []): Promise<void> {
  const token = await adminToken(app, prisma);
  const res = await app.inject({
    method: 'PUT',
    url: '/v1/admin/captain-battle',
    headers: bearer(token),
    payload: {
      event,
      entries: [
        { label: 'Community captain', source: 'player', playerId: 1, kind: 'community' },
        { label: "Dor's captain", source: 'player', playerId: 2, kind: 'custom' },
        { label: "Moshe's captain", source: 'player', playerId: 3, kind: 'custom' },
        ...extra,
      ],
    },
  });
  expect(res.statusCode).toBe(200);
}

const getBattle = async (headers: Record<string, string> = {}) => {
  const res = await app.inject({ method: 'GET', url: '/v1/captain-battle', headers });
  expect(res.statusCode).toBe(200);
  return CaptainBattleSchema.parse(res.json());
};

describe('GET /v1/captain-battle', () => {
  it('is empty when no battle is configured', async () => {
    const battle = await getBattle();
    expect(battle.event).toBeNull();
    expect(battle.rows).toEqual([]);
  });

  it('returns admin captains sorted by captain points (base × 2)', async () => {
    await configureBattle();
    const battle = await getBattle();
    expect(battle.event).toBe(9);
    expect(battle.rows.map((r) => [r.label, r.captainPoints, r.multiplier])).toEqual([
      ["Dor's captain", 26, 2],
      ['Community captain', 12, 2],
      ["Moshe's captain", 4, 2],
      ['הקפטן של FPL Lad', 0, 2], // permanent, nobody picked yet
    ]);
    expect(battle.rows.every((r) => r.kind !== 'mine' && r.source === 'player' && r.entryId === null)).toBe(
      true,
    );
    expect(battle.rows[0]?.live).toMatchObject({ playerId: 2, basePoints: 13 });
  });

  it('adds a "mine" row for a signed-in fan, triple captain = ×3', async () => {
    await configureBattle();
    const fan = await registerUser(app, fpl, 555, 'Roey');
    fpl.picks.set('555:9', makePicks(555, 9, 4, 3));
    const battle = await getBattle(bearer(fan.token));
    expect(battle.rows.map((r) => [r.key === 'me' ? 'me' : r.label, r.captainPoints])).toEqual([
      ['me', 27],
      ["Dor's captain", 26],
      ['Community captain', 12],
      ["Moshe's captain", 4],
      ['הקפטן של FPL Lad', 0],
    ]);
    const mine = battle.rows[0];
    expect(mine).toMatchObject({
      key: 'me',
      kind: 'mine',
      source: 'mine',
      entryId: 555,
      label: 'Roey',
      playerId: 4,
      multiplier: 3,
    });
  });

  it('normal captain in the mine row is ×2', async () => {
    await configureBattle();
    const fan = await registerUser(app, fpl, 555, 'Roey');
    fpl.picks.set('555:9', makePicks(555, 9, 3, 2));
    const mine = (await getBattle(bearer(fan.token))).rows.find((r) => r.key === 'me');
    expect(mine).toMatchObject({ multiplier: 2, captainPoints: 4 });
  });

  it('omits the mine row when the picks fetch fails, instead of failing', async () => {
    await configureBattle();
    const fan = await registerUser(app, fpl, 555);
    fpl.failPicks = upstreamDown();
    const battle = await getBattle(bearer(fan.token));
    expect(battle.rows).toHaveLength(4);
    expect(battle.rows.some((r) => r.key === 'me')).toBe(false);
  });

  it('omits the mine row for admins without a team and for invalid tokens', async () => {
    await configureBattle();
    const admin = await adminToken(app, prisma, 'other-admin');
    expect((await getBattle(bearer(admin))).rows).toHaveLength(4);
    expect((await getBattle(bearer('not-a-real-token-but-long-enough'))).rows).toHaveLength(4);
  });

  it('uses the most recently saved battle', async () => {
    await configureBattle(9);
    const token = await adminToken(app, prisma, 'second-admin');
    await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(token),
      payload: {
        event: 10,
        entries: [{ label: 'Next week', source: 'player', playerId: 4, kind: 'custom' }],
      },
    });
    const battle = await getBattle();
    expect(battle.event).toBe(10);
    expect(battle.rows.map((r) => r.label)).toEqual(['Next week', 'קפטן הקהילה', 'הקפטן של FPL Lad']);
  });

  it('GW rollover with no admin save: entry rows show the new GW captains, picked rows wait', async () => {
    fpl.addEntry(777).addEntry(888);
    fpl.picks.set('777:9', makePicks(777, 9, 4, 2));
    fpl.picks.set('888:9', makePicks(888, 9, 3, 2));
    await configureBattle(9, [
      { label: "Dor's team", source: 'entry', entryId: 777, kind: 'custom' },
      { label: "Itay's team", source: 'entry', entryId: 888, kind: 'custom' },
    ]);
    expect((await getBattle()).event).toBe(9);

    // FPL moves on to GW10; nobody touches the admin console.
    fpl.bootstrap = makeBootstrap(10, 11);
    fpl.picks.set('777:10', makePicks(777, 10, 2, 3)); // Dor: TC Haaland (13) → 39
    fpl.picks.set('888:10', makePicks(888, 10, 1, 2)); // Itay: Salah (6) → 12
    // The shared battle is recomputed once its hot copy has aged out (FPL data is cached for minutes anyway).
    clock.advance(HOT_POLICY.live.freshMs + HOT_POLICY.live.staleMs);
    fpl.calls = [];
    const battle = await getBattle();
    expect(battle.event).toBe(10);
    expect(
      battle.rows.map((r) => [r.label, r.source, r.playerId, r.multiplier, r.captainPoints, r.live === null]),
    ).toEqual([
      ["Dor's team", 'entry', 2, 3, 39, false],
      ["Itay's team", 'entry', 1, 2, 12, false],
      // Hand-picked rows: "not picked yet for GW10" (no player, never last week's), sorted last.
      ['הקפטן של FPL Lad', 'player', null, 2, 0, true],
      ['Community captain', 'player', null, 2, 0, true],
      ["Dor's captain", 'player', null, 2, 0, true],
      ["Moshe's captain", 'player', null, 2, 0, true],
    ]);
    expect(fpl.calls.filter((c) => c.startsWith('getEntryPicks')).sort()).toEqual([
      'getEntryPicks:777:10',
      'getEntryPicks:888:10',
    ]);
    expect(fpl.calls.filter((c) => c.startsWith('getPlayersLive'))).toEqual(['getPlayersLive:1,2:10']);

    // The admin picks the community captain for GW10 → that row fills in again.
    const token = await adminToken(app, prisma, 'second-admin');
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(token),
      payload: {
        event: 10,
        entries: [
          { label: 'Community captain', source: 'player', playerId: 3, kind: 'community' },
          { label: "Dor's team", source: 'entry', entryId: 777, kind: 'custom' },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const saved = await getBattle();
    // Only the virtual, never-picked FPL Lad row has no player.
    expect(saved.rows.filter((r) => r.playerId === null).map((r) => r.kind)).toEqual(['fpl_lad']);
  });

  it('moves to the next GW as soon as every fixture of the current GW is over (FPL still says not finished)', async () => {
    fpl.bootstrap = { ...makeBootstrap(9, 10), events: makeEvents(9, 8) }; // GW9 current, not finished
    fpl.addEntry(777);
    fpl.picks.set('777:9', makePicks(777, 9, 4, 2));
    await configureBattle(9, [
      { label: "Dor's team", source: 'entry', entryId: 777, kind: 'custom' },
      { label: 'FPL Lad', source: 'player', playerId: 4, kind: 'fpl_lad' },
    ]);
    const token = await adminToken(app, prisma, 'battle-admin');
    const adminConfig = async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/admin/captain-battle',
        headers: bearer(token),
      });
      expect(res.statusCode).toBe(200);
      return CaptainBattleConfigSchema.parse(res.json());
    };

    // Mid-GW (one match still live): unchanged, GW9 with its picks.
    fpl.fixtures = [makeFixture(1, 9, 'finished'), makeFixture(2, 9, 'live')];
    let battle = await getBattle();
    expect(battle.event).toBe(9);
    expect(battle.rows.find((r) => r.label === "Dor's team")?.playerId).toBe(4);
    expect((await adminConfig()).event).toBe(9);

    // Last final whistle: the board shows GW10. Linked teams are hidden until the deadline (picks 404), the
    // hand-picked rows wait for this GW's pick.
    fpl.fixtures = [makeFixture(1, 9, 'finished'), makeFixture(2, 9, 'finished_provisional')];
    clock.advance(HOT_POLICY.live.freshMs + HOT_POLICY.live.staleMs);
    battle = await getBattle();
    expect(battle.event).toBe(10);
    expect(battle.rows.map((r) => [r.label, r.source, r.playerId, r.captainPoints])).toEqual([
      ['Community captain', 'player', null, 0],
      ["Dor's captain", 'player', null, 0],
      ["Moshe's captain", 'player', null, 0],
      ["Dor's team", 'entry', null, 0],
      ['FPL Lad', 'player', null, 0],
    ]);
    expect(fpl.calls).toContain('getEntryPicks:777:10');

    // The admin editor opens on GW10 right away, carried over from GW9.
    const config = await adminConfig();
    expect(config.event).toBe(10);
    expect(
      config.entries.map((e) => [e.label, e.source, e.source === 'player' ? e.playerId : e.entryId]),
    ).toEqual([
      ['Community captain', 'player', null],
      ["Dor's captain", 'player', 2],
      ["Moshe's captain", 'player', 3],
      ["Dor's team", 'entry', 777],
      ['FPL Lad', 'player', null],
    ]);
    // Saving it creates GW10's battle, shown at once. The FPL Lad captain is automatic-only: the player the
    // editor sends for it is ignored, Alfie's pick for GW10 (if any) is stored.
    await prisma.fplLadCaptainRun.create({
      data: { event: 10, status: 'picked', source: 'auto', playerId: 1, updatedAt: new Date() },
    });
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/admin/captain-battle',
      headers: bearer(token),
      payload: {
        ...config,
        entries: config.entries.map((e) => (e.kind === 'fpl_lad' ? { ...e, playerId: 3 } : e)),
      },
    });
    expect(res.statusCode).toBe(200);
    battle = await getBattle();
    expect(battle.event).toBe(10);
    expect(battle.rows.find((r) => r.kind === 'fpl_lad')?.playerId).toBe(1);
    expect((await adminConfig()).event).toBe(10);
  });

  it('the signed-in fan row also follows the current GW', async () => {
    const fan = await registerUser(app, fpl, 555);
    await configureBattle(9);
    fpl.bootstrap = makeBootstrap(10, 11);
    fpl.picks.set('555:10', makePicks(555, 10, 4, 2));
    const battle = await getBattle(bearer(fan.token));
    expect(battle.rows.find((r) => r.kind === 'mine')).toMatchObject({ playerId: 4, captainPoints: 18 });
  });

  it('503s when FPL live data is unavailable', async () => {
    await configureBattle();
    fpl.failAll = upstreamDown();
    const res = await app.inject({ method: 'GET', url: '/v1/captain-battle' });
    expect(res.statusCode).toBe(503);
  });

  it('entry-linked rows resolve the team captain; TC = ×3', async () => {
    fpl.addEntry(777).addEntry(888);
    fpl.picks.set('777:9', makePicks(777, 9, 4, 3)); // TC on Saka (9) → 27
    fpl.picks.set('888:9', makePicks(888, 9, 3, 2)); // Palmer (2) → 4
    await configureBattle(9, [
      { label: "Dor's team", source: 'entry', entryId: 777, kind: 'custom' },
      { label: "Moshe's team", source: 'entry', entryId: 888, kind: 'custom' },
    ]);
    const battle = await getBattle();
    expect(
      battle.rows.map((r) => [r.label, r.source, r.entryId, r.playerId, r.multiplier, r.captainPoints]),
    ).toEqual([
      ["Dor's team", 'entry', 777, 4, 3, 27],
      ["Dor's captain", 'player', null, 2, 2, 26],
      ['Community captain', 'player', null, 1, 2, 12],
      ["Moshe's captain", 'player', null, 3, 2, 4],
      ["Moshe's team", 'entry', 888, 3, 2, 4],
      ['הקפטן של FPL Lad', 'player', null, null, 2, 0],
    ]);
    expect(battle.rows[0]?.live).toMatchObject({ playerId: 4, basePoints: 9 });
    // One live call for every resolved player.
    expect(fpl.calls.filter((c) => c.startsWith('getPlayersLive'))).toEqual(['getPlayersLive:1,2,3,4:9']);
  });

  it('entry row before the deadline (picks 404) → null player, 0 points, sorted last', async () => {
    fpl.addEntry(777).addEntry(888);
    fpl.picks.set('888:9', makePicks(888, 9, 3, 2));
    fpl.playerPoints.set(1, 0).set(2, 0).set(3, 0);
    await configureBattle(9, [
      { label: 'Hidden team', source: 'entry', entryId: 777, kind: 'custom' },
      { label: 'Known team', source: 'entry', entryId: 888, kind: 'custom' },
    ]);
    const battle = await getBattle();
    const last = battle.rows.at(-1);
    expect(last).toMatchObject({
      label: 'Hidden team',
      source: 'entry',
      entryId: 777,
      playerId: null,
      live: null,
      captainPoints: 0,
      multiplier: 2,
    });
    // Resolved rows with 0 points still rank above the unresolved one.
    expect(battle.rows.filter((r) => r.live !== null).map((r) => r.label)).toEqual([
      'Community captain',
      "Dor's captain",
      "Moshe's captain",
      'Known team',
    ]);
  });

  it('entry row survives an upstream failure on its picks (row kept, captain unknown)', async () => {
    fpl.addEntry(777);
    await configureBattle(9, [{ label: 'Linked', source: 'entry', entryId: 777, kind: 'custom' }]);
    fpl.failPicks = upstreamDown();
    const battle = await getBattle();
    expect(battle.rows).toHaveLength(5);
    expect(battle.rows.at(-1)).toMatchObject({ label: 'Linked', playerId: null, live: null });
  });

  it('viewer who is also a linked team: picks fetched once, both rows present', async () => {
    const fan = await registerUser(app, fpl, 777, 'Dor');
    fpl.picks.set('777:9', makePicks(777, 9, 2, 2));
    await configureBattle(9, [{ label: "Dor's team", source: 'entry', entryId: 777, kind: 'custom' }]);
    fpl.calls = [];
    const battle = await getBattle(bearer(fan.token));
    expect(battle.rows.filter((r) => r.entryId === 777).map((r) => r.source)).toEqual(['entry', 'mine']);
    expect(fpl.calls.filter((c) => c.startsWith('getEntryPicks'))).toEqual(['getEntryPicks:777:9']);
  });
});

describe('captain battle migration', () => {
  it('moves pre-existing rows to source PLAYER and enforces one target per source', async () => {
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../prisma/migrations');
    const [init, ...rest] = readdirSync(dir)
      .filter((d) => /^\d+_/.test(d))
      .sort();
    const sql = (name: string) =>
      readFileSync(resolve(dir, name, 'migration.sql'), 'utf8')
        .split(/;\s*$/m)
        .map((stmt) => stmt.replace(/^\s*--.*$/gm, '').trim())
        .filter((stmt) => stmt.length > 0);

    const schema = 'migration_check';
    const url = new URL(TEST_DATABASE_URL);
    url.searchParams.set('schema', schema);
    const scratch = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      await scratch.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await scratch.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await scratch.$executeRawUnsafe(`SET search_path TO "${schema}"`);
      for (const stmt of sql(init ?? '')) await scratch.$executeRawUnsafe(stmt);
      await scratch.$executeRawUnsafe(
        `INSERT INTO "CaptainBattle" (id, event, "updatedAt") VALUES ('b1', 9, now())`,
      );
      await scratch.$executeRawUnsafe(
        `INSERT INTO "CaptainBattleEntry" (id, "battleId", "order", label, "playerId", kind) VALUES ('e1', 'b1', 0, 'Old row', 7, 'CUSTOM')`,
      );
      for (const name of rest) for (const stmt of sql(name)) await scratch.$executeRawUnsafe(stmt);

      const rows = await scratch.$queryRawUnsafe<
        { source: string; playerId: number | null; entryId: number | null }[]
      >(`SELECT source::text AS source, "playerId", "entryId" FROM "CaptainBattleEntry"`);
      expect(rows).toEqual([{ source: 'PLAYER', playerId: 7, entryId: null }]);
      await expect(
        scratch.$executeRawUnsafe(
          `INSERT INTO "CaptainBattleEntry" (id, "battleId", "order", label, kind, source) VALUES ('e2', 'b1', 1, 'Bad', 'CUSTOM', 'ENTRY')`,
        ),
      ).rejects.toThrow();
    } finally {
      await scratch.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await scratch.$disconnect();
    }
  });
});
