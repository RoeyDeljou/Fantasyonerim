import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

/** Bodies smaller than this are sent uncompressed (headers would eat the saving). */
export const COMPRESS_THRESHOLD_BYTES = 1024;
/**
 * Brotli quality for cached bodies. Each body is compressed once per change (not per request), off the event loop
 * (libuv threadpool), so a mid quality is affordable; 5 is ~gzip-6 CPU with a smaller result.
 */
export const BROTLI_QUALITY = 5;
export const GZIP_LEVEL = 6;

export type Encoding = 'br' | 'gzip' | 'identity';

/** Keys remembered as "had a body"; past it the set starts over (then a key's next body may not bump: rare). */
const SEEN_KEYS_MAX = 20_000;

/** `prefixes`: "news:" matches every key under it; a pattern without a trailing ":" matches that key only. */
function matchesAny(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => (p.endsWith(':') ? key.startsWith(p) : key === p));
}

/** A serialized, validated response: one JSON body + its ETag, compressed lazily once per encoding. */
export class HotBody {
  readonly etag: string;
  private readonly variants = new Map<Exclude<Encoding, 'identity'>, Promise<Buffer>>();

  constructor(readonly json: Buffer) {
    // Weak: the same JSON is sent with different Content-Encodings.
    this.etag = `W/"${createHash('sha1').update(json).digest('base64url')}"`;
  }

  static of(value: unknown): HotBody {
    return new HotBody(Buffer.from(JSON.stringify(value), 'utf8'));
  }

  get compressible(): boolean {
    return this.json.length >= COMPRESS_THRESHOLD_BYTES;
  }

  /** The body for `encoding` (identity = the JSON itself). Compression runs in the threadpool, once. */
  encoded(encoding: Encoding): Promise<Buffer> {
    if (encoding === 'identity' || !this.compressible) return Promise.resolve(this.json);
    let pending = this.variants.get(encoding);
    if (pending === undefined) {
      pending =
        encoding === 'br'
          ? brotliAsync(this.json, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
                [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: this.json.length,
              },
            })
          : gzipAsync(this.json, { level: GZIP_LEVEL });
      this.variants.set(encoding, pending);
    }
    return pending;
  }

  /** Bytes held (JSON + finished compressed variants are roughly bounded by 2× the JSON). */
  get weight(): number {
    return this.json.length * 2;
  }
}

export interface HotPolicy {
  /** Served as-is while younger than this. */
  freshMs: number;
  /**
   * After `freshMs`, the stored body is still served (instantly) for this long while ONE background refresh runs —
   * no user request ever waits for a recomputation once a key is warm. Older than fresh + stale → the request waits.
   */
  staleMs: number;
  /** A failed refresh keeps serving the last good body for this long (FPL "game is being updated"). */
  staleIfErrorMs?: number;
}

interface Entry<T> {
  source: unknown;
  value: T;
  body: HotBody;
  storedAt: number;
  /** The last loader used for this key (in memory only): `revalidate` reloads with it. */
  loader?: () => Promise<HotLoad<unknown>>;
}

/** A stored body as kept in the boot snapshot (perf/snapshot.ts): JSON only, no source / loader. */
export interface ExportedHotEntry {
  key: string;
  json: string;
  storedAt: number;
}

export interface HotLoad<T> {
  /**
   * The upstream object the value is built from (e.g. FplService's cached Bootstrap). When a refresh returns the
   * identical object (===), the stored body is kept as is: no re-validation, re-serialization or re-compression.
   */
  source?: unknown;
  /** Builds the validated response value from the source (serialize(Schema, …)). Called only when it changed. */
  build: () => T | Promise<T>;
}

export interface HotCacheOptions {
  now: () => number;
  /** LRU bound on keys. */
  maxEntries?: number;
  /** LRU bound on bytes held (JSON + compressed copies). */
  maxBytes?: number;
  onError?: (key: string, err: unknown) => void;
  /** After a key got a body: `changed` = no previous body, or different bytes (versioned ETags bump on it). */
  onStored?: (key: string, changed: boolean) => void;
}

/** The value + serialized body for a key, and whether this read was answered from a stored body. */
export interface HotResult<T> {
  value: T;
  body: HotBody;
  hit: boolean;
}

/**
 * Shared, precomputed hot responses. Everybody polling the same data (live league pages, fixtures, captain
 * battle, config, news page 1) shares one computation per TTL: concurrent misses wait on a single in-flight
 * load, a stale key is served immediately while one background refresh runs, and the JSON is serialized,
 * hashed (ETag) and compressed once per change instead of once per request.
 */
export class HotCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  /**
   * In-flight loads with their generation flag: `invalidate` marks a load under its prefix as superseded, and a
   * superseded load doesn't store its result (it read pre-invalidation data, which could otherwise stick for a
   * whole TTL — hours for the 6 h keys).
   */
  private readonly inflight = new Map<string, { promise: Promise<Entry<unknown>>; superseded: boolean }>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly onError: (key: string, err: unknown) => void;
  private readonly onStored: (key: string, changed: boolean) => void;
  /**
   * The last body hash of every key that had a body (kept after the entry is dropped or evicted), so a reloaded
   * body counts as a change only when its content differs. `forgotten`: the map overflowed once, so a key missing
   * from it may have been seen (counts as changed).
   */
  private readonly seen = new Map<string, string>();
  private forgotten = false;
  private bytes = 0;

  constructor(options: HotCacheOptions) {
    this.now = options.now;
    this.maxEntries = options.maxEntries ?? 1000;
    this.maxBytes = options.maxBytes ?? 48 * 1024 * 1024;
    this.onError = options.onError ?? (() => undefined);
    this.onStored = options.onStored ?? (() => undefined);
  }

  async get<T>(key: string, policy: HotPolicy, load: () => Promise<HotLoad<T>>): Promise<HotResult<T>> {
    const stored = this.entries.get(key) as Entry<T> | undefined;
    const age = stored === undefined ? Infinity : this.now() - stored.storedAt;
    if (stored !== undefined) stored.loader ??= load as () => Promise<HotLoad<unknown>>;
    if (stored !== undefined && age < policy.freshMs) {
      this.touch(key, stored);
      return { value: stored.value, body: stored.body, hit: true };
    }
    if (stored !== undefined && age < policy.freshMs + policy.staleMs) {
      this.touch(key, stored);
      this.refresh(key, load, stored).catch((err: unknown) => this.onError(key, err));
      return { value: stored.value, body: stored.body, hit: true };
    }
    try {
      const entry = (await this.refresh(key, load, stored)) as Entry<T>;
      return { value: entry.value, body: entry.body, hit: false };
    } catch (err) {
      const fallback = this.entries.get(key) as Entry<T> | undefined;
      if (fallback !== undefined && this.now() - fallback.storedAt < (policy.staleIfErrorMs ?? 0)) {
        this.onError(key, err);
        return { value: fallback.value, body: fallback.body, hit: true };
      }
      throw err;
    }
  }

  /** The stored value of a key (any age), without refreshing it; e.g. to pick a policy for a final value. */
  peek<T>(key: string): T | undefined {
    return (this.entries.get(key) as Entry<T> | undefined)?.value;
  }

  /** Age of a key in ms, or null. */
  ageOf(key: string): number | null {
    const e = this.entries.get(key);
    return e === undefined ? null : this.now() - e.storedAt;
  }

  /**
   * Drops every key starting with `prefix` (admin edits, ingested news). With `reload`, each dropped key that has a
   * loader is re-read at once in the background (the database is awake: something was just written): readers join
   * that load, and `onStored` reports a change only if the new body differs — so a feed version moves once per
   * real change, before anyone fetches it.
   */
  invalidate(prefix: string, options: { reload?: boolean } = {}): Promise<void> {
    const reload: [string, () => Promise<HotLoad<unknown>>][] = [];
    for (const [key, e] of [...this.entries]) {
      if (!key.startsWith(prefix)) continue;
      if (options.reload === true && e.loader !== undefined) reload.push([key, e.loader]);
      this.drop(key);
    }
    // In-flight loads under the prefix are now stale: they must not store, and the next read must not join them.
    for (const [key, load] of [...this.inflight]) {
      if (!key.startsWith(prefix)) continue;
      load.superseded = true;
      this.inflight.delete(key);
    }
    // Resolves once every re-read has settled (never rejects): one change, one batch of reloads.
    return Promise.all(
      reload.map(([key, loader]) =>
        this.refresh(key, loader, undefined).then(
          () => undefined,
          (err: unknown) => this.onError(key, err),
        ),
      ),
    ).then(() => undefined);
  }

  get size(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes };
  }

  private refresh<T>(key: string, load: () => Promise<HotLoad<T>>, previous: Entry<T> | undefined) {
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending.promise as Promise<Entry<T>>;
    const flight: { promise: Promise<Entry<unknown>>; superseded: boolean } = {
      promise: Promise.resolve(undefined as never),
      superseded: false,
    };
    const promise = (async (): Promise<Entry<T>> => {
      try {
        const loaded = await load();
        if (flight.superseded) previous = undefined; // invalidated: don't reuse the dropped entry
        const latest = (this.entries.get(key) as Entry<T> | undefined) ?? previous;
        if (latest !== undefined && loaded.source !== undefined && loaded.source === latest.source) {
          const kept: Entry<T> = { ...latest, storedAt: this.now() };
          if (!flight.superseded) this.store(key, kept);
          return kept;
        }
        const value = await loaded.build();
        let body = HotBody.of(value);
        // Same bytes as before (a live table that didn't move): keep the old body and its compressed copies.
        if (latest !== undefined && latest.body.etag === body.etag) body = latest.body;
        const entry: Entry<T> = {
          source: loaded.source,
          value,
          body,
          storedAt: this.now(),
          loader: load as () => Promise<HotLoad<unknown>>,
        };
        // Invalidated while loading: the caller that started it still gets its result, but it isn't stored.
        if (!flight.superseded) {
          this.store(key, entry);
          // A key's very first body changes nothing a client could hold; a later body (also after the key was
          // dropped or evicted: its last hash is remembered) changes something only if its bytes differ.
          const before = latest?.body.etag ?? this.seen.get(key);
          const changed = before === undefined ? this.forgotten : before !== body.etag;
          this.remember(key, body.etag);
          this.onStored(key, changed);
        }
        return entry;
      } finally {
        if (this.inflight.get(key) === flight) this.inflight.delete(key);
      }
    })();
    flight.promise = promise as Promise<Entry<unknown>>;
    this.inflight.set(key, flight);
    return promise;
  }

  /** Bodies under `prefixes` for the boot snapshot. */
  exportEntries(prefixes: readonly string[]): ExportedHotEntry[] {
    const out: ExportedHotEntry[] = [];
    for (const [key, e] of this.entries) {
      if (!matchesAny(key, prefixes)) continue;
      out.push({ key, json: e.body.json.toString('utf8'), storedAt: e.storedAt });
    }
    return out;
  }

  /**
   * Restores snapshot bodies (keys already loaded since boot win). `storedAt` decides their freshness like any
   * stored body; `value` is the parsed JSON (the serialized response — what routes read back with peek).
   */
  importEntries(entries: readonly ExportedHotEntry[], storedAt: (e: ExportedHotEntry) => number): number {
    let n = 0;
    for (const e of entries) {
      if (this.entries.has(e.key)) continue;
      let value: unknown;
      try {
        value = JSON.parse(e.json);
      } catch {
        continue;
      }
      const body = new HotBody(Buffer.from(e.json, 'utf8'));
      this.store(e.key, { source: undefined, value, body, storedAt: storedAt(e) });
      this.remember(e.key, body.etag);
      n += 1;
    }
    return n;
  }

  /**
   * Re-reads every key under `prefixes` now with its last loader (keys without one — restored from a snapshot and
   * not asked for since — are dropped). Used by the post-boot reconcile while the database is awake anyway.
   */
  async revalidate(prefixes: readonly string[]): Promise<{ reloaded: number; dropped: number }> {
    let reloaded = 0;
    let dropped = 0;
    for (const [key, e] of [...this.entries]) {
      if (!matchesAny(key, prefixes)) continue;
      const loader = e.loader;
      if (loader === undefined) {
        this.drop(key);
        dropped += 1;
        continue;
      }
      try {
        await this.refresh(key, loader, e);
        reloaded += 1;
      } catch (err) {
        // e.g. the item was deleted (404): drop it, the next request decides.
        this.drop(key);
        dropped += 1;
        this.onError(key, err);
      }
    }
    return { reloaded, dropped };
  }

  private remember(key: string, etag: string): void {
    if (this.seen.size >= SEEN_KEYS_MAX && !this.seen.has(key)) {
      this.seen.clear();
      this.forgotten = true;
    }
    this.seen.set(key, etag);
  }

  private touch(key: string, entry: Entry<unknown>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private store(key: string, entry: Entry<unknown>): void {
    this.drop(key);
    this.entries.set(key, entry);
    this.bytes += entry.body.weight;
    while (this.entries.size > this.maxEntries || (this.bytes > this.maxBytes && this.entries.size > 1)) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.drop(oldest.value);
    }
  }

  private drop(key: string): void {
    const e = this.entries.get(key);
    if (e === undefined) return;
    this.entries.delete(key);
    this.bytes -= e.body.weight;
  }
}
