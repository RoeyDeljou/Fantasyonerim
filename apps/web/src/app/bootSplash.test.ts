import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BOOT_SPLASH_CSS,
  BOOT_SPLASH_ID,
  STARTUP_DEVICES,
  startupImageMedia,
  startupImageUrl,
  startupImages,
} from './bootSplash';
import { SPLASH_IDLE_MS, SPLASH_MAX_MS, SPLASH_MIN_MS, releaseBootSplash } from './splashTiming';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const themeCss = readFileSync(resolve(WEB, 'src/app/theme.css'), 'utf8');

/** `--name: value;` declarations of one theme block (light = the first `:root` block, dark = data-theme dark). */
function tokens(block: 'light' | 'dark'): Map<string, string> {
  const start = block === 'light' ? themeCss.indexOf(':root,') : themeCss.indexOf(":root[data-theme='dark']");
  const body = themeCss.slice(start, themeCss.indexOf('\n}', start));
  return new Map([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1] as string, m[2] as string]));
}

describe('launch splash styles', () => {
  it('uses theme tokens only (no literal colours) and every token exists in both themes', () => {
    expect(BOOT_SPLASH_CSS).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    const used = [...BOOT_SPLASH_CSS.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1] as string);
    expect(used.length).toBeGreaterThan(0);
    for (const theme of ['light', 'dark'] as const)
      for (const name of used) expect(tokens(theme).has(name), `${name} in ${theme}`).toBe(true);
  });

  it('matches the logo palette: mint + purple text in light, purple canvas + mint text in dark', () => {
    const light = tokens('light');
    const dark = tokens('dark');
    expect(light.get('--splash-bg')).toBe(light.get('--brand-mint'));
    expect(light.get('--splash-ink')).toBe(light.get('--brand-purple'));
    expect(dark.get('--splash-bg')).toBe(dark.get('--canvas'));
    expect(dark.get('--splash-ink')).toBe(light.get('--brand-mint'));
    // The browser chrome around it is the same colour (theme-color meta).
    expect(light.get('--splash-bg')).toBe(light.get('--theme-color'));
    expect(dark.get('--splash-bg')).toBe(dark.get('--theme-color'));
  });

  it('hides once the app has booted, on its own after a safety timeout, and respects reduced motion', () => {
    const S = `#${BOOT_SPLASH_ID}`;
    expect(BOOT_SPLASH_CSS).toContain(
      `:root[data-booted] ${S}{opacity:0;visibility:hidden;pointer-events:none;`,
    );
    expect(BOOT_SPLASH_CSS).toMatch(/animation:bs-gone 0s 8000ms forwards/);
    expect(BOOT_SPLASH_CSS).toMatch(
      /@media \(prefers-reduced-motion:reduce\)\{[^@]*animation:none[^@]*transition:none/,
    );
    // Safe-area aware credit, laid out left-to-right on the Hebrew page; logical properties only.
    expect(BOOT_SPLASH_CSS).toContain('env(safe-area-inset-bottom)');
    expect(BOOT_SPLASH_CSS).toContain('direction:ltr');
    expect(BOOT_SPLASH_CSS).not.toMatch(
      /[{;](left|right|margin-left|margin-right|padding-left|padding-right):/,
    );
  });
});

describe('iPhone launch images', () => {
  it('covers the common iPhone screens, portrait', () => {
    const pixels = STARTUP_DEVICES.map((d) => `${d.w * d.dpr}x${d.h * d.dpr}`);
    for (const size of [
      '1290x2796',
      '1179x2556',
      '1284x2778',
      '1170x2532',
      '1125x2436',
      '1242x2688',
      '828x1792',
      '1242x2208',
      '750x1334',
      '640x1136',
    ])
      expect(pixels).toContain(size);
    expect(new Set(STARTUP_DEVICES.map((d) => `${d.w}x${d.h}@${d.dpr}`)).size).toBe(STARTUP_DEVICES.length);
  });

  it('builds the media query iOS matches on', () => {
    expect(startupImageMedia({ w: 390, h: 844, dpr: 3 }, 'dark')).toBe(
      '(device-width: 390px) and (device-height: 844px) and (-webkit-device-pixel-ratio: 3) and ' +
        '(orientation: portrait) and (prefers-color-scheme: dark)',
    );
    expect(startupImageUrl({ w: 390, h: 844, dpr: 3 }, 'light')).toBe(
      '/splash/apple-splash-1170x2532-light.png',
    );
  });

  it('lists a light and a dark image per screen, each committed under public/', () => {
    const images = startupImages();
    expect(images).toHaveLength(STARTUP_DEVICES.length * 2);
    expect(new Set(images.map((i) => i.url)).size).toBe(images.length);
    expect(new Set(images.map((i) => i.media)).size).toBe(images.length);
    for (const { url } of images) {
      const file = resolve(WEB, 'public', url.slice(1));
      expect(existsSync(file), url).toBe(true);
      // PNG of the screen's pixel size (IHDR width/height), within the size budget.
      const png = readFileSync(file);
      const [, w, h] = url.match(/(\d+)x(\d+)-/) ?? [];
      expect(png.readUInt32BE(16)).toBe(Number(w));
      expect(png.readUInt32BE(20)).toBe(Number(h));
      expect(png.length).toBeLessThan(90 * 1024);
    }
  });
});

describe('launch splash timing (releaseBootSplash)', () => {
  /** A fake clock + timers; `busy` is the data state; `hiddenAt` records when the splash was released. */
  function harness(start = 300, busy = false) {
    let t = start;
    const timers: Array<{ at: number; fn: () => void }> = [];
    const state = { busy, hiddenAt: null as number | null, hides: 0, restore: () => {} };
    const update = releaseBootSplash({
      now: () => t,
      setTimer: (fn, ms) => void timers.push({ at: t + ms, fn }),
      isBusy: () => state.busy,
      onRestore: (fn) => {
        state.restore = fn;
      },
      hide: () => {
        state.hides++;
        state.hiddenAt ??= t;
      },
    });
    /** Advance to `to`, firing due timers in order. */
    const advance = (to: number) => {
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > to) break;
        timers.shift();
        t = Math.max(t, next.at);
        next.fn();
      }
      t = to;
    };
    const setBusy = (b: boolean) => {
      state.busy = b;
      update();
    };
    return { state, advance, setBusy };
  }

  it('is up for the minimum time even when the app and its data are ready at once', () => {
    const h = harness(300, false);
    h.advance(SPLASH_MIN_MS - 1);
    expect(h.state.hiddenAt).toBeNull();
    h.advance(SPLASH_MAX_MS + 1000);
    expect(h.state.hiddenAt).toBe(SPLASH_MIN_MS);
    expect(h.state.hides).toBe(1); // the cap timer firing later changes nothing
  });

  it('counts time spent loading: a hydration past the minimum hides after the idle window only', () => {
    const h = harness(2500, false);
    h.advance(2500 + SPLASH_IDLE_MS + 10);
    expect(h.state.hiddenAt).toBe(2500 + SPLASH_IDLE_MS);
  });

  it('waits for the first screen’s queries to settle (success or error), then a short idle window', () => {
    const h = harness(300, true);
    h.advance(1000);
    h.setBusy(false); // e.g. `me` answered…
    h.advance(1050);
    h.setBusy(true); // …and the screen's own queries start right after
    h.advance(2600);
    expect(h.state.hiddenAt).toBeNull(); // past the minimum, still loading
    h.setBusy(false);
    h.advance(2600 + SPLASH_IDLE_MS - 1);
    expect(h.state.hiddenAt).toBeNull();
    h.advance(3000);
    expect(h.state.hiddenAt).toBe(2600 + SPLASH_IDLE_MS);
  });

  it('a fetch that starts inside the idle window holds it again', () => {
    const h = harness(1700, false);
    h.advance(1820);
    h.setBusy(true); // a lazily loaded part of the screen asks for its data
    h.advance(2400);
    expect(h.state.hiddenAt).toBeNull();
    h.setBusy(false);
    h.advance(3000);
    expect(h.state.hiddenAt).toBe(2400 + SPLASH_IDLE_MS);
  });

  it('never holds past the maximum while the API is slow', () => {
    const h = harness(300, true);
    h.advance(SPLASH_MAX_MS - 1);
    expect(h.state.hiddenAt).toBeNull();
    h.advance(SPLASH_MAX_MS + 1);
    expect(h.state.hiddenAt).toBe(SPLASH_MAX_MS);
    expect(SPLASH_MAX_MS).toBeLessThan(8000); // below the CSS safety hide
  });

  it('a hydration already past the maximum hides at once', () => {
    const h = harness(SPLASH_MAX_MS + 200, true);
    expect(h.state.hiddenAt).toBe(SPLASH_MAX_MS + 200);
  });

  it('a back/forward-cache restore hides at once, without the minimum, and only once', () => {
    const h = harness(300, false);
    h.advance(600);
    h.state.restore();
    expect(h.state.hiddenAt).toBe(600);
    h.advance(10_000);
    h.setBusy(true);
    h.setBusy(false);
    h.state.restore();
    expect(h.state.hides).toBe(1);
  });
});
