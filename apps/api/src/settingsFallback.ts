import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AdminSettingsSchema, PublicConfigSchema, type AdminSettings } from '@fant/shared';
import type { AppSettings } from '@prisma/client';
import { z } from 'zod';

/**
 * Settings while the database is unavailable (DB outage mode, db/outage.ts). In order of preference:
 * 1. the last settings row read in this process (refreshed on every successful read);
 * 2. the copy of it persisted under the OS temp dir (survives a process restart on the same disk: Render keeps the
 *    instance's disk until the instance itself is replaced);
 * 3. SETTINGS_FALLBACK_JSON (partial AdminSettings, validated at boot);
 * 4. the schema defaults (no league).
 * Holds no secrets: AppSettings has none (social tokens live in IntegrationConfig, encrypted).
 */

type Socials = AdminSettings['socials'];
const SocialsSchema = PublicConfigSchema.shape.socials;
const socialField = SocialsSchema.shape.spotifyUrl;

/** SETTINGS_FALLBACK_JSON: any subset of the admin settings; unknown keys are refused (typos surface at boot). */
export const SettingsFallbackJsonSchema = z.strictObject({
  leagueId: z.optional(AdminSettingsSchema.shape.leagueId),
  leagueName: AdminSettingsSchema.shape.leagueName,
  leagueCode: AdminSettingsSchema.shape.leagueCode,
  deadlineReminderMinutes: z.optional(AdminSettingsSchema.shape.deadlineReminderMinutes),
  socials: z.optional(
    z.strictObject({
      spotifyUrl: z.optional(socialField),
      appleUrl: z.optional(socialField),
      instagramUrl: z.optional(socialField),
      xUrl: z.optional(socialField),
      whatsappUrl: z.optional(socialField),
    }),
  ),
  assistant: AdminSettingsSchema.shape.assistant,
});
export type SettingsFallbackJson = z.infer<typeof SettingsFallbackJsonSchema>;

/** Parses the env value; throws a readable message (env validation reports it). */
export function parseSettingsFallbackJson(raw: string): SettingsFallbackJson {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('must be valid JSON, e.g. {"leagueId":4611,"leagueName":"…","leagueCode":"…"}');
  }
  const parsed = SettingsFallbackJsonSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
    );
  }
  return parsed.data;
}

/** Defaults of the AppSettings row (prisma/schema.prisma), for anything the fallback leaves out. */
const DEFAULT_REMINDER_MINUTES = [1440, 120];

export function settingsFromFallbackJson(json: SettingsFallbackJson | null): AppSettings {
  const socials = json?.socials ?? {};
  return {
    id: 1,
    leagueId: json?.leagueId ?? null,
    leagueName: json?.leagueName ?? null,
    leagueCode: json?.leagueCode ?? null,
    deadlineReminderMinutes: [...(json?.deadlineReminderMinutes ?? DEFAULT_REMINDER_MINUTES)],
    spotifyUrl: socials.spotifyUrl ?? null,
    appleUrl: socials.appleUrl ?? null,
    instagramUrl: socials.instagramUrl ?? null,
    xUrl: socials.xUrl ?? null,
    whatsappUrl: socials.whatsappUrl ?? null,
    assistant: json?.assistant ?? null,
    updatedAt: new Date(0),
  };
}

/** The persisted copy (file under the OS temp dir). */
const SnapshotSchema = z.object({
  v: z.literal(1),
  settings: z.object({
    leagueId: z.nullable(z.number().int()),
    leagueName: z.nullable(z.string()),
    leagueCode: z.nullable(z.string()),
    deadlineReminderMinutes: z.array(z.number().int()),
    spotifyUrl: z.nullable(z.string()),
    appleUrl: z.nullable(z.string()),
    instagramUrl: z.nullable(z.string()),
    xUrl: z.nullable(z.string()),
    whatsappUrl: z.nullable(z.string()),
    assistant: z.unknown(),
    updatedAt: z.string(),
  }),
  socials: z.nullable(SocialsSchema),
});

/**
 * Where the persisted copy lives (boot.ts): under the OS temp dir, one file per database (a hash of DATABASE_URL,
 * never the URL itself), so two servers on one machine with different databases never share a copy.
 */
export function settingsSnapshotFileFor(databaseUrl: string): string {
  const key = createHash('sha256').update(databaseUrl).digest('hex').slice(0, 16);
  return join(tmpdir(), 'fantasyonerim', `last-settings-${key}.json`);
}

export type SettingsSource = 'memory' | 'file' | 'env' | 'default';

export interface SettingsFallbackOptions {
  /** SETTINGS_FALLBACK_JSON, parsed. */
  json?: SettingsFallbackJson | null;
  /** Where the last-known copy is persisted; null = memory only (tests). */
  snapshotFile?: string | null;
  /** Non-fatal file errors (a read-only disk) are reported here, never thrown. */
  onWarn?: (message: string, err: unknown) => void;
}

export class SettingsFallback {
  private last: AppSettings | null = null;
  private lastSocials: Socials | null = null;
  private lastSource: SettingsSource = 'memory';
  private written: string | null = null;
  private fileChecked = false;
  private readonly json: SettingsFallbackJson | null;
  private readonly file: string | null;
  private readonly onWarn: (message: string, err: unknown) => void;

  constructor(options: SettingsFallbackOptions = {}) {
    this.json = options.json ?? null;
    this.file = options.snapshotFile ?? null;
    this.onWarn = options.onWarn ?? (() => undefined);
  }

  /** After every successful settings read. */
  remember(settings: AppSettings): void {
    this.last = settings;
    this.lastSource = 'memory';
    this.fileChecked = true;
    this.persist();
  }

  /** After every successful read of the derived socials (integration rows). */
  rememberSocials(socials: Socials): void {
    this.lastSocials = socials;
    this.persist();
  }

  /** The best settings available without the database. */
  settings(): { value: AppSettings; source: SettingsSource } {
    this.loadFileOnce();
    if (this.last !== null) return { value: this.last, source: this.lastSource };
    if (this.json !== null) return { value: settingsFromFallbackJson(this.json), source: 'env' };
    return { value: settingsFromFallbackJson(null), source: 'default' };
  }

  /** Last-known derived socials, or null (callers then derive them from the integration defaults). */
  socials(): Socials | null {
    this.loadFileOnce();
    return this.lastSocials;
  }

  /** Reads the persisted copy once (only needed when the database is down before the first successful read). */
  private loadFileOnce(): void {
    if (this.fileChecked) return;
    this.fileChecked = true;
    if (this.file === null) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      return; // No copy yet (fresh instance): the env fallback applies.
    }
    try {
      const snap = SnapshotSchema.parse(JSON.parse(raw));
      const s = snap.settings;
      this.last = {
        id: 1,
        leagueId: s.leagueId,
        leagueName: s.leagueName,
        leagueCode: s.leagueCode,
        deadlineReminderMinutes: s.deadlineReminderMinutes,
        spotifyUrl: s.spotifyUrl,
        appleUrl: s.appleUrl,
        instagramUrl: s.instagramUrl,
        xUrl: s.xUrl,
        whatsappUrl: s.whatsappUrl,
        assistant: (s.assistant ?? null) as AppSettings['assistant'],
        updatedAt: new Date(s.updatedAt),
      };
      this.lastSource = 'file';
      this.lastSocials = snap.socials;
      this.written = raw;
    } catch (err) {
      this.onWarn('last-known settings file is unreadable (ignored)', err);
    }
  }

  /** Writes the copy when it changed (atomic rename; best effort, synchronous: a few hundred bytes, rarely). */
  private persist(): void {
    if (this.file === null || this.last === null) return;
    const s = this.last;
    const body = JSON.stringify({
      v: 1,
      settings: {
        leagueId: s.leagueId,
        leagueName: s.leagueName,
        leagueCode: s.leagueCode,
        deadlineReminderMinutes: s.deadlineReminderMinutes,
        spotifyUrl: s.spotifyUrl,
        appleUrl: s.appleUrl,
        instagramUrl: s.instagramUrl,
        xUrl: s.xUrl,
        whatsappUrl: s.whatsappUrl,
        assistant: s.assistant,
        updatedAt: s.updatedAt.toISOString(),
      },
      socials: this.lastSocials,
    });
    if (body === this.written) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.file);
      this.written = body;
    } catch (err) {
      this.written = body; // don't retry (and warn) on every read of a read-only disk
      this.onWarn('could not persist the last-known settings (memory copy still used)', err);
    }
  }
}
