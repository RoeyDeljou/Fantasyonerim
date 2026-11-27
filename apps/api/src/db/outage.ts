/**
 * DB outage mode. The database can disappear for days (Neon suspends a free-plan compute once its monthly quota
 * is used up) or for seconds (a network blip). Connection-level failures are classified as "database
 * unavailable"; one of them opens a circuit for DB_CIRCUIT_OPEN_MS, during which every Prisma call fails at once
 * with DbUnavailableError (no connection attempt, no log line). After that one call is let through as a probe:
 * it succeeding closes the circuit, failing re-opens it for another period. So a dead database costs at most one
 * connection attempt per minute, whatever the traffic, and routes that can be served from FPL / memory alone keep
 * working (docs/ARCHITECTURE.md "DB outage mode").
 */

/** How long the circuit stays open after a connection failure before one probe is let through. */
export const DB_CIRCUIT_OPEN_MS = 60 * 1000;
/** `Retry-After` on the 503 a route answers while the database is unavailable (seconds). */
export const DB_RETRY_AFTER_SECONDS = 60;

/** Thrown instead of touching Prisma while the circuit is open (and by callers that need the DB). */
export class DbUnavailableError extends Error {
  constructor(message = 'Database temporarily unavailable', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DbUnavailableError';
  }
}

/**
 * Prisma error codes meaning "could not talk to the database at all": P1001 can't reach server, P1002 server
 * timed out, P1008 operation timed out, P1017 server closed the connection. Deliberately NOT P2024 (connection
 * pool timeout): under load the database is fine, only busy, and that must never trip outage mode.
 */
const CONNECTION_CODES: ReadonlySet<string> = new Set(['P1001', 'P1002', 'P1008', 'P1017']);

/** Messages of the same failures (and Neon's quota / disabled-endpoint refusals, which carry no Prisma code). */
const CONNECTION_MESSAGE =
  /can't reach database server|compute time quota|exceeded the [a-z ]*quota|endpoint (?:is|has been) disabled|server has closed the connection/i;

function stringProp(err: object, key: string): string | null {
  const value = (err as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

/**
 * True for an error that means the database is unreachable (as opposed to a query failing: a unique violation,
 * a missing row, a bad argument). Looks at Prisma's `code` / `errorCode`, the message, and the `cause` chain.
 */
export function isDbUnavailableError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    if (current instanceof DbUnavailableError) return true;
    const code = stringProp(current, 'code') ?? stringProp(current, 'errorCode');
    if (code !== null && CONNECTION_CODES.has(code)) return true;
    const message = stringProp(current, 'message');
    if (message !== null && CONNECTION_MESSAGE.test(message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export type DbCircuitState = 'closed' | 'open' | 'half_open';

export interface DbStatus {
  /** What /health reports: "down" from the first connection failure until a query succeeds again. */
  db: 'ok' | 'down';
  state: DbCircuitState;
  /** When the current outage was first seen (ISO), null while ok. */
  downSince: string | null;
  /** When the next probe may run (ISO), null while ok. */
  nextProbeAt: string | null;
}

export interface DbCircuitLogger {
  warn(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
}

/** What `acquire` let through: a normal call, or the single half-open probe. */
export type DbPermit = 'pass' | 'probe';

/**
 * In-memory circuit breaker around the app's Prisma client. Process-local: every instance probes on its own (at
 * most once per DB_CIRCUIT_OPEN_MS each). Logs one line per state change (down / back), never per call.
 */
export class DbCircuit {
  private openUntil: number | null = null;
  private downSince: number | null = null;
  private probing = false;
  private log: DbCircuitLogger | null = null;
  private readonly recoverListeners: (() => void)[] = [];

  constructor(
    private readonly now: () => number,
    private readonly openMs = DB_CIRCUIT_OPEN_MS,
  ) {}

  setLogger(log: DbCircuitLogger): void {
    this.log = log;
  }

  get state(): DbCircuitState {
    if (this.openUntil === null) return 'closed';
    return this.now() < this.openUntil || this.probing ? 'open' : 'half_open';
  }

  /** The database is known to be unreachable (circuit open or half-open). */
  get isDown(): boolean {
    return this.openUntil !== null;
  }

  /** Calls are being refused right now (open, not yet time for a probe, or the probe is in flight). */
  get isRefusing(): boolean {
    return this.state === 'open';
  }

  status(): DbStatus {
    return {
      db: this.isDown ? 'down' : 'ok',
      state: this.state,
      downSince: this.downSince === null ? null : new Date(this.downSince).toISOString(),
      nextProbeAt: this.openUntil === null ? null : new Date(this.openUntil).toISOString(),
    };
  }

  /** Runs `listener` every time the database comes back (e.g. deferred boot tasks). */
  onRecover(listener: () => void): void {
    this.recoverListeners.push(listener);
  }

  /**
   * Before a database call: throws DbUnavailableError while open; in half-open lets exactly one call through
   * as the probe (everyone else keeps failing fast until it settles).
   */
  acquire(): DbPermit {
    if (this.openUntil === null) return 'pass';
    if (this.now() < this.openUntil || this.probing) throw new DbUnavailableError();
    this.probing = true;
    return 'probe';
  }

  /** A call settled successfully: the database answered. */
  succeeded(): void {
    this.probing = false;
    if (this.openUntil === null) return;
    const downMs = this.downSince === null ? null : this.now() - this.downSince;
    this.openUntil = null;
    this.downSince = null;
    this.log?.info({ db: 'ok', downMs }, 'database reachable again — leaving DB outage mode');
    for (const listener of this.recoverListeners) {
      try {
        listener();
      } catch {
        // A listener's failure must not affect the caller's query.
      }
    }
  }

  /**
   * A call failed. Connection-level failures open (or, for the probe, re-open) the circuit; any other error
   * means the database did answer (a constraint violation, a missing row), so a probe ending with one closes it.
   * Returns whether the error was classified as "database unavailable".
   */
  failed(err: unknown, permit: DbPermit = 'pass'): boolean {
    const unavailable = isDbUnavailableError(err);
    if (!unavailable) {
      if (permit === 'probe') this.succeeded();
      return false;
    }
    if (err instanceof DbUnavailableError && permit === 'pass') {
      // Our own fast-fail (or a caller's), not a new observation.
      return true;
    }
    const now = this.now();
    if (permit === 'probe') this.probing = false;
    if (this.openUntil === null) {
      this.downSince = now;
      this.openUntil = now + this.openMs;
      this.log?.warn(
        { db: 'down', retryInMs: this.openMs, reason: describe(err) },
        'database unreachable — entering DB outage mode',
      );
    } else if (permit === 'probe') {
      this.openUntil = now + this.openMs;
    }
    return true;
  }

  /** Wraps one database call: refuse while open, record the outcome. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    const permit = this.acquire();
    try {
      const result = await call();
      this.succeeded();
      return result;
    } catch (err) {
      this.failed(err, permit);
      throw err;
    }
  }
}

/** A short, secret-free reason for the log line (Prisma messages contain the host, never credentials). */
function describe(err: unknown): string {
  if (typeof err !== 'object' || err === null) return String(err).slice(0, 200);
  const code = stringProp(err, 'code') ?? stringProp(err, 'errorCode');
  // Prisma's messages start with "Invalid `prisma.x.y()` invocation in <file>:" — keep the line that says why.
  const lines = (stringProp(err, 'message') ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const line = lines.find((l) => CONNECTION_MESSAGE.test(l)) ?? lines.at(-1) ?? '';
  const message = line.replace(/\s+/g, ' ').slice(0, 200);
  return code === null ? message : `${code}: ${message}`;
}
