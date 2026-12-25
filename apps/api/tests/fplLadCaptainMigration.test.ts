import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestPrisma, migrateTestDb, resetDb } from './helpers.js';

// The data fix that deletes the FPL Lad captain an admin chose by mistake (it runs on deploy with the others).
const SQL = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../prisma/migrations/20261225120000_fpl_lad_captain_auto_only/migration.sql',
  ),
  'utf8',
);

const prisma = createTestPrisma();
const now = new Date('2026-12-25T10:00:00.000Z');
const SAKA = 12;
const HARVEY = 10;

// Statement by statement, like tests/captainBattle.test.ts replays every migration.
const STATEMENTS = SQL.split(/;\s*$/m)
  .map((stmt) => stmt.replace(/^\s*--.*$/gm, '').trim())
  .filter((stmt) => stmt.length > 0);
async function runMigration(): Promise<void> {
  expect(STATEMENTS).toHaveLength(4);
  await prisma.$transaction(STATEMENTS.map((stmt) => prisma.$executeRawUnsafe(stmt)));
}

async function battle(event: number, fplLad: { playerId?: number; entryId?: number }) {
  await prisma.captainBattle.create({
    data: {
      event,
      createdAt: now,
      updatedAt: new Date(now.getTime() + event),
      entries: {
        create: [
          { order: 0, label: 'Crowd', kind: 'COMMUNITY', source: 'PLAYER', playerId: 13 },
          fplLad.entryId === undefined
            ? {
                order: 1,
                label: 'Lad',
                kind: 'FPL_LAD',
                tag: 'lad',
                source: 'PLAYER',
                playerId: fplLad.playerId ?? null,
              }
            : {
                order: 1,
                label: 'Lad',
                kind: 'FPL_LAD',
                tag: 'lad',
                source: 'ENTRY',
                entryId: fplLad.entryId,
              },
          { order: 2, label: 'Guest', kind: 'CUSTOM', source: 'PLAYER', playerId: 14 },
        ],
      },
    },
  });
}

const rowsOf = async (event: number) =>
  (
    await prisma.captainBattle.findUniqueOrThrow({
      where: { event },
      include: { entries: { orderBy: { order: 'asc' } } },
    })
  ).entries.map((e) => [e.kind, e.label, e.tag, e.source, e.playerId, e.entryId]);

const jobState = async () =>
  (await prisma.jobLease.findUniqueOrThrow({ where: { name: 'fpl_lad_captain' } })).state;

beforeAll(() => migrateTestDb());
beforeEach(async () => {
  await resetDb(prisma);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('migration 20261225120000_fpl_lad_captain_auto_only', () => {
  it('clears the latest GW’s admin-chosen FPL Lad captain and its run; earlier GWs untouched; idempotent', async () => {
    await battle(11, { playerId: SAKA });
    await battle(12, { playerId: SAKA });
    await prisma.fplLadCaptainRun.createMany({
      data: [
        { event: 11, status: 'manual', source: 'admin', playerId: SAKA, updatedAt: now },
        { event: 12, status: 'manual', source: 'admin', playerId: SAKA, updatedAt: now },
      ],
    });
    await prisma.jobLease.create({
      data: { name: 'fpl_lad_captain', state: { done: [10, 11, 12], retry: { event: 12, at: 1 } } },
    });
    await prisma.jobLease.create({ data: { name: 'other_job', state: { done: [12] } } });

    await runMigration();
    expect(await rowsOf(12)).toEqual([
      ['COMMUNITY', 'Crowd', null, 'PLAYER', 13, null],
      ['FPL_LAD', 'Lad', 'lad', 'PLAYER', null, null],
      ['CUSTOM', 'Guest', null, 'PLAYER', 14, null],
    ]);
    expect(await prisma.fplLadCaptainRun.findUnique({ where: { event: 12 } })).toBeNull();
    expect(await jobState()).toEqual({ done: [10, 11], retry: null });
    // History stays.
    expect((await rowsOf(11))[1]).toEqual(['FPL_LAD', 'Lad', 'lad', 'PLAYER', SAKA, null]);
    expect(await prisma.fplLadCaptainRun.findUnique({ where: { event: 11 } })).toMatchObject({
      status: 'manual',
    });
    expect((await prisma.jobLease.findUniqueOrThrow({ where: { name: 'other_job' } })).state).toEqual({
      done: [12],
    });

    await runMigration();
    expect((await rowsOf(12))[1]).toEqual(['FPL_LAD', 'Lad', 'lad', 'PLAYER', null, null]);
    expect(await jobState()).toEqual({ done: [10, 11], retry: null });
  });

  it('clears a team linked to the FPL Lad row too', async () => {
    await battle(12, { entryId: 555 });
    await prisma.fplLadCaptainRun.create({
      data: { event: 12, status: 'manual', source: 'admin', updatedAt: now },
    });
    await runMigration();
    expect((await rowsOf(12))[1]).toEqual(['FPL_LAD', 'Lad', 'lad', 'PLAYER', null, null]);
    expect(await prisma.fplLadCaptainRun.count()).toBe(0);
  });

  it('leaves an automatic pick, an older-GW admin pick and an empty database alone', async () => {
    await runMigration(); // nothing at all

    await battle(11, { playerId: SAKA });
    await battle(12, { playerId: HARVEY });
    await prisma.fplLadCaptainRun.createMany({
      data: [
        { event: 11, status: 'manual', source: 'admin', playerId: SAKA, updatedAt: now },
        { event: 12, status: 'picked', source: 'auto', playerId: HARVEY, updatedAt: now },
      ],
    });
    await prisma.jobLease.create({
      data: { name: 'fpl_lad_captain', state: { done: [11, 12], retry: null } },
    });
    await runMigration();
    expect((await rowsOf(11))[1]).toEqual(['FPL_LAD', 'Lad', 'lad', 'PLAYER', SAKA, null]);
    expect((await rowsOf(12))[1]).toEqual(['FPL_LAD', 'Lad', 'lad', 'PLAYER', HARVEY, null]);
    expect(await prisma.fplLadCaptainRun.count()).toBe(2);
    expect(await jobState()).toEqual({ done: [11, 12], retry: null });
  });

  it('tolerates a job state without a done list', async () => {
    await battle(12, { playerId: SAKA });
    await prisma.fplLadCaptainRun.create({
      data: { event: 12, status: 'manual', source: 'admin', playerId: SAKA, updatedAt: now },
    });
    await prisma.jobLease.create({ data: { name: 'fpl_lad_captain' } });
    await runMigration();
    expect((await rowsOf(12))[1]).toEqual(['FPL_LAD', 'Lad', 'lad', 'PLAYER', null, null]);
    expect(await prisma.jobLease.findUniqueOrThrow({ where: { name: 'fpl_lad_captain' } })).toMatchObject({
      state: null,
    });
  });
});
