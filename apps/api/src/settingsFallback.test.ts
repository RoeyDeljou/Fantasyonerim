import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppSettings } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';
import {
  parseSettingsFallbackJson,
  SettingsFallback,
  settingsFromFallbackJson,
  settingsSnapshotFileFor,
} from './settingsFallback.js';

const PRODUCTION_VALUE = '{"leagueId":4611,"leagueName":"Fantasyonerim","leagueCode":"KJJGKB"}';

const dirs: string[] = [];
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fant-settings-'));
  dirs.push(dir);
  return join(dir, 'nested', 'last-settings.json');
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const row = (over: Partial<AppSettings> = {}): AppSettings => ({
  id: 1,
  leagueId: 314,
  leagueName: 'Stored League',
  leagueCode: 'ABC123',
  deadlineReminderMinutes: [60],
  spotifyUrl: null,
  appleUrl: null,
  instagramUrl: 'https://www.instagram.com/fantasyonerim/',
  xUrl: null,
  whatsappUrl: null,
  assistant: null,
  updatedAt: new Date('2026-11-01T10:00:00.000Z'),
  ...over,
});

describe('SETTINGS_FALLBACK_JSON', () => {
  it('accepts the minimal production value and fills defaults', () => {
    const json = parseSettingsFallbackJson(PRODUCTION_VALUE);
    const s = settingsFromFallbackJson(json);
    expect(s).toMatchObject({
      leagueId: 4611,
      leagueName: 'Fantasyonerim',
      leagueCode: 'KJJGKB',
      deadlineReminderMinutes: [1440, 120],
      spotifyUrl: null,
      xUrl: null,
      assistant: null,
    });
  });

  it('is parsed by the env schema (and absent → null)', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db' };
    expect(loadEnv({ ...base, SETTINGS_FALLBACK_JSON: PRODUCTION_VALUE }).SETTINGS_FALLBACK_JSON).toEqual({
      leagueId: 4611,
      leagueName: 'Fantasyonerim',
      leagueCode: 'KJJGKB',
    });
    expect(loadEnv(base).SETTINGS_FALLBACK_JSON).toBeNull();
  });

  it.each([
    ['not JSON', '{leagueId:4611}', /valid JSON/],
    ['an unknown key (typo)', '{"leagueID":4611}', /leagueID/],
    ['a bad league id', '{"leagueId":"abc"}', /leagueId/],
    ['an http social link', '{"socials":{"xUrl":"http://x.com/a"}}', /socials/],
  ])('refuses %s with a readable env error', (_label, value, message) => {
    expect(() =>
      loadEnv({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db', SETTINGS_FALLBACK_JSON: value }),
    ).toThrow(message);
  });

  it('accepts partial socials', () => {
    const s = settingsFromFallbackJson(
      parseSettingsFallbackJson('{"socials":{"xUrl":"https://x.com/fantasyonerim"}}'),
    );
    expect(s).toMatchObject({ leagueId: null, xUrl: 'https://x.com/fantasyonerim', spotifyUrl: null });
  });
});

describe('SettingsFallback', () => {
  it('prefers the last-known row over the env fallback', () => {
    const f = new SettingsFallback({ json: parseSettingsFallbackJson(PRODUCTION_VALUE) });
    expect(f.settings()).toMatchObject({ source: 'env', value: { leagueId: 4611 } });
    f.remember(row());
    expect(f.settings()).toMatchObject({ source: 'memory', value: { leagueId: 314 } });
  });

  it('without anything: defaults (no league)', () => {
    expect(new SettingsFallback().settings()).toMatchObject({ source: 'default', value: { leagueId: null } });
  });

  it('persists the last-known copy and a fresh process reads it back', () => {
    const file = tempFile();
    const first = new SettingsFallback({ snapshotFile: file });
    first.remember(row());
    first.rememberSocials({
      spotifyUrl: 'https://open.spotify.com/show/4sYY0tpz7M8gflimZAglHi',
      appleUrl: null,
      instagramUrl: 'https://www.instagram.com/fantasyonerim/',
      xUrl: null,
      whatsappUrl: null,
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ v: 1, settings: { leagueId: 314 } });

    const second = new SettingsFallback({
      snapshotFile: file,
      json: parseSettingsFallbackJson(PRODUCTION_VALUE),
    });
    const { value, source } = second.settings();
    expect(source).toBe('file');
    expect(value).toEqual(row());
    expect(second.socials()?.spotifyUrl).toBe('https://open.spotify.com/show/4sYY0tpz7M8gflimZAglHi');
  });

  it('an unreadable copy is ignored (env fallback), with a warning', () => {
    const file = tempFile();
    new SettingsFallback({ snapshotFile: file }).remember(row());
    writeFileSync(file, '{"v":1,"settings":"garbage"}');
    const warnings: string[] = [];
    const f = new SettingsFallback({
      snapshotFile: file,
      json: parseSettingsFallbackJson(PRODUCTION_VALUE),
      onWarn: (m) => warnings.push(m),
    });
    expect(f.settings()).toMatchObject({ source: 'env', value: { leagueId: 4611 } });
    expect(warnings).toHaveLength(1);
  });

  it('one snapshot file per database, without the URL (or its password) in the name', () => {
    const a = settingsSnapshotFileFor('postgresql://u:secret@a.neon.tech/db');
    const b = settingsSnapshotFileFor('postgresql://u:secret@b.neon.tech/db');
    expect(a).not.toBe(b);
    expect(a.startsWith(tmpdir())).toBe(true);
    expect(a).not.toMatch(/secret|neon/);
  });

  it('a missing copy is not a warning', () => {
    const warnings: string[] = [];
    const f = new SettingsFallback({ snapshotFile: tempFile(), onWarn: (m) => warnings.push(m) });
    expect(f.settings().source).toBe('default');
    expect(warnings).toEqual([]);
  });
});
