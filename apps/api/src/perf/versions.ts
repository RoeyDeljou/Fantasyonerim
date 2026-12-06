import { createHash, randomBytes } from 'node:crypto';

/** Feeds whose content only changes through writes this process sees (or reconciles): versioned ETags. */
export type Feed = 'news' | 'community' | 'config';
export const FEEDS: readonly Feed[] = ['news', 'community', 'config'];

/** Per-viewer overlay versions kept (LRU); a forgotten viewer gets a brand-new number (never a reused one). */
const VIEWERS_MAX = 10_000;

/**
 * In-memory version counters behind strong ETags of the polled, memory-served feeds (step "clients download content
 * only when it changed", docs/PERFORMANCE.md). A counter is bumped on every write to its data in this process
 * (the same places that invalidate the in-memory copies), whenever a reload stored different content, and for
 * everything after a post-boot reconcile. An `If-None-Match` equal to the current ETag is answered 304 straight
 * from these counters: no database, no body.
 *
 * The epoch is random per process, so an ETag from before a restart never matches by accident (each client
 * refetches once, from memory). Per-viewer overlays (likes, blocks, "mine") add the viewer's own version, taken
 * from one global sequence, so an ETag can never let one user's cached overlay answer another user.
 */
export class FeedVersions {
  readonly epoch: string;
  private readonly counters = new Map<Feed, number>(FEEDS.map((f) => [f, 1]));
  private readonly viewers = new Map<string, number>();
  private viewerSeq = 0;

  constructor(epoch?: string) {
    this.epoch = epoch ?? randomBytes(4).toString('base64url');
  }

  bump(feed: Feed): void {
    this.counters.set(feed, (this.counters.get(feed) ?? 0) + 1);
  }

  bumpAll(): void {
    for (const feed of FEEDS) this.bump(feed);
    this.viewers.clear();
  }

  get(feed: Feed): number {
    return this.counters.get(feed) ?? 0;
  }

  /** Opaque token for GET /v1/versions. */
  token(feed: Feed): string {
    return `${this.epoch}.${this.get(feed)}`;
  }

  /** The viewer's overlay version (assigned on first use). */
  viewer(userId: string): number {
    let v = this.viewers.get(userId);
    if (v === undefined) {
      v = ++this.viewerSeq;
      this.remember(userId, v);
    }
    return v;
  }

  /** After a change to what this viewer's overlay shows (their likes, blocks, profile…). */
  bumpViewer(userId: string): void {
    this.remember(userId, ++this.viewerSeq);
  }

  viewerToken(userId: string): string {
    return `${this.epoch}.v${this.viewer(userId)}`;
  }

  /**
   * Strong ETag of a feed response: epoch, feed version, the viewer's overlay version (or "anon") and a short hash
   * of whatever else selects the body (the query).
   */
  etag(feed: Feed, viewerId: string | null, variant = ''): string {
    const viewer = viewerId === null ? 'anon' : `v${this.viewer(viewerId)}`;
    const v = variant === '' ? '' : `.${createHash('sha1').update(variant).digest('base64url').slice(0, 10)}`;
    return `"${this.epoch}.${feed}.${this.get(feed)}.${viewer}${v}"`;
  }

  private remember(userId: string, v: number): void {
    this.viewers.delete(userId);
    this.viewers.set(userId, v);
    while (this.viewers.size > VIEWERS_MAX) {
      const oldest = this.viewers.keys().next();
      if (oldest.done) break;
      this.viewers.delete(oldest.value);
    }
  }
}
