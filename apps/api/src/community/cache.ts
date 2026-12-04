import type { CommunityCaptainResult, PrismaClient } from '@prisma/client';
import { DriftMemo, type DriftTtl } from '../perf/drift.js';
import { POST_INCLUDE, type PostWithRelations } from './serialize.js';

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

  constructor(
    private readonly prisma: PrismaClient,
    private readonly drift: DriftTtl,
  ) {
    this.heads = new DriftMemo(drift, 100);
    this.blocks = new DriftMemo(drift, VIEWERS_MAX);
    this.tallies = new DriftMemo(drift, 100);
    this.votes = new DriftMemo(drift, VIEWERS_MAX);
  }

  /** After any write that can change what the feed or the vote shows (posts, likes, comments, users, bans…). */
  invalidate(): void {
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
  }

  /** The newest `limit + 1 + HEAD_SLACK` live posts, shared by every viewer. */
  head(limit: number): Promise<FeedHead> {
    const take = limit + 1 + HEAD_SLACK;
    return this.heads.get(String(limit), async () => ({
      take,
      rows: await this.prisma.communityPost.findMany({
        where: { deletedAt: null },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
        include: POST_INCLUDE,
      }),
    }));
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
    return this.tallies.get(`${event}:${status}`, load);
  }

  /** The viewer's own pick for a GW (it only changes through PUT /v1/community-captain → setMyVote). */
  myVote(event: number, userId: string, load: () => Promise<number | null>): Promise<number | null> {
    return this.votes.get(`${event}:${userId}`, load);
  }

  /** The pick the viewer just saved. */
  setMyVote(event: number, userId: string, playerId: number): void {
    this.votes.set(`${event}:${userId}`, playerId);
  }
}
