import { createHash } from 'node:crypto';
import type { ContentSource, NewsItemDraft, SourceResult } from '@fant/integrations';
import type { IntegrationId } from '@fant/shared';
import {
  describeIntegrationError,
  recordIntegrationRun,
  type LoadedIntegration,
} from '../integrations/store.js';
import { ingestDrafts, type IngestResult } from '../news/ingest.js';
import { pushNewNewsItems } from '../news/pushNews.js';
import type { NotifyResult } from '../push/notify.js';
import type { JobPlanContext, JobRunContext } from './types.js';

/** Job-state key: fingerprint of the last upstream result that was fully saved (see `planContentPoll`). */
export const FINGERPRINT_STATE_KEY = 'fingerprint';
const MEMO_CURSOR = 'cursor';

/**
 * A stable fingerprint of what ingest would write for a poll result: unchanged fingerprint = an upsert of the same
 * drafts would be a no-op. Re-hosted media count only as "has media" (ingest re-hosts only an item stored without
 * media; their CDN URLs rotate on every poll and a carousel child can come and go), direct media by URL (ingest
 * compares those). Order-insensitive (ingest upserts by dedupeKey), so a reordered page is not "new content".
 */
export function fingerprintResult(result: SourceResult, rehost: boolean): string {
  const media = (d: NewsItemDraft) =>
    rehost
      ? d.media.length > 0
      : d.media.map((m) => [m.kind, m.sourceUrl, m.posterSourceUrl, m.width, m.height]);
  const items = result.items
    .map((d) => [
      d.dedupeKey,
      d.source,
      d.title,
      d.text,
      d.links,
      d.podcast,
      d.publishedAt.getTime(),
      d.expiresAt?.getTime() ?? null,
      media(d),
    ])
    .sort(byJson);
  const skipped = result.skipped.map((s) => [s.externalId, s.reason]).sort(byJson);
  return createHash('sha256')
    .update(JSON.stringify([items, skipped, result.accountLabel]))
    .digest('base64url');
}

function byJson(a: unknown, b: unknown): number {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** recordIntegrationRun keeps 1,000 characters of lastError; a scoped line gets a share of that. */
const NOTE_MAX = 1000;
const SCOPED_NOTE_MAX = 480;

/** The note as it would be stored for `scope` (one line, clamped like the column). */
function clampNote(note: string | null, scope: string | undefined): string | null {
  if (note === null) return null;
  return scope === undefined
    ? note.slice(0, NOTE_MAX)
    : note.replace(/\s*\n\s*/g, ' ').slice(0, SCOPED_NOTE_MAX);
}

/**
 * The `youtube` row is shared too: the youtube job's own status ("videos") and the podcast job's YouTube
 * episode-link lookups ("episode_links").
 */
export const YOUTUBE_VIDEOS_NOTE = 'videos';
export const YOUTUBE_LINKS_NOTE = 'episode_links';

const scopePrefix = (scope: string) => `[${scope}] `;

/**
 * The part of an integration row's lastError that belongs to one job. Instagram posts and stories share the
 * `instagram` row: each owns one "[scope] …" line, so one job's note never looks "changed" to the other (which
 * made them overwrite each other's note on every poll and wake the database every time).
 */
export function ownNote(stored: string | null, scope: string | undefined): string | null {
  if (scope === undefined || stored === null) return stored;
  const prefix = scopePrefix(scope);
  const line = stored.split('\n').find((l) => l.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length);
}

/** Whether `note` is what is stored for this job (scoped line, or the whole lastError when unscoped). */
export function sameNote(stored: string | null, scope: string | undefined, note: string | null): boolean {
  return ownNote(stored, scope) === clampNote(note, scope);
}

/** The full lastError to store: this job's line replaced (first when it failed, last otherwise), the other scopes' lines kept, anything else dropped. */
export function mergeNote(
  stored: string | null,
  scope: string | undefined,
  note: string | null,
  failed = false,
): string | null {
  if (scope === undefined) return clampNote(note, undefined);
  const own = scopePrefix(scope);
  const others = (stored ?? '').split('\n').filter((l) => /^\[[a-z_]+\] /.test(l) && !l.startsWith(own));
  const mine = clampNote(note, scope);
  // A failing job's line goes first and an informational note (a successful run's skip list) last, so the
  // dashboard always shows a failure before notes — also when the other job keeps rewriting its own note.
  const line = mine === null ? [] : [own + mine];
  const lines = failed ? [...line, ...others] : [...others, ...line];
  return lines.length === 0 ? null : lines.join('\n');
}

/** What a content job's plan hands to its run: the upstream result it already fetched (never fetched twice). */
export interface ContentCarry {
  /** The cursor the plan fetched with (the run only reuses the result when the stored cursor still matches). */
  cursor: string | null;
  fetched: SourceResult | null;
  error: unknown;
  fingerprint: string | null;
}

export interface ContentPoll {
  changed: boolean;
  reason: string;
  carry: ContentCarry;
}

const EMPTY_INGEST: IngestResult = { created: [], updated: 0, unchanged: 0, failed: [] };

/**
 * The DB-free half of a content poll: fetch upstream with the cached cursor and compare with what was saved last
 * time (304 / same fingerprint / same admin note). `changed: false` = the run would write nothing new, so the job
 * skips the database. A cursor that changed without new content (rotating ETag) is kept in memory only.
 */
export async function planContentPoll(
  ctx: JobPlanContext,
  integration: LoadedIntegration,
  source: ContentSource,
  options: {
    rehost: boolean;
    stateKey: string;
    extraNotes?: readonly string[];
    /** Set when several jobs share the integration row (see `ownNote`). */
    noteScope?: string;
  },
): Promise<ContentPoll> {
  const scope = options.noteScope;
  const storedNote = integration.row.lastError;
  const id: IntegrationId = integration.row.id;
  const stored = integration.row.cursor;
  const memoCursor = ctx.memo[MEMO_CURSOR] as { base: string | null; value: string | null } | undefined;
  const cursor = memoCursor !== undefined && memoCursor.base === stored ? memoCursor.value : stored;
  const firstSync = !integration.row.initialSyncDone || ctx.state[options.stateKey] !== true;

  let fetched: SourceResult;
  try {
    fetched = await source.fetchLatest(cursor);
  } catch (err) {
    const note = describeIntegrationError(id, err);
    ctx.checked(id, { ok: false, error: note });
    const carry: ContentCarry = { cursor: stored, fetched: null, error: err, fingerprint: null };
    if (sameNote(storedNote, scope, note)) {
      ctx.log.warn({ integration: id, error: note }, 'integration poll failed (unchanged)');
      return { changed: false, reason: 'same failure as last time', carry };
    }
    return { changed: true, reason: 'poll failed', carry };
  }
  const fingerprint = fetched.notModified ? null : fingerprintResult(fetched, options.rehost);
  const carry: ContentCarry = { cursor: stored, fetched, error: null, fingerprint };
  if (firstSync) return { changed: true, reason: 'first sync', carry };
  const note = summarizeProblems(fetched, EMPTY_INGEST, options.extraNotes);
  if (!sameNote(storedNote, scope, note)) return { changed: true, reason: 'admin note changed', carry };
  if (fetched.accountLabel !== null && fetched.accountLabel !== integration.row.accountLabel) {
    return { changed: true, reason: 'account label changed', carry };
  }
  if (!fetched.notModified && fingerprint !== ctx.state[FINGERPRINT_STATE_KEY]) {
    return { changed: true, reason: 'new content', carry };
  }
  if (!fetched.notModified && fetched.cursor !== cursor) {
    ctx.memo[MEMO_CURSOR] = { base: stored, value: fetched.cursor };
  }
  ctx.checked(id, { ok: true, error: note });
  return { changed: false, reason: fetched.notModified ? 'not modified' : 'unchanged', carry };
}

/**
 * The source a run polls: the plan's carried result when it was fetched with the cursor still stored (no second
 * upstream call), else the real source. Records the raw result's fingerprint either way.
 */
export function carriedSource(
  source: ContentSource,
  carry: unknown,
  storedCursor: string | null,
  rehost: boolean,
): { source: ContentSource; fingerprint: () => string | null } {
  let fingerprint: string | null = null;
  const usable = isContentCarry(carry) && carry.cursor === storedCursor ? carry : null;
  return {
    fingerprint: () => fingerprint,
    source: {
      source: source.source,
      async fetchLatest(cursor) {
        if (usable !== null) {
          if (usable.error !== null) throw usable.error;
          if (usable.fetched !== null) {
            fingerprint = usable.fingerprint;
            return usable.fetched;
          }
        }
        const result = await source.fetchLatest(cursor);
        fingerprint = result.notModified ? null : fingerprintResult(result, rehost);
        return result;
      },
    },
  };
}

function isContentCarry(value: unknown): value is ContentCarry {
  return typeof value === 'object' && value !== null && 'fetched' in value && 'cursor' in value;
}

export interface ContentRunResult {
  ok: boolean;
  fetched: SourceResult | null;
  ingest: IngestResult | null;
  /** Users notified (recipients). */
  pushed: number;
  /** The push's device accounting (null when nothing was pushed). */
  push: NotifyResult | null;
  /** The admin-facing note stored as lastError (null = all good). */
  note: string | null;
}

/** Warnings, skipped items and failed saves condensed into one admin-readable line. */
export function summarizeProblems(
  fetched: SourceResult,
  ingest: IngestResult,
  extra: readonly string[] = [],
) {
  const parts: string[] = [...extra];
  if (ingest.failed.length > 0) {
    const first = ingest.failed[0];
    parts.push(
      `${ingest.failed.length} item(s) not imported yet, will retry` +
        (first === undefined ? '' : ` (${first.dedupeKey}: ${first.reason})`),
    );
  }
  if (fetched.skipped.length > 0) {
    const first = fetched.skipped[0];
    parts.push(
      `${fetched.skipped.length} item(s) skipped` +
        (first === undefined ? '' : ` (${first.externalId ?? 'unknown'}: ${first.reason})`),
    );
  }
  parts.push(...fetched.warnings);
  return parts.length === 0 ? null : parts.join(' · ');
}

/**
 * One poll of one source: fetch → upsert → push the NEW items (except during the integration's first
 * sync, which backfills silently) → record status. Platform errors are recorded on the integration row
 * and never thrown, so one source failing never blocks the others.
 */
export async function runContentSource(
  ctx: JobRunContext,
  integration: LoadedIntegration,
  source: ContentSource,
  options: {
    rehost: boolean;
    stateKey: string;
    extraNotes?: readonly string[];
    /** Set when several jobs share the integration row (see `ownNote`). */
    noteScope?: string;
    /** The job wrapped the raw source in `carriedSource` itself (e.g. to filter its items): its fingerprint. */
    fingerprint?: () => string | null;
  },
): Promise<ContentRunResult & { state: Record<string, unknown> }> {
  const { app } = ctx;
  // The plan's upstream result (when still valid) instead of a second fetch; fingerprint recorded either way.
  let fingerprintOf = options.fingerprint;
  if (fingerprintOf === undefined) {
    const tapped = carriedSource(source, ctx.carry, integration.row.cursor, options.rehost);
    source = tapped.source;
    fingerprintOf = tapped.fingerprint;
  }
  const id: IntegrationId = integration.row.id;
  const firstSync = !integration.row.initialSyncDone || ctx.state[options.stateKey] !== true;
  const state = { ...ctx.state };

  let fetched: SourceResult;
  try {
    fetched = await source.fetchLatest(integration.row.cursor);
  } catch (err) {
    const note = describeIntegrationError(id, err);
    ctx.log.warn({ integration: id, error: note }, 'integration poll failed');
    await recordIntegrationRun(app.prisma, id, app.clock.now(), {
      ok: false,
      error: mergeNote(integration.row.lastError, options.noteScope, note, true),
    });
    return { ok: false, fetched: null, ingest: null, pushed: 0, push: null, note, state };
  }

  const ingest = await ingestDrafts(app, fetched.items, { rehost: options.rehost });
  let pushed = 0;
  let push: NotifyResult | null = null;
  if (!firstSync && ingest.created.length > 0) {
    try {
      push = await pushNewNewsItems(app, ingest.created);
      pushed = push.recipients;
    } catch (err) {
      ctx.log.error({ integration: id, err }, 'news push failed');
    }
  }
  const note = summarizeProblems(fetched, ingest, options.extraNotes);
  // Keep the old cursor when something failed to save, so a 304 / since_id can't hide it forever.
  const cursor = ingest.failed.length > 0 ? integration.row.cursor : fetched.cursor;
  await recordIntegrationRun(app.prisma, id, app.clock.now(), {
    ok: true,
    error: mergeNote(integration.row.lastError, options.noteScope, note),
    imported: ingest.created.length,
    cursor,
    accountLabel: fetched.accountLabel,
    initialSyncDone: true,
  });
  state[options.stateKey] = true;
  // Only a fully saved result counts as "seen": a failed item makes the next poll try again.
  const fingerprint = fingerprintOf();
  if (ingest.failed.length === 0 && fingerprint !== null) state[FINGERPRINT_STATE_KEY] = fingerprint;
  delete ctx.memo[MEMO_CURSOR];
  return { ok: true, fetched, ingest, pushed, push, note, state };
}

export function runSummary(result: ContentRunResult): string {
  if (!result.ok) return `failed: ${result.note ?? ''}`;
  if (result.fetched?.notModified === true) return 'not modified';
  const i = result.ingest;
  return i === null
    ? 'ok'
    : `${i.created.length} new, ${i.updated} updated, ${i.failed.length} failed, ${pushSummary(result.push)}`;
}

/** "pushed to N users (D/T devices delivered, G gone, F failed)". */
export function pushSummary(push: NotifyResult | null): string {
  if (push === null) return 'pushed to 0 users';
  return (
    `pushed to ${push.recipients} users (${push.devicesDelivered}/${push.devices} devices delivered, ` +
    `${push.gone} gone, ${push.failed} failed)`
  );
}
