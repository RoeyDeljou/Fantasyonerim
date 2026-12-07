import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface VercelConfig {
  rewrites: { source: string; destination: string }[];
  headers: { source: string; headers: { key: string; value: string }[] }[];
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const vercel = JSON.parse(readFileSync(resolve(ROOT, 'vercel.json'), 'utf8')) as VercelConfig;

/** The share picture draws FPL photos on a canvas: they must come same-origin (`/fplimg/`), or the canvas is tainted. */
describe('vercel.json: /fplimg proxy for the share image', () => {
  it('rewrites to the FPL image CDN', () => {
    expect(vercel.rewrites).toContainEqual({
      source: '/fplimg/:path*',
      destination: 'https://resources.premierleague.com/:path*',
    });
  });
  it('the header source uses the proven `(.*)` form, the rewrite the plain :path* form', () => {
    // Vercel rejects header sources with any other regex characters and then skips every deploy.
    expect(vercel.headers.filter((h) => h.source.startsWith('/fplimg')).map((h) => h.source)).toEqual([
      '/fplimg/(.*)',
    ]);
    expect(vercel.rewrites.filter((r) => r.source.startsWith('/fplimg')).map((r) => r.source)).toEqual([
      '/fplimg/:path*',
    ]);
  });
  it('has long cache headers with rewrite caching on', () => {
    const rule = vercel.headers.find((h) => h.source === '/fplimg/(.*)');
    const header = (k: string) =>
      rule?.headers.find((h) => h.key.toLowerCase() === k.toLowerCase())?.value ?? '';
    expect(header('x-vercel-enable-rewrite-caching')).toBe('1');
    expect(header('Cache-Control')).toMatch(/max-age=31536000/);
    expect(header('CDN-Cache-Control')).toMatch(/max-age=\d{6,}/);
  });
});

/** League profile photos (entryId → URL) are public JSON: read through the same-origin CDN like /v1/config. */
describe('vercel.json: /cdn/v1/league/avatars through the edge cache', () => {
  const API = 'https://fantasyonerim-api.onrender.com/v1/league/avatars';
  it('rewrites both the slash-less and the trailing-slash form to the API', () => {
    expect(vercel.rewrites).toContainEqual({ source: '/cdn/v1/league/avatars', destination: API });
    expect(vercel.rewrites).toContainEqual({ source: '/cdn/v1/league/avatars/', destination: API });
  });
  it('uses the same plain header sources as the proven /cdn/v1/config pair (no regex)', () => {
    const forms = (prefix: string) =>
      vercel.headers.filter((h) => h.source.startsWith(prefix)).map((h) => h.source.slice(prefix.length));
    expect(forms('/cdn/v1/league/avatars')).toEqual(forms('/cdn/v1/config'));
    expect(forms('/cdn/v1/league/avatars')).toEqual(['', '/']);
  });
  it('caches 60 s at the edge with rewrite caching on', () => {
    for (const source of ['/cdn/v1/league/avatars', '/cdn/v1/league/avatars/']) {
      const rule = vercel.headers.find((h) => h.source === source);
      const header = (k: string) => rule?.headers.find((h) => h.key === k)?.value;
      expect(header('CDN-Cache-Control')).toBe('public, max-age=60, stale-while-revalidate=120');
      expect(header('x-vercel-enable-rewrite-caching')).toBe('1');
    }
  });
});

/**
 * FPL Lad's "Ask Alfie" widget (components/assistant/, docs/INTEGRATIONS.md) loads their script from fpl-lad.com and
 * signs visitors in with Google in a POPUP. `Cross-Origin-Opener-Policy: same-origin` would cut the popup off from
 * its opener (the sign-in never completes), and a Content-Security-Policy without their host in script-src / frame-src
 * would block the script and the in-app panel's iframe. If a CSP is ever added, it must allow fpl-lad.com.
 */
describe('vercel.json: nothing blocks the FPL Lad widget', () => {
  const all = vercel.headers.flatMap((h) => h.headers.map((x) => ({ source: h.source, ...x })));
  const named = (k: string) => all.filter((h) => h.key.toLowerCase() === k.toLowerCase());
  it('no Cross-Origin-Opener-Policy: same-origin (Google sign-in popup)', () => {
    expect(named('Cross-Origin-Opener-Policy').filter((h) => /^\s*same-origin\s*$/i.test(h.value))).toEqual(
      [],
    );
  });
  it('no Content-Security-Policy that would block their script or iframe', () => {
    for (const h of named('Content-Security-Policy')) {
      expect(h.value).toMatch(/fpl-lad\.com/);
    }
  });
  it('no Cross-Origin-Embedder-Policy: require-corp (would block their cross-origin iframe/script)', () => {
    expect(named('Cross-Origin-Embedder-Policy').filter((h) => /require-corp/i.test(h.value))).toEqual([]);
  });
});

/**
 * The B2 media bucket also holds the API's encrypted database backups (`backups/`) and its encrypted boot snapshot
 * (`snapshots/`, docs/PERFORMANCE.md "Boot snapshot"): never served through our site.
 */
describe('vercel.json: /media/backups and /media/snapshots are blocked', () => {
  it.each(['/media/backups/:path*', '/media/snapshots/:path*'])(
    'rewrites %s to the static not-found page, BEFORE the /media proxy (first match wins)',
    (source) => {
      const sources = vercel.rewrites.map((r) => r.source);
      const block = sources.indexOf(source);
      const proxy = sources.indexOf('/media/:path*');
      expect(block).toBeGreaterThanOrEqual(0);
      expect(proxy).toBeGreaterThan(block);
      // The static export writes the not-found page to out/404.html (trailingSlash also writes out/404/index.html).
      expect(vercel.rewrites[block]?.destination).toBe('/404.html');
    },
  );
  it('only uses source forms Vercel is proven to accept (plain :path* rewrites, the existing header forms)', () => {
    expect(vercel.rewrites.filter((r) => r.source.startsWith('/media')).map((r) => r.source)).toEqual([
      '/media/backups/:path*',
      '/media/snapshots/:path*',
      '/media/:path*',
    ]);
    expect(vercel.headers.filter((h) => h.source.startsWith('/media')).map((h) => h.source)).toEqual([
      '/media/uploads/(.*)',
      '/media/((?!uploads/).*)',
    ]);
  });
});

/**
 * Community uploads and avatars get a new unique key per upload, and deleted/moderated content leaves API responses
 * at once: a short TTL only re-fetches from B2 (free tier ~2,500 downloads/day). A removed photo stays reachable by
 * its direct URL for at most a day.
 */
describe('vercel.json: /media/uploads cache', () => {
  const rule = vercel.headers.find((h) => h.source === '/media/uploads/(.*)');
  const header = (k: string) => rule?.headers.find((h) => h.key.toLowerCase() === k.toLowerCase())?.value;
  it('1 h in browsers, 1 day in the CDN, with rewrite caching on', () => {
    expect(header('Cache-Control')).toBe('public, max-age=3600, s-maxage=86400');
    expect(header('CDN-Cache-Control')).toBe('public, max-age=86400');
    expect(header('x-vercel-enable-rewrite-caching')).toBe('1');
  });
});
