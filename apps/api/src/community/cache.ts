import type { CommunityCaptainResult, PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { BOOT_OVERLAP_MS, DriftMemo, type DriftTtl } from '../perf/drift.js';
import type { FeedVersions } from '../perf/versions.js';
import { POST_INCLUDE, type PostWithRelations } from './serialize.js';

/** A cheap fingerprint of a feed head's rows (what the head serves). */
function headPrint(rows: readonly unknown[]): string {
  return createHash('sha1').update(JSON.stringify(rows)).digest('base64url');
}

/**
 * Posts read for a feed head beyond `limit + 1`: a viewer who blocked a few of the authors on it is still served
 * from the shared head (their page is the head minus those authors).
 */
export const HEAD_SLACK = 10;
/** Like states remembered per viewer (post ids that were on a head); past this the viewer's map starts over. */
const LIKES_PER_VIEWER_MAX = 500;
const VIEWERS_MAX = 5000;

/** The shared first rows of the feed (newest first, deleted posts excluded, nobody's blocks applied). */
export interface FeedHead {
  rows: readonly PostWithRelations[];
  /** How many rows were asked for: fewer came back = the whole feed is in `rows`. */
  take: number;
}

/** The DB part of the community captain vote state for one GW window (`status` decides what is read). */
export interface VoteTally {
  voters: number;
  result: CommunityCaptainResult | null;
}

/** What the boot snapshot keeps of the community copies (perf/snapshot.ts encodes Dates / Maps). */
export interface CommunitySnapshot {
  heads: { key: string; value: FeedHead }[];
  blocks: { key: string; value: string[] }[];
  likes: { viewer: string; liked: [string, boolean][] }[];
  tallies: { key: string; value: VoteTally }[];
  votes: { key: string; value: number | null }[];
}

interface ViewerLikes {
  at: number;
  liked: Map<string, boolean>;
}

/**
 * In-memory copies behind the polled community reads, so a screen left open polls without a database query while
 * nothing changes (docs/PERFORMANCE.md "Keeping Neon asleep"):
 * - the feed head (GET /v1/community/posts without cursor/author), shared by everybody, per `limit`;
 * - per viewer: the users they blocked and whether they liked the posts on the head (the personalised overlay);
 * - the community captain vote: the voters count / result per GW window, and each viewer's own pick.
 *
 * Every successful community / profile / admin write in this process calls `invalidate()` (app.ts onSend hook,
 * jobs that change uploads or the vote result), and a viewer's own likes/blocks/profile changes call
 * `forgetViewer`. TTLs are DriftTtl's: they only bound drift from writes made by another process.
 */
export class CommunityCache {
  private readonly heads: DriftMemo<FeedHead>;
  private readonly blocks: DriftMemo<ReadonlySet<string>>;
  private readonly likes = new Map<string, ViewerLikes>();
  private readonly tallies: DriftMemo<VoteTally>;
  private readonly votes: DriftMemo<number | null>;
  /** Fingerprint of each head's rows as last loaded (a reload bumps the version only when it differs). */
  private readonly headPrints = new Map<string, string>();

  /** Flushes queued write-behind ops under a key prefix before data they change is read from the database. */
  private flushFor: (prefix: string) => Promise<void> = () => Promise.resolve();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly drift: DriftTtl,
    private readonly versions?: FeedVersions,
  ) {
    this.heads = new DriftMemo(drift, 100);
    this.blocks = new DriftMemo(drift, VIEWERS_MAX);
    this.tallies = new DriftMemo(drift, 100);
    this.votes = new DriftMemo(drift, VIEWERS_MAX);
  }

  setFlush(flushFor: (prefix: string) => Promise<void>): void {
    this.flushFor = flushFor;
  }

  /** After any write that can change what the feed or the vote shows (posts, likes, comments, users, bans…). */
  invalidate(): void {
    // No version bump here: the head's reload bumps it only if the rows really changed (`head`).
    this.heads.clear();
    this.tallies.clear();
  }

  /** After a write that can only change the vote (a vote, a resolved result): the feed head stays. */
  invalidateVotes(): void {
    this.tallies.clear();
  }

  /** After the viewer liked/unliked, blocked/unblocked, or their account changed. */
  forgetViewer(userId: string): void {
    this.blocks.delete(userId);
    this.likes.delete(userId);
    this.versions?.bumpViewer(userId);
  }

  /** The newest `limit + 1 + HEAD_SLACK` live posts, shared by every viewer. */
  head(limit: number): Promise<FeedHead> {
    const take = limit + 1 + HEAD_SLACK;
    return this.heads.get(String(limit), async () => {
      // Queued likes change likeCount: save them before the head is read back.
      await this.flushFor('like:');
      const rows = await this.prisma.communityPost.findMany({
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
        include: POST_INCLUDE,
      });
      // A head that was loaded before (and dropped / expired) bumps the version only if its rows changed.
      const print = headPrint(rows);
      const before = this.headPrints.get(String(limit));
      if (before !== undefined && before !== print) this.versions?.bump('community');
      this.headPrints.set(String(limit), print);
      return { take, rows };
    });
  }

  // ---------- write-behind overlays (likes, votes) ----------

  /** Whether the viewer likes `postId`, if known in memory (undefined = would need the database). */
  knownLike(viewerId: string, postId: string): boolean | undefined {
    const entry = this.likes.get(viewerId);
    if (entry === undefined || !this.drift.fresh(entry.at)) return undefined;
    return entry.liked.get(postId);
  }

  /** The post's row on a loaded feed head (its likeCount is what the feed shows), or undefined. */
  headPost(postId: string): PostWithRelations | undefined {
    for (const key of this.heads.keys()) {
      const row = this.heads.peek(key)?.rows.find((r) => r.id === postId);
      if (row !== undefined) return row;
    }
    return undefined;
  }

  /**
   * A like / unlike answered from memory (the database write is queued): the viewer's like state and the post's
   * likeCount on every loaded head change at once. Returns the new likeCount, or null when the state or the post
   * isn't known in memory (the caller then writes immediately).
   */
  applyLike(viewerId: string, postId: string, liked: boolean): number | null {
    const before = this.knownLike(viewerId, postId);
    const row = this.headPost(postId);
    if (before === undefined || row === undefined) return null;
    const entry = this.likes.get(viewerId);
    if (entry === undefined) return null;
    entry.liked.set(postId, liked);
    const delta = before === liked ? 0 : liked ? 1 : -1;
    if (delta !== 0) {
      for (const key of this.heads.keys()) {
        const head = this.heads.peek(key);
        for (const r of head?.rows ?? []) {
          if (r.id === postId) (r as { likeCount: number }).likeCount = Math.max(0, r.likeCount + delta);
        }
        // The version is bumped here, once: the head's reload after the flush must not bump it again.
        if (head !== undefined) this.headPrints.set(key, headPrint(head.rows));
      }
      this.versions?.bump('community');
    }
    this.versions?.bumpViewer(viewerId);
    return row.likeCount;
  }

  /** The viewer's known pick for a GW, if loaded (undefined = would need the database). */
  knownVote(event: number, userId: string): number | null | undefined {
    return this.votes.peek(`${event}:${userId}`);
  }

  /**
   * A vote answered from memory (the database write is queued): the viewer's pick, and the voters count of every
   * loaded tally of that GW when this is their first vote.
   */
  applyVote(event: number, userId: string, playerId: number, firstVote: boolean): void {
    this.votes.set(`${event}:${userId}`, playerId);
    if (!firstVote) return;
    for (const key of this.tallies.keys()) {
      if (!key.startsWith(`${event}:`)) continue;
      const tally = this.tallies.peek(key);
      if (tally !== undefined) this.tallies.set(key, { ...tally, voters: tally.voters + 1 });
    }
  }

  /** The users `viewerId` blocked. */
  blockedBy(viewerId: string): Promise<ReadonlySet<string>> {
    return this.blocks.get(viewerId, async () => {
      const rows = await this.prisma.userBlock.findMany({
        where: { blockerId: viewerId },
        select: { blockedId: true },
      });
      return new Set(rows.map((r) => r.blockedId));
    });
  }

  /** Which of `postIds` the viewer liked; only post ids not seen before for this viewer are read. */
  async likedBy(viewerId: string, postIds: readonly string[]): Promise<ReadonlySet<string>> {
    let entry = this.likes.get(viewerId);
    if (entry === undefined || !this.drift.fresh(entry.at) || entry.liked.size > LIKES_PER_VIEWER_MAX) {
      entry = { at: this.drift.now(), liked: new Map() };
      this.likes.delete(viewerId);
      this.likes.set(viewerId, entry);
      while (this.likes.size > VIEWERS_MAX) {
        const oldest = this.likes.keys().next();
        if (oldest.done) break;
        this.likes.delete(oldest.value);
      }
    }
    const known = entry.liked;
    const missing = postIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      await this.flushFor('like:');
      const rows = await this.prisma.postLike.findMany({
        where: { userId: viewerId, postId: { in: missing } },
        select: { postId: true },
      });
      const liked = new Set(rows.map((r) => r.postId));
      // Forgotten meanwhile (the viewer liked/unliked): this read may predate it, don't keep it.
      if (this.likes.get(viewerId) === entry) for (const id of missing) known.set(id, liked.has(id));
      return new Set(postIds.filter((id) => liked.has(id) || known.get(id) === true));
    }
    return new Set(postIds.filter((id) => known.get(id) === true));
  }

  /** The vote's voters count / result for a GW window, read once per change. */
  voteTally(event: number, status: string, load: () => Promise<VoteTally>): Promise<VoteTally> {
    return this.tallies.get(`${event}:${status}`, async () => {
      await this.flushFor('vote:');
      return load();
    });
  }

  /** The viewer's own pick for a GW (it only changes through PUT /v1/community-captain → setMyVote). */
  myVote(event: number, userId: string, load: () => Promise<number | null>): Promise<number | null> {
    return this.votes.get(`${event}:${userId}`, async () => {
      await this.flushFor('vote:');
      return load();
    });
  }

  // ---------- boot snapshot / reconcile ----------

  exportState(): CommunitySnapshot {
    return {
      heads: this.heads.settledEntries().map(({ key, value }) => ({ key, value })),
      blocks: this.blocks.settledEntries().map(({ key, value }) => ({ key, value: [...value] })),
      likes: [...this.likes].map(([viewer, e]) => ({ viewer, liked: [...e.liked] })),
      tallies: this.tallies.settledEntries().map(({ key, value }) => ({ key, value })),
      votes: this.votes.settledEntries().map(({ key, value }) => ({ key, value })),
    };
  }

  /** Restores a snapshot: the copies count as stored right after the boot overlap (reconciled later). */
  importState(state: CommunitySnapshot): void {
    const at = this.drift.startedAt + BOOT_OVERLAP_MS;
    for (const h of state.heads) {
      if (this.heads.peek(h.key) === undefined) this.heads.set(h.key, h.value, at);
      if (!this.headPrints.has(h.key)) this.headPrints.set(h.key, headPrint(h.value.rows));
    }
    for (const b of state.blocks) {
      if (this.blocks.peek(b.key) === undefined) this.blocks.set(b.key, new Set(b.value), at);
    }
    for (const l of state.likes) {
      if (!this.likes.has(l.viewer)) this.likes.set(l.viewer, { at, liked: new Map(l.liked) });
    }
    for (const t of state.tallies)
      if (this.tallies.peek(t.key) === undefined) this.tallies.set(t.key, t.value, at);
    for (const v of state.votes) if (this.votes.peek(v.key) === undefined) this.votes.set(v.key, v.value, at);
  }

  /**
   * Post-boot reconcile (database awake): the loaded heads are re-read, every viewer's blocks / known likes / picks
   * are re-read in one query each, the tallies are dropped (re-read on the next poll).
   */
  async revalidate(): Promise<void> {
    await this.flushFor('');
    const limits = this.heads.keys();
    this.heads.clear();
    for (const limit of limits) await this.head(Number(limit));
    const at = this.drift.now();

    const viewers = this.blocks.keys();
    if (viewers.length > 0) {
      const rows = await this.prisma.userBlock.findMany({
        where: { blockerId: { in: viewers } },
        select: { blockerId: true, blockedId: true },
      });
      for (const viewer of viewers) {
        this.blocks.set(
          viewer,
          new Set(rows.filter((r) => r.blockerId === viewer).map((r) => r.blockedId)),
          at,
        );
      }
    }

    const likers = [...this.likes.keys()];
    const postIds = [...new Set([...this.likes.values()].flatMap((e) => [...e.liked.keys()]))];
    if (likers.length > 0 && postIds.length > 0) {
      const rows = await this.prisma.postLike.findMany({
        where: { userId: { in: likers }, postId: { in: postIds } },
        select: { userId: true, postId: true },
      });
      const liked = new Set(rows.map((r) => `${r.userId}:${r.postId}`));
      for (const viewer of likers) {
        const entry = this.likes.get(viewer);
        if (entry === undefined) continue;
        for (const id of entry.liked.keys()) entry.liked.set(id, liked.has(`${viewer}:${id}`));
        entry.at = at;
      }
    }

    const voteKeys = this.votes.keys();
    if (voteKeys.length > 0) {
      const parsed = voteKeys.flatMap((k) => {
        const [event, userId] = k.split(':');
        const n = Number(event);
        return userId === undefined || !Number.isInteger(n) ? [] : [{ event: n, userId }];
      });
      const rows = await this.prisma.communityCaptainVote.findMany({
        where: {
          event: { in: [...new Set(parsed.map((p) => p.event))] },
          userId: { in: [...new Set(parsed.map((p) => p.userId))] },
        },
        select: { event: true, userId: true, playerId: true },
      });
      const picks = new Map(rows.map((r) => [`${r.event}:${r.userId}`, r.playerId]));
      for (const p of parsed)
        this.votes.set(`${p.event}:${p.userId}`, picks.get(`${p.event}:${p.userId}`) ?? null, at);
    }
    this.tallies.clear();
    this.versions?.bump('community');
  }

  /** The pick the viewer just saved. */
  setMyVote(event: number, userId: string, playerId: number): void {
    this.votes.set(`${event}:${userId}`, playerId);
  }
}
