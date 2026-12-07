import { FPL_CACHE_TTL, mapWithConcurrency, type FplService } from '@fant/fpl';
import {
  BootstrapSchema,
  CaptainBattleSchema,
  FixtureDetailSchema,
  FixtureSchema,
  FplEntryIdSchema,
  FplLeagueIdSchema,
  FplPlayerIdSchema,
  GameweekSchema,
  LeagueStandingsSchema,
  LiveLeagueSchema,
  PublicConfigSchema,
  type Bootstrap,
  type CaptainBattle,
  type CaptainBattleRow,
  type Chip,
  type EntryPicks,
  type Fixture,
  type FixtureDetail,
  type FplEntryId,
  type FplFixtureId,
  type FplLeagueId,
  type Gameweek,
  type LeagueStandings,
  type LiveLeague,
  type PlayerLive,
  type PublicConfig,
} from '@fant/shared';
import type { AppSettings, PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Clock } from '../context.js';
import { DEFAULT_CAPTAIN_LABELS, kindFromDb, PERMANENT_KINDS } from '../league/captains.js';
import { leagueNewEntryIds } from '../league/newEntries.js';
import { fetchAllPages, LEAGUE_MAX_PAGES } from '../league/pages.js';
import { DbUnavailableError, isDbUnavailableError } from '../db/outage.js';
import { battleGameweek } from '../gwOver.js';
import {
  derivedSocials,
  derivedSocialsFrom,
  getLatestBattle,
  readSettings,
  toPublicConfig,
  type BattleWithEntries,
  type Socials,
} from '../settings.js';
import type { SettingsFallback } from '../settingsFallback.js';
import { serialize } from '../validate.js';
import { CommunityCache, type CommunitySnapshot } from '../community/cache.js';
import { BOOT_OVERLAP_MS, DRIFT_TTL_MS, DriftTtl } from './drift.js';
import { HotCache, type ExportedHotEntry, type HotPolicy, type HotResult } from './hotCache.js';
import type { FeedVersions } from './versions.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/**
 * Freshness per hot key. Live data is recomputed at most every 10 s (FplService itself refetches FPL every
 * 30 s), and a stale key is served instantly while one refresh runs. `staleIfErrorMs` keeps the last good
 * table on screen while FPL is "being updated".
 */
export const HOT_POLICY = {
  bootstrap: { freshMs: 30 * SECOND, staleMs: 10 * MINUTE, staleIfErrorMs: 6 * 60 * MINUTE },
  live: { freshMs: 10 * SECOND, staleMs: MINUTE, staleIfErrorMs: 30 * MINUTE },
  standings: { freshMs: 30 * SECOND, staleMs: 2 * MINUTE, staleIfErrorMs: 30 * MINUTE },
  fixtures: { freshMs: 10 * SECOND, staleMs: MINUTE, staleIfErrorMs: 30 * MINUTE },
  // DB-derived responses: every write in this process drops them at once (admin onSend hook, news jobs,
  // invalidateCaptainCaches), so the TTL only bounds drift from writes elsewhere. Long TTLs keep app opens off the
  // database (docs/PERFORMANCE.md "Keeping Neon asleep").
  // Config: dropped by every admin / integrations write in this process (app.ts onSend hook), so it is kept for
  // DriftTtl's TTL like the news (it was 5 min: every app open after a quiet spell re-read the integration rows).
  config: { freshMs: DRIFT_TTL_MS, staleMs: 10 * MINUTE },
  // News pages / stories: every news write in this process drops them (news jobs, admin routes), so they are kept
  // for DriftTtl's TTL (`HotData.driftPolicy`: short right after boot, long afterwards) — a News screen left open
  // polls without waking Neon. A page already in memory keeps being served through a database outage.
  news: { freshMs: DRIFT_TTL_MS, staleMs: 30 * MINUTE, staleIfErrorMs: 24 * 60 * MINUTE },
  /** Stories also expire by time (24 h after posting): the route caps freshness at the next expiry. */
  stories: { freshMs: DRIFT_TTL_MS, staleMs: 0 },
  /**
   * League avatars: every avatar change / ban / account deletion drops the key, so this only bounds drift (it was 1 min:
   * anyone on the league table kept Neon awake).
   */
  // (and 30 min after that: every league-table view after a quiet half hour woke Neon). The post-boot reconcile
  // re-reads it, so a deploy's old instance can't leave a stale copy for long.
  avatars: { freshMs: DRIFT_TTL_MS, staleMs: 30 * MINUTE, staleIfErrorMs: 24 * 60 * MINUTE },
  /**
   * Config built while the database is down (last-known / env settings): kept briefly, so the real one is back
   * within seconds of the database (and the CDN only caches it for its own 30 s).
   */
  configFallback: { freshMs: 30 * SECOND, staleMs: 0 },
} as const satisfies Record<string, HotPolicy>;

/** Freshness of the drift-bounded keys (news, stories) when stored right after boot: the TTLs they had before. */
export const BOOT_FRESH_MS = {
  config: 5 * MINUTE,
  news: 10 * MINUTE,
  stories: 2 * MINUTE,
} as const;

/** Hot key of GET /v1/league/avatars (routes/avatar.ts builds it). */
export const LEAGUE_AVATARS_HOT_KEY = 'avatars:league';

/** A league's entry → standings page/rank index is rebuilt after this (FplService's standings TTL). */
export const LEAGUE_POSITION_TTL_MS = FPL_CACHE_TTL.standings;

/** Where an entry sits in the league's standings (page = 50 per page, same paging as the live table). */
export interface EntryPosition {
  page: number;
  rank: number;
}

/**
 * Entry → position for one league, filled page by page as lookups need it: 150 users asking cost one scan of the
 * standings (shared, one page fetch at a time), not 150.
 */
interface PositionIndex {
  leagueId: FplLeagueId;
  builtAt: number;
  positions: Map<number, EntryPosition>;
  pagesScanned: number;
  done: boolean;
  next: Promise<void> | null;
}

/** Recompute now (deduped with any refresh in flight): the warmer and jobs that need current data. */
export const REFRESH_NOW: HotPolicy = { freshMs: 0, staleMs: 0 };

/**
 * The in-memory settings / latest-captain-battle copies are re-read at least this often (admin edits and the
 * community captain job invalidate them at once; the TTL only bounds drift from another process, and is short
 * right after boot — see DriftTtl).
 */
export const SETTINGS_TTL_MS = DRIFT_TTL_MS;
/** …while a copy read right after boot is re-read after this (the TTL it always had). */
export const SETTINGS_BOOT_TTL_MS = 10 * MINUTE;
/** How often the pre-warmer looks for a live fixture. */
export const PREWARM_INTERVAL_MS = 30 * SECOND;
/** Picks lookups in flight at once for one standings page (≤ 50 rows; FplService caches each). */
export const STANDINGS_PICKS_CONCURRENCY = 5;
/** Max concurrent picks fetches for the captain battle's team-linked rows. */
const BATTLE_PICKS_CONCURRENCY = 5;

export interface HotDataDeps {
  prisma: PrismaClient;
  fpl: FplService;
  clock: Clock;
  /** Last-known / env settings while the database is down. Default: memory only, no env fallback. */
  fallback?: SettingsFallback;
  /** Whether the DB outage circuit is open (db/outage.ts). */
  isDbDown?: () => boolean;
  /** Versioned ETags: bumped when news / config / community content changes. */
  versions?: FeedVersions;
}

/** Hot keys whose bodies come from the database (and only change through writes): kept in the boot snapshot. */
export const SNAPSHOT_HOT_PREFIXES = ['config', 'news:', LEAGUE_AVATARS_HOT_KEY] as const;

/** What the boot snapshot keeps of HotData (perf/snapshot.ts). */
export interface HotDataSnapshot {
  settings: AppSettings | null;
  /** null = never read by the process that wrote it. */
  battle: { value: BattleWithEntries | null } | null;
  hot: ExportedHotEntry[];
  community: CommunitySnapshot;
}

interface Captain {
  playerId: number;
  multiplier: number;
}

export function captainOf(picks: EntryPicks): Captain | null {
  const captain = picks.picks.find((p) => p.isCaptain);
  if (!captain) return null;
  return { playerId: captain.playerId, multiplier: captain.multiplier === 3 ? 3 : 2 };
}

/** Resolved rows by captain points (stable), unresolved rows last (stable). */
export function sortBattleRows<R extends Pick<CaptainBattleRow, 'captainPoints'> & { live: unknown }>(
  rows: readonly R[],
): R[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const ra = a.row.live === null ? 1 : 0;
      const rb = b.row.live === null ? 1 : 0;
      return ra - rb || b.row.captainPoints - a.row.captainPoints || a.index - b.index;
    })
    .map((r) => r.row);
}

export function emptyPlayerLive(playerId: number): PlayerLive {
  return {
    playerId: FplPlayerIdSchema.parse(playerId),
    basePoints: 0,
    minutes: 0,
    provisionalBonus: 0,
    bonus: 0,
    bonusConfirmed: false,
    fixtureStatus: 'no_fixture',
  };
}

/**
 * Shared, precomputed hot data: one computation per TTL for everybody, whatever the number of users polling.
 * Routes send `body` (serialized + compressed once); jobs read `value`. Only user-specific parts (the viewer's
 * captain-battle row, My Team live) are built per request, from this shared data plus FplService's cached picks.
 */
export class HotData {
  readonly cache: HotCache;
  /** TTLs of the in-memory copies of DB data that this process's writes keep current (see DriftTtl). */
  readonly drift: DriftTtl;
  /** The community feed head, viewers' likes/blocks and the captain vote tally (community/cache.ts). */
  readonly community: CommunityCache;
  private log: FastifyBaseLogger | null = null;
  private settingsMemo: { at: number; value: Promise<AppSettings> } | null = null;
  /** The last settings row read (boot snapshot). */
  private settingsMemoValue: AppSettings | null = null;
  private battleMemo: { at: number; value: ReturnType<typeof getLatestBattle> } | null = null;
  /** The last battle read successfully (undefined = never read): served while the database is down. */
  private lastBattle: BattleWithEntries | null | undefined = undefined;
  private timer: NodeJS.Timeout | null = null;
  private warming: Promise<string> | null = null;
  private positionIndex: PositionIndex | null = null;
  private newEntries: { leagueId: FplLeagueId; at: number; ids: Promise<ReadonlySet<number>> } | null = null;

  constructor(private readonly deps: HotDataDeps) {
    this.drift = new DriftTtl(deps.clock);
    this.community = new CommunityCache(deps.prisma, this.drift, deps.versions);
    this.cache = new HotCache({
      now: () => deps.clock.now().getTime(),
      onStored: (key, changed) => {
        if (!changed) return;
        const feed = key.startsWith('news:')
          ? 'news'
          : key === 'config' || key === 'config:fallback'
            ? 'config'
            : null;
        if (feed === null) return;
        // One change re-read as several bodies (a page and the filter chips): one bump.
        const batch = this.reloading.get(feed);
        if (batch !== undefined) {
          if (batch.bumped) return;
          batch.bumped = true;
        }
        deps.versions?.bump(feed);
      },
      onError: (key, err) => {
        // DB outage mode: the circuit logs the outage once; a refresh refused by it is not news.
        if (err instanceof DbUnavailableError) return;
        this.log?.warn({ err, key }, 'hot cache refresh failed (serving the last good copy)');
      },
    });
  }

  setLogger(log: FastifyBaseLogger): void {
    this.log = log;
  }

  // ---------- settings / config ----------

  /**
   * AppSettings, re-read at most every SETTINGS_TTL_MS (an upsert: a write per call). While the database is
   * unavailable: the last-known copy / SETTINGS_FALLBACK_JSON (never memoized, so the real row is read again as
   * soon as the database is back).
   */
  settings(): Promise<AppSettings> {
    const now = this.deps.clock.now().getTime();
    if (
      this.settingsMemo === null ||
      !this.drift.fresh(this.settingsMemo.at, SETTINGS_TTL_MS, SETTINGS_BOOT_TTL_MS)
    ) {
      const value = readSettings(this.deps.prisma).then((row) => {
        this.deps.fallback?.remember(row);
        this.settingsMemoValue = row;
        return row;
      });
      this.settingsMemo = { at: now, value };
      value.catch(() => {
        if (this.settingsMemo?.value === value) this.settingsMemo = null;
      });
    }
    const { fallback } = this.deps;
    return this.settingsMemo.value.catch((err: unknown) => {
      if (fallback !== undefined && isDbUnavailableError(err)) return fallback.settings().value;
      throw err;
    });
  }

  /**
   * The latest saved captain battle (memo like settings: the live recompute every 10 s never re-reads it). While
   * the database is unavailable: the last one read in this process; never read → `unknown` decides (null for the
   * config's `captainBattleEvent`, DbUnavailableError for the battle itself).
   */
  private latestBattle(unknown: 'null' | 'throw' = 'throw'): Promise<BattleWithEntries | null> {
    const now = this.deps.clock.now().getTime();
    if (
      this.battleMemo === null ||
      !this.drift.fresh(this.battleMemo.at, SETTINGS_TTL_MS, SETTINGS_BOOT_TTL_MS)
    ) {
      const value = getLatestBattle(this.deps.prisma).then((battle) => {
        this.lastBattle = battle;
        return battle;
      });
      this.battleMemo = { at: now, value };
      value.catch(() => {
        if (this.battleMemo?.value === value) this.battleMemo = null;
      });
    }
    return this.battleMemo.value.catch((err: unknown) => {
      if (!isDbUnavailableError(err)) throw err;
      if (this.lastBattle !== undefined) return this.lastBattle;
      if (unknown === 'null') return null;
      throw err;
    });
  }

  /** Socials derived from the integration rows; while the database is down the last-known ones (or defaults). */
  private async socials(): Promise<{ value: Socials; degraded: boolean }> {
    try {
      const value = await derivedSocials(this.deps.prisma);
      this.deps.fallback?.rememberSocials(value);
      return { value, degraded: false };
    } catch (err) {
      if (!isDbUnavailableError(err)) throw err;
      return { value: this.deps.fallback?.socials() ?? derivedSocialsFrom([]), degraded: true };
    }
  }

  /** The configured league, or null. */
  async leagueId(): Promise<FplLeagueId | null> {
    const settings = await this.settings();
    return settings.leagueId === null ? null : FplLeagueIdSchema.parse(settings.leagueId);
  }

  /** After an admin edit of settings / captain battle / integrations: drop everything derived from them. */
  invalidateConfig(): void {
    this.settingsMemo = null;
    this.battleMemo = null;
    this.positionIndex = null;
    this.newEntries = null;
    // Re-read at once: the config version moves only if the body really changed (onStored), never per write.
    this.reloadFeed('config', 'config');
    this.cache.invalidate('battle');
    this.cache.invalidate('league:');
  }

  /** After a profile photo change, a ban / unban or an account deletion (GET /v1/league/avatars). */
  invalidateAvatars(): void {
    this.cache.invalidate(LEAGUE_AVATARS_HOT_KEY);
  }

  /** After news was written: the loaded news bodies are re-read at once; the news version moves only if one changed. */
  invalidateNews(): void {
    this.reloadFeed('news', 'news:');
  }

  /** Feeds whose invalidated bodies are being re-read (at most one version bump per batch). */
  private readonly reloading = new Map<'news' | 'config', { bumped: boolean }>();

  private reloadFeed(feed: 'news' | 'config', prefix: string): void {
    const batch = { bumped: false };
    this.reloading.set(feed, batch);
    void this.cache.invalidate(prefix, { reload: true }).finally(() => {
      if (this.reloading.get(feed) === batch) this.reloading.delete(feed);
    });
  }

  /** After a write that can change the community feed or the captain vote (community/cache.ts). */
  invalidateCommunity(): void {
    this.community.invalidate();
  }

  /** The community vote's tally only (votes, results): the feed head is unaffected. */
  invalidateCommunityVotes(): void {
    this.community.invalidateVotes();
  }

  /**
   * `policy` for a hot key whose stored copy is kept current by this process's writes: a copy stored right after
   * boot (a deploy's old instance may still take a write) is fresh for `bootFreshMs` only (DriftTtl).
   */
  driftPolicy(key: string, policy: HotPolicy, bootFreshMs: number): HotPolicy {
    const age = this.cache.ageOf(key);
    const now = this.deps.clock.now().getTime();
    const ttl = this.drift.ttl(age === null ? now : now - age, policy.freshMs, bootFreshMs);
    return ttl >= policy.freshMs
      ? policy
      : { ...policy, freshMs: ttl, staleMs: Math.min(policy.staleMs, ttl) };
  }

  /**
   * GET /v1/config. While the database is unavailable it is built from the last-known / env settings and kept
   * only briefly (`config:fallback`), so the real config replaces it within seconds of the database coming back.
   */
  async config(): Promise<HotResult<PublicConfig>> {
    try {
      const policy = this.driftPolicy('config', HOT_POLICY.config, BOOT_FRESH_MS.config);
      return await this.cache.get('config', policy, async () => {
        const built = await this.buildConfig();
        // Not stored under the long-lived key: served from `config:fallback` below.
        if (built.degraded) throw new DbUnavailableError();
        return { build: () => built.value };
      });
    } catch (err) {
      if (!isDbUnavailableError(err)) throw err;
      return this.cache.get('config:fallback', HOT_POLICY.configFallback, async () => {
        const built = await this.buildConfig();
        return { build: () => built.value };
      });
    }
  }

  private async buildConfig(): Promise<{ value: PublicConfig; degraded: boolean }> {
    const [settings, battle, socials] = await Promise.all([
      this.settings(),
      this.latestBattle('null'),
      this.socials(),
    ]);
    // Any of the three answered from the fallback ⇔ the circuit is (still) down.
    const degraded = socials.degraded || this.dbDown();
    const value = serialize(PublicConfigSchema, toPublicConfig(settings, battle, socials.value));
    return { value, degraded };
  }

  private dbDown(): boolean {
    return this.deps.isDbDown?.() ?? false;
  }

  // ---------- boot snapshot / reconcile ----------

  exportState(): HotDataSnapshot {
    return {
      settings: this.settingsMemoValue,
      battle: this.lastBattle === undefined ? null : { value: this.lastBattle },
      hot: this.cache.exportEntries(SNAPSHOT_HOT_PREFIXES),
      community: this.community.exportState(),
    };
  }

  /**
   * Restores a snapshot. Every copy counts as stored right after the boot overlap (DriftTtl's long TTL); the
   * post-boot reconcile (`revalidate`) re-reads them while the database is awake anyway.
   */
  importState(state: HotDataSnapshot): void {
    const at = this.drift.startedAt + BOOT_OVERLAP_MS;
    if (state.settings !== null && this.settingsMemo === null) {
      this.settingsMemo = { at, value: Promise.resolve(state.settings) };
      this.settingsMemoValue = state.settings;
      this.deps.fallback?.remember(state.settings);
    }
    if (state.battle !== null && this.battleMemo === null) {
      this.battleMemo = { at, value: Promise.resolve(state.battle.value) };
      this.lastBattle = state.battle.value;
    }
    this.cache.importEntries(state.hot, () => at);
    this.community.importState(state.community);
  }

  /** Post-boot reconcile while the database is awake: settings, battle, DB-derived hot bodies, community copies. */
  async revalidate(): Promise<void> {
    this.settingsMemo = null;
    this.battleMemo = null;
    await this.settings();
    await this.latestBattle('null');
    this.cache.invalidate('battle');
    await this.cache.revalidate(SNAPSHOT_HOT_PREFIXES);
    await this.community.revalidate();
  }

  // ---------- FPL ----------

  bootstrap(policy: HotPolicy = HOT_POLICY.bootstrap): Promise<HotResult<Bootstrap>> {
    return this.cache.get('fpl:bootstrap', policy, async () => {
      const source = await this.deps.fpl.getBootstrap();
      return { source, build: () => serialize(BootstrapSchema, source, 'Bootstrap') };
    });
  }

  fixtures(
    event: Gameweek | undefined,
    policy: HotPolicy = HOT_POLICY.fixtures,
  ): Promise<HotResult<Fixture[]>> {
    return this.cache.get(`fpl:fixtures:${event ?? 'all'}`, policy, async () => {
      const source = await this.deps.fpl.getFixtures(event);
      return { source, build: () => serialize(z.array(FixtureSchema), source, 'Fixture[]') };
    });
  }

  fixtureDetail(fixtureId: FplFixtureId): Promise<HotResult<FixtureDetail>> {
    return this.cache.get(`fpl:fixture:${fixtureId}`, HOT_POLICY.fixtures, async () => {
      const source = await this.deps.fpl.getFixtureDetail(fixtureId);
      return { source, build: () => serialize(FixtureDetailSchema, source, 'FixtureDetail') };
    });
  }

  // ---------- league ----------

  liveLeague(
    leagueId: FplLeagueId,
    event: Gameweek,
    page: number,
    policy: HotPolicy = HOT_POLICY.live,
  ): Promise<HotResult<LiveLeague>> {
    return this.cache.get(`league:live:${leagueId}:${event}:${page}`, policy, async () => {
      const source = await this.deps.fpl.getLiveLeague(leagueId, event, page);
      return { source, build: () => serialize(LiveLeagueSchema, source, 'LiveLeague') };
    });
  }

  standings(leagueId: FplLeagueId, page: number): Promise<HotResult<LeagueStandings>> {
    return this.cache.get(`league:standings:${leagueId}:${page}`, HOT_POLICY.standings, async () => {
      const standings = await this.deps.fpl.getLeagueStandings(leagueId, page);
      const chips = await this.chipsFor(standings.rows.map((r) => r.entryId));
      return {
        build: () =>
          serialize(
            LeagueStandingsSchema,
            { ...standings, rows: standings.rows.map((r, i) => ({ ...r, activeChip: chips[i] ?? null })) },
            'LeagueStandings',
          ),
      };
    });
  }

  /**
   * The chip each entry played in the current (= last started) GW, from FplService's cached picks — only for
   * the rows on this page, a few at a time. Best-effort: a failed lookup is `null` for that row, never a failed
   * page; before the season's first deadline every row is `null`.
   */
  private async chipsFor(entryIds: readonly FplEntryId[]): Promise<(Chip | null)[]> {
    let event: Gameweek | null;
    try {
      event = (await this.deps.fpl.getBootstrap()).currentEvent;
    } catch {
      return entryIds.map(() => null);
    }
    if (event === null) return entryIds.map(() => null);
    const gw = event;
    return mapWithConcurrency(entryIds, STANDINGS_PICKS_CONCURRENCY, async (entryId) => {
      try {
        return (await this.deps.fpl.getEntryPicks(entryId, gw)).activeChip;
      } catch {
        return null;
      }
    });
  }

  /**
   * The standings page + official rank of `entryId` in `leagueId`, or null when it isn't in the league (or past
   * LEAGUE_MAX_PAGES). Pages are read in order through FplService's standings cache, stopping at the first page
   * that has the entry; every row seen is remembered, so later lookups (any user) are answered from memory until
   * the index is LEAGUE_POSITION_TTL_MS old. The live table uses the same pages (FplService builds live page N
   * from standings page N and only re-ranks within it), so `page` is valid for /v1/league/live too.
   */
  async leaguePosition(leagueId: FplLeagueId, entryId: FplEntryId): Promise<EntryPosition | null> {
    const now = this.deps.clock.now().getTime();
    let index = this.positionIndex;
    if (index === null || index.leagueId !== leagueId || now - index.builtAt >= LEAGUE_POSITION_TTL_MS) {
      index = { leagueId, builtAt: now, positions: new Map(), pagesScanned: 0, done: false, next: null };
      this.positionIndex = index;
    }
    for (;;) {
      const hit = index.positions.get(entryId);
      if (hit !== undefined) return hit;
      if (index.done) return null;
      index.next ??= this.scanNextPage(index);
      await index.next;
    }
  }

  /**
   * Whether `entryId` is one of the league's new entries (joined, not ranked yet). One read per league per
   * LEAGUE_POSITION_TTL_MS, shared by every caller (in flight included). FPL failing → false, not cached: the
   * worst case is a new joiner seeing the "Join our league" bar until the next read.
   */
  async isNewLeagueEntry(leagueId: FplLeagueId, entryId: FplEntryId): Promise<boolean> {
    const now = this.deps.clock.now().getTime();
    let memo = this.newEntries;
    if (memo === null || memo.leagueId !== leagueId || now - memo.at >= LEAGUE_POSITION_TTL_MS) {
      const ids = leagueNewEntryIds(this.deps.fpl, leagueId);
      memo = { leagueId, at: now, ids };
      this.newEntries = memo;
      const mine = memo;
      ids.catch((err: unknown) => {
        if (this.newEntries === mine) this.newEntries = null;
        this.log?.info({ err, leagueId }, 'league new entries unavailable');
      });
    }
    try {
      return (await memo.ids).has(entryId);
    } catch {
      return false;
    }
  }

  /** Reads the index's next standings page (one fetch shared by every waiting lookup). */
  private async scanNextPage(index: PositionIndex): Promise<void> {
    const page = index.pagesScanned + 1;
    try {
      const standings = await this.deps.fpl.getLeagueStandings(index.leagueId, page);
      for (const row of standings.rows) {
        // Standings can shift between page reads: the first sighting wins (as in fetchAllPages users).
        if (!index.positions.has(row.entryId)) {
          index.positions.set(row.entryId, { page: standings.page, rank: row.rank });
        }
      }
      index.pagesScanned = page;
      index.done = !standings.hasNext || page >= LEAGUE_MAX_PAGES;
    } finally {
      index.next = null;
    }
  }

  // ---------- captain battle ----------

  /**
   * The battle without any viewer row: the GW it is shown for, the team-linked rows' captains and every row's
   * live points. Computed once per TTL; a signed-in viewer's own row is added per request (see the route).
   */
  captainBattle(policy: HotPolicy = HOT_POLICY.live): Promise<HotResult<CaptainBattle>> {
    return this.cache.get('battle', policy, async () => {
      const value = await this.computeBattle();
      return { build: () => value };
    });
  }

  private async computeBattle(): Promise<CaptainBattle> {
    const now = this.deps.clock.now().toISOString();
    const battle = await this.latestBattle();
    if (!battle) return serialize(CaptainBattleSchema, { event: null, rows: [], updatedAt: now });
    const savedEvent: Gameweek = GameweekSchema.parse(battle.event);
    const event = await this.battleEvent(savedEvent);

    const linked = [
      ...new Set(
        battle.entries.flatMap((e) =>
          e.source === 'ENTRY' && e.entryId !== null ? [FplEntryIdSchema.parse(e.entryId)] : [],
        ),
      ),
    ];
    const captains = new Map<number, Captain | null>();
    await mapWithConcurrency(linked, BATTLE_PICKS_CONCURRENCY, async (entryId) => {
      try {
        captains.set(entryId, captainOf(await this.deps.fpl.getEntryPicks(entryId, event)));
      } catch (err) {
        // 404 before the deadline (FPL hides picks) or any upstream error: captain unknown, row stays.
        this.log?.info({ err, entryId }, 'captain battle: picks unavailable');
        captains.set(entryId, null);
      }
    });

    const saved = battle.entries.map((e) => {
      const base = {
        key: e.id,
        label: e.label,
        kind: kindFromDb(e.kind),
        tag: e.tag,
      } as const;
      if (e.source === 'ENTRY' && e.entryId !== null) {
        const captain = captains.get(e.entryId) ?? null;
        return {
          ...base,
          source: 'entry' as const,
          entryId: e.entryId,
          playerId: captain?.playerId ?? null,
          multiplier: captain?.multiplier ?? 2,
        };
      }
      return {
        ...base,
        source: 'player' as const,
        entryId: null,
        // A hand-picked captain belongs to the GW it was saved for: after a rollover the row stays, empty
        // ("not picked yet for this GW"), until the admin picks again — never last week's player.
        playerId: savedEvent === event ? e.playerId : null,
        multiplier: 2,
      };
    });

    // The two permanent captains are always on the board: one the saved battle predates shows as "not picked yet".
    const present = new Set<string>(saved.map((r) => r.kind));
    const virtual = PERMANENT_KINDS.filter((k) => !present.has(k)).map((kind) => ({
      key: kind,
      label: DEFAULT_CAPTAIN_LABELS[kind],
      kind,
      tag: null,
      source: 'player' as const,
      entryId: null,
      playerId: null,
      multiplier: 2,
    }));
    const pending = [...virtual, ...saved];

    const ids = [
      ...new Set(pending.flatMap((r) => (r.playerId === null ? [] : [FplPlayerIdSchema.parse(r.playerId)]))),
    ];
    const live = ids.length > 0 ? await this.deps.fpl.getPlayersLive(ids, event) : [];
    const byId = new Map<number, PlayerLive>(live.map((p) => [p.playerId, p]));
    const rows = pending.map((row) => {
      const playerLive =
        row.playerId === null ? null : (byId.get(row.playerId) ?? emptyPlayerLive(row.playerId));
      return {
        ...row,
        captainPoints: playerLive ? playerLive.basePoints * row.multiplier : 0,
        live: playerLive,
      };
    });
    return serialize(
      CaptainBattleSchema,
      { event, rows: sortBattleRows(rows), updatedAt: now },
      'CaptainBattle',
    );
  }

  /**
   * The GW the battle is shown for: FPL's current GW — the next one as soon as the current GW is over (gwOver.ts),
   * or before the season's first deadline — unless the admin saved the battle for a later GW. FPL unavailable →
   * the saved GW.
   */
  async battleEvent(saved: Gameweek): Promise<Gameweek> {
    try {
      const bootstrap = await this.deps.fpl.getBootstrap();
      const current = await battleGameweek(this.deps.fpl, bootstrap, (err, event) =>
        this.log?.info({ err, event }, 'captain battle: fixtures unavailable, using FPL current gameweek'),
      );
      return current === null || current < saved ? saved : current;
    } catch (err) {
      this.log?.info({ err }, 'captain battle: bootstrap unavailable, using the saved gameweek');
      return saved;
    }
  }

  // ---------- pre-warming ----------

  /** Every PREWARM_INTERVAL_MS while a fixture of the current GW is live: recompute the live hot keys. */
  start(intervalMs = PREWARM_INTERVAL_MS): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.warm().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One pre-warm pass (never overlapping itself). Outside live matches it costs two cached FPL reads; during
   * them it recomputes every live league page, the captain battle and the fixtures, so user requests always
   * find warm data. Returns what it did (for logs and tests).
   */
  warm(): Promise<string> {
    if (this.warming !== null) return this.warming;
    this.warming = (async () => {
      try {
        const bootstrap = (await this.bootstrap()).value;
        const event = bootstrap.currentEvent;
        if (event === null) return 'idle: no current gameweek';
        const fixtures = (await this.fixtures(event, REFRESH_NOW)).value;
        if (!fixtures.some((f) => f.status === 'live')) return `idle: GW${event} has no live fixture`;
        const leagueId = await this.leagueId();
        let pages = 0;
        if (leagueId !== null) {
          pages = (
            await fetchAllPages(
              async (page) => (await this.liveLeague(leagueId, event, page, REFRESH_NOW)).value,
            )
          ).length;
        }
        await this.captainBattle(REFRESH_NOW);
        return `warmed GW${event}: ${pages} live league page(s), captain battle, fixtures`;
      } catch (err) {
        this.log?.warn({ err }, 'pre-warm failed');
        return 'failed';
      } finally {
        this.warming = null;
      }
    })();
    return this.warming;
  }
}
