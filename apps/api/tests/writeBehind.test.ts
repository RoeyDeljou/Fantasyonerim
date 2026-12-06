import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  WRITE_BEHIND_FLUSH_EVERY_MS,
  WRITE_BEHIND_LAZY_MAX_AGE_MS,
  WRITE_BEHIND_MAX_ATTEMPTS,
  WriteBehind,
  type WriteOp,
} from '../src/perf/writeBehind.js';

const MINUTE = 60_000;
const prisma = {} as PrismaClient;

function setup() {
  const state = { now: 0, awake: false, down: false };
  const applied: string[] = [];
  const wb = new WriteBehind({
    prisma,
    now: () => state.now,
    isAwake: () => state.awake,
    isDbDown: () => state.down,
    // Timers never fire on their own here: the scheduler's tick() drives due flushes (as with a fake clock).
    setTimer: () => ({ clear: () => undefined }),
  });
  const op = (key: string, value: string, priority: WriteOp['priority'] = 'normal'): WriteOp => ({
    key,
    priority,
    apply: async () => {
      applied.push(`${key}=${value}`);
    },
  });
  return { state, applied, wb, op };
}

describe('write-behind queue', () => {
  it('coalesces by key (last write wins) and flushes within the window while the database sleeps', async () => {
    const { state, applied, wb, op } = setup();
    wb.enqueue(op('like:p1:u1', 'on'));
    wb.enqueue(op('like:p1:u1', 'off'));
    wb.enqueue(op('like:p2:u1', 'on'));
    expect(wb.size).toBe(2);
    state.now = WRITE_BEHIND_FLUSH_EVERY_MS - MINUTE;
    await wb.tick();
    expect(applied).toEqual([]);
    state.now = WRITE_BEHIND_FLUSH_EVERY_MS;
    await wb.tick();
    expect(applied).toEqual(['like:p1:u1=off', 'like:p2:u1=on']);
    expect(wb.size).toBe(0);
  });

  it('flushes at once when the database is awake anyway', async () => {
    const { state, applied, wb, op } = setup();
    state.awake = true;
    wb.enqueue(op('vote:e1:u1', 'p7'));
    await wb.flush();
    expect(applied).toEqual(['vote:e1:u1=p7']);
  });

  it('lazy ops never wake the database: they ride a burst, or go after 24 h', async () => {
    const { state, applied, wb, op } = setup();
    wb.enqueue(op('session-touch:s1', 't', 'lazy'));
    state.now = 6 * 60 * MINUTE;
    await wb.tick();
    expect(applied).toEqual([]);
    state.now = WRITE_BEHIND_LAZY_MAX_AGE_MS;
    await wb.tick();
    expect(applied).toEqual(['session-touch:s1=t']);
    wb.enqueue(op('session-touch:s2', 't', 'lazy'));
    state.awake = true;
    await wb.tick();
    expect(applied).toEqual(['session-touch:s1=t', 'session-touch:s2=t']);
  });

  it('flushFor flushes before a database read of the same data; close() flushes everything', async () => {
    const { applied, wb, op } = setup();
    wb.enqueue(op('prefs:u1', 'x'));
    await wb.flushFor('like:');
    expect(applied).toEqual([]);
    await wb.flushFor('prefs:');
    expect(applied).toEqual(['prefs:u1=x']);
    wb.enqueue(op('like:p1:u2', 'on'));
    wb.enqueue(op('session-touch:s1', 't', 'lazy'));
    await wb.close();
    expect(applied).toEqual(['prefs:u1=x', 'like:p1:u2=on', 'session-touch:s1=t']);
  });

  it('keeps ops while the database is down; retries failures with backoff, drops (and logs) after max attempts', async () => {
    const { state, applied, wb, op } = setup();
    state.down = true;
    wb.enqueue(op('like:p1:u1', 'on'));
    await wb.flush();
    expect(wb.size).toBe(1);
    state.down = false;
    state.now += 31_000;
    await wb.ride();
    expect(applied).toEqual(['like:p1:u1=on']);

    let attempts = 0;
    wb.enqueue({
      key: 'bad',
      priority: 'normal',
      apply: async () => {
        attempts += 1;
        throw new Error('constraint');
      },
    });
    for (let i = 0; i < WRITE_BEHIND_MAX_ATTEMPTS + 2; i++) await wb.flush();
    expect(attempts).toBe(WRITE_BEHIND_MAX_ATTEMPTS);
    expect(wb.size).toBe(0);
  });
});
