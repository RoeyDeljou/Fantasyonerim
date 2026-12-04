import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * public/sw.js push display: Hebrew notifications are shown right-to-left (dir "rtl", lang "he") so their English
 * words (GW, FPL Lad, Alfie) read left-to-right inside a right-to-left sentence; English ones LTR.
 * The worker runs in a vm with a fake `self` and its `push` listener is fed payloads.
 */
const SW = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public/sw.js'),
  'utf8',
);

interface Shown {
  title: string;
  options: { dir?: string; lang?: string; body?: string };
}

function push(payload: unknown): Shown {
  const listeners = new Map<string, (e: unknown) => void>();
  const shown: Shown[] = [];
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    registration: {
      showNotification: (title: string, options: Shown['options']) => {
        shown.push({ title, options });
        return Promise.resolve();
      },
    },
    location: { origin: 'https://app.example' },
  };
  runInNewContext(SW, { self, URL, console });
  const handler = listeners.get('push');
  if (!handler) throw new Error('no push listener');
  handler({
    data: { json: () => payload, text: () => JSON.stringify(payload) },
    waitUntil: () => undefined,
  });
  const first = shown[0];
  if (!first) throw new Error('nothing shown');
  return first;
}

describe('sw.js push direction', () => {
  it('server-marked Hebrew (leading RLM) is rtl/he, even when it starts with an English word', () => {
    const n = push({ title: '‏Alfie בחר את הקפטן למחזור 15 !', body: '‏לחצו לקרב הקפטנים', url: '/live/' });
    expect(n.options).toMatchObject({ dir: 'rtl', lang: 'he' });
    expect(push({ title: '‏אלפי בחר את הקפטן למחזור 15 !', body: '' }).options).toMatchObject({ dir: 'rtl' });
  });
  it('a leading RLM marks Hebrew even with no Hebrew letters', () => {
    expect(push({ title: '‏GW15', body: 'FPL Lad' }).options).toMatchObject({ dir: 'rtl', lang: 'he' });
  });
  it('English stays "auto" — also when it quotes a Hebrew title or name', () => {
    expect(
      push({ title: 'Alfie picked his GW15 captain!', body: 'Open the Captain Battle' }).options,
    ).toMatchObject({
      dir: 'auto',
    });
    expect(push({ title: '🎙️ New episode: פרק 120', body: 'Listen now' }).options).toMatchObject({
      dir: 'auto',
    });
    expect(push({ title: '💬 דנה K commented on your post', body: 'Great pick!' }).options).toMatchObject({
      dir: 'auto',
    });
  });
  it('a Hebrew title with an English-only body line is rtl (the body line itself is not touched)', () => {
    const n = push({ title: '‏תגובה חדשה לפוסט שלך', body: 'Great pick! Salah > Haaland?' });
    expect(n.options).toMatchObject({ dir: 'rtl', lang: 'he' });
    expect(n.options.body).toBe('Great pick! Salah > Haaland?');
  });
  it('an explicit locale / dir in the payload wins', () => {
    expect(push({ title: 'GW15', body: 'x', locale: 'he' }).options).toMatchObject({
      dir: 'rtl',
      lang: 'he',
    });
    expect(push({ title: 'GW15', body: 'x', dir: 'rtl' }).options).toMatchObject({ dir: 'rtl', lang: 'he' });
    expect(push({ title: 'שלום', body: 'x', locale: 'en' }).options).toMatchObject({
      dir: 'ltr',
      lang: 'en',
    });
  });
  it('an empty push falls back to the app title with "auto" direction', () => {
    const n = push({});
    expect(n.title).toContain('פנטזיונרים');
    expect(n.options).toMatchObject({ dir: 'auto' });
  });
});
