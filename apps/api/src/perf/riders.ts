import type { FastifyBaseLogger } from 'fastify';
import { withDbCause } from './dbActivity.js';

export interface RideContext {
  now: number;
  /** The database answered a query in the last minute: optional DB work now costs (almost) nothing extra. */
  awake: boolean;
}

/**
 * Small periodic tasks that run at the end of every scheduler tick (every 30 s, and the cron tick): the write-behind
 * flush, the post-boot reconcile, session re-verification, usage-meter persistence, the periodic boot snapshot.
 * Each decides from memory whether it has anything to do; the DB-bound ones only act while the database is awake
 * anyway ("ride the burst"), except where they have a hard deadline. A rider failing never affects the others.
 */
export class BurstRiders {
  private readonly riders: { name: string; fn: (ride: RideContext) => Promise<void> }[] = [];
  private log: FastifyBaseLogger | null = null;
  private running: Promise<void> | null = null;

  setLogger(log: FastifyBaseLogger): void {
    this.log = log;
  }

  add(name: string, fn: (ride: RideContext) => Promise<void>): void {
    this.riders.push({ name, fn });
  }

  /** Runs every rider once (never overlapping itself). */
  async run(now: number, isAwake: () => boolean): Promise<void> {
    if (this.running !== null) return this.running;
    this.running = (async () => {
      for (const rider of this.riders) {
        try {
          // `awake` is re-read per rider: an earlier rider's queries (e.g. a flush) count.
          await withDbCause(`ride:${rider.name}`, () => rider.fn({ now, awake: isAwake() }));
        } catch (err) {
          this.log?.warn({ err, rider: rider.name }, 'background rider failed (retried on the next tick)');
        }
      }
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }
}
