import { describe, expect, it, vi } from 'vitest';
import { DB_CIRCUIT_OPEN_MS, DbCircuit, DbUnavailableError, isDbUnavailableError } from './outage.js';

/** Shapes of the errors Prisma actually throws (class names + code fields), without a real engine. */
function prismaInitError(errorCode: string | undefined, message: string): Error {
  const err = new Error(message);
  err.name = 'PrismaClientInitializationError';
  Object.assign(err, { errorCode });
  return err;
}
function prismaKnownError(code: string, message: string): Error {
  const err = new Error(message);
  err.name = 'PrismaClientKnownRequestError';
  Object.assign(err, { code });
  return err;
}

const unreachable = () =>
  prismaInitError('P1001', "Can't reach database server at `ep-x.eu-central-1.aws.neon.tech:5432`");

describe('isDbUnavailableError', () => {
  it.each([
    ['P1001 init error', unreachable()],
    ['P1002 server timed out', prismaInitError('P1002', 'The database server was reached but timed out.')],
    ['P1008 operation timed out', prismaKnownError('P1008', 'Operations timed out after 10s')],
    ['P1017 server closed', prismaKnownError('P1017', 'Server has closed the connection.')],
    [
      'Neon compute quota (no code)',
      prismaInitError(
        undefined,
        'Your account or project has exceeded the compute time quota. Upgrade your plan to increase limits.',
      ),
    ],
    [
      'Neon disabled endpoint',
      new Error('ERROR: The endpoint has been disabled. Enable it using Neon API and retry.'),
    ],
    ['our own fast-fail', new DbUnavailableError()],
    ['a wrapped cause', new Error('job failed', { cause: unreachable() })],
  ])('classifies %s as unavailable', (_label, err) => {
    expect(isDbUnavailableError(err)).toBe(true);
  });

  it.each([
    [
      'a P2024 pool timeout (busy, not down)',
      prismaKnownError('P2024', 'Timed out fetching a new connection from the connection pool.'),
    ],
    ['a unique violation', prismaKnownError('P2002', 'Unique constraint failed on the fields: (`email`)')],
    ['a missing record', prismaKnownError('P2025', 'Record to update not found.')],
    ['an FPL upstream error', Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })],
    ['a plain error', new Error('boom')],
    ['a non-error', 'P1001'],
    ['null', null],
  ])('does not classify %s', (_label, err) => {
    expect(isDbUnavailableError(err)).toBe(false);
  });
});

describe('DbCircuit', () => {
  function setup() {
    let now = 1_000_000;
    const log = { warn: vi.fn(), info: vi.fn() };
    const circuit = new DbCircuit(() => now);
    circuit.setLogger(log);
    return {
      circuit,
      log,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('passes calls through while closed', async () => {
    const { circuit } = setup();
    await expect(circuit.run(async () => 42)).resolves.toBe(42);
    expect(circuit.status()).toMatchObject({ db: 'ok', state: 'closed', downSince: null });
  });

  it('a query error that is not a connection error leaves it closed', async () => {
    const { circuit, log } = setup();
    const err = prismaKnownError('P2002', 'Unique constraint failed');
    await expect(circuit.run(() => Promise.reject(err))).rejects.toBe(err);
    expect(circuit.isDown).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('opens on a connection failure and then refuses without calling', async () => {
    const { circuit, log } = setup();
    await expect(circuit.run(() => Promise.reject(unreachable()))).rejects.toThrow(/reach database/);
    expect(circuit.status()).toMatchObject({ db: 'down', state: 'open' });
    expect(log.warn).toHaveBeenCalledTimes(1);

    const call = vi.fn(async () => 1);
    for (let i = 0; i < 5; i += 1) {
      await expect(circuit.run(call)).rejects.toBeInstanceOf(DbUnavailableError);
    }
    expect(call).not.toHaveBeenCalled();
    // One log line for the whole outage, not one per refused call.
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('half-opens after the open period: exactly one probe, others still refused', async () => {
    const { circuit, advance } = setup();
    await circuit.run(() => Promise.reject(unreachable())).catch(() => undefined);
    advance(DB_CIRCUIT_OPEN_MS - 1);
    expect(circuit.state).toBe('open');
    advance(1);
    expect(circuit.state).toBe('half_open');
    expect(circuit.isRefusing).toBe(false);

    let release: (v: number) => void = () => undefined;
    const probe = vi.fn(() => new Promise<number>((r) => (release = r)));
    const probing = circuit.run(probe);
    expect(circuit.state).toBe('open'); // probe in flight
    const other = vi.fn(async () => 2);
    await expect(circuit.run(other)).rejects.toBeInstanceOf(DbUnavailableError);
    expect(other).not.toHaveBeenCalled();
    release(1);
    await expect(probing).resolves.toBe(1);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(circuit.status()).toMatchObject({ db: 'ok', state: 'closed' });
  });

  it('a failed probe re-opens for another full period (one probe per minute at most)', async () => {
    const { circuit, advance, log } = setup();
    await circuit.run(() => Promise.reject(unreachable())).catch(() => undefined);
    advance(DB_CIRCUIT_OPEN_MS);
    const probe = vi.fn(() => Promise.reject(unreachable()));
    await expect(circuit.run(probe)).rejects.toThrow(/reach database/);
    expect(circuit.state).toBe('open');
    advance(DB_CIRCUIT_OPEN_MS - 1);
    await expect(circuit.run(probe)).rejects.toBeInstanceOf(DbUnavailableError);
    expect(probe).toHaveBeenCalledTimes(1);
    advance(1);
    await expect(circuit.run(probe)).rejects.toThrow(/reach database/);
    expect(probe).toHaveBeenCalledTimes(2);
    // Still the single "entering outage mode" line.
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('a probe answered with a query error means the database is back', async () => {
    const { circuit, advance } = setup();
    await circuit.run(() => Promise.reject(unreachable())).catch(() => undefined);
    advance(DB_CIRCUIT_OPEN_MS);
    await circuit.run(() => Promise.reject(prismaKnownError('P2025', 'not found'))).catch(() => undefined);
    expect(circuit.isDown).toBe(false);
  });

  it('logs the recovery once and notifies listeners', async () => {
    const { circuit, advance, log } = setup();
    const listener = vi.fn();
    circuit.onRecover(listener);
    await circuit.run(() => Promise.reject(unreachable())).catch(() => undefined);
    advance(DB_CIRCUIT_OPEN_MS);
    await circuit.run(async () => 'ok');
    await circuit.run(async () => 'ok');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info.mock.calls[0]?.[1]).toMatch(/reachable again/);
  });

  it('never logs the connection string credentials', async () => {
    const { circuit, log } = setup();
    await circuit
      .run(() => Promise.reject(prismaInitError('P1001', "Can't reach database server at `host:5432`")))
      .catch(() => undefined);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/postgres(ql)?:\/\//);
  });
});
