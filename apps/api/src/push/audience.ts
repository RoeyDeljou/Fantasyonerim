/**
 * In-process change counter for "who can get push notifications": bumped by every write that adds or removes a
 * push subscription or changes notification preferences. Jobs that keep a recipient list in memory (live alerts)
 * compare the version to decide when to re-read it, so they don't query the database on every run.
 */
export class PushAudience {
  private current = 0;

  get version(): number {
    return this.current;
  }

  changed(): void {
    this.current += 1;
  }
}
