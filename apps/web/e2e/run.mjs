/* global document, window, navigator, caches, Event, PromiseRejectionEvent, getComputedStyle, fetch, btoa, PageTransitionEvent, MutationObserver, performance */
// End-to-end suite for the web app: real apps/api (FPL_MODE=demo) + the static export, driven by Playwright.
//
//   npm run e2e -w @fant/web
//
// What it does (see apps/web/README.md):
//   1. recreates a dedicated Postgres database (fantasyonerim_e2e) and runs `prisma migrate deploy`
//   2. builds the static export into apps/web/out/.e2e with NEXT_PUBLIC_API_URL pointing at the e2e API
//      (+ a production-like copy in out/.e2e-cdn with the Vercel `/cdn/` JSON paths on, served one port up)
//   3. boots apps/api on :4100 in demo mode (offline, deterministic FPL data) and serves the export on :5100
//   4. runs the user journeys below at a 390×844 phone viewport and fails on any unexpected console error
//
// Env overrides: E2E_DB_NAME, E2E_DATABASE_URL, E2E_API_PORT, E2E_WEB_PORT, E2E_SKIP_BUILD=1, E2E_SKIP_DB_RESET=1, E2E_HEADED=1,
// E2E_ONLY_SPLASH=1 (register, then only the launch-splash journeys; E2E_SPLASH_SHOTS=<dir> saves its first paint),
// E2E_ONLY_UPDATES=1 (register, then only the app-update journeys), E2E_ONLY_ROUNDUP=1 (register, then only the
// Gameweek Roundup + Season Captain Battle + captain-tag journeys; E2E_SEASON_SHOTS=<dir> saves the season / tag screenshots; E2E_ROUNDUP_SHOTS=<dir> saves their phone screenshots), E2E_DEBUG_DIR=<dir> (screenshot + text of every
// open page when a journey fails), E2E_ONLY_TABBAR=1 (register, set the league via the API, then only the tab-bar
// journeys; E2E_TABBAR_SHOTS=<dir> saves the dark Hebrew Table screenshots), E2E_ONLY_AVATAR=1 (register, set the
// league via the API, then only the profile-photo journeys; E2E_AVATAR_SHOTS=<dir> saves their phone screenshots),
// E2E_ONLY_ALFIE=1 (register, set the league via the API, then only the "Ask Alfie" assistant journeys;
// E2E_ALFIE_SHOTS=<dir> saves their screenshots), E2E_ONLY_OUTAGE=1 (register, then only the database-outage journeys;
// E2E_OUTAGE_SHOTS=<dir> saves their phone screenshots), E2E_ONLY_VERSIONS=1 (register, then only the "download only
// when changed" + admin database-usage journeys; E2E_DBUSAGE_SHOTS=<dir> saves the usage card in he/en × light/dark).
// The tab-bar check also runs in Playwright WebKit when its browser is installed (skipped with a log line otherwise).
import { spawn, spawnSync } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright'); // globally installed; not a dependency of the repo

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(WEB_DIR, '../..');
const API_DIR = path.join(ROOT, 'apps/api');
const DIST = 'out/.e2e';
const API_PORT = Number(process.env.E2E_API_PORT ?? 4100);
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5100);
const API = `http://localhost:${API_PORT}`;
const WEB = `http://localhost:${WEB_PORT}`;
// A second, production-like copy of the export (built with the Vercel CDN paths on: FANT_CDN_JSON=1) served one
// port up, with `/cdn/*` proxied to the API like vercel.json's rewrite.
const CDN_DIST = 'out/.e2e-cdn';
const WEB_CDN_PORT = WEB_PORT + 1;
const WEB_CDN = `http://localhost:${WEB_CDN_PORT}`;
// Parallel runs (several agents / CI jobs on one Postgres) each pick their own: E2E_DB_NAME=fantasyonerim_e2e_web
const DB_NAME = process.env.E2E_DB_NAME ?? 'fantasyonerim_e2e';
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? `postgresql://fant:fant@localhost:5432/${DB_NAME}`;
const ADMIN = { username: 'e2e-admin', password: 'e2e-admin-password' };
const DEMO = {
  tripleCaptain: '1000003',
  normal: '1000001',
  vice: '1000002',
  league: '314159',
  // fresh fans for the admin-invite journeys
  host: '1000004',
  reuser: '1000005',
  redeemer: '1000006',
  lateInvitee: '1000007',
};

const log = (...a) => console.warn('[e2e]', ...a);

/** Sign-up needs an email (it signs the account back in with the Team ID). Unique per account in a run. */
const EMAIL = {
  tester: 'e2e.tester@example.com',
  second: 'e2e.second@example.com',
  guest: 'e2e.guest@example.com',
};
let emailSeq = 0;
const freshEmail = (tag) => `e2e.${tag}.${++emailSeq}@example.com`;
/** The onboarding email field (exact: other labels contain the word too). */
const emailField = (p) => p.getByLabel('אימייל', { exact: true });

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`);
}

// ---------- 1. database ----------
function resetDatabase() {
  if (process.env.E2E_SKIP_DB_RESET) return;
  log(`recreating database ${DB_NAME}`);
  const asPostgres = (args) => spawnSync('sudo', ['-n', '-u', 'postgres', ...args], { stdio: 'inherit' });
  let r = asPostgres(['dropdb', '--if-exists', DB_NAME]);
  if (r.status === 0) r = asPostgres(['createdb', '-O', 'fant', DB_NAME]);
  if (r.status !== 0) {
    // No sudo: fall back to the connection user (needs CREATEDB).
    spawnSync('dropdb', ['--if-exists', '-h', 'localhost', '-U', 'fant', DB_NAME], { stdio: 'inherit' });
    run('createdb', ['-h', 'localhost', '-U', 'fant', DB_NAME], {
      env: { ...process.env, PGPASSWORD: 'fant' },
    });
  }
  run('npx', ['prisma', 'migrate', 'deploy'], { cwd: API_DIR, env: { ...process.env, DATABASE_URL } });
}

// News fixtures: the content jobs are disabled in e2e (no network), so the feed is seeded straight into the
// throwaway database — three real-looking episodes (both links / Apple only / not on the platforms yet) and
// one unexpired Instagram story whose media is served by the static export itself.
const EP = {
  both: {
    id: 'e2e_ep62',
    title: "פרק 62 - אין צ'יפים, נגמרו הצ'יפים",
    spotify: 'https://open.spotify.com/episode/e2e62',
    apple: 'https://podcasts.apple.com/il/podcast/id1819558192?i=1000000062',
  },
  apple: {
    id: 'e2e_ep61',
    title: 'פרק 61 - לגרוס את כולם',
    apple: 'https://podcasts.apple.com/il/podcast/id1819558192?i=1000000061',
  },
  none: { id: 'e2e_ep63', title: 'פרק 63 - עוד לא בפלטפורמות' },
};
function seedNews() {
  const links = (l) =>
    `'${JSON.stringify({ spotify: l.spotify ?? null, apple: l.apple ?? null, instagram: l.instagram ?? null, x: null, audio: 'https://example.invalid/a.mp3' })}'`;
  const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const ep = (e, n, hoursAgo) =>
    `(${q(e.id)}, ${q('e2e-' + e.id)}, 'podcast', ${q(e.title)}, 'תיאור הפרק — e2e', ${links(e)}, '{"episodeNumber":${n},"seasonNumber":null,"durationSec":4403}', now() - interval '${hoursAgo} hours', NULL, now())`;
  const sql = `
    INSERT INTO "NewsItem"(id,"dedupeKey",source,title,text,links,podcast,"publishedAt","expiresAt","updatedAt") VALUES
    ${ep(EP.none, 63, 1)}, ${ep(EP.both, 62, 30)}, ${ep(EP.apple, 61, 200)},
    ('e2e_story', 'e2e-story', 'instagram_story', NULL, NULL, ${links({ instagram: 'https://www.instagram.com/stories/fantasyonerimfpl/' })}, NULL, now() - interval '2 hours', now() + interval '22 hours', now());
    INSERT INTO "NewsMedia"(id,"itemId","order",kind,url,"posterUrl",width,height,"sourceUrl") VALUES
    ('e2e_story_m', 'e2e_story', 0, 'image', '${WEB}/icons/icon-512.png', NULL, 512, 512, 'e2e');`;
  run('psql', [DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql]);
}

// YouTube fixtures. apps/api (demo mode) doesn't serve YouTube items yet, so they are injected into the user
// context's GET /v1/news responses (first page only) — the episode gets a YouTube link, plus one Short and one
// regular video. Real data: Shorts thumbnails are 1080×1920, videos 1280×720.
const YT = {
  episodeUrl: 'https://www.youtube.com/watch?v=zDzFZbqJUa0',
  short: { id: 'e2e_yt_short', videoId: 'uf2qPDejzuk', url: 'https://www.youtube.com/shorts/uf2qPDejzuk' },
  video: { id: 'e2e_yt_video', videoId: 'zDzFZbqJUa0', url: 'https://www.youtube.com/watch?v=zDzFZbqJUa0' },
};
function ytItem(source, v, title, hoursAgo, w, h) {
  return {
    id: v.id,
    source,
    title,
    text: null,
    media: [{ kind: 'image', url: `${WEB}/icons/icon-512.png`, posterUrl: null, width: w, height: h }],
    links: { spotify: null, apple: null, instagram: null, x: null, youtube: v.url, audio: null, web: null },
    podcast: null,
    publishedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
    expiresAt: null,
  };
}
async function injectYouTube(ctx) {
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/news',
    async (r) => {
      const params = new URL(r.request().url()).searchParams;
      if (r.request().method() !== 'GET' || params.get('cursor')) return r.continue();
      const filter = params.get('filter');
      const res = await r.fetch();
      if (res.status() === 304) return r.fulfill({ response: res }); // conditional GET: the app keeps its copy
      const body = await res.json();
      const items = body.items.map((i) =>
        i.id === EP.both.id ? { ...i, links: { ...i.links, youtube: YT.episodeUrl } } : i,
      );
      const extra = [
        ytItem(
          'youtube_short',
          YT.short,
          'שורט e2e: הקפטן של השבוע ומה עושים עם הצ׳יפים שנשארו לנו עד סוף העונה',
          3,
          1080,
          1920,
        ),
        ytItem('youtube_video', YT.video, 'סרטון e2e', 50, 1280, 720),
      ];
      const want = { shorts: 'youtube_short', videos: 'youtube_video' }[filter ?? ''];
      items.push(...extra.filter((i) => !filter || i.source === want));
      items.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      await r.fulfill({ response: res, json: { ...body, items } });
    },
  );
  // The injected items make "Shorts" and "Videos" non-empty, so their chips are listed too.
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/news/filters',
    async (r) => {
      const res = await r.fetch();
      if (res.status() === 304) return r.fulfill({ response: res }); // conditional GET: the app keeps its copy
      const body = await res.json();
      const have = new Set([...body.filters, 'shorts', 'videos']);
      const order = ['episodes', 'shorts', 'videos', 'instagram', 'x', 'updates'];
      await r.fulfill({ response: res, json: { filters: order.filter((f) => have.has(f)) } });
    },
  );
}

/** A throwaway VAPID pair so /v1/push/vapid-public-key answers (P-256, base64url). */
function vapidKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString('base64url'),
    privateKey: ecdh.getPrivateKey().toString('base64url'),
  };
}

// ---------- 2. static build ----------
function buildWeb(dist = DIST, extraEnv = {}) {
  if (process.env.E2E_SKIP_BUILD && existsSync(path.join(WEB_DIR, dist, 'index.html'))) return;
  log(`building static export for e2e (${dist})`);
  const envFile = path.join(WEB_DIR, 'next-env.d.ts');
  const envBackup = existsSync(envFile) ? readFileSync(envFile, 'utf8') : null;
  try {
    run('npx', ['next', 'build'], {
      cwd: WEB_DIR,
      env: {
        ...process.env,
        NEXT_PUBLIC_API_URL: API,
        FANT_E2E_DIST: dist,
        NEXT_TELEMETRY_DISABLED: '1',
        FANT_CDN_JSON: '0',
        VERCEL: '',
        ...extraEnv,
      },
    });
    // the same post-build step as `npm run build` (version.json + build-stamped sw.js)
    run('node', ['scripts/stamp-build.mjs', dist], { cwd: WEB_DIR });
  } finally {
    if (envBackup !== null) writeFileSync(envFile, envBackup);
  }
}

// ---------- 3. servers ----------
async function waitFor(url, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const res = await globalThis.fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${url}`);
}

const VAPID = vapidKeys();
// Uploaded community photos land here (LocalDiskMediaStore, served by the e2e API under /media/*).
const MEDIA_DIR = mkdtempSync(path.join(tmpdir(), 'fant-e2e-media-'));

/** A small valid RGB PNG (gradient), generated in-process so the suite needs no fixture files. */
function makePng(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = 61 + Math.round((x / width) * 138); // purple → mint
      raw[row + 2 + x * 3] = 24 + Math.round((y / height) * 215);
      raw[row + 3 + x * 3] = 91 + Math.round((x / width) * 122);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function startApi() {
  log(`starting apps/api (demo) on ${API}`);
  const child = spawn('npx', ['tsx', 'src/server.ts'], {
    cwd: API_DIR,
    detached: true, // own process group, so the whole npx → tsx → node tree is stopped at the end
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DATABASE_URL,
      PORT: String(API_PORT),
      HOST: '127.0.0.1',
      FPL_MODE: 'demo',
      CORS_ORIGINS: `${WEB},${WEB_CDN}`,
      ADMIN_BOOTSTRAP_USERNAME: ADMIN.username,
      ADMIN_BOOTSTRAP_PASSWORD: ADMIN.password,
      SECRETS_KEY: randomBytes(32).toString('base64'),
      JOBS_ENABLED: 'false', // no network in e2e: News is seeded (seedNews)
      VAPID_PUBLIC_KEY: VAPID.publicKey,
      VAPID_PRIVATE_KEY: VAPID.privateKey,
      VAPID_SUBJECT: 'mailto:e2e@example.com',
      API_PUBLIC_URL: API,
      WEB_APP_URL: WEB, // admin invite links point at the e2e web app
      MEDIA_STORE: 'local',
      MEDIA_DIR,
      LOG_LEVEL: 'warn',
    },
  });
  return child;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.woff2': 'font/woff2',
};

/**
 * "Deploy" simulation for the update journeys: while set, every text file is served with the build id `from`
 * replaced by `to` — HTML (<html data-build>), version.json and a byte-different sw.js, i.e. what a new deploy looks
 * like to an installed app, without a second `next build`.
 */
const deploy = { from: null, to: null };
/** Requests the production-like copy sent to its `/cdn/*` proxy. */
const cdnHits = [];
const SWAPPED = new Set(['.html', '.js', '.txt', '.json']);

function startStatic(dist = DIST, port = WEB_PORT, cdnProxy = false) {
  const root = path.join(WEB_DIR, dist);
  const server = createServer(async (req, res) => {
    // vercel.json's `/cdn/*` rewrite: the API's public JSON, fetched server-side (no browser headers forwarded).
    if (cdnProxy && (req.url ?? '').startsWith('/cdn/')) {
      cdnHits.push({ path: req.url, authorization: req.headers.authorization ?? null });
      try {
        // like vercel.json: `/cdn/v1/config/` → API `/v1/config`
        const upstream = await globalThis.fetch(
          API + (req.url ?? '').slice('/cdn'.length).replace(/\/(?=$|\?)/, ''),
        );
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'cache-control': 'public, max-age=0, s-maxage=30',
        });
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch {
        res.writeHead(502);
        res.end();
      }
      return;
    }
    let file = path.join(root, decodeURIComponent(new URL(req.url ?? '/', WEB).pathname));
    try {
      if ((await stat(file)).isDirectory()) file = path.join(file, 'index.html');
    } catch {
      // fall through to 404
    }
    try {
      let data = await readFile(file);
      const ext = path.extname(file);
      if (deploy.from && deploy.to && SWAPPED.has(ext)) {
        data = Buffer.from(data.toString('utf8').replaceAll(deploy.from, deploy.to));
      }
      res.writeHead(200, {
        'content-type': TYPES[ext] ?? 'application/octet-stream',
        // like vercel.json: the update check and the worker are never served from the HTTP cache
        ...(file.endsWith('version.json') ? { 'cache-control': 'no-store, max-age=0' } : {}),
        ...(file.endsWith('sw.js') ? { 'cache-control': 'no-cache' } : {}),
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end(await readFile(path.join(root, '404.html')).catch(() => 'not found'));
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ---------- 4. journeys ----------
const results = [];
const consoleErrors = [];

async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    log(`✓ ${name}`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) });
    log(`✗ ${name}\n    ${e instanceof Error ? e.message.split('\n')[0] : e}`);
    // Where it failed (the journey line in this file), for a quick look at the log.
    const at = e instanceof Error ? (e.stack ?? '').split('\n').find((l) => l.includes('run.mjs')) : null;
    if (at) log(`    ${at.trim()}`);
    if (process.env.E2E_DEBUG_DIR && globalThis.__browser) {
      let n = 0;
      for (const c of globalThis.__browser.contexts())
        for (const pg of c.pages()) {
          n++;
          await pg.screenshot({ path: `${process.env.E2E_DEBUG_DIR}/fail-${n}.png` }).catch(() => {});
          log(`    page ${n}: ${pg.url()}`);
          log(
            `    ${(await pg.evaluate(() => document.body.innerText.slice(0, 300)).catch(() => '?')).replace(/\n/g, ' | ')}`,
          );
        }
    }
    throw e;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** Polls a Node-side condition (e.g. recorded requests) until it holds. */
async function waitUntil(cond, what, ms = 15_000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Console errors we provoke on purpose (wrong code, denied admin…) are expected 4xx resource loads. */
function watch(page, tag) {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (/Failed to load resource: the server responded with a status of 4\d\d/.test(text)) return;
    if (/resources\.premierleague\.com|fantasy\.premierleague\.com/.test(m.location().url)) return; // CDN images
    // Headless Chromium runs every context incognito, where pushManager.subscribe() is unsupported by design.
    if (/does not support the Push API in incognito mode/.test(text)) return;
    consoleErrors.push(`${tag}: ${text}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${tag}: ${e.message}`));
}

// ---------- push mock ----------
// Headless Chromium has no push service, so PushManager is replaced in-page: getSubscription()/subscribe() return a
// fake subscription that `globalThis.__push` controls (set `.sub = null` to simulate the browser dropping it).
// Options: permission ('granted' | 'denied' | 'default'), standalone (navigator.standalone for iOS UAs).
function pushMock({ permission = 'granted', standalone } = {}) {
  const state = { sub: null, subscribes: 0, unsubscribes: 0, n: 0 };
  globalThis.__push = state;
  const make = (key) => {
    state.n += 1;
    const endpoint = `https://push.example.test/sub/${state.n}-${Math.random().toString(36).slice(2)}`;
    const sub = {
      endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: key },
      toJSON: () => ({
        endpoint,
        expirationTime: null,
        keys: { p256dh: 'BPmockp256dhKeyForE2eTests000000', auth: 'mockAuth1234' },
      }),
      unsubscribe: async () => {
        state.unsubscribes += 1;
        if (state.sub === sub) state.sub = null;
        return true;
      },
      getKey: () => null,
    };
    return sub;
  };
  if (globalThis.PushManager) {
    globalThis.PushManager.prototype.getSubscription = async function () {
      return state.sub;
    };
    globalThis.PushManager.prototype.subscribe = async function (opts) {
      state.subscribes += 1;
      const k = opts.applicationServerKey;
      const buf = k instanceof ArrayBuffer ? k.slice(0) : new Uint8Array(k).buffer.slice(0);
      state.sub = make(buf);
      return state.sub;
    };
    globalThis.PushManager.prototype.permissionState = async () => permission;
  }
  if (globalThis.Notification) {
    Object.defineProperty(globalThis.Notification, 'permission', { get: () => permission });
    globalThis.Notification.requestPermission = async () => permission;
  }
  const query = globalThis.navigator.permissions.query.bind(globalThis.navigator.permissions);
  globalThis.navigator.permissions.query = (d) =>
    d && d.name === 'notifications'
      ? Promise.resolve({ state: permission === 'default' ? 'prompt' : permission })
      : query(d);
  if (standalone !== undefined)
    Object.defineProperty(globalThis.navigator, 'standalone', { get: () => standalone });
}

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

/** A context signed in with `token`, the push mock installed, and POST /v1/push/subscriptions recorded. */
async function pushContext(browser, token, mock, opts = {}) {
  const ctx = await newContext(browser, opts);
  await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
  await ctx.addInitScript(pushMock, mock);
  const posted = [];
  await ctx.route(`${API}/v1/push/subscriptions`, async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    posted.push(JSON.parse(r.request().postData() ?? '{}').endpoint);
    await r.fulfill({ status: 204, headers: { 'access-control-allow-origin': WEB } });
  });
  return { ctx, posted };
}

const json = (body, status = 200) => ({
  status,
  contentType: 'application/json',
  headers: { 'access-control-allow-origin': WEB },
  body: JSON.stringify(body),
});

async function newContext(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'he-IL', ...opts });
  // Image CDNs are irrelevant to behaviour and may be unreachable in CI.
  await ctx.route(/premierleague\.com/, (r) => r.abort());
  // The API's player-photo route (share poster) proxies that CDN: answer "no photo" so the initials are drawn.
  await ctx.route(
    (u) => u.origin === API && u.pathname.startsWith('/v1/fpl/photo/'),
    (r) => r.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' }),
  );
  // Listening happens on Spotify / Apple: their pages are never loaded in e2e, only the navigation is checked.
  await ctx.route(
    /open\.spotify\.com|podcasts\.apple\.com|instagram\.com|youtube\.com\/(watch|shorts)/,
    (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>external</title>' }),
  );
  // The inline player: the embed URL is asserted, the real player isn't loaded.
  await ctx.route(/youtube-nocookie\.com|ytimg\.com/, (r) =>
    r.fulfill({ status: 200, contentType: 'text/html', body: '<title>youtube embed</title>' }),
  );
  return ctx;
}

async function noHorizontalScroll(page, where) {
  // The page, and on the tabs the shell's content scroller (the only thing that scrolls there, lib/scroller.ts).
  const { sw, cw, ssw, scw } = await page.evaluate(() => {
    const sc = document.querySelector('[data-app-scroller]');
    return {
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
      ssw: sc?.scrollWidth ?? 0,
      scw: sc?.clientWidth ?? 0,
    };
  });
  assert(sw <= cw, `${where}: horizontal scroll (${sw} > ${cw})`);
  assert(ssw <= scw, `${where}: horizontal scroll in the content (${ssw} > ${scw})`);
}

/** Scrolls the tab shell's content area (the document never scrolls on the tabs). */
async function scrollContent(page, top) {
  await page.evaluate((y) => {
    const sc = document.querySelector('[data-app-scroller]');
    if (!sc) throw new Error('no app scroller');
    sc.scrollTop = y === 'end' ? sc.scrollHeight : y;
  }, top);
}

/** Opens an admin collapsible card (a no-op when it is already open) and returns it. */
async function openCard(page, id) {
  const card = page.locator(`[data-testid=admin-card][data-card="${id}"]`);
  await card.waitFor();
  if ((await card.getAttribute('data-open')) !== 'true') {
    const toggle = card.getByTestId('card-toggle').first();
    assert((await toggle.getAttribute('aria-expanded')) === 'false', `${id}: aria-expanded before opening`);
    await toggle.click();
  }
  await page.locator(`[data-testid=admin-card][data-card="${id}"][data-open=true]`).waitFor();
  return card;
}

/** The queries kept on this device (lib/persist.ts), as key strings like "news,feed". */
async function persistedKeys(page) {
  return page.evaluate(() => {
    const raw = globalThis.localStorage.getItem('fant.queryCache');
    if (!raw) return [];
    try {
      return JSON.parse(raw).clientState.queries.map((q) => q.queryKey.join(','));
    } catch {
      return ['<unparseable>'];
    }
  });
}
/** Anything tied to the signed-in user. */
const PRIVATE_KEY = /^(me|fpl,(entry|picks|live)|community|league)/;

/** Every API call answers `ms` late (a sleeping API waking up). */
async function slowApi(page, ms) {
  await page.route(`${API}/**`, async (r) => {
    await sleep(ms);
    await r.continue().catch(() => {}); // the page may have navigated away meanwhile
  });
}

/**
 * A 150-manager league in pages of 50 (standings + live) built from the demo's first page, with the e2e fan
 * (DEMO.tripleCaptain) at official rank 114 / live rank 112 when `rank` is set, and GET /v1/league/position
 * answering `{ page, rank }`.
 */
async function bigLeague(ctx, { page, rank }) {
  const me = Number(DEMO.tripleCaptain);
  const synth = async (r, live) => {
    const res = await r.fetch({
      url: r
        .request()
        .url()
        .replace(/page=\d+/, 'page=1'),
    });
    const body = await res.json();
    const n = Number(new URL(r.request().url()).searchParams.get('page') ?? '1');
    const rows = Array.from({ length: 50 }, (_, i) => {
      const pos = (n - 1) * 50 + i + 1;
      const src = body.rows[i % body.rows.length];
      const mine = rank !== null && pos === rank;
      const entryId = mine ? me : pos === 1 && src.entryId !== me ? src.entryId : 3000000 + pos;
      const common = {
        ...src,
        entryId,
        entryName: mine ? src.entryName : `Team ${pos}`,
        managerName: `Manager ${pos}`,
      };
      return live
        ? { ...common, liveRank: mine ? rank - 2 : pos, officialRank: pos }
        : { ...common, rank: pos, lastRank: pos };
    });
    await r.fulfill({ response: res, json: { ...body, page: n, hasNext: n < 3, rows } });
  };
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/league/standings',
    (r) => synth(r, false),
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/league/live',
    (r) => synth(r, true),
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/league/position',
    (r) => r.fulfill(json({ entryId: me, page, rank, member: page !== null })),
  );
}

/** The podcast league's invite (what the API serves once an admin set the code). */
const LEAGUE_JOIN = { code: 'KJJGKB', url: 'https://fantasy.premierleague.com/leagues/auto-join/KJJGKB' };

/** GET /v1/config with the league invite set; `position` (if given) answers GET /v1/league/position. */
async function joinLeagueRoutes(ctx, position) {
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/config',
    async (r) => {
      const res = await r.fetch();
      if (res.status() === 304) return r.fulfill({ response: res }); // conditional GET: the app keeps its copy
      await r.fulfill({ response: res, json: { ...(await res.json()), leagueJoin: LEAGUE_JOIN } });
    },
  );
  if (position)
    await ctx.route(
      (u) => u.origin === API && u.pathname === '/v1/league/position',
      (r) => r.fulfill(json(position())),
    );
}

async function journeys(browser) {
  const user = await newContext(browser);
  await injectYouTube(user);
  const page = await user.newPage();
  watch(page, 'user');
  const leagueCalls = [];
  page.on('request', (r) => {
    if (r.url().startsWith(`${API}/v1/league/`)) leagueCalls.push(r.url());
  });

  await step('register with a name, an email and a Team ID (demo 1000003)', async () => {
    await page.goto(`${WEB}/`);
    await page.waitForURL('**/onboarding/');
    await page.getByRole('button', { name: 'בואו נתחיל' }).click();
    await page.getByLabel('איך לקרוא לכם?').fill('E2E Tester');
    // A bad email is caught on the field before anything is sent.
    await emailField(page).fill('not-an-email');
    await page.getByLabel('Team ID של FPL').fill(DEMO.tripleCaptain);
    await page.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
    await page.getByText('כתובת אימייל לא תקינה').waitFor();
    const attrs = await emailField(page).evaluate((el) => ({
      type: el.getAttribute('type'),
      autocomplete: el.getAttribute('autocomplete'),
      inputmode: el.getAttribute('inputmode'),
      dir: el.getAttribute('dir'),
    }));
    assert(
      attrs.type === 'email' &&
        attrs.autocomplete === 'email' &&
        attrs.inputmode === 'email' &&
        attrs.dir === 'ltr',
      `email field attributes: ${JSON.stringify(attrs)}`,
    );
    await noHorizontalScroll(page, 'sign-up form with email');
    await emailField(page).fill('  E2E.Tester@Example.com ');
    await page.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
    await page.getByText('זו הקבוצה שלכם?').waitFor();
    await page.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
    // No recovery-code screen any more: straight into the app, the email saved normalized on the account.
    await page.waitForURL('**/news/');
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const me = await (
      await globalThis.fetch(`${API}/v1/me`, { headers: { authorization: `Bearer ${token}` } })
    ).json();
    assert(me.email === EMAIL.tester, `registered email: ${me.email}`);
  });

  await splashJourneys(browser, page);
  if (process.env.E2E_ONLY_SPLASH) {
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_UPDATES) {
    await updateJourneys(user);
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_VOTE) {
    await voteJourneys(browser, page);
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_ALFIE) {
    await setLeagueViaApi(); // the full run sets it in the admin journey first
    await alfieJourneys(browser, page);
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_AVATAR) {
    await setLeagueViaApi(); // the full run sets it in the admin journey first
    await avatarJourneys(browser, page);
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_OUTAGE) {
    await outageJourneys(browser, page);
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_VERSIONS) {
    await versionsJourneys(browser, page);
    await user.close();
    return;
  }

  await roundupJourneys(browser, page);
  await seasonJourneys(browser, page);
  await voteJourneys(browser, page);
  if (process.env.E2E_ONLY_ROUNDUP) {
    await user.close();
    return;
  }

  if (process.env.E2E_ONLY_TABBAR) {
    await setLeagueViaApi(); // the full run sets it in the admin journey first
    await tabBarJourneys(browser, page);
    await user.close();
    return;
  }

  await step(
    'home-screen install keeps the account (iOS copies the cookie jar, not localStorage)',
    async () => {
      const jar = await user.cookies(`${WEB}/handoff/`);
      const handoff = jar.find((c) => c.name === 'fant_handoff');
      assert(handoff !== undefined, `no hand-off cookie: ${jar.map((c) => c.name).join(',')}`);
      assert(handoff.path === '/handoff/', `hand-off cookie must stay on /handoff/, got ${handoff.path}`);
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      assert(decodeURIComponent(handoff.value) === token, 'hand-off cookie mirrors the session');
      // The "home-screen app": empty storage, Safari's cookies copied in.
      const installed = await newContext(browser);
      await installed.addCookies([handoff]);
      const p = await installed.newPage();
      watch(p, 'installed');
      // App, API and /cdn requests never carry it.
      const leaked = [];
      p.on('request', (r) => {
        const cookie = r.headers()['cookie'] ?? '';
        if (cookie.includes('fant_handoff') && !new URL(r.url()).pathname.startsWith('/handoff/'))
          leaked.push(r.url());
      });
      await p.goto(`${WEB}/`);
      await p.waitForURL('**/news/');
      await p.getByRole('link', { name: 'פרופיל והגדרות' }).waitFor();
      assert(
        (await p.evaluate(() => globalThis.localStorage.getItem('fant.token'))) === token,
        'adopted the session',
      );
      assert(leaked.length === 0, `hand-off cookie sent to: ${leaked.join(', ')}`);
      // A fresh device with no hand-off still lands on onboarding (tried once, then never again).
      const fresh = await newContext(browser);
      const f = await fresh.newPage();
      await f.goto(`${WEB}/`);
      await f.waitForURL('**/onboarding/');
      assert(
        (await f.evaluate(() => globalThis.localStorage.getItem('fant.handoff.checked'))) === '1',
        'checked once',
      );
      await fresh.close();
      await installed.close();
    },
  );

  await step(
    'signing up again with a registered Team ID (new email) offers email sign-in, not "email taken"',
    async () => {
      const ctx = await newContext(browser);
      const p = await ctx.newPage();
      watch(p, 'team-conflict');
      await p.goto(`${WEB}/onboarding/`);
      await p.getByRole('button', { name: 'בואו נתחיל' }).click();
      await p.getByLabel('איך לקרוא לכם?').fill('E2E Again');
      await p.getByLabel('אימייל').fill('someone.new@example.test');
      await p.getByLabel('Team ID של FPL').fill(DEMO.tripleCaptain);
      await p.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
      await p.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
      await p.getByText('הקבוצה הזו כבר רשומה').waitFor();
      await ctx.close();
    },
  );

  await step('reload keeps the session', async () => {
    await page.reload();
    await page.waitForURL('**/news/');
    await page.getByRole('link', { name: 'פרופיל והגדרות' }).waitFor();
  });

  await step('News shows the podcast episode cards from the API (no in-app audio)', async () => {
    await page.goto(`${WEB}/news/`);
    await page.locator('[data-testid=news-card][data-source=podcast]').first().waitFor();
    assert((await page.locator('[data-source=podcast]').count()) === 3, 'expected the 3 seeded episodes');
    await page.getByText('פרק 62', { exact: true }).waitFor();
    // The badge shows the number, so the title drops the repeated "פרק 62 -" prefix.
    await page.getByRole('heading', { name: "אין צ'יפים, נגמרו הצ'יפים" }).waitFor();
    await page.getByText('1:13:23').first().waitFor();
    assert(
      (await page.locator('audio').count()) === 0,
      'there must be no <audio> element (listening is on Spotify/Apple)',
    );
    await page.getByTestId('listen-soon').getByText('הפרק יעלה לספוטיפיי ולאפל בקרוב').waitFor();
    await noHorizontalScroll(page, 'news');
  });

  await step(
    '"Listen" opens the Spotify/Apple chooser with the episode links; one link opens directly',
    async () => {
      const card = page.locator('#news-' + EP.both.id);
      await card.getByTestId('listen-button').click();
      const sheet = page.locator('dialog[open] [data-testid=listen-sheet]');
      await sheet.getByText('Spotify').waitFor();
      const hrefs = await sheet.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
      assert(
        hrefs.length === 3 &&
          hrefs[0] === EP.both.spotify &&
          hrefs[1] === EP.both.apple &&
          hrefs[2] === YT.episodeUrl,
        `listen sheet hrefs: ${hrefs.join(', ')}`,
      );
      await page.keyboard.press('Escape');
      // Apple-only episode: no sheet, the Apple URL opens straight away.
      const opened = user.waitForEvent('page');
      await page
        .locator('#news-' + EP.apple.id)
        .getByTestId('listen-button')
        .click();
      const tab = await opened;
      await tab.waitForLoadState('domcontentloaded').catch(() => undefined);
      assert(tab.url() === EP.apple.apple, `opened ${tab.url()}`);
      await tab.close();
      assert(!(await page.locator('dialog[open]').count()), 'no sheet for a single platform');
    },
  );

  await step('episode card shows Spotify, Apple and YouTube buttons that fit at 390px', async () => {
    const buttons = page.locator(`#news-${EP.both.id} [data-testid=platform-buttons] a`);
    const platforms = await buttons.evaluateAll((as) => as.map((a) => a.getAttribute('data-platform')));
    assert(platforms.join(',') === 'spotify,apple,youtube', `platform buttons: ${platforms.join(',')}`);
    const yt = page.locator(`#news-${EP.both.id} [data-platform=youtube]`);
    await yt.getByText('צפייה ביוטיוב').waitFor();
    assert((await yt.getAttribute('href')) === YT.episodeUrl, 'episode YouTube href');
    assert((await yt.getAttribute('target')) === '_blank', 'YouTube opens in a new tab');
    for (const b of await buttons.all()) {
      const box = await b.boundingBox();
      assert(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= 390, 'button fits, 44px tall');
    }
    const opened = user.waitForEvent('page');
    await yt.click();
    const tab = await opened;
    await tab.waitForLoadState('domcontentloaded').catch(() => undefined);
    assert(tab.url() === YT.episodeUrl, `opened ${tab.url()}`);
    await tab.close();
    await noHorizontalScroll(page, 'episode with 3 platforms');
  });

  await step(
    'a YouTube Short is 9:16 and plays inline through the nocookie embed, one at a time',
    async () => {
      const card = page.locator(`#news-${YT.short.id}`);
      await card.scrollIntoViewIfNeeded();
      await card.getByText('YouTube').first().waitFor();
      const player = card.getByTestId('youtube-player');
      const box = await player.boundingBox();
      assert(
        box && Math.abs(box.width / box.height - 9 / 16) < 0.02,
        `short ratio ${box?.width}x${box?.height}`,
      );
      const title = card.getByTestId('youtube-title');
      const th = await title.evaluate((el) => {
        const lh = parseFloat(getComputedStyle(el).lineHeight);
        return { h: el.getBoundingClientRect().height, lh };
      });
      assert(th.h <= th.lh * 2 + 1, `short title clamped to 2 lines (${th.h} > 2×${th.lh})`);
      assert((await page.locator('iframe').count()) === 0, 'no iframe before the tap');
      const open = card.getByTestId('open-in-youtube');
      await open.getByText('פתיחה ביוטיוב').waitFor();
      assert((await open.getAttribute('href')) === YT.short.url, 'short Open in YouTube href');
      await player.click();
      const iframe = card.locator('iframe');
      await iframe.waitFor();
      const src = (await iframe.getAttribute('src')) ?? '';
      assert(
        src === `https://www.youtube-nocookie.com/embed/${YT.short.videoId}?autoplay=1&playsinline=1&rel=0`,
        `short embed src ${src}`,
      );
      const allow = (await iframe.getAttribute('allow')) ?? '';
      assert(
        /autoplay/.test(allow) && /encrypted-media/.test(allow) && /picture-in-picture/.test(allow),
        allow,
      );
      assert((await iframe.getAttribute('allowfullscreen')) !== null, 'allowfullscreen');
      const after = await card.getByTestId('youtube-player').boundingBox();
      assert(after && Math.abs(after.width / after.height - 9 / 16) < 0.02, 'player keeps 9:16');

      // The regular video is 16:9; starting it unloads the Short's iframe.
      const vcard = page.locator(`#news-${YT.video.id}`);
      await vcard.scrollIntoViewIfNeeded();
      const vplayer = vcard.getByTestId('youtube-player');
      const vbox = await vplayer.boundingBox();
      assert(
        vbox && Math.abs(vbox.width / vbox.height - 16 / 9) < 0.03,
        `video ratio ${vbox?.width}x${vbox?.height}`,
      );
      assert(
        (await vcard.getByTestId('open-in-youtube').getAttribute('href')) === YT.video.url,
        'video Open in YouTube href',
      );
      await vplayer.click();
      await vcard.locator('iframe').waitFor();
      assert(
        ((await vcard.locator('iframe').getAttribute('src')) ?? '').includes(`/embed/${YT.video.videoId}?`),
        'video embed src',
      );
      assert((await page.locator('iframe').count()) === 1, 'only one YouTube player at a time');
      assert((await card.locator('iframe').count()) === 0, 'the Short was unloaded');
      await noHorizontalScroll(page, 'news with YouTube');
    },
  );

  await step(
    'filter chips come from /v1/news/filters; Shorts shows only Shorts and survives a reload',
    async () => {
      const filters = await page.request.get(`${API}/v1/news/filters`).then((r) => r.json());
      const row = page.getByTestId('news-filters');
      await row.locator('[data-filter=shorts]').waitFor();
      const chips = await row.locator('button').evaluateAll((bs) => bs.map((b) => b.dataset.filter));
      // page.request bypasses the context routes: the API's own list, plus the two injected YouTube filters.
      const have = new Set([...filters.filters, 'shorts', 'videos']);
      const expected = [
        'all',
        ...['episodes', 'shorts', 'videos', 'instagram', 'x', 'updates'].filter((f) => have.has(f)),
      ];
      assert(
        chips.join(',') === expected.join(','),
        `chips: ${chips.join(',')} (expected ${expected.join(',')})`,
      );
      assert(chips[0] === 'all' && chips.includes('episodes'), `chips: ${chips.join(',')}`);
      assert(
        (await row.locator('[data-filter=all]').getAttribute('aria-pressed')) === 'true',
        'All is the default',
      );
      await row.locator('[data-filter=shorts]').getByText('שורטס').waitFor();
      for (const b of await row.locator('button').all()) {
        const box = await b.boundingBox();
        assert(box && box.height >= 44, 'chip is a 44px touch target');
      }
      // RTL: the row starts at the right edge.
      const first = await row.locator('[data-filter=all]').boundingBox();
      const second = await row.locator('button').nth(1).boundingBox();
      assert(first && second && first.x > second.x, 'RTL chip order runs right-to-left');

      const calls = [];
      const onReq = (r) => {
        const u = new URL(r.url());
        if (u.origin === API && u.pathname === '/v1/news') calls.push(u.searchParams.get('filter'));
      };
      page.on('request', onReq);
      await row.locator('[data-filter=shorts]').click();
      await page.locator(`#news-${YT.short.id}`).waitFor();
      assert(
        (await row.locator('[data-filter=shorts]').getAttribute('aria-pressed')) === 'true',
        'Shorts pressed',
      );
      const sources = await page
        .locator('[data-testid=news-feed] [data-testid=news-card]')
        .evaluateAll((cs) => cs.map((c) => c.getAttribute('data-source')));
      assert(
        sources.length > 0 && sources.every((s) => s === 'youtube_short'),
        `sources: ${sources.join(',')}`,
      );
      assert(calls.includes('shorts'), `/v1/news calls: ${calls.join(',')}`);
      const bg = await row
        .locator('[data-filter=shorts]')
        .evaluate((b) => getComputedStyle(b).backgroundColor);
      assert(bg !== 'rgba(0, 0, 0, 0)', 'selected chip is filled');
      await noHorizontalScroll(page, 'news filtered');

      await page.reload();
      await page.getByTestId('news-filters').locator('[data-filter=shorts][aria-pressed=true]').waitFor();
      await page.locator(`#news-${YT.short.id}`).waitFor();
      assert((await page.locator('[data-source=podcast]').count()) === 0, 'still filtered after reload');
      page.off('request', onReq);

      // Keyboard: arrow moves focus along the row, Enter selects.
      await page.getByTestId('news-filters').locator('[data-filter=all]').focus();
      await page.keyboard.press('ArrowLeft'); // RTL: forward
      const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-filter'));
      assert(focused === chips[1], `focus moved to ${focused}`);
      await page.getByTestId('news-filters').locator('[data-filter=all]').focus();
      await page.keyboard.press('Enter');
      await page.getByTestId('news-filters').locator('[data-filter=all][aria-pressed=true]').waitFor();
      await page.locator('[data-source=podcast]').first().waitFor();
    },
  );

  await step(
    'source badges have their own colours (YouTube red, podcast purple, dark-mode purple)',
    async () => {
      const bgOf = (sel) =>
        page
          .locator(sel)
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundColor);
      const yt = await bgOf(`#news-${YT.short.id} header [data-testid=source-badge]`);
      assert(yt === 'rgb(255, 0, 0)', `YouTube badge ${yt}`);
      const pod = await bgOf(`#news-${EP.both.id} header [data-testid=source-badge]`);
      assert(pod === 'rgb(61, 24, 91)', `podcast badge (light) ${pod}`);
      const glyph = await page
        .locator(`#news-${YT.short.id} header [data-testid=source-badge]`)
        .evaluate((el) => getComputedStyle(el).color);
      assert(glyph === 'rgb(255, 255, 255)', `badge glyph ${glyph}`);
      await page.evaluate(() => globalThis.localStorage.setItem('fant.theme', 'dark'));
      await page.reload();
      await page.locator(`#news-${EP.both.id} header [data-testid=source-badge]`).waitFor();
      const podDark = await bgOf(`#news-${EP.both.id} header [data-testid=source-badge]`);
      assert(podDark === 'rgb(139, 92, 246)', `podcast badge (dark) ${podDark}`);
      await page.evaluate(() => globalThis.localStorage.removeItem('fant.theme'));
      await page.reload();
      await page.locator('[data-source=podcast]').first().waitFor();
    },
  );

  await step('profile header shows the story ring; the viewer opens and marks the story seen', async () => {
    const avatar = page.getByTestId('profile-avatar');
    await page.waitForFunction(
      () => document.querySelector('[data-testid=profile-avatar]')?.getAttribute('data-state') === 'unseen',
    );
    await avatar.click();
    await page.locator('dialog.story[open] [data-testid=story-stage]').waitFor();
    await page.getByRole('link', { name: 'פתיחה באינסטגרם' }).waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(
      () => document.querySelector('[data-testid=profile-avatar]')?.getAttribute('data-state') === 'seen',
    );
  });

  await step('deep link /news/?item= opens the item highlighted at the top', async () => {
    await page.goto(`${WEB}/news/?item=${EP.apple.id}`);
    const hl = page.getByTestId('news-highlighted');
    await hl.getByRole('heading', { name: 'לגרוס את כולם' }).waitFor();
    assert(
      (await page.locator('#news-' + EP.apple.id).count()) === 1,
      'highlighted item must not repeat in the feed',
    );
    await page.goto(`${WEB}/news/?item=does-not-exist`);
    await page.getByText('הפוסט הזה כבר לא זמין.').waitFor();
  });

  await step('Profile → notifications: push state is shown and a preference toggle persists', async () => {
    await user.grantPermissions(['notifications'], { origin: WEB });
    await page.goto(`${WEB}/profile/`);
    const state = page.getByTestId('push-state');
    await page.waitForFunction(() => {
      const v = document.querySelector('[data-testid=push-state]')?.getAttribute('data-state');
      return !!v && v !== 'loading';
    });
    const s0 = await state.getAttribute('data-state');
    assert(s0 === 'disabled' || s0 === 'enabled', `push state ${s0}`);
    if (s0 === 'disabled') {
      // Headless Chromium has no push service: enabling must fail gracefully (message, no crash) or succeed.
      await page.getByRole('button', { name: 'הפעלת התראות' }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid=push-state]')?.getAttribute('data-state') === 'enabled' ||
          !!document.querySelector('[role=alert]'),
      );
    }
    const toggle = page.getByRole('switch', { name: 'תגובות בקהילה' });
    assert((await toggle.getAttribute('aria-checked')) === 'true', 'defaults are all on');
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/v1/me/notification-prefs') && r.request().method() === 'PUT',
    );
    await toggle.click();
    assert((await saved).ok(), 'PUT notification-prefs failed');
    await page.reload();
    await page.getByRole('switch', { name: 'תגובות בקהילה' }).waitFor();
    assert(
      (await page.getByRole('switch', { name: 'תגובות בקהילה' }).getAttribute('aria-checked')) === 'false',
      'community pref did not persist',
    );
    assert(
      (await page.getByRole('switch', { name: 'פרקים ופוסטים חדשים' }).getAttribute('aria-checked')) ===
        'true',
      'other prefs must stay on',
    );
  });

  await step('Profile → notifications: "My league" and "My captain" toggles persist via PUT', async () => {
    await page.goto(`${WEB}/profile/`);
    const prefs = page.getByTestId('notification-prefs');
    await prefs.waitFor();
    await prefs.getByText('מלך המחזור, עלייה למקום הראשון, קפיצות גדולות בטבלה').waitFor();
    await prefs.getByText('התראה כשהקפטן שלך כובש או מבשל').waitFor();
    for (const [name, key] of [
      ['הליגה שלי', 'league'],
      ['הקפטן שלי', 'captain'],
    ]) {
      const toggle = page.getByRole('switch', { name: new RegExp(`^${name}`) });
      assert((await toggle.getAttribute('aria-checked')) === 'true', `${key} defaults to on`);
      const put = page.waitForRequest(
        (r) => r.url().endsWith('/v1/me/notification-prefs') && r.method() === 'PUT',
      );
      const res = page.waitForResponse(
        (r) => r.url().endsWith('/v1/me/notification-prefs') && r.request().method() === 'PUT',
      );
      await toggle.click();
      const body = JSON.parse((await put).postData() ?? '{}');
      assert(body[key] === false, `PUT body ${key}=false: ${JSON.stringify(body)}`);
      assert(
        ['news', 'fpl', 'live', 'league', 'captain'].every((k) => k in body),
        'PUT sends every pref',
      );
      assert((await res).ok(), `PUT notification-prefs (${key}) failed`);
    }
    await page.reload();
    for (const name of ['הליגה שלי', 'הקפטן שלי']) {
      const toggle = page.getByRole('switch', { name: new RegExp(`^${name}`) });
      await toggle.waitFor();
      assert((await toggle.getAttribute('aria-checked')) === 'false', `${name} did not persist`);
    }
    await noHorizontalScroll(page, 'notification prefs');
  });

  await step('push self-heals: a dropped subscription is re-created and registered on resume', async () => {
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const { ctx, posted } = await pushContext(browser, token, { permission: 'granted' });
    const p = await ctx.newPage();
    watch(p, 'push');
    await p.goto(`${WEB}/news/`);
    await p.waitForFunction(() => globalThis.__push && globalThis.__push.subscribes === 1);
    await waitUntil(() => posted.length === 1, 'first registration POST');
    const first = await p.evaluate(() => globalThis.__push.sub.endpoint);
    assert(posted[0] === first, 'registered the current endpoint');
    // Resume with the subscription still there and registered moments ago: nothing to do.
    await sleep(1_200);
    await p.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
    await sleep(800);
    assert(posted.length === 1, `no re-POST within 12 h (got ${posted.length})`);
    // The browser dropped it (iOS does this): the next resume subscribes again and registers the new endpoint.
    await p.evaluate(() => {
      globalThis.__push.sub = null;
    });
    await sleep(1_200);
    await p.evaluate(() => globalThis.dispatchEvent(new Event('focus')));
    await p.waitForFunction(() => globalThis.__push.subscribes === 2);
    await waitUntil(() => posted.length === 2, 're-registration POST');
    const second = await p.evaluate(() => globalThis.__push.sub.endpoint);
    assert(posted[1] === second && second !== first, 'registered the new endpoint');
    await ctx.close();
  });

  await step('Profile → "Send a test notification" explains every outcome', async () => {
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const { ctx } = await pushContext(browser, token, { permission: 'granted' });
    const p = await ctx.newPage();
    watch(p, 'push-test');
    const replies = [];
    let tests = 0;
    await ctx.route(`${API}/v1/push/test`, async (r) => {
      tests += 1;
      const next = replies.shift() ?? { body: { devices: 1, delivered: 1, gone: 0, failed: 0 } };
      if (next.delay) await sleep(next.delay);
      await r.fulfill(json(next.body, next.status ?? 200));
    });
    await p.goto(`${WEB}/profile/`);
    await p.locator('[data-testid=push-state][data-state=enabled]').waitFor();
    const button = p.getByRole('button', { name: 'שליחת התראת בדיקה' });
    const result = p.getByTestId('push-test-result');

    replies.push({ body: { devices: 1, delivered: 1, gone: 0, failed: 0 } });
    await button.click();
    await p
      .locator('[data-testid=push-test-result][data-result=sent]')
      .getByText('נשלחה למכשיר — אמורה להופיע עכשיו')
      .waitFor();

    replies.push({ body: { devices: 0, delivered: 0, gone: 0, failed: 0 } });
    await button.click();
    await p
      .locator('[data-testid=push-test-result][data-result=none]')
      .getByText('לא נמצא מכשיר רשום')
      .waitFor();
    await result.getByRole('button', { name: 'הפעלת התראות' }).waitFor();

    // Dead subscription: renewed (a fresh subscribe) and the test retried once.
    const before = await p.evaluate(() => globalThis.__push.subscribes);
    replies.push({ body: { devices: 1, delivered: 0, gone: 1, failed: 0 } });
    replies.push({ body: { devices: 1, delivered: 1, gone: 0, failed: 0 }, delay: 1_500 });
    const testsBefore = tests;
    await button.click();
    await p
      .locator('[data-testid=push-test-result][data-result=renewing]')
      .getByText('המנוי במכשיר הזה פג — מחדשים…')
      .waitFor();
    await p.locator('[data-testid=push-test-result][data-result=sent]').waitFor();
    assert(tests - testsBefore === 2, `test retried once (${tests - testsBefore} calls)`);
    assert((await p.evaluate(() => globalThis.__push.subscribes)) === before + 1, 'resubscribed once');

    // Rate-limited (a 4xx, so no retry loop): a plain error, never a crash.
    replies.push({ body: { error: { code: 'rate_limited', message: 'slow down' } }, status: 429 });
    await button.click();
    await p.locator('[data-testid=push-test-result][data-result=error]').waitFor();
    await noHorizontalScroll(p, 'push test');
    await ctx.close();
  });

  await step(
    'iOS Safari (not installed) gets the Add-to-Home-Screen guide; denied explains iOS Settings',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      {
        const { ctx } = await pushContext(
          browser,
          token,
          { permission: 'default', standalone: false },
          {
            userAgent: IPHONE_UA,
          },
        );
        const p = await ctx.newPage();
        watch(p, 'ios-safari');
        await p.goto(`${WEB}/profile/`);
        const card = p.locator('[data-testid=push-state][data-state=needs-install]');
        await card.waitFor();
        await p.getByText('באייפון ההתראות עובדות רק אחרי שמוסיפים את פנטזיונרים למסך הבית').waitFor();
        assert(
          (await p.getByRole('button', { name: 'הפעלת התראות', exact: true }).count()) === 0,
          'no toggle that cannot work',
        );
        await noHorizontalScroll(p, 'ios safari profile');
        await ctx.close();
      }
      {
        const { ctx } = await pushContext(
          browser,
          token,
          { permission: 'denied', standalone: true },
          {
            userAgent: IPHONE_UA,
          },
        );
        const p = await ctx.newPage();
        watch(p, 'ios-denied');
        await p.goto(`${WEB}/profile/`);
        await p.locator('[data-testid=push-state][data-state=denied]').waitFor();
        await p.getByText('הגדרות האייפון ← התראות ← פנטזיונרים').waitFor();
        await ctx.close();
      }
    },
  );

  await step('My Team shows the Triple Captain chip and the pitch', async () => {
    await page.goto(`${WEB}/my-team/`);
    await page.getByTestId('pitch-player').first().waitFor();
    assert((await page.getByTestId('pitch-player').count()) === 15, 'expected 15 players on pitch + bench');
    await page.locator('section').getByText('טריפל קפטן').first().waitFor();
    await page.getByText('פעיל עכשיו').first().waitFor();
    // Chip icons: the header, the GW selector and the chips-played row all mark the Triple Captain.
    const tc = page.locator('main [data-testid=chip-icon][data-chip="3xc"]');
    assert(
      (await tc.count()) >= 3,
      `expected TC chip icons in header, GW selector and chips row, got ${await tc.count()}`,
    );
    const gwChip = page.locator('main [role=img][data-chip="3xc"]').first();
    const label = (await gwChip.getAttribute('aria-label')) ?? '';
    assert(label.includes('טריפל קפטן'), `chip icon has a Hebrew accessible label: "${label}"`);
    assert((await gwChip.getAttribute('title')) === label, 'chip icon tooltip');
    await page.getByTestId('chips-used').waitFor();
    await noHorizontalScroll(page, 'my-team');
  });

  await step('My Team → Live shows live points and the players list', async () => {
    await page.getByRole('tab', { name: 'לייב' }).click();
    await page.waitForURL('**/my-team/?view=live');
    await page.getByText("נק' לייב").first().waitFor();
    await page.getByText('השחקנים').waitFor();
    await noHorizontalScroll(page, 'my-team live');
  });

  await step('Table without a league shows the empty state and never calls /v1/league', async () => {
    await page.goto(`${WEB}/table/`);
    await page.getByText('הליגה עוד לא הוגדרה').waitFor();
    await page.goto(`${WEB}/live/`);
    await page.getByText('הליגה עוד לא הוגדרה').waitFor();
    assert(leagueCalls.length === 0, `league endpoints were called: ${leagueCalls.join(', ')}`);
  });

  await step('non-admin is blocked from /admin', async () => {
    await page.goto(`${WEB}/admin/`);
    await page.waitForURL('**/admin/login/?denied=1');
    await page.getByText('העמוד הזה למנהלים בלבד').waitFor();
  });

  const adminCtx = await newContext(browser);
  const admin = await adminCtx.newPage();
  watch(admin, 'admin');
  await step('admin signs in, sets the league and the captain battle (default rows)', async () => {
    await admin.goto(`${WEB}/admin/`);
    await admin.waitForURL('**/admin/login/');
    await admin.getByLabel('שם משתמש').fill(ADMIN.username);
    await admin.getByLabel('סיסמה').fill(ADMIN.password);
    await admin.getByRole('button', { name: 'כניסה' }).click();
    await admin.waitForURL('**/admin/');
    // Cards start collapsed except the ones that need attention: here, the unset league and battle.
    for (const id of ['settings.socials', 'settings.reminders', 'settings.invites', 'settings.admins']) {
      const card = admin.locator(`[data-testid=admin-card][data-card="${id}"]`);
      await card.waitFor();
      assert((await card.getAttribute('data-open')) === 'false', `${id} starts collapsed`);
    }
    for (const id of ['settings.league', 'settings.battle']) {
      const card = admin.locator(`[data-testid=admin-card][data-card="${id}"]`);
      assert((await card.getAttribute('data-open')) === 'true', `${id} (not set) starts open`);
      await card.getByTestId('card-summary').getByText('לא מוגדר').waitFor();
    }
    await noHorizontalScroll(admin, 'admin settings');
    await openCard(admin, 'settings.league');
    await admin.getByLabel('League ID של הליגה הקלאסית').fill(DEMO.league);
    await admin.getByRole('button', { name: 'שמירת הליגה' }).click();
    await admin.getByText('Fantasyonerim League').first().waitFor();
    // Default rows: community (permanent, hand-picked player), FPL Lad (permanent, Alfie's automatic pick — no
    // picker), Dor (linked), Itay (linked).
    await openCard(admin, 'settings.battle');
    await admin.getByText('עדיין לא הוגדר קרב').waitFor();
    const teamIds = admin.getByLabel('Team ID של הקבוצה');
    assert((await teamIds.count()) === 2, 'expected two linked-team default rows');
    await teamIds.nth(0).fill(DEMO.normal);
    await teamIds.nth(1).fill(DEMO.vice);
    await admin.getByText('Fantasyonerim HQ').first().waitFor(); // preview of the linked team
    await admin.getByRole('button', { name: 'בחירת שחקן' }).first().click();
    await admin.getByLabel('חיפוש לפי שם שחקן').fill('a');
    await admin.locator('dialog[open] ul li button').first().click();
    assert((await admin.getByRole('button', { name: 'בחירת שחקן' }).count()) === 0, 'no FPL Lad picker');
    await admin.getByRole('button', { name: 'שמירת קרב הקפטנים' }).click();
    await admin.getByText('נשמר', { exact: true }).first().waitFor();
    // Collapsing is remembered per card on this device, and survives a reload.
    const socials = admin.locator('[data-testid=admin-card][data-card="settings.socials"]');
    const toggle = socials.getByTestId('card-toggle');
    await toggle.focus();
    await admin.keyboard.press('Enter'); // keyboard operable
    await admin.locator('[data-testid=admin-card][data-card="settings.socials"][data-open=true]').waitFor();
    assert((await toggle.getAttribute('aria-expanded')) === 'true', 'aria-expanded follows the state');
    const panel = await toggle.getAttribute('aria-controls');
    assert(
      panel && (await admin.locator(`[id="${panel}"]`).count()) === 1,
      'aria-controls points at the panel',
    );
    const box = await toggle.boundingBox();
    assert(box && box.height >= 44, `card header is a 44 px touch target (${box?.height})`);
    await admin.reload();
    await admin.locator('[data-testid=admin-card][data-card="settings.socials"][data-open=true]').waitFor();
    await admin
      .locator('[data-testid=admin-card][data-card="settings.socials"]')
      .getByTestId('card-toggle')
      .click();
    await admin.locator('[data-testid=admin-card][data-card="settings.socials"][data-open=false]').waitFor();
    await admin
      .locator('[data-testid=admin-card][data-card="settings.league"]')
      .getByTestId('card-summary')
      .getByText('ליגה 314159')
      .waitFor();
  });

  await step('a collapsed card still shows its load error (GET → 500) with a retry', async () => {
    const token = await admin.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const ctx = await newContext(browser);
    await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
    const p = await ctx.newPage();
    // Not watch()ed: the forced 500s are expected console errors here; page errors still fail the step.
    const pageErrors = [];
    p.on('pageerror', (e) => pageErrors.push(e.message));
    let fail = true;
    await p.route(`${API}/v1/admin/admins`, (r) =>
      fail
        ? r.fulfill({
            status: 500,
            contentType: 'application/json',
            headers: { 'access-control-allow-origin': WEB },
            body: JSON.stringify({ error: { code: 'internal', message: 'forced by e2e' } }),
          })
        : r.continue(),
    );
    await p.goto(`${WEB}/admin/`);
    const card = p.locator('[data-testid=admin-card][data-card="settings.admins"]');
    await card.waitFor();
    if ((await card.getAttribute('data-open')) === 'true') await card.getByTestId('card-toggle').click();
    const err = card.getByTestId('card-error');
    await err.waitFor({ timeout: 70_000 }); // after the client's own (cold-start-patient) retries
    assert((await card.getAttribute('data-open')) === 'false', 'the card stays collapsed');
    assert(await err.isVisible(), 'the error is visible without opening the card');
    await card.getByTestId('card-summary').getByText('לא נטען').waitFor();
    fail = false;
    await err.getByRole('button', { name: 'נסו שוב' }).click();
    await err.waitFor({ state: 'detached' });
    await card.getByTestId('card-summary').getByText(/מנהל/).waitFor();
    await noHorizontalScroll(p, 'collapsed card error');
    assert(pageErrors.length === 0, `page errors: ${pageErrors.join('; ')}`);
    await ctx.close();
  });

  await step('admin Integrations lists all six sources with the X paid-feature note', async () => {
    await admin.goto(`${WEB}/admin/?view=integrations`);
    await admin.getByTestId('integration-card').first().waitFor();
    const ids = await admin
      .getByTestId('integration-card')
      .evaluateAll((cs) => cs.map((c) => c.getAttribute('data-integration')));
    assert(ids.join(',') === 'podcast_rss,apple,spotify,youtube,instagram,x', `cards: ${ids.join(',')}`);
    const yt = await openCard(admin, 'integrations.youtube');
    // Configured by default, so its settings form starts collapsed.
    const toggle = yt.getByRole('button', { name: 'הגדרות', exact: true });
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    const channel = yt.getByLabel('ערוץ יוטיוב');
    await channel.waitFor();
    assert((await channel.getAttribute('placeholder')) === 'youtube.com/@channel', 'channel placeholder');
    await yt.getByTestId('sync-line').waitFor();
    await openCard(admin, 'integrations.x');
    await admin
      .locator('[data-integration=x] [data-testid=x-paid-note]')
      .getByText("פיצ'ר בתשלום — צרו קשר עם היוצר אם תרצו להפעיל אותו")
      .waitFor();
    // X cost controls: photos on, links + videos off, twice a day by default; each change saves at once.
    const xo = admin.locator('[data-integration=x] [data-testid=x-options]');
    const sw = (name) => xo.getByRole('switch', { name: new RegExp(`^${name}`) });
    assert((await sw('ציוצים עם תמונות').getAttribute('aria-checked')) === 'true', 'photos on by default');
    assert((await sw('ציוצים עם קישורים').getAttribute('aria-checked')) === 'false', 'links off by default');
    assert((await sw('ציוצים עם סרטונים').getAttribute('aria-checked')) === 'false', 'videos off by default');
    assert((await xo.getByTestId('x-rate').inputValue()) === '720', 'twice a day by default');
    await xo.getByTestId('x-cost-note').waitFor();
    // X isn't connected in e2e: no automatic check is scheduled, so no next-check time (api tests cover the value).
    assert((await xo.getByTestId('x-next-check').count()) === 0, 'no next check while X is not connected');
    await sw('ציוצים עם סרטונים').click();
    await xo.locator('[role=switch][aria-checked=true]', { hasText: 'ציוצים עם סרטונים' }).waitFor();
    await xo.getByTestId('x-rate').selectOption('60');
    await admin.waitForFunction(() => document.querySelector('[data-testid=x-rate]')?.value === '60');
    const adminTok = await admin.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const saved = await (
      await globalThis.fetch(`${API}/v1/admin/integrations`, {
        headers: { authorization: `Bearer ${adminTok}` },
      })
    ).json();
    const xs = saved.integrations.find((i) => i.id === 'x').settings;
    assert(
      xs.includeVideos === 'true' && xs.pollEveryMinutes === '60',
      `x settings saved: ${JSON.stringify(xs)}`,
    );
    await sw('ציוצים עם סרטונים').click();
    await xo.getByTestId('x-rate').selectOption('720');
    await openCard(admin, 'integrations.instagram');
    await admin
      .locator('[data-integration=instagram]')
      .getByRole('button', { name: 'התחברות עם Facebook' })
      .waitFor();
    await noHorizontalScroll(admin, 'admin integrations');
  });

  await step('admin push card shows delivery health (devices by service, recent batches)', async () => {
    // Deterministic numbers: the real endpoint is exercised by the API tests.
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    await admin.route(`${API}/v1/admin/push/health`, (r) =>
      r.fulfill(
        json({
          users: 3,
          devices: [
            { service: 'apple', count: 2 },
            { service: 'google', count: 4 },
          ],
          recent: [
            { at, kind: 'news', devices: 6, delivered: 5, gone: 1, failed: 0, failureCodes: [] },
            { at, kind: 'test', devices: 1, delivered: 0, gone: 0, failed: 1, failureCodes: [403] },
          ],
        }),
      ),
    );
    await admin.goto(`${WEB}/admin/?view=integrations`);
    const card = await openCard(admin, 'integrations.push');
    const health = card.getByTestId('push-health');
    await health.getByText('מצב המשלוחים').waitFor();
    await health.getByTestId('push-health-devices').getByText('Apple 2').waitFor();
    await health.getByTestId('push-health-devices').getByText('Google 4').waitFor();
    const rows = health.getByTestId('push-health-recent').locator('li');
    assert((await rows.count()) === 2, 'two recent batches');
    await rows.nth(0).getByText('5/6 נמסרו').waitFor();
    await rows.nth(0).getByText('1 פגו').waitFor();
    await rows.nth(1).getByText('1 נכשלו').waitFor();
    await rows.nth(1).getByText('403').waitFor();
    await noHorizontalScroll(admin, 'admin push health');
    await admin.unroute(`${API}/v1/admin/push/health`);
  });

  await step('Instagram OAuth return (?instagram=error) shows a notice and cleans the URL', async () => {
    await admin.goto(`${WEB}/admin/?instagram=error&reason=access_denied`);
    await admin.getByText('החיבור לאינסטגרם נכשל: access_denied').waitFor();
    await admin.waitForURL('**/admin/?view=integrations');
  });

  await step('admin manual post appears in News; admin can hide it', async () => {
    await openCard(admin, 'integrations.manual');
    await admin.getByLabel('טקסט').fill('הודעת בדיקה e2e');
    await admin.getByRole('button', { name: 'פרסום בפיד' }).click();
    await admin.getByText('הפוסט פורסם').waitFor();
    await admin.goto(`${WEB}/news/`);
    const card = admin.locator('[data-testid=news-card][data-source=admin_update]', {
      hasText: 'הודעת בדיקה e2e',
    });
    await card.waitFor();
    await card.getByRole('button', { name: 'הסתרה מהפיד' }).click();
    await admin.getByRole('button', { name: 'כן, להסתיר' }).click();
    await card.waitFor({ state: 'detached' });
  });

  await step('Table shows the league; tapping a row opens that manager’s team', async () => {
    await page.goto(`${WEB}/table/`);
    await page.getByRole('heading', { name: 'Fantasyonerim League' }).waitFor();
    // Standings rows mark the chip played in the current GW (demo: TC / BB / FH / WC teams).
    const chip = page.locator('ol [data-testid=chip-icon][data-chip="3xc"]').first();
    await chip.waitFor();
    assert(((await chip.getAttribute('aria-label')) ?? '').includes('טריפל קפטן'), 'table chip label');
    await page.locator('ol li button').first().click();
    await page.locator('dialog[open] [data-testid="pitch-player"], dialog[open] .flex-col').first().waitFor();
    await page.keyboard.press('Escape');
    await noHorizontalScroll(page, 'table');
  });

  await step('Live Action: managers who played a chip this GW carry its icon in the live table', async () => {
    await page.goto(`${WEB}/live/`);
    await page.locator('ol li button').first().waitFor();
    const icons = page.locator('ol [role=img][data-testid=chip-icon]');
    await icons.first().waitFor();
    const chips = new Set(await icons.evaluateAll((els) => els.map((e) => e.getAttribute('data-chip'))));
    assert(chips.has('3xc'), `live table chip icons: ${[...chips].join(',')}`);
    for (const c of chips) assert(['wildcard', 'freehit', 'bboost', '3xc'].includes(c), `unknown chip ${c}`);
    const label = (await icons.first().getAttribute('aria-label')) ?? '';
    assert(/הופעל במחזור/.test(label), `chip icon label: "${label}"`);
    await noHorizontalScroll(page, 'live table with chips');
  });

  // "Find my team": a 150-manager league (50 per page) with this fan on page 3 — official rank 114, live rank 112.
  await step(
    'find my team: Table and live table jump to the fan on page 3 (loaded, centred, pulsed, focused)',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser);
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      await bigLeague(ctx, { page: 3, rank: 114 });
      const p = await ctx.newPage();
      watch(p, 'find-my-team');
      for (const [path, rank] of [
        ['/table/', 114],
        ['/live/', 112],
      ]) {
        await p.goto(`${WEB}${path}`);
        await p.locator('main ol li button').first().waitFor();
        assert((await p.locator('main ol > li').count()) === 50, `${path}: only page 1 is loaded at first`);
        const btn = p.getByTestId('find-my-team');
        await btn.waitFor();
        assert((await btn.textContent())?.includes('הקבוצה שלי'), `${path}: button label`);
        await noHorizontalScroll(p, `${path} with the my-team button`);
        await btn.click();
        const row = p.locator(`main li[data-entry="${DEMO.tripleCaptain}"]`);
        await row.waitFor();
        await p.waitForFunction((sel) => {
          const r = document.querySelector(sel)?.getBoundingClientRect();
          return !!r && r.top >= 0 && r.bottom <= globalThis.innerHeight;
        }, `main li[data-entry="${DEMO.tripleCaptain}"]`);
        assert((await p.locator('main ol > li').count()) === 150, `${path}: pages 2 and 3 were loaded`);
        assert(/\brow-pulse\b/.test((await row.getAttribute('class')) ?? ''), `${path}: the row pulses`);
        assert(
          await row.evaluate((el) => el.contains(document.activeElement)),
          `${path}: focus moved to the row`,
        );
        await p.getByTestId('find-my-team-status').getByText(`הקבוצה שלך במקום ${rank}`).waitFor();
        // The row is on screen → the button goes away; scrolled back to the top → it's back.
        await btn.waitFor({ state: 'detached' });
        await scrollContent(p, 0);
        await btn.waitFor();
      }
      await ctx.close();
    },
  );

  await tabBarJourneys(browser, page);

  await step('find my team: no button when the fan is not in the league (both tables)', async () => {
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const ctx = await newContext(browser);
    await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
    await bigLeague(ctx, { page: null, rank: null });
    const p = await ctx.newPage();
    watch(p, 'find-my-team-out');
    for (const path of ['/table/', '/live/']) {
      let asked = false;
      p.on('request', (r) => {
        if (r.url().startsWith(`${API}/v1/league/position`)) asked = true;
      });
      await p.goto(`${WEB}${path}`);
      await p.locator('main ol li button').first().waitFor();
      await waitUntil(() => asked, `${path}: position requested`);
      await sleep(800);
      assert((await p.getByTestId('find-my-team').count()) === 0, `${path}: no button outside the league`);
    }
    await ctx.close();
  });

  // "Join our league": a signed-in fan whose team isn't in the league (member: false).
  await step(
    'join league: a non-member gets the bar on every tab and the join button; copy-code works',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser, { permissions: ['clipboard-read', 'clipboard-write'] });
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      let member = false;
      await joinLeagueRoutes(ctx, () => ({
        entryId: Number(DEMO.tripleCaptain),
        page: null,
        rank: null,
        member,
      }));
      const p = await ctx.newPage();
      watch(p, 'join-league');
      for (const path of ['/news/', '/community/', '/my-team/', '/table/', '/live/', '/profile/']) {
        await p.goto(`${WEB}${path}`);
        const bar = p.getByTestId('join-bar');
        await bar.waitFor();
        await bar.getByText('הצטרפו לליגה שלנו — קוד:').waitFor();
        assert(
          (await bar.getByTestId('join-bar-link').getAttribute('href')) === LEAGUE_JOIN.url,
          `${path}: bar link`,
        );
        // Inside the sticky header: the page content starts below it, never under it.
        const { headerBottom, mainTop } = await p.evaluate(() => ({
          headerBottom: document.querySelector('header')?.getBoundingClientRect().bottom ?? 0,
          mainTop: document.querySelector('main')?.getBoundingClientRect().top ?? 0,
        }));
        assert(mainTop >= headerBottom - 1, `${path}: content below the bar (${mainTop} < ${headerBottom})`);
        await noHorizontalScroll(p, `${path} with the join bar`);
        if (path === '/table/' || path === '/live/') {
          const join = p.getByTestId('join-league');
          await join.waitFor();
          assert(
            (await join.textContent())?.includes('הצטרפו לליגת פנטזיונרים עכשיו!'),
            `${path}: join label`,
          );
          assert((await join.getAttribute('href')) === LEAGUE_JOIN.url, `${path}: join href`);
          assert((await p.getByTestId('find-my-team').count()) === 0, `${path}: no find button`);
          if (path === '/table/') {
            // The "copied" toast sits above the floating join button, never on it.
            await p.getByTestId('join-copy').click();
            const toast = p.getByText('הקוד הועתק');
            await toast.waitFor();
            const [tb, jb] = [await toast.boundingBox(), await join.boundingBox()];
            assert(
              tb && jb && tb.y + tb.height <= jb.y,
              `toast ${JSON.stringify(tb)} over button ${JSON.stringify(jb)}`,
            );
          }
        }
      }
      await p.getByTestId('join-copy').click();
      await p.getByText('הקוד הועתק').waitFor();
      assert((await p.evaluate(() => navigator.clipboard.readText())) === LEAGUE_JOIN.code, 'code copied');

      // Joined in the FPL app, back to ours: the resume re-check hides the bar.
      member = true;
      await resume(p);
      await p.getByTestId('join-bar').waitFor({ state: 'detached' });
      await ctx.close();
    },
  );

  await step('join league: a member and an admin see no bar; the member keeps the find button', async () => {
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const ctx = await newContext(browser);
    await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
    await bigLeague(ctx, { page: 3, rank: 114 });
    await joinLeagueRoutes(ctx);
    const p = await ctx.newPage();
    watch(p, 'join-member');
    await p.goto(`${WEB}/table/`);
    await p.getByTestId('find-my-team').waitFor();
    assert((await p.getByTestId('join-bar').count()) === 0, 'member: no bar');
    assert((await p.getByTestId('join-league').count()) === 0, 'member: no join button');
    await ctx.close();

    const adminToken = await admin.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const actx = await newContext(browser);
    await actx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), adminToken);
    await joinLeagueRoutes(actx, () => ({ entryId: null, page: null, rank: null, member: false }));
    const ap = await actx.newPage();
    watch(ap, 'join-admin');
    await ap.goto(`${WEB}/table/`);
    await ap.locator('main ol li button').first().waitFor();
    await sleep(800);
    assert((await ap.getByTestId('join-bar').count()) === 0, 'admin: no bar');
    assert((await ap.getByTestId('join-league').count()) === 0, 'admin: no join button');
    await actx.close();
  });

  // ---------- app open under a spike: warm start, CDN JSON, jitter ----------
  await step(
    'warm start: content renders from the device copy before /v1/me answers (delayed 5 s)',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser);
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      const first = await ctx.newPage();
      watch(first, 'warm-1');
      await first.goto(`${WEB}/news/`);
      await first.locator('[data-testid=news-card]').first().waitFor();
      await first.waitForFunction(() => {
        const raw = globalThis.localStorage.getItem('fant.queryCache');
        return !!raw && raw.includes('"queryKey":["me"]');
      });
      await first.close();
      // Reopen with a slow session lookup.
      const meCalls = [];
      await ctx.route(`${API}/v1/me`, async (r) => {
        meCalls.push(Date.now());
        await sleep(5_000);
        await r.continue().catch(() => {});
      });
      const p = await ctx.newPage();
      watch(p, 'warm-2');
      const t0 = Date.now();
      await p.goto(`${WEB}/news/`);
      await p.locator('[data-testid=news-card]').first().waitFor({ timeout: 4_000 });
      const shownAt = Date.now() - t0;
      assert(shownAt < 4_000, `content after ${shownAt} ms`);
      // /v1/me is still revalidated — later, in the background (not by the head script, not on mount).
      await waitUntil(() => meCalls.length > 0, 'the background /v1/me revalidation', 8_000);
      assert(meCalls[0] - t0 >= 1_000, `/v1/me asked ${meCalls[0] - t0} ms after opening (expected ≥ 1 s)`);
      await ctx.close();
    },
  );

  await step(
    'production-like build: config and bootstrap come from same-origin /cdn/, never with Authorization',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser);
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      const direct = [];
      ctx.on('request', (r) => {
        const u = new URL(r.url());
        if (u.origin === API && (u.pathname === '/v1/config' || u.pathname === '/v1/fpl/bootstrap'))
          direct.push(r.url());
      });
      const browserCdn = [];
      ctx.on('request', (r) => {
        if (r.url().startsWith(`${WEB_CDN}/cdn/`))
          browserCdn.push({ url: r.url(), auth: r.headers().authorization });
      });
      const before = cdnHits.length;
      const p = await ctx.newPage();
      watch(p, 'cdn');
      await p.goto(`${WEB_CDN}/live/`);
      await p.locator('main ol li button').first().waitFor();
      const paths = new Set(browserCdn.map((c) => new URL(c.url).pathname));
      assert(
        paths.has('/cdn/v1/config/') && paths.has('/cdn/v1/fpl/bootstrap/'),
        `cdn paths: ${[...paths].join(', ')}`,
      );
      assert(
        browserCdn.every((c) => !c.auth),
        'no Authorization header on /cdn/ requests',
      );
      assert(
        cdnHits.slice(before).every((h) => h.authorization === null),
        'the CDN never received a token',
      );
      assert(direct.length === 0, `config/bootstrap still went to the API: ${direct.join(', ')}`);
      await ctx.close();
    },
  );

  await step('jitter: the live table polls ~30 s ± 15 %, and consecutive intervals differ', async () => {
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const ctx = await newContext(browser);
    await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
    let polls = 0;
    ctx.on('request', (r) => {
      if (r.url().startsWith(`${API}/v1/league/live`)) polls++;
    });
    const p = await ctx.newPage();
    watch(p, 'jitter');
    await p.clock.install();
    await p.goto(`${WEB}/live/`);
    await p.locator('main ol li button').first().waitFor();
    await sleep(1_000);
    // Fast-forward the page's clock in 250 ms steps and note when each poll goes out.
    const at = [];
    let t = 0;
    let seen = polls;
    while (at.length < 4 && t < 160_000) {
      await p.clock.runFor(250);
      t += 250;
      await sleep(5);
      if (polls > seen) {
        seen = polls;
        at.push(t);
      }
    }
    assert(at.length >= 3, `polls seen at ${at.join(', ')}`);
    const gaps = at.slice(1).map((x, i) => x - (at[i] ?? 0));
    for (const g of gaps)
      assert(g >= 25_500 - 500 && g <= 34_500 + 500, `poll gap ${g} ms outside 30 s ± 15 %`);
    assert(new Set(gaps).size > 1, `poll gaps all equal: ${gaps.join(', ')}`);
    await ctx.close();
  });

  await step(
    'live window: the live table polls only while a match is live, once more after the last one ends, then never (until a resume)',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser);
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      let league = 0;
      let fixtureCalls = 0;
      ctx.on('request', (r) => {
        if (r.url().startsWith(`${API}/v1/league/live`)) league++;
      });
      // The real (demo) GW has a live match; `over` turns every match of it into a finished one (GW over).
      let over = false;
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/fpl/fixtures',
        async (r) => {
          if (r.request().method() === 'OPTIONS') return r.continue();
          fixtureCalls++;
          const res = await r.fetch();
          const list = await res.json();
          return r.fulfill(json(over ? list.map((f) => ({ ...f, status: 'finished', minutes: 90 })) : list));
        },
      );
      const p = await ctx.newPage();
      watch(p, 'live-window');
      await p.clock.install();
      await p.goto(`${WEB}/live/`);
      await p.locator('main ol li button').first().waitFor();
      await p.getByText('מתעדכן כל 30 שניות').waitFor();
      await sleep(1_000);
      const run = async (ms) => {
        for (let t = 0; t < ms; t += 1_000) {
          await p.clock.runFor(1_000);
          await sleep(3);
        }
        await sleep(300);
      };
      // Live: the table polls.
      let at = league;
      await run(40_000);
      assert(league > at, 'the live table polls while a match is live');
      // The last match ends: the fixtures poll (still ~30 s) sees it, the live badge goes away.
      over = true;
      const fx = fixtureCalls;
      await run(40_000);
      assert(fixtureCalls > fx, 'fixtures re-checked');
      await p.getByText('מתעדכן כל 30 שניות').waitFor({ state: 'detached' });
      // Exactly one more live-table fetch a couple of minutes later…
      at = league;
      await run(3 * 60_000);
      assert(league === at + 1, `one final refetch after the last match (got ${league - at})`);
      // …then nothing, however long the screen stays open (GW over → next deadline).
      at = league;
      const fxAt = fixtureCalls;
      await run(15 * 60_000);
      assert(league === at, `no live-table polling between gameweeks (got ${league - at})`);
      assert(fixtureCalls === fxAt, `no fixtures polling between gameweeks (got ${fixtureCalls - fxAt})`);
      // Returning to the app refreshes once.
      await setVisibility(p, 'hidden');
      await p.clock.fastForward('05:00');
      await sleep(300);
      assert(league === at, 'nothing while hidden');
      await setVisibility(p, 'visible');
      await waitUntil(() => league > at, 'the live table refetched on resume', 8_000);
      await sleep(500);
      assert(league === at + 1, `one refetch on resume (got ${league - at})`);
      await ctx.close();
    },
  );

  await step('Captain Battle lists the configured rows plus "my captain"', async () => {
    await page.goto(`${WEB}/live/?view=captains`);
    await page.getByText('הקפטן שלי').first().waitFor();
    await page.getByText('הקפטן של דור').first().waitFor();
    await page.getByText('קפטן הקהילה').first().waitFor();
    await page.getByText('הקפטן של FPL Lad').first().waitFor();
    await page.getByRole('img', { name: 'FPL Lad' }).first().waitFor();
    await noHorizontalScroll(page, 'captain battle');
  });

  await step(
    'Captain Battle: a hand-picked row not re-picked for this GW says "not picked yet"; admins get "Pick"',
    async () => {
      let event = null;
      // The API's new-GW state: the community row (source "player") comes back without a player, sorted last.
      const unpicked = async (r) => {
        if (r.request().method() === 'OPTIONS') return r.continue();
        const res = await r.fetch();
        const body = await res.json();
        event = body.event;
        const rows = body.rows.map((row) =>
          row.source === 'player' ? { ...row, playerId: null, live: null, captainPoints: 0 } : row,
        );
        rows.sort((a, b) => Number(a.playerId === null) - Number(b.playerId === null));
        await r.fulfill(json({ ...body, rows }));
      };
      const label = () => `עוד לא נבחר למחזור ${event}`;

      await page.route(`${API}/v1/captain-battle`, unpicked);
      await page.goto(`${WEB}/live/?view=captains`);
      const fan = page.getByTestId('battle-not-picked').first();
      await fan.waitFor();
      assert((await fan.textContent())?.includes(label()), `fan sees "${await fan.textContent()}"`);
      assert((await fan.getByRole('link').count()) === 0, 'no "Pick" link for a fan');
      // Entry rows keep their own state (never "not picked yet").
      assert(
        (await page.getByTestId('battle-not-picked').count()) === 2,
        'only the two hand-picked rows (community, FPL Lad)',
      );
      const last = page.locator('ol > li').last();
      assert((await last.getByTestId('battle-not-picked').count()) === 1, 'the unpicked row is sorted last');
      await noHorizontalScroll(page, 'captain battle (not picked)');
      await page.unroute(`${API}/v1/captain-battle`, unpicked);

      // Admin: collapse the battle card, then "Pick" opens it from the battle screen.
      await admin.goto(`${WEB}/admin/`);
      const card = admin.locator('[data-testid=admin-card][data-card="settings.battle"]');
      await card.waitFor();
      if ((await card.getAttribute('data-open')) === 'true')
        await card.getByTestId('card-toggle').first().click();
      await admin.locator('[data-card="settings.battle"][data-open=false]').waitFor();
      await admin.route(`${API}/v1/captain-battle`, unpicked);
      await admin.goto(`${WEB}/live/?view=captains`);
      await admin.getByTestId('battle-not-picked').first().waitFor();
      // FPL Lad's row is Alfie's automatic pick: no "Pick" for it, only for the community row.
      assert(
        (await admin.getByTestId('battle-not-picked').getByRole('link').count()) === 1,
        'one "Pick" link (community), none for FPL Lad',
      );
      const row = admin
        .locator('ol > li')
        .filter({ hasText: 'קפטן הקהילה' })
        .getByTestId('battle-not-picked');
      assert((await row.textContent())?.includes(label()), 'admin sees the not-picked text');
      const pick = row.getByRole('link', { name: 'לבחירה' });
      const box = await pick.boundingBox();
      assert(box && box.height >= 44, `"Pick" touch target ${box?.height}`);
      await pick.click();
      await admin.waitForURL('**/admin/?card=battle');
      await admin.locator('[data-testid=admin-card][data-card="settings.battle"][data-open=true]').waitFor();
      await admin.unroute(`${API}/v1/captain-battle`, unpicked);
    },
  );

  // ---------- refresh + FPL match sheet ----------
  await step(
    'Live Action: the header refresh button refetches now (spins, then "Updated just now")',
    async () => {
      await page.goto(`${WEB}/live/`);
      await page.locator('ol li button').first().waitFor();
      const before = leagueCalls.length;
      // A slow answer keeps the spinner observable.
      await page.route(`${API}/v1/league/live**`, async (r) => {
        await sleep(1_200);
        await r.continue().catch(() => {});
      });
      const button = page.getByRole('button', { name: 'רענון' });
      await button.click();
      await page.locator('[data-testid=refresh-button][data-state=refreshing]').waitFor({ timeout: 1_000 });
      await waitUntil(() => leagueCalls.length > before, 'a new /v1/league/live request');
      const done = page.getByTestId('refresh-done');
      await done.waitFor();
      assert((await done.getAttribute('data-state')) === 'done', 'refresh confirmation state');
      assert((await done.textContent())?.includes('עודכן עכשיו'), 'refresh confirmation text');
      await page.locator('[data-testid=refresh-button][data-state=idle]').waitFor();
      await page.unroute(`${API}/v1/league/live**`);
      // 44px touch target
      const box = await button.boundingBox();
      assert(box && box.width >= 44 && box.height >= 44, `refresh button ${box?.width}×${box?.height}`);
    },
  );

  await step(
    'pull-to-refresh: a touch drag down from the top refetches; a sideways swipe does not',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser, { hasTouch: true, isMobile: true });
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      const p = await ctx.newPage();
      watch(p, 'touch');
      const calls = [];
      p.on('request', (r) => {
        if (r.url().startsWith(`${API}/v1/league/standings`)) calls.push(r.url());
      });
      await p.goto(`${WEB}/table/`);
      await p.getByRole('heading', { name: 'Fantasyonerim League' }).waitFor();
      await sleep(300);
      const cdp = await ctx.newCDPSession(p);
      const drag = async (from, to, steps = 12) => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
        for (let i = 1; i <= steps; i++) {
          const x = from.x + ((to.x - from.x) * i) / steps;
          const y = from.y + ((to.y - from.y) * i) / steps;
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
          await sleep(16);
        }
      };
      const release = () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

      // Sideways: ignored.
      let n = calls.length;
      await drag({ x: 330, y: 300 }, { x: 60, y: 330 });
      await release();
      await sleep(400);
      assert(calls.length === n, 'a horizontal swipe must not refresh');

      // Down from the top: the indicator arms, release refreshes.
      n = calls.length;
      await drag({ x: 195, y: 200 }, { x: 195, y: 420 });
      const state = await p.getByTestId('pull-indicator').getAttribute('data-state');
      assert(state === 'armed', `pull indicator while dragging: ${state}`);
      await release();
      await waitUntil(() => calls.length > n, 'a refetch after the pull');
      await p.getByTestId('refresh-done').waitFor();
      await noHorizontalScroll(p, 'table after pull');
      await ctx.close();
    },
  );

  await step(
    'Live Action: a fixture card opens the FPL match sheet (both tabs, home side in RTL, not started)',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const get = async (path) => {
        const r = await globalThis.fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
        assert(r.ok, `${path} → ${r.status}`);
        return r.json();
      };
      const boot = await get('/v1/fpl/bootstrap');
      const event = boot.currentEvent;
      const fixtures = await get(`/v1/fpl/fixtures?event=${event}`);
      const picks = await get(`/v1/fpl/entries/${DEMO.tripleCaptain}/picks?event=${event}`);
      const playerById = new Map(boot.players.map((pl) => [pl.id, pl]));
      const captainId = picks.picks.find((pk) => pk.isCaptain).playerId;
      const captainTeam = playerById.get(captainId).teamId;
      const fx = fixtures.find((x) => x.teamH === captainTeam || x.teamA === captainTeam) ?? fixtures[0];
      const other = fixtures.find((x) => x.id !== fx.id);
      assert(other, 'demo GW has at least two fixtures');
      const squad = (teamId) => boot.players.filter((pl) => pl.teamId === teamId);
      const homeP = squad(fx.teamH).filter((pl) => pl.id !== captainId);
      const awayP = squad(fx.teamA).filter((pl) => pl.id !== captainId);
      const captainHome = captainTeam === fx.teamH;
      // Realistic sheet: home won 2–1, the home brace (2) shows its count, single goals/assists don't.
      const brace = captainHome ? captainId : homeP[0].id;
      const homeKeeper =
        boot.players.find((pl) => pl.teamId === fx.teamH && pl.position === 'GKP') ?? homeP[1];
      const detail = {
        fixture: { ...fx, status: 'finished', teamHScore: 2, teamAScore: 1, minutes: 90 },
        stats: [
          {
            id: 'goals_scored',
            home: [{ playerId: brace, value: 2 }],
            away: [{ playerId: awayP[0].id, value: 1 }],
          },
          {
            id: 'assists',
            home: [{ playerId: homeP[2].id, value: 1 }],
            away: [{ playerId: awayP[1].id, value: 1 }],
          },
          { id: 'saves', home: [{ playerId: homeKeeper.id, value: 3 }], away: [] },
          {
            id: 'bps',
            home: [
              { playerId: brace, value: 41 },
              { playerId: homeP[2].id, value: 27 },
            ],
            away: [{ playerId: awayP[0].id, value: 24 }],
          },
        ],
        players: [
          { playerId: brace, teamId: fx.teamH, minutes: 90, points: 13 },
          { playerId: awayP[0].id, teamId: fx.teamA, minutes: 88, points: 7 },
          { playerId: homeP[2].id, teamId: fx.teamH, minutes: 90, points: 6 },
          { playerId: homeKeeper.id, teamId: fx.teamH, minutes: 90, points: 3 },
          ...(captainHome ? [] : [{ playerId: captainId, teamId: captainTeam, minutes: 75, points: 2 }]),
          { playerId: awayP[1].id, teamId: fx.teamA, minutes: 12, points: 1 },
        ],
        updatedAt: new Date().toISOString(),
      };
      const kickoff = new Date(Date.now() + 26 * 3_600_000).toISOString();
      const notStarted = {
        fixture: {
          ...other,
          status: 'not_started',
          teamHScore: null,
          teamAScore: null,
          minutes: 0,
          kickoffTime: kickoff,
        },
        stats: [],
        players: [],
        updatedAt: new Date().toISOString(),
      };
      const detailCalls = [];
      await page.route(`${API}/v1/fpl/fixtures/*`, async (r) => {
        if (r.request().method() === 'OPTIONS') return r.continue();
        const id = Number(new URL(r.request().url()).pathname.split('/').pop());
        detailCalls.push(id);
        if (id === fx.id) return r.fulfill(json(detail));
        if (id === other.id) return r.fulfill(json(notStarted));
        return r.fulfill(json({ error: { code: 'not_found', message: 'no such fixture' } }, 404));
      });

      await page.goto(`${WEB}/live/`);
      const card = page.locator(`[data-fixture="${fx.id}"] button`);
      await card.waitFor();
      await card.click();
      const sheet = page.locator('dialog[open] [data-testid=fixture-sheet]');
      await sheet.waitFor();
      assert(new URL(page.url()).searchParams.get('fixture') === String(fx.id), 'sheet is in the URL');
      await sheet.locator('[data-testid=fixture-details]').waitFor();

      // RTL: home is on the right in the header, in the card and in every stat block.
      const x = async (loc) => (await loc.boundingBox()).x;
      const header = sheet.getByTestId('fixture-header');
      assert(
        (await x(header.locator('[data-side=home]'))) > (await x(header.locator('[data-side=away]'))),
        'header: home on the right in Hebrew',
      );
      for (const id of ['goals_scored', 'assists', 'bps']) {
        const block = sheet.locator(`[data-testid=fixture-stat][data-stat=${id}]`);
        assert(
          (await x(block.locator('[data-side=home]'))) > (await x(block.locator('[data-side=away]'))),
          `${id}: home column on the right`,
        );
      }
      const titles = await sheet.locator('[data-testid=fixture-stat] h3').allTextContents();
      assert(
        titles.join('|') === 'שערים|בישולים|הצלות|BPS',
        `block titles in API order: ${titles.join('|')}`,
      );
      const goals = sheet.locator('[data-testid=fixture-stat][data-stat=goals_scored]');
      const homeGoals = (await goals.locator('[data-side=home]').textContent()) ?? '';
      const awayGoals = (await goals.locator('[data-side=away]').textContent()) ?? '';
      assert(
        homeGoals.includes(playerById.get(brace).webName) && homeGoals.includes('(2)'),
        `home goals "${homeGoals}"`,
      );
      assert(awayGoals.includes(awayP[0].webName) && !awayGoals.includes('('), `away goals "${awayGoals}"`);
      const assists = (await sheet.locator('[data-stat=assists] [data-side=home]').textContent()) ?? '';
      assert(!assists.includes('('), `single assist shows no count: "${assists}"`);
      const saves = (await sheet.locator('[data-stat=saves] [data-side=home]').textContent()) ?? '';
      assert(saves.includes('(3)'), `saves always show the value: "${saves}"`);
      const scores = await header.locator('[data-score]').allTextContents();
      assert(scores.join('-') === '2-1', `header score ${scores.join('-')}`);
      await noHorizontalScroll(page, 'fixture sheet');

      // Player stats: by points, my players highlighted, my captain with the C badge.
      await sheet.getByRole('tab', { name: 'נתוני שחקנים' }).click();
      const rows = sheet.locator('[data-testid=fixture-player]');
      await rows.first().waitFor();
      const ids = await rows.evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-player'))));
      const expected = [...detail.players].sort((a, b) => b.points - a.points).map((pl) => pl.playerId);
      assert(ids.join() === expected.join(), `players by points: ${ids.join()} vs ${expected.join()}`);
      const cap = sheet.locator(`[data-testid=fixture-player][data-player="${captainId}"]`);
      assert((await cap.getAttribute('data-captain')) === 'true', 'captain row flagged');
      assert((await cap.getAttribute('data-mine')) === 'true', 'captain row is mine');
      assert((await cap.textContent())?.includes('C'), 'C badge');
      const mineCount = await sheet.locator('[data-testid=fixture-player][data-mine]').count();
      const myIds = new Set(picks.picks.map((pk) => pk.playerId));
      assert(
        mineCount === detail.players.filter((pl) => myIds.has(pl.playerId)).length,
        'my players highlighted',
      );
      await noHorizontalScroll(page, 'fixture sheet players');

      // The sheet's own refresh refetches the detail.
      const n = detailCalls.length;
      await sheet.page().getByTestId('fixture-refresh').click();
      await waitUntil(() => detailCalls.length > n, 'fixture detail refetch');

      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      assert(!new URL(page.url()).searchParams.has('fixture'), 'closing clears ?fixture');

      // Not started: the message and the kick-off time, no tabs.
      await page.locator(`[data-fixture="${other.id}"] button`).click();
      const ns = page.locator('dialog[open] [data-testid=fixture-not-started]');
      await ns.waitFor();
      assert((await ns.textContent())?.includes('המשחק עוד לא התחיל'), 'not started text');
      assert((await ns.textContent())?.includes('שריקת פתיחה'), 'kick-off time');
      assert((await page.locator('dialog[open] [role=tab]').count()) === 0, 'no tabs before kick-off');
      await page.keyboard.press('Escape');
      await page.unroute(`${API}/v1/fpl/fixtures/*`);
    },
  );

  await step(
    "Live Action: a LIVE fixture sheet (62') shows the live badge and updates on the next poll",
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const get = async (path) => {
        const r = await globalThis.fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
        assert(r.ok, `${path} → ${r.status}`);
        return r.json();
      };
      const boot = await get('/v1/fpl/bootstrap');
      const fixtures = await get(`/v1/fpl/fixtures?event=${boot.currentEvent}`);
      // Demo: fixture 87 is live at 62'.
      const fx =
        fixtures.find((x) => x.status === 'live') ?? fixtures.find((x) => x.id === 87) ?? fixtures[0];
      const of = (teamId) => boot.players.filter((pl) => pl.teamId === teamId);
      const [h1, h2] = of(fx.teamH);
      const [a1] = of(fx.teamA);
      let polls = 0;
      const live = () => {
        polls += 1;
        const second = polls > 1;
        return {
          fixture: { ...fx, status: 'live', minutes: second ? 63 : 62, teamHScore: 1, teamAScore: 0 },
          // Bonus is settled after the match; BPS is there live and moves between polls.
          stats: [
            { id: 'goals_scored', home: [{ playerId: h1.id, value: 1 }], away: [] },
            {
              id: 'bps',
              home: [
                { playerId: h1.id, value: second ? 34 : 29 },
                { playerId: h2.id, value: 18 },
              ],
              away: [{ playerId: a1.id, value: 12 }],
            },
          ],
          players: [
            { playerId: h1.id, teamId: fx.teamH, minutes: second ? 63 : 62, points: 8 },
            { playerId: h2.id, teamId: fx.teamH, minutes: second ? 63 : 62, points: 2 },
            { playerId: a1.id, teamId: fx.teamA, minutes: second ? 63 : 62, points: 2 },
          ],
          updatedAt: new Date().toISOString(),
        };
      };
      const p = await user.newPage();
      watch(p, 'live-sheet');
      await p.clock.install();
      await p.route(`${API}/v1/fpl/fixtures/*`, async (r) => {
        if (r.request().method() === 'OPTIONS') return r.continue();
        const id = Number(new URL(r.request().url()).pathname.split('/').pop());
        if (id !== fx.id) return r.fulfill(json({ error: { code: 'not_found', message: 'x' } }, 404));
        return r.fulfill(json(live()));
      });
      await p.goto(`${WEB}/live/?fixture=${fx.id}`);
      const sheet = p.locator('dialog[open] [data-testid=fixture-sheet]');
      await sheet.locator('[data-testid=fixture-details]').waitFor();
      await sheet.getByTestId('fixture-live').waitFor();
      assert((await sheet.getByTestId('fixture-live').textContent())?.includes('חי'), 'LIVE badge');
      assert((await sheet.getByTestId('fixture-status').textContent())?.includes('62'), 'minute 62');
      const bps = sheet.locator('[data-stat=bps] [data-side=home]');
      assert((await bps.textContent())?.includes('(29)'), `bps before: ${await bps.textContent()}`);
      assert((await sheet.locator('[data-stat=bonus]').count()) === 0, 'no bonus block while live');
      await sheet.getByRole('tab', { name: 'נתוני שחקנים' }).click();
      assert((await sheet.locator('[data-testid=fixture-player]').count()) === 3, 'live players render');
      await sheet.getByRole('tab', { name: 'פרטי משחק' }).click();
      // The next poll (30 s ± 15 % while live) brings the new BPS and minute without any tap.
      const before = polls;
      await p.clock.fastForward('00:36');
      await waitUntil(() => polls > before, 'a second live poll');
      await p.waitForFunction(() =>
        document
          .querySelector('dialog[open] [data-stat=bps] [data-side=home]')
          ?.textContent?.includes('(34)'),
      );
      assert((await sheet.getByTestId('fixture-status').textContent())?.includes('63'), 'minute 63');
      await noHorizontalScroll(p, 'live fixture sheet');
      await p.close();
    },
  );

  // ---------- Phase 3: Community ----------
  const POST_TEXT = 'פוסט בדיקה e2e — את מי לקפטן? https://example.com/e2e';
  const feedCard = (p, text) => p.locator('[data-testid=post-card]', { hasText: text });
  const openComposer = async (p) => {
    await p.getByTestId('composer-open').click();
    await p.locator('dialog[open] [data-testid=composer]').waitFor();
  };

  await step('Community: empty state, then a text post appears on top with its link', async () => {
    await page.goto(`${WEB}/community/`);
    await page.getByText('עוד אין פוסטים — תהיו הראשונים!').waitFor();
    await page.getByTestId('composer-open').getByText('מה דעתך על המחזור?').waitFor();
    await openComposer(page);
    const submit = page.getByTestId('composer-submit');
    assert(await submit.isDisabled(), 'post button must be disabled while empty');
    await page.getByLabel('הטקסט של הפוסט').fill(POST_TEXT);
    await page.getByText(`${POST_TEXT.length}/1000`).waitFor();
    await submit.click();
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    const card = feedCard(page, 'פוסט בדיקה e2e');
    await card.waitFor();
    assert(
      (await card.locator('a[href="https://example.com/e2e"]').count()) === 1,
      'URL in the post must be linkified',
    );
    await card.getByTestId('author-name').getByText('E2E Tester').waitFor();
    await noHorizontalScroll(page, 'community feed');
  });

  await step(
    'Community: a post with an uploaded photo (progress → preview → full-screen viewer)',
    async () => {
      await openComposer(page);
      await page.getByTestId('composer-file').setInputFiles({
        name: 'e2e.png',
        mimeType: 'image/png',
        buffer: makePng(320, 200),
      });
      const preview = page.locator('[data-testid=composer-photo] img');
      await page.waitForFunction(
        (api) =>
          document.querySelector('[data-testid=composer-photo] img')?.getAttribute('src')?.startsWith(api),
        API,
      );
      assert((await preview.count()) === 1, 'uploaded image preview');
      await page.getByLabel('הטקסט של הפוסט').fill('צילום מסך של ההעברות e2e');
      await page.getByTestId('composer-submit').click();
      const card = feedCard(page, 'צילום מסך של ההעברות e2e');
      await card.getByTestId('post-image').waitFor();
      await card.getByTestId('post-image').click();
      await page.locator('dialog.story[open] [data-testid=image-viewer] img').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('dialog.story[open]').waitFor({ state: 'detached' });
    },
  );

  await step(
    'Community: share my team (current started GW by default) → compact pitch → full sheet',
    async () => {
      await openComposer(page);
      await page.getByRole('switch', { name: /שיתוף הקבוצה שלי/ }).click();
      const gw = page.getByTestId('composer-gw');
      await gw.waitFor();
      assert((await gw.inputValue()) === '9', `default GW ${await gw.inputValue()}`);
      await page
        .getByText('FPL מציגה קבוצות רק אחרי הדדליין — לקבוצה של המחזור הבא צרפו צילום מסך')
        .waitFor();
      await page.locator('dialog[open] [data-testid=team-preview]').waitFor();
      await page.getByTestId('composer-submit').click();
      await page.locator('dialog[open]').waitFor({ state: 'detached' });
      const card = page.locator('[data-testid=post-card]').first();
      const preview = card.getByTestId('team-preview');
      await preview.waitFor();
      const tc = preview.locator('[data-testid=chip-icon][data-chip="3xc"]');
      await tc.waitFor();
      assert(((await tc.getAttribute('aria-label')) ?? '').includes('טריפל קפטן'), 'snapshot chip label');
      await preview.getByText('מחזור 9').waitFor();
      await preview.click();
      await page.locator('dialog[open] [data-testid=snapshot-sheet]').waitFor();
      await page.keyboard.press('Escape');
      await noHorizontalScroll(page, 'community team post');
    },
  );

  await step('Community: like / unlike (optimistic, persisted)', async () => {
    const like = feedCard(page, 'פוסט בדיקה e2e').getByTestId('like-button');
    assert((await like.getAttribute('aria-pressed')) === 'false', 'not liked yet');
    const put = page.waitForResponse((r) => r.url().endsWith('/like') && r.request().method() === 'PUT');
    await like.click();
    // Optimistic: pressed before the server answers (the PUT is still in flight or just landed).
    await feedCard(page, 'פוסט בדיקה e2e')
      .locator('[data-testid=like-button][aria-pressed=true]')
      .waitFor({ timeout: 1500 });
    assert((await put).ok(), 'PUT like failed');
    await page.reload();
    const again = feedCard(page, 'פוסט בדיקה e2e').getByTestId('like-button');
    await again.waitFor();
    assert((await again.getAttribute('aria-pressed')) === 'true', 'like did not persist');
    assert((await again.innerText()).includes('1'), 'like count 1');
    const del = page.waitForResponse((r) => r.url().endsWith('/like') && r.request().method() === 'DELETE');
    await again.click();
    assert((await del).ok(), 'DELETE like failed');
    await feedCard(page, 'פוסט בדיקה e2e').locator('[data-testid=like-button][aria-pressed=false]').waitFor();
  });

  let threadUrl = '';
  await step('Community thread: comment, then delete own comment', async () => {
    await feedCard(page, 'פוסט בדיקה e2e').getByTestId('comments-link').click();
    await page.waitForURL('**/community/?post=*');
    threadUrl = page.url();
    await page.getByText('עוד אין תגובות — מה דעתכם?').waitFor();
    await page.getByTestId('comment-input').fill('תגובה ראשונה e2e');
    await page.getByTestId('comment-send').click();
    const comment = page.locator('[data-testid=comment]', { hasText: 'תגובה ראשונה e2e' });
    await comment.waitFor();
    await page.getByTestId('comment-input').fill('תגובה שנשארת e2e');
    await page.getByTestId('comment-send').click();
    await page.locator('[data-testid=comment]', { hasText: 'תגובה שנשארת e2e' }).waitFor();
    await comment.getByTestId('content-menu').click();
    await page.locator('dialog[open]').getByRole('button', { name: 'מחיקה' }).click();
    await page.getByRole('button', { name: 'כן, למחוק' }).click();
    await comment.waitFor({ state: 'detached' });
    await page.reload();
    await page.locator('[data-testid=comment]', { hasText: 'תגובה שנשארת e2e' }).waitFor();
    assert(
      (await page.locator('[data-testid=comment]', { hasText: 'תגובה ראשונה e2e' }).count()) === 0,
      'deleted comment came back',
    );
    await noHorizontalScroll(page, 'community thread');
  });

  await step('Profile → My posts lists the posts and opens a thread', async () => {
    await page.goto(`${WEB}/profile/`);
    await page.getByRole('heading', { name: 'הפוסטים שלי' }).waitFor();
    const rows = page.getByTestId('my-post');
    await rows.first().waitFor();
    assert((await rows.count()) === 3, `my posts: ${await rows.count()}`);
    await rows.filter({ hasText: 'פוסט בדיקה e2e' }).click();
    await page.waitForURL('**/community/?post=*');
    await page.getByTestId('thread').waitFor();
  });

  const fan2Ctx = await newContext(browser);
  const fan2 = await fan2Ctx.newPage();
  watch(fan2, 'fan2');
  await step('a second fan reports the first fan’s post (reason + note)', async () => {
    await fan2.goto(`${WEB}/onboarding/`);
    await fan2.getByRole('button', { name: 'בואו נתחיל' }).click();
    await fan2.getByLabel('איך לקרוא לכם?').fill('E2E Second');
    await emailField(fan2).fill(EMAIL.second);
    await fan2.getByLabel('Team ID של FPL').fill(DEMO.vice);
    await fan2.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
    await fan2.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
    await fan2.waitForURL('**/news/');
    await fan2.goto(threadUrl);
    await fan2.locator('[data-testid=comment]', { hasText: 'תגובה שנשארת e2e' }).waitFor();
    const card = fan2.locator('[data-testid=thread] [data-testid=post-card]');
    await card.getByTestId('content-menu').click();
    const sheet = fan2.locator('dialog[open]');
    await sheet.getByRole('button', { name: 'דיווח' }).waitFor(); // the sheet is its own chunk: it is up
    assert((await sheet.getByRole('button', { name: 'מחיקה' }).count()) === 0, 'no delete on others’ posts');
    await sheet.getByRole('button', { name: 'דיווח' }).click();
    await sheet.getByLabel('ספאם או פרסומת').check();
    await sheet.getByLabel(/פרטים נוספים/).fill('נראה כמו ספאם');
    await sheet.getByRole('button', { name: 'שליחת הדיווח' }).click();
    await fan2.getByText('תודה! הדיווח הועבר לצוות.').waitFor();
  });

  const modCtx = await newContext(browser);
  const mod = await modCtx.newPage();
  watch(mod, 'moderator');
  await step('admin removes the reported post from the reports queue', async () => {
    await mod.goto(`${WEB}/admin/login/`);
    await mod.getByLabel('שם משתמש').fill(ADMIN.username);
    await mod.getByLabel('סיסמה').fill(ADMIN.password);
    await mod.getByRole('button', { name: 'כניסה' }).click();
    await mod.waitForURL('**/admin/');
    await mod.getByRole('tablist', { name: 'אזורי ניהול' }).getByRole('tab', { name: 'קהילה' }).click();
    await mod.waitForURL('**/admin/?view=community');
    // An open report needs attention: the reports card opens by itself.
    await mod.locator('[data-testid=admin-card][data-card="community.reports"][data-open=true]').waitFor();
    const group = mod.locator('[data-testid=reports] li', { hasText: 'פוסט בדיקה e2e' });
    await group.waitFor();
    await group.getByText('ספאם או פרסומת').waitFor();
    await group.getByText('נראה כמו ספאם').waitFor();
    await group.getByRole('button', { name: 'הסרה' }).click();
    await mod.getByTestId('resolve-confirm').click();
    await group.waitFor({ state: 'detached' });
    await mod.getByText('אין דיווחים פתוחים').waitFor();
    await noHorizontalScroll(mod, 'admin community');
    await page.goto(`${WEB}/community/`);
    await feedCard(page, 'צילום מסך של ההעברות e2e').waitFor();
    // The device cache may show it for a moment; the background revalidation must take it out.
    await feedCard(page, 'פוסט בדיקה e2e').waitFor({ state: 'detached', timeout: 15_000 });
  });

  await step('admin bans the second fan → their composer is blocked with the notice', async () => {
    await openCard(mod, 'community.users');
    await mod.getByTestId('users-search').fill('E2E Second');
    const row = mod.locator('[data-testid=user-row]', { hasText: 'E2E Second' });
    await row.waitFor();
    await row.getByRole('button', { name: 'השעיה', exact: true }).click();
    const sheet = mod.locator('dialog[open]');
    await sheet.getByTestId('ban-confirm').click();
    await sheet.getByText('צריך לכתוב סיבה').waitFor(); // reason is required
    await sheet.getByLabel('סיבת ההשעיה').fill('בדיקת e2e');
    await sheet.getByTestId('ban-confirm').click();
    await row.getByText('מושעה').waitFor();

    await fan2.goto(`${WEB}/community/`);
    await fan2.getByTestId('banned-notice').getByText('החשבון שלך מושעה מפרסום כרגע').waitFor();
    assert(await fan2.getByTestId('composer-open').isDisabled(), 'composer must be blocked while banned');
    await feedCard(fan2, 'צילום מסך של ההעברות e2e').getByTestId('comments-link').click();
    await fan2.waitForURL('**/community/?post=*');
    await fan2.getByTestId('banned-notice').waitFor();
    await fan2.getByTestId('comment-input').waitFor();
    assert(
      await fan2.getByTestId('comment-input').isDisabled(),
      'comment input must be blocked while banned',
    );
    assert(
      await fan2.locator('[data-testid=thread] [data-testid=like-button]').isDisabled(),
      'like must be blocked while banned',
    );
  });

  await step('admin lifts the ban → the second fan can post again and the notice goes away', async () => {
    const row = mod.locator('[data-testid=user-row]', { hasText: 'E2E Second' });
    await row.getByRole('button', { name: 'ביטול השעיה' }).click();
    await mod.getByTestId('ban-confirm').click();
    await row.getByRole('button', { name: 'השעיה', exact: true }).waitFor();
    await fan2.goto(`${WEB}/community/`);
    await openComposer(fan2);
    await fan2.getByLabel('הטקסט של הפוסט').fill('חזרתי לפרסם e2e');
    await fan2.getByTestId('composer-submit').click();
    await feedCard(fan2, 'חזרתי לפרסם e2e').waitFor();
    await fan2.getByTestId('banned-notice').waitFor({ state: 'detached' });
  });

  await step(
    'admin fixes a fan’s email in Admin → Users → the fan signs in with it on a new device',
    async () => {
      const row = mod.locator('[data-testid=user-row]', { hasText: 'E2E Second' });
      await row.getByTestId('user-email').getByText(EMAIL.second).waitFor();
      await row.getByRole('button', { name: 'האימייל של E2E Second' }).click();
      const sheet = mod.locator('dialog[open] [data-testid=email-sheet]');
      await sheet.waitFor();
      assert(
        (await emailField(sheet).inputValue()) === EMAIL.second,
        'the sheet starts with the current email',
      );
      // Someone else's email is refused on the field.
      await emailField(sheet).fill(EMAIL.tester);
      await sheet.getByTestId('email-save').click();
      await sheet.getByText('האימייל הזה כבר משויך לחשבון אחר.').waitFor();
      await noHorizontalScroll(mod, 'admin email sheet');
      const fixed = 'e2e.second.fixed@example.com';
      await emailField(sheet).fill(fixed);
      await sheet.getByTestId('email-save').click();
      await sheet.waitFor({ state: 'detached' });
      await row.getByTestId('user-email').getByText(fixed).waitFor();
      const ctx = await newContext(browser);
      const p = await ctx.newPage();
      watch(p, 'fan2-new-device');
      await p.goto(`${WEB}/onboarding/`);
      await p.getByRole('button', { name: /התחברו עם אימייל/ }).click();
      await emailField(p).fill(fixed);
      await p.getByLabel('Team ID של FPL').fill(DEMO.vice);
      await p.getByRole('button', { name: 'התחברות', exact: true }).click();
      await p.waitForURL('**/news/');
      await ctx.close();
      // Their existing device stays signed in.
      await fan2.goto(`${WEB}/profile/`);
      await fan2.getByRole('button', { name: 'התנתקות' }).waitFor();
    },
  );

  await step('an account without an email gets the blocking pop-up on load and saves one', async () => {
    // The admin clears the email (as for an account made before email was required).
    const row = mod.locator('[data-testid=user-row]', { hasText: 'E2E Second' });
    await row.getByRole('button', { name: 'האימייל של E2E Second' }).click();
    const sheet = mod.locator('dialog[open] [data-testid=email-sheet]');
    await emailField(sheet).fill('');
    await sheet.getByTestId('email-save').click();
    await sheet.waitFor({ state: 'detached' });
    await row.getByTestId('user-email').getByText('אין אימייל').waitFor();

    await fan2.goto(`${WEB}/news/`);
    const prompt = fan2.locator('dialog[open][data-testid=email-prompt]');
    await prompt.waitFor({ timeout: 15_000 }); // the device copy of `me` still has one: shown once revalidated
    await prompt.getByText('מעכשיו מתחברים עם אימייל ו־Team ID', { exact: false }).waitFor();
    assert((await prompt.getByRole('button', { name: 'סגירה' }).count()) === 0, 'no close button');
    await fan2.keyboard.press('Escape');
    await sleep(300);
    assert((await prompt.count()) === 1, 'Esc does not dismiss the pop-up');
    await noHorizontalScroll(fan2, 'email pop-up');
    await emailField(prompt).fill('nope');
    await prompt.getByTestId('email-prompt-save').click();
    await prompt.getByText('כתובת אימייל לא תקינה').waitFor();
    await emailField(prompt).fill(EMAIL.tester);
    await prompt.getByTestId('email-prompt-save').click();
    await prompt.getByText('האימייל הזה כבר משויך לחשבון אחר.').waitFor();
    await emailField(prompt).fill(EMAIL.second);
    await prompt.getByTestId('email-prompt-save').click();
    await prompt.waitFor({ state: 'detached' });
    const token = await fan2.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const me = await (
      await globalThis.fetch(`${API}/v1/me`, { headers: { authorization: `Bearer ${token}` } })
    ).json();
    assert(me.email === EMAIL.second, `saved email: ${me.email}`);
    // Gone for good: not on the next load.
    await fan2.reload();
    await fan2.locator('[data-testid=news-card]').first().waitFor();
    await sleep(3_000);
    assert((await fan2.locator('dialog[open][data-testid=email-prompt]').count()) === 0, 'asked only once');
    await fan2.goto(`${WEB}/profile/`);
    await fan2.getByTestId('profile-email').getByText(EMAIL.second).waitFor();
    // Never for an admin-only account (password sign-in, no Team ID).
    await mod.goto(`${WEB}/news/`);
    await mod.locator('[data-testid=news-card]').first().waitFor();
    await sleep(2_500);
    assert(
      (await mod.locator('dialog[open][data-testid=email-prompt]').count()) === 0,
      'no pop-up for admins',
    );
    await mod.goto(`${WEB}/admin/?view=community`);
  });

  await step('admin hides a News item, then restores it from Admin → Community', async () => {
    await mod.goto(`${WEB}/news/`);
    const card = mod.locator('#news-' + EP.apple.id);
    await card.getByRole('button', { name: 'הסתרה מהפיד' }).click();
    await mod.getByRole('button', { name: 'כן, להסתיר' }).click();
    await card.waitFor({ state: 'detached' });
    await mod.goto(`${WEB}/admin/?view=community`);
    await openCard(mod, 'community.hidden');
    const hidden = mod.locator('[data-testid=hidden-item]', { hasText: 'פרק 61' });
    await hidden.waitFor();
    await hidden.getByRole('button', { name: 'שחזור' }).click();
    await hidden.waitFor({ state: 'detached' });
    await mod.goto(`${WEB}/news/`);
    await mod.locator('#news-' + EP.apple.id).waitFor();
  });
  await modCtx.close();
  await fan2Ctx.close();

  // ---------- Phase 4: live updates (broadcast), admin password, terms ----------
  const BROADCAST_TEXT = 'עדכון חי e2e — סלאח כובש!';
  const target = (p, tg) => p.locator(`[data-testid=broadcast-target][data-target=${tg}]`);

  await step('admin home leads with the live-update card; it opens the composer', async () => {
    await admin.goto(`${WEB}/admin/`);
    const card = admin.getByTestId('live-update-card');
    await card.waitFor();
    await openCard(admin, 'settings.league');
    const league = admin.getByLabel('League ID של הליגה הקלאסית');
    await league.waitFor();
    const cardBox = await card.boundingBox();
    const leagueBox = await league.boundingBox();
    assert(cardBox && leagueBox && cardBox.y < leagueBox.y, 'the live-update card must come before settings');
    await card.click();
    await admin.waitForURL('**/admin/?view=broadcast');
    await admin.getByRole('heading', { name: 'עדכון חי' }).waitFor();
    await noHorizontalScroll(admin, 'broadcast composer');
  });

  await step('composer: X disabled with the paid note; a template chip inserts editable text', async () => {
    const x = target(admin, 'x');
    await x.waitFor();
    assert((await x.getAttribute('data-available')) === 'false', 'X must be unavailable in e2e');
    assert(await x.getByRole('switch').isDisabled(), 'X switch must be disabled');
    await x
      .getByTestId('broadcast-x-paid')
      .getByText("פיצ'ר בתשלום — צרו קשר עם היוצר אם תרצו להפעיל אותו")
      .waitFor();
    for (const tg of ['news', 'push']) {
      const on = await target(admin, tg).getByRole('switch').getAttribute('aria-checked');
      assert(on === 'true', `${tg} is on by default`);
    }
    assert((await admin.getByTestId('x-counter').count()) === 0, 'no X counter while X is off');
    await admin.getByRole('button', { name: '⚽ גול!' }).click();
    const text = admin.getByTestId('broadcast-text');
    assert(
      (await text.inputValue()).startsWith('⚽ גול! [שחקן]'),
      `template text: ${await text.inputValue()}`,
    );
    // The selection is made on the next animation frame: wait for it rather than racing it.
    await text
      .evaluate(
        (el) =>
          new Promise((resolve) => {
            const until = Date.now() + 2_000;
            const tick = () =>
              el.value.slice(el.selectionStart, el.selectionEnd) !== '' || Date.now() > until
                ? resolve(null)
                : globalThis.requestAnimationFrame(tick);
            tick();
          }),
      )
      .catch(() => {});
    const selected = await text.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd));
    assert(selected === '[שחקן]', `the first placeholder is selected, got "${selected}"`);
    await admin.keyboard.type('סלאח');
    assert((await text.inputValue()).startsWith('⚽ גול! סלאח כובש'), 'typing replaces the placeholder');
  });

  await step('composer: the X counter is shown and enforced only when X is selected', async () => {
    // X needs the paid API keys, so e2e simulates "X connected" by answering the targets call on the client.
    await admin.route(`${API}/v1/admin/broadcast/targets`, (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': WEB },
        body: JSON.stringify({
          targets: [
            { target: 'news', available: true, reason: null, reasonCode: null, paidFeature: false },
            { target: 'push', available: true, reason: null, reasonCode: null, paidFeature: false },
            { target: 'x', available: true, reason: null, reasonCode: null, paidFeature: true },
          ],
        }),
      }),
    );
    await admin.reload();
    const x = target(admin, 'x');
    await admin.locator('[data-testid=broadcast-target][data-target=x][data-available=true]').waitFor();
    assert((await admin.getByTestId('x-counter').count()) === 0, 'X available but off → no counter');
    await x.getByRole('switch').click();
    const counter = admin.getByTestId('x-counter');
    const text = admin.getByTestId('broadcast-text');
    await text.fill('⚽ https://example.com/a/really/long/link/that/x/shortens/to/23');
    await counter.getByText('26/280').waitFor(); // emoji 2 + space 1 + any URL 23
    await text.fill('א'.repeat(281));
    await counter.getByText('281/280').waitFor();
    assert((await counter.getAttribute('data-over')) === 'true', 'counter turns red over 280');
    await admin.getByTestId('broadcast-review').click();
    await admin.getByText('ארוך מדי ל־X').first().waitFor();
    assert((await admin.locator('dialog[open]').count()) === 0, 'no confirm step while too long for X');
    await x.getByRole('switch').click(); // X off → the same text is fine for News / push
    assert((await admin.getByTestId('x-counter').count()) === 0, 'counter hidden once X is off');
    await admin.getByTestId('broadcast-review').click();
    await admin.locator('dialog[open] [data-testid=broadcast-confirm]').waitFor();
    await admin.keyboard.press('Escape');
    await admin.locator('dialog[open]').waitFor({ state: 'detached' });
    await admin.unroute(`${API}/v1/admin/broadcast/targets`);
  });

  let broadcastNewsUrl = '';
  await step(
    'admin sends a live update (News + Push, with a photo) and sees per-target results',
    async () => {
      await admin.goto(`${WEB}/admin/?view=broadcast`);
      await target(admin, 'news').waitFor();
      await admin.getByTestId('broadcast-text').fill(BROADCAST_TEXT);
      await admin.getByLabel('כותרת (לא חובה)').fill('גול e2e');
      await admin.getByTestId('broadcast-file').setInputFiles({
        name: 'goal.png',
        mimeType: 'image/png',
        buffer: makePng(320, 200),
      });
      await admin.waitForFunction(
        (api) =>
          document.querySelector('[data-testid=broadcast-photo] img')?.getAttribute('src')?.startsWith(api),
        API,
      );
      await admin.getByTestId('broadcast-review').click();
      const confirm = admin.locator('dialog[open] [data-testid=broadcast-confirm]');
      await confirm.waitFor();
      await confirm.getByText(BROADCAST_TEXT).waitFor();
      await confirm.getByText('פיד החדשות').waitFor();
      await confirm.getByText('התראה', { exact: true }).waitFor();
      assert((await confirm.getByText('X', { exact: true }).count()) === 0, 'X is not a destination');
      await admin.getByTestId('broadcast-send').click();
      const results = admin.getByTestId('broadcast-results');
      await results.waitFor();
      const news = results.locator('[data-testid=broadcast-result][data-target=news]');
      assert((await news.getAttribute('data-status')) === 'ok', 'news target ok');
      const push = results.locator('[data-testid=broadcast-result][data-target=push]');
      const pushStatus = await push.getAttribute('data-status');
      assert(pushStatus === 'ok' || pushStatus === 'skipped', `push target: ${pushStatus}`);
      // Outcomes are localized from the API's codes (the English `detail` is for logs).
      await news
        .getByTestId('broadcast-result-text')
        .getByText('פורסם בפיד החדשות', { exact: true })
        .waitFor();
      const pushText = (await push.getByTestId('broadcast-result-text').textContent()) ?? '';
      assert(
        pushText === 'עוד אף אחד לא הפעיל התראות חיות' || /^נשלח ל־\d+ מתוך \d+ מכשירים$/.test(pushText),
        `localized push outcome: "${pushText}"`,
      );
      assert(
        (await results.locator('[data-testid=broadcast-result][data-target=x]').count()) === 0,
        'no X result',
      );
      const saved = await admin.evaluate(() =>
        globalThis.localStorage.getItem('fant.admin.broadcastTargets'),
      );
      assert(saved === '["news","push"]', `remembered targets: ${saved}`);
      await noHorizontalScroll(admin, 'broadcast results');
      await news.getByTestId('broadcast-result-link').click();
      await admin.waitForURL('**/news/?item=*');
      broadcastNewsUrl = admin.url();
      await admin.locator('[data-testid=news-card]', { hasText: BROADCAST_TEXT }).first().waitFor();
    },
  );

  await step('the live update is in the fan’s News feed; history lists it; the composer resets', async () => {
    await page.goto(`${WEB}/news/`);
    const card = page.locator('[data-testid=news-card]', { hasText: BROADCAST_TEXT });
    await card.waitFor();
    await card.getByText('גול e2e').waitFor();
    await admin.goto(`${WEB}/admin/?view=broadcast`);
    await openCard(admin, 'broadcast.history');
    const item = admin.locator('[data-testid=broadcast-history-item]', { hasText: BROADCAST_TEXT });
    await item.waitFor();
    await item.getByText('גול e2e').waitFor();
    await item.locator('summary').click();
    await item.locator('[data-testid=broadcast-result][data-target=news][data-status=ok]').waitFor();
    assert((await admin.getByTestId('broadcast-text').inputValue()) === '', 'fresh composer');
    // The next update starts from the remembered targets.
    const on = await target(admin, 'push').getByRole('switch').getAttribute('aria-checked');
    assert(on === 'true', 'push remembered');
    assert(broadcastNewsUrl.includes('/news/?item='), 'news deep link');
  });

  await step(
    'a live update with a photo shows it on its News card; the cold-start preload is that very image, fetched once',
    async () => {
      const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const ctx = await newContext(browser);
      await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      const p = await ctx.newPage();
      watch(p, 'live-update-photo');
      const mediaLoads = [];
      p.on('request', (r) => {
        if (r.resourceType() === 'image' && new URL(r.url()).pathname.startsWith('/media/'))
          mediaLoads.push(r.url());
      });
      await p.goto(`${WEB}/news/`);
      const card = p.locator('[data-testid=news-card]', { hasText: BROADCAST_TEXT }).first();
      await card.waitFor();
      // It is the newest item: the first card of the feed, so its photo is the screen's LCP.
      assert(
        (await p.locator('[data-testid=news-card]').first().textContent())?.includes(BROADCAST_TEXT),
        'the live update is the first card',
      );
      const img = card.locator('img[src*="/media/"]').first();
      await img.waitFor();
      await p.waitForFunction((el) => el.complete && el.naturalWidth > 0, await img.elementHandle());
      const { currentSrc, priority } = await img.evaluate((el) => ({
        currentSrc: el.currentSrc,
        priority: el.getAttribute('fetchpriority'),
      }));
      assert(priority === 'high', `first card photo fetchpriority: ${priority}`);
      const preloads = await p.evaluate(() =>
        [...document.querySelectorAll('link[rel=preload][as=image]')]
          // Next's own preload of the header logo is static; the feed preload is the one for API media.
          .filter((l) => new URL(l.href).pathname.startsWith('/media/'))
          .map((l) => ({ href: l.href, srcset: l.getAttribute('imagesrcset') ?? '' })),
      );
      assert(preloads.length === 1, `one media preload (got ${preloads.length})`);
      const candidates = [
        preloads[0].href,
        ...preloads[0].srcset.split(',').map((c) => c.trim().split(' ')[0]),
      ];
      assert(
        candidates.includes(currentSrc),
        `preloaded ${JSON.stringify(preloads[0])}, shown ${currentSrc}`,
      );
      await sleep(500);
      assert(mediaLoads.length === 1, `the photo is downloaded once (got ${mediaLoads.join(', ')})`);
      assert(mediaLoads[0] === currentSrc, `downloaded ${mediaLoads[0]}, shown ${currentSrc}`);
      await noHorizontalScroll(p, 'news with a live-update photo');
      await ctx.close();
    },
  );

  await step(
    'sign-up with an unknown Team ID offers: try again, create an FPL team, continue as guest',
    async () => {
      const ctx = await newContext(browser);
      await joinLeagueRoutes(ctx);
      // FPL has no such team: the API's "not found" (what FPL's 404 becomes).
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/fpl/entries/99999999',
        (r) => r.fulfill(json({ error: { code: 'not_found', message: 'no such team' } }, 404)),
      );
      const p = await ctx.newPage();
      watch(p, 'guest');
      const authed = [];
      p.on('request', (r) => {
        if (r.url().startsWith(API) && r.headers().authorization) authed.push(r.url());
      });
      await p.goto(`${WEB}/onboarding/`);
      await p.getByRole('button', { name: 'בואו נתחיל' }).click();
      await p.getByLabel('איך לקרוא לכם?').fill('Guest Tester');
      await emailField(p).fill(EMAIL.guest);
      const field = p.getByLabel('Team ID של FPL');
      await field.fill('99999999');
      await p.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
      const options = p.getByTestId('team-not-found');
      await options.waitFor();
      await noHorizontalScroll(p, 'team not found options');
      // 1. Try again: back in the field, the value selected for retyping.
      await options.getByTestId('team-retry').click();
      const sel = await p.evaluate(() => {
        const el = document.activeElement;
        return el?.tagName === 'INPUT' ? { v: el.value, s: el.selectionStart, e: el.selectionEnd } : null;
      });
      assert(
        sel && sel.v === '99999999' && sel.s === 0 && sel.e === 8,
        `focused + selected: ${JSON.stringify(sel)}`,
      );
      await p.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
      await options.waitFor();
      // 2. Create a team: FPL's own site, opened outside the app, with the come-back hint.
      const create = options.getByTestId('team-create');
      assert(
        (await create.getAttribute('href')) === 'https://fantasy.premierleague.com/',
        'create-team link',
      );
      await options.getByText('אחרי שיצרתם קבוצה, חזרו והזינו את ה־Team ID').waitFor();
      const [popup] = await Promise.all([p.waitForEvent('popup'), create.click()]);
      await popup.close();
      // 3. Continue as guest: into the app, remembered on the device.
      await options.getByTestId('team-guest').click();
      await p.waitForURL('**/news/');
      await p.locator('[data-testid=news-card]').first().waitFor();
      assert(
        (await p.evaluate(() => globalThis.localStorage.getItem('fant.guest'))) === '1',
        'guest remembered',
      );
      await p.getByTestId('join-bar').waitFor(); // guests are invited to the league too

      // Guests browse the public tabs…
      await p.goto(`${WEB}/table/`);
      await p.locator('main ol li button').first().waitFor();
      await p.goto(`${WEB}/live/`);
      await p.locator('main ol li button').first().waitFor();
      await p.locator('[data-fixture] button').first().click();
      await p.locator('dialog[open] [data-testid=fixture-sheet]').waitFor();
      await p.keyboard.press('Escape');
      await p.goto(`${WEB}/live/?view=captains`);
      await p.getByText('הקפטן של דור').first().waitFor();
      assert((await p.getByText('הקפטן שלי').count()) === 0, 'no "my captain" row for a guest');
      // …read Community, and every account-only action asks them to sign up.
      await p.goto(`${WEB}/community/`);
      await p.locator('[data-testid=post-card]').first().waitFor();
      await p.getByTestId('signup-prompt').first().waitFor();
      assert((await p.getByTestId('composer-open').count()) === 0, 'no composer for a guest');
      await p.locator('[data-testid=post-card] [data-testid=like-button]').first().click();
      await p.locator('dialog[open] [data-testid=signup-prompt]').waitFor();
      await p.keyboard.press('Escape');
      await p.locator('[data-testid=post-card] [data-testid=content-menu]').first().click();
      await p.locator('dialog[open] [data-testid=signup-prompt]').waitFor();
      await p.keyboard.press('Escape');
      await p.locator('[data-testid=post-card] [data-testid=comments-link]').first().click();
      await p.waitForURL('**/community/?post=*');
      await p.getByTestId('signup-prompt').waitFor();
      await p.goto(`${WEB}/my-team/`);
      await p.getByTestId('signup-prompt').waitFor();
      await p.goto(`${WEB}/news/`);
      await p.locator('[data-testid=news-card]').first().waitFor();
      assert((await p.getByTestId('push-prompt').count()) === 0, 'no notifications prompt for a guest');
      // Reopening skips onboarding.
      await p.reload();
      await p.locator('[data-testid=news-card]').first().waitFor();
      assert(p.url().endsWith('/news/'), `guest reopen: ${p.url()}`);
      // Profile → Sign up: back to the form, prefilled with what they typed.
      await p.goto(`${WEB}/profile/`);
      await p.getByTestId('join-bar').waitFor();
      await p.getByTestId('signup-link').click();
      await p.waitForURL('**/onboarding/?signup=1');
      await p.getByLabel('Team ID של FPL').waitFor();
      assert((await p.getByLabel('Team ID של FPL').inputValue()) === '99999999', 'Team ID prefilled');
      assert((await p.getByLabel('איך לקרוא לכם?').inputValue()) === 'Guest Tester', 'name prefilled');
      assert((await emailField(p).inputValue()) === EMAIL.guest, 'email prefilled');
      assert(authed.length === 0, `guest requests carried an auth header: ${authed.join(', ')}`);
      const kept = await persistedKeys(p);
      assert(
        !kept.some((k) => /^(me|fpl,(entry|picks|live)|league,position)/.test(k)),
        `per-user data persisted for a guest: ${kept.join(' · ')}`,
      );

      // The guest signs up for real: the prefill (name + Team ID) is wiped — on a shared phone the next person
      // must start blank — and stays gone after signing out.
      const draft = () => p.evaluate(() => globalThis.localStorage.getItem('fant.guest.draft'));
      assert((await draft()) !== null, 'the prefill was kept while a guest');
      await p.getByLabel('Team ID של FPL').fill('1000009');
      await p.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
      await p.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
      await p.waitForURL('**/news/');
      assert((await draft()) === null, 'sign-up prefill cleared after registering');
      assert(
        (await p.evaluate(() => globalThis.localStorage.getItem('fant.guest'))) === null,
        'no longer a guest',
      );
      await p.goto(`${WEB}/profile/`);
      await p.getByRole('button', { name: 'התנתקות' }).click();
      await p.getByRole('button', { name: 'התנתקות' }).first().click();
      await p.waitForURL('**/onboarding/');
      assert((await draft()) === null, 'sign-up prefill still gone after signing out');
      await ctx.close();
    },
  );

  const NEW_PASSWORD = 'e2e-new-admin-password';
  await step('admin password: validation, wrong current password, then a successful change', async () => {
    await admin.goto(`${WEB}/admin/?view=account`);
    await admin.getByRole('heading', { name: 'שינוי סיסמה' }).waitFor();
    const current = admin.getByLabel('הסיסמה הנוכחית');
    const next = admin.getByLabel('סיסמה חדשה', { exact: true });
    const confirm = admin.getByLabel('אימות הסיסמה החדשה');
    await current.fill('not-the-password');
    await next.fill('short');
    await admin.getByTestId('password-submit').click();
    await admin.getByText('הסיסמה החדשה צריכה לפחות 10 תווים').waitFor();
    await next.fill(NEW_PASSWORD);
    await confirm.fill(NEW_PASSWORD + 'x');
    await admin.getByTestId('password-submit').click();
    await admin.getByText('הסיסמאות לא תואמות').waitFor();
    // Show-password toggle
    assert((await next.getAttribute('type')) === 'password', 'hidden by default');
    await admin.getByRole('button', { name: 'הצגת הסיסמה' }).nth(1).click();
    assert((await next.getAttribute('type')) === 'text', 'shown after the toggle');
    await confirm.fill(NEW_PASSWORD);
    await admin.getByTestId('password-submit').click();
    await admin.getByText('הסיסמה הנוכחית שגויה').waitFor();
    assert(admin.url().endsWith('/admin/?view=account'), 'a wrong current password must not sign out');
    await current.fill(ADMIN.password);
    await admin.getByTestId('password-submit').click();
    await admin.getByText('הסיסמה שונתה. המכשירים האחרים נותקו.').waitFor();
    assert((await current.inputValue()) === '', 'form cleared');
  });

  await step('the new admin password signs in (the old one does not), then it is changed back', async () => {
    const ctx = await newContext(browser);
    const p2 = await ctx.newPage();
    watch(p2, 'admin-2');
    await p2.goto(`${WEB}/admin/login/`);
    await p2.getByLabel('שם משתמש').fill(ADMIN.username);
    await p2.getByLabel('סיסמה').fill(ADMIN.password);
    await p2.getByRole('button', { name: 'כניסה' }).click();
    await p2.getByText('שם משתמש או סיסמה שגויים').waitFor();
    await p2.getByLabel('סיסמה').fill(NEW_PASSWORD);
    await p2.getByRole('button', { name: 'כניסה' }).click();
    await p2.waitForURL('**/admin/');
    await p2.getByTestId('live-update-card').waitFor();
    await ctx.close();
    // Back to the original so the later journeys (and reruns) keep working. This device stayed signed in.
    await admin.getByLabel('הסיסמה הנוכחית').fill(NEW_PASSWORD);
    await admin.getByLabel('סיסמה חדשה', { exact: true }).fill(ADMIN.password);
    await admin.getByLabel('אימות הסיסמה החדשה').fill(ADMIN.password);
    await admin.getByTestId('password-submit').click();
    await admin.getByText('הסיסמה שונתה. המכשירים האחרים נותקו.').waitFor();
    await noHorizontalScroll(admin, 'admin account');
  });

  await step('block: fan A blocks fan B → B’s post disappears for A only; unblock restores it', async () => {
    const B_POST = 'חזרתי לפרסם e2e'; // fan2 ("E2E Second") posted it in Phase 3
    await page.goto(`${WEB}/community/`);
    const bCard = feedCard(page, B_POST);
    await bCard.waitFor();
    // Not offered on your own content.
    const own = feedCard(page, 'צילום מסך של ההעברות e2e');
    await own.getByTestId('content-menu').click();
    await page.locator('dialog[open]').getByRole('button', { name: 'מחיקה' }).waitFor(); // the sheet is up
    assert(
      (await page.locator('dialog[open] [data-testid=block-user]').count()) === 0,
      'no block on own post',
    );
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'detached' });
    await bCard.getByTestId('content-menu').click();
    await page.locator('dialog[open]').getByTestId('block-user').click();
    const sheet = page.locator('dialog[open] [data-testid=block-sheet]');
    await sheet.getByText('הם לא יקבלו הודעה על החסימה').waitFor();
    await page.getByRole('dialog', { name: 'לחסום את E2E Second?' }).waitFor();
    await sheet.getByTestId('block-confirm').click();
    await page.getByText('חסמתם את E2E Second').waitFor();
    await bCard.waitFor({ state: 'detached' });
    await page.reload();
    await feedCard(page, 'צילום מסך של ההעברות e2e').waitFor();
    assert((await feedCard(page, B_POST).count()) === 0, 'blocked author stays hidden after reload');
    // Others still see it.
    await admin.goto(`${WEB}/community/`);
    await feedCard(admin, B_POST).waitFor();
    // Profile → Blocked users → unblock.
    await page.goto(`${WEB}/profile/`);
    const row = page.locator('[data-testid=blocked-user]', { hasText: 'E2E Second' });
    await row.waitFor();
    await noHorizontalScroll(page, 'profile blocked users');
    await row.getByRole('button', { name: 'ביטול חסימה' }).click();
    await page.getByTestId('blocked-empty').waitFor();
    await page.goto(`${WEB}/community/`);
    await feedCard(page, B_POST).waitFor();
  });

  await step(
    'delete account: a fresh fan deletes it, the token dies, and the Team ID can register again',
    async () => {
      const ctx = await newContext(browser);
      const fan = await ctx.newPage();
      watch(fan, 'deleter');
      const register = async (name) => {
        await fan.goto(`${WEB}/onboarding/`);
        await fan.getByRole('button', { name: 'בואו נתחיל' }).click();
        await fan.getByLabel('איך לקרוא לכם?').fill(name);
        await emailField(fan).fill('e2e.leaver@example.com'); // freed by the deletion, so reusable
        await fan.getByLabel('Team ID של FPL').fill(DEMO.normal);
        await fan.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
        await fan.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
        await fan.waitForURL('**/news/');
      };
      await register('E2E Leaver');
      const token = await fan.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      assert(token, 'signed in');
      await fan.goto(`${WEB}/profile/`);
      await fan.getByTestId('delete-account-open').click();
      const sheet = fan.locator('dialog[open] [data-testid=delete-account-sheet]');
      await sheet.getByText('קבוצת ה־FPL שלכם לא נפגעת', { exact: false }).waitFor();
      const submit = sheet.getByTestId('delete-account-submit');
      assert(await submit.isDisabled(), 'disabled until the word is typed');
      await sheet.getByTestId('delete-account-confirm-input').fill('מחקקק');
      assert(await submit.isDisabled(), 'a wrong word keeps it disabled');
      await sheet.getByTestId('delete-account-confirm-input').fill('מחק');
      await noHorizontalScroll(fan, 'delete account sheet');
      await submit.click();
      await fan.waitForURL('**/onboarding/');
      await fan.getByText('החשבון נמחק. תודה שהייתם איתנו!').waitFor();
      assert(
        (await fan.evaluate(() => globalThis.localStorage.getItem('fant.token'))) === null,
        'token cleared',
      );
      const left = (await persistedKeys(fan)).filter((k) => PRIVATE_KEY.test(k));
      assert(left.length === 0, `persisted after account deletion: ${left.join(' | ')}`);
      const me = await globalThis.fetch(`${API}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
      assert(me.status === 401, `the old token must be dead, got ${me.status}`);
      // The same Team ID registers again as a brand-new account (no "already registered").
      await register('E2E Returner');
      await fan.goto(`${WEB}/profile/`);
      await fan.getByText('E2E Returner').first().waitFor();
      await ctx.close();
    },
  );

  // ---------- admin invites (one-time links → the hosts' own accounts become admins) ----------
  /** Registers a fan from the onboarding screen (whatever banner is showing). */
  const signUp = async (p, name, teamId) => {
    await p.getByRole('button', { name: 'בואו נתחיל' }).click();
    await p.getByLabel('איך לקרוא לכם?').fill(name);
    await emailField(p).fill(freshEmail(teamId));
    await p.getByLabel('Team ID של FPL').fill(teamId);
    await p.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
    await p.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
  };
  /** Creates an invite in the admin console and returns its link (shown once). */
  const createInvite = async (label) => {
    await admin.goto(`${WEB}/admin/`);
    await openCard(admin, 'settings.invites');
    const form = admin.getByTestId('invite-form');
    await form.getByLabel('למי ההזמנה?').fill(label);
    await form.getByTestId('invite-create').click();
    const sheet = admin.locator('dialog[open] [data-testid=invite-created]');
    await sheet.waitFor();
    const url = ((await sheet.getByTestId('invite-url').textContent()) ?? '').trim();
    assert(/^.+\/onboarding\/[?#]invite=.{20,}$/.test(url), `invite url: ${url}`);
    return { sheet, url };
  };
  /** The same link in the other form: `#invite=` (current) ↔ `?invite=` (links sent before the switch). */
  const otherForm = (url) =>
    url.includes('#invite=') ? url.replace('#invite=', '?invite=') : url.replace('?invite=', '#invite=');
  const inviteRow = (label) => admin.locator(`[data-testid=invite-row][data-label="${label}"]`);
  let hostInvite = '';

  await step('admin creates an invite: the link is shown once with copy and the 7-day note', async () => {
    const { sheet, url } = await createInvite('דור e2e');
    hostInvite = url;
    await sheet.getByText('הקישור עובד פעם אחת ותקף ל־7 ימים').waitFor();
    await sheet.getByTestId('invite-copy').waitFor();
    await noHorizontalScroll(admin, 'invite created sheet');
    await sheet.getByRole('button', { name: 'סיום' }).click();
    await admin.locator('dialog[open]').waitFor({ state: 'detached' });
    await inviteRow('דור e2e').getByText('ממתין').waitFor();
    assert((await admin.getByText(url).count()) === 0, 'the link is not shown again after closing');
  });

  await step(
    'a fresh visitor opens the invite, registers and lands in the admin console as an admin',
    async () => {
      const ctx = await newContext(browser);
      const host = await ctx.newPage();
      watch(host, 'host');
      const token = hostInvite.split('invite=')[1];
      const previewUrls = [];
      host.on('request', (r) => {
        if (r.url().startsWith(API) && r.url().includes('admin-invites')) previewUrls.push(r.url());
      });
      await host.goto(hostInvite);
      const banner = host.getByTestId('invite-banner');
      await banner.getByText('הוזמנת להיות מנהל/ת בפנטזיונרים 🎙️').waitFor();
      await banner.getByText('דור e2e', { exact: false }).waitFor();
      assert(!host.url().includes('invite='), `the token must leave the address bar: ${host.url()}`);
      assert(!previewUrls.some((u) => u.includes(token)), 'the token never travels in a URL');
      assert(
        previewUrls.some((u) => u.endsWith('/v1/admin-invites/preview')),
        'preview via POST',
      );
      await noHorizontalScroll(host, 'onboarding with invite');
      await signUp(host, 'E2E Host', DEMO.host);
      await host.waitForURL('**/admin/');
      await host.getByText('ברוכים הבאים לניהול, E2E Host!', { exact: false }).waitFor();
      await host.getByTestId('live-update-card').waitFor();
      await host.goto(`${WEB}/admin/?view=account`);
      await host
        .getByTestId('no-password')
        .getByText('את/ה מחובר/ת עם חשבון האפליקציה — אין סיסמה')
        .waitFor();
      await host.goto(`${WEB}/profile/`);
      await host.getByRole('link', { name: 'קונסולת ניהול' }).waitFor();
      await ctx.close();
      await admin.goto(`${WEB}/admin/`);
      await openCard(admin, 'settings.invites');
      await inviteRow('דור e2e').getByText('נוצל ע״י E2E Host').waitFor();
    },
  );

  const reuserCtx = await newContext(browser);
  const reuser = await reuserCtx.newPage();
  watch(reuser, 'reuser');
  await step('reusing a used invite link: "no longer valid", then a normal fan sign-up', async () => {
    await reuser.goto(otherForm(hostInvite)); // both link forms are read
    await reuser.getByTestId('invite-invalid').getByText('הקישור כבר לא בתוקף — בקשו קישור חדש').waitFor();
    assert(!reuser.url().includes('invite='), `stripped from the address bar: ${reuser.url()}`);
    assert((await reuser.getByTestId('invite-banner').count()) === 0, 'no admin banner');
    await signUp(reuser, 'E2E Reuser', DEMO.reuser);
    await reuser.waitForURL('**/news/');
    await reuser.goto(`${WEB}/profile/`);
    await reuser.getByText('E2E Reuser').first().waitFor();
    assert((await reuser.getByRole('link', { name: 'קונסולת ניהול' }).count()) === 0, 'stays a fan');
  });

  await step('revoking a pending invite makes its link invalid', async () => {
    const { sheet, url } = await createInvite('לביטול e2e');
    await sheet.getByRole('button', { name: 'סיום' }).click();
    const row = inviteRow('לביטול e2e');
    await row.getByTestId('invite-revoke').click();
    await row.getByTestId('invite-revoke-confirm').click();
    await row.getByText('בוטל').waitFor();
    const ctx = await newContext(browser);
    const p = await ctx.newPage();
    watch(p, 'revoked-visitor');
    await p.goto(otherForm(url));
    await p.getByTestId('invite-invalid').waitFor();
    await ctx.close();
  });

  await step(
    'an invite revoked mid-signup: only the clear "no longer valid" banner, then a fan sign-up',
    async () => {
      const { sheet, url } = await createInvite('באמצע e2e');
      await sheet.getByRole('button', { name: 'סיום' }).click();
      const ctx = await newContext(browser);
      const p = await ctx.newPage();
      watch(p, 'late-invitee');
      await p.goto(url);
      await p.getByTestId('invite-banner').waitFor();
      await p.getByRole('button', { name: 'בואו נתחיל' }).click();
      await p.getByLabel('איך לקרוא לכם?').fill('E2E Late');
      await emailField(p).fill(freshEmail('late'));
      await p.getByLabel('Team ID של FPL').fill(DEMO.lateInvitee);
      await p.getByRole('button', { name: 'מצאו את הקבוצה שלי' }).click();
      await p.getByText('זו הקבוצה שלכם?').waitFor();
      // The admin revokes it while the visitor is on the confirm step.
      const row = inviteRow('באמצע e2e');
      await row.getByTestId('invite-revoke').click();
      await row.getByTestId('invite-revoke-confirm').click();
      await admin.locator('[data-testid=invite-row][data-label="באמצע e2e"][data-status=revoked]').waitFor();
      await p.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click();
      await p.getByTestId('invite-invalid').getByText('הקישור כבר לא בתוקף — בקשו קישור חדש').waitFor();
      assert(
        (await p.locator('main [role=alert]').count()) === 1,
        'only the invite notice — no generic error',
      );
      await p.getByRole('button', { name: 'כן, זו הקבוצה שלי' }).click(); // now as a normal fan
      await p.waitForURL('**/news/');
      await ctx.close();
    },
  );

  await step(
    'an existing signed-in fan opens an invite and upgrades their own account to admin',
    async () => {
      const { sheet, url } = await createInvite('איתי e2e');
      await sheet.getByRole('button', { name: 'סיום' }).click();
      await reuser.goto(url);
      const redeem = reuser.getByTestId('invite-redeem');
      await redeem.getByText('להפוך את החשבון שלך למנהל?').waitFor();
      await redeem.getByText('E2E Reuser', { exact: false }).waitFor();
      await redeem.getByTestId('invite-redeem-confirm').click();
      await reuser.waitForURL('**/admin/');
      await reuser.getByTestId('live-update-card').waitFor();
      await admin.goto(`${WEB}/admin/`);
      await openCard(admin, 'settings.invites');
      await inviteRow('איתי e2e').getByText('נוצל ע״י E2E Reuser').waitFor();
    },
  );
  await reuserCtx.close();

  await step('/terms/ renders and is linked from Profile and onboarding', async () => {
    await page.goto(`${WEB}/profile/`);
    await page.getByTestId('profile-terms').click();
    await page.waitForURL('**/terms/');
    await page.getByRole('heading', { name: 'כללי הקהילה ופרטיות', level: 1 }).waitFor();
    await page.getByText('ashalim.fantasy@gmail.com').waitFor();
    await page.getByText('דיווח ואכיפה').waitFor();
    await page.getByTestId('terms-block').getByText('חסימת משתמש', { exact: false }).waitFor();
    await page.getByText('פרופיל ← "מחיקת חשבון"', { exact: false }).waitFor();
    await noHorizontalScroll(page, 'terms');
    await page.getByRole('button', { name: 'חזרה' }).click();
    await page.waitForURL('**/profile/');

    const ctx = await newContext(browser);
    const guest = await ctx.newPage();
    watch(guest, 'guest');
    await guest.goto(`${WEB}/onboarding/`);
    await guest
      .getByTestId('terms-line')
      .getByRole('link', { name: 'כללי הקהילה ולמדיניות הפרטיות' })
      .waitFor();
    await guest.getByRole('button', { name: 'בואו נתחיל' }).click();
    const line = guest.getByTestId('terms-line');
    await line.waitFor();
    await line.getByRole('link').click();
    await guest.waitForURL('**/terms/');
    await guest.getByRole('heading', { name: 'כללי הקהילה ופרטיות', level: 1 }).waitFor();
    assert(guest.url().endsWith('/terms/'), 'a signed-out visitor stays on /terms/');
    await ctx.close();
  });

  await step(
    'reopening with a slow API: cached content shows instantly with "Updating…", no skeletons',
    async () => {
      await page.goto(`${WEB}/news/`);
      await page.locator('[data-testid=news-card]').first().waitFor();
      await page.waitForFunction(() =>
        (globalThis.localStorage.getItem('fant.queryCache') ?? '').includes('"feed"'),
      );
      const kept = await persistedKeys(page);
      assert(kept.includes('news,feed') && kept.includes('me'), `persisted: ${kept.join(' | ')}`);
      assert(!kept.some((k) => k.startsWith('admin')), `never persisted: ${kept.join(' | ')}`);
      await slowApi(page, 10_000);
      await page.reload({ waitUntil: 'commit' });
      const t0 = Date.now();
      await page.locator('[data-testid=news-card]').first().waitFor({ timeout: 1_000 });
      const ms = Date.now() - t0;
      log(`  cached News visible ${ms} ms after reload (API answering 10 s late)`);
      assert((await page.locator('main .skeleton').count()) === 0, 'no skeletons over cached content');
      await page.getByTestId('updating-indicator').getByText('מתעדכן…').waitFor({ timeout: 3_000 });
      assert(
        (await page.getByTestId('waking-notice').count()) === 0,
        'not "waking up" when content is shown',
      );
      await page.unroute(`${API}/**`);
      await page.getByTestId('updating-indicator').waitFor({ state: 'detached', timeout: 30_000 });
      await noHorizontalScroll(page, 'updating indicator');
    },
  );

  await outageJourneys(browser, page);

  await step('first visit with a slow API: "waking up the server" after ~4 s, then the content', async () => {
    const token = await page.evaluate(() => globalThis.localStorage.getItem('fant.token'));
    const ctx = await newContext(browser);
    await ctx.addInitScript((tok) => {
      if (!globalThis.sessionStorage.getItem('e2e-init')) {
        globalThis.localStorage.setItem('fant.token', tok); // signed in, but nothing cached on this device
        globalThis.sessionStorage.setItem('e2e-init', '1');
      }
    }, token);
    const p = await ctx.newPage();
    watch(p, 'cold');
    await slowApi(p, 7_000);
    await p.goto(`${WEB}/news/`, { waitUntil: 'commit' });
    const t0 = Date.now();
    await sleep(3_000);
    assert((await p.getByTestId('waking-notice').count()) === 0, 'no "waking up" notice before ~4 s');
    await p.getByTestId('waking-notice').getByText('השרת מתעורר, עוד רגע…').waitFor({ timeout: 4_000 });
    log(`  "waking up" shown after ${Date.now() - t0} ms`);
    await noHorizontalScroll(p, 'waking notice');
    await p.locator('[data-testid=news-card]').first().waitFor({ timeout: 60_000 });
    await p.unroute(`${API}/**`);
    await p.getByTestId('waking-notice').waitFor({ state: 'detached', timeout: 30_000 });
    await ctx.close();
  });

  await step(
    'sign out, then sign back in with email + Team ID (a wrong pair is refused clearly)',
    async () => {
      await page.goto(`${WEB}/profile/`);
      await page.getByRole('button', { name: 'התנתקות' }).click();
      await page.getByRole('button', { name: 'התנתקות' }).first().click();
      await page.waitForURL('**/onboarding/');
      // Logout forgets the device cache: nothing of the old session survives (now, or after the next save).
      for (const wait of [0, 1_500]) {
        await sleep(wait);
        const left = (await persistedKeys(page)).filter((k) => PRIVATE_KEY.test(k));
        assert(left.length === 0, `persisted after logout: ${left.join(' | ')}`);
      }
      await page.getByRole('button', { name: /התחברו עם אימייל/ }).click();
      const form = page.getByTestId('email-signin');
      await emailField(page).fill('nobody@example.com');
      await page.getByLabel('Team ID של FPL').fill(DEMO.tripleCaptain);
      await page.getByRole('button', { name: 'התחברות', exact: true }).click();
      await form.getByText('האימייל או ה־Team ID לא נכונים', { exact: false }).waitFor();
      assert(page.url().includes('/onboarding/'), 'still on onboarding after a wrong pair');
      await noHorizontalScroll(page, 'email sign-in form');
      await emailField(page).fill('E2E.Tester@example.com'); // case doesn't matter
      await page.getByRole('button', { name: 'התחברות', exact: true }).click();
      await page.waitForURL('**/news/');
      await page.goto(`${WEB}/profile/`);
      await page.getByTestId('profile-email').getByText(EMAIL.tester).waitFor();
    },
  );

  await step(
    'admin sign-in on a fan device keeps the fan session and restores it on admin sign-out',
    async () => {
      await page.goto(`${WEB}/admin/login/`);
      await page.getByText('יישמר בצד').waitFor();
      // The fan's FPL Lad sign-in (Alfie host bridge) must not carry over into the admin's session.
      await page.evaluate(() =>
        globalThis.localStorage.setItem(
          'fant.alfie.auth',
          JSON.stringify({ payload: { type: 'fpl-auth-complete', user: { id: 'u-fan' } }, savedAt: 1 }),
        ),
      );
      await page.getByLabel('שם משתמש').fill(ADMIN.username);
      await page.getByLabel('סיסמה').fill(ADMIN.password);
      await page.getByRole('button', { name: 'כניסה' }).click();
      await page.waitForURL('**/admin/');
      assert(
        (await page.evaluate(() => globalThis.localStorage.getItem('fant.alfie.auth'))) === null,
        "the fan's FPL Lad sign-in is cleared when an admin signs in on their device",
      );
      await page.getByRole('button', { name: 'יציאה מהניהול' }).click();
      await page.waitForURL('**/news/');
      await page.goto(`${WEB}/profile/`);
      await page.getByText('E2E Tester').first().waitFor();
    },
  );

  await avatarJourneys(browser, page);

  await alfieJourneys(browser, page);

  await versionsJourneys(browser, page);

  await updateJourneys(user);

  await adminCtx.close();
  await user.close();
}

// ---------- profile photos (components/ProfilePhoto.tsx, UserAvatar in AppShell.tsx, lib/avatarApi.ts) ----------

// ---------- download only when changed (lib/versions.ts) ----------

/** The feeds GET /v1/versions gates: none of them may be downloaded while their version is unchanged. */
const GATED_PATHS = ['/v1/news', '/v1/news/stories', '/v1/news/filters', '/v1/config', '/v1/community/posts'];

/** Records every API GET of a page: path, query, the If-None-Match it carried, and the answer's status. */
function recordApi(p) {
  const log = [];
  p.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin !== API || r.method() !== 'GET') return;
    const entry = {
      path: u.pathname,
      search: u.search,
      inm: r.headers()['if-none-match'] ?? null,
      status: null,
    };
    log.push(entry);
    r.response()
      .then((res) => {
        entry.status = res?.status() ?? null;
      })
      .catch(() => {});
  });
  return log;
}

/** The device cache holds these copies, each recorded with a known version token (lib/versions.ts SEEN_KEY). */
async function seenPersisted(p, keys) {
  await p.waitForFunction(
    (want) => {
      try {
        const qs = JSON.parse(globalThis.localStorage.getItem('fant.queryCache') ?? 'null')?.clientState
          ?.queries;
        if (!qs) return false;
        const seen =
          qs.find((q) => q.queryKey.length === 1 && q.queryKey[0] === 'feed-seen')?.state.data ?? {};
        return want.every(
          (k) => qs.some((q) => JSON.stringify(q.queryKey) === k) && seen[k] && seen[k].v !== null,
        );
      } catch {
        return false;
      }
    },
    keys,
    { timeout: 15_000 },
  );
}

async function adminApiToken() {
  const login = await globalThis.fetch(`${API}/v1/auth/admin-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ADMIN),
  });
  assert(login.ok, `admin login: ${login.status}`);
  return (await login.json()).token;
}

async function versionsJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const ctx = await newContext(browser);
  await ctx.addInitScript((tok) => {
    if (!globalThis.localStorage.getItem('fant.token')) globalThis.localStorage.setItem('fant.token', tok);
  }, token);
  const p = await ctx.newPage();
  watch(p, 'versions');
  const reqs = recordApi(p);
  const gated = () => reqs.filter((r) => GATED_PATHS.includes(r.path));
  const versionsDone = () => reqs.some((r) => r.path === '/v1/versions' && r.status === 200);

  await step(
    'versions: a reopened app with unchanged versions downloads no feed (one /v1/versions)',
    async () => {
      await p.goto(`${WEB}/news/`);
      await booted(p);
      await p.locator('[data-testid=news-card]').first().waitFor();
      // The first load records each feed with the token it was fetched under, saved with the feed itself.
      // (The Community feed is warmed too: the idle prefetch of the neighbouring tab, lib/prefetch.ts.)
      await seenPersisted(p, [
        '["news","feed"]',
        '["news","stories"]',
        '["news","filters"]',
        '["config"]',
        '["community","feed","all"]',
      ]);
      const firstLoad = gated().length;
      assert(
        gated().filter((r) => r.inm !== null).length === 0,
        `first load: no re-check of what it just fetched: ${JSON.stringify(gated())}`,
      );
      reqs.length = 0;
      await p.reload();
      await booted(p);
      await p.locator('[data-testid=news-card]').first().waitFor();
      await waitUntil(versionsDone, 'GET /v1/versions after the reopen');
      await sleep(2_500); // anything it would refetch has started by now
      assert(gated().length === 0, `feeds downloaded again: ${JSON.stringify(gated())}`);
      log(`  first load: ${firstLoad} feed requests; reopen: ${reqs.length} API GETs, 0 feed requests`);
      // Resume (app switcher → back) with nothing new: still only the versions check.
      reqs.length = 0;
      await sleep(5_500); // the versions answer is reused for 5 s (a burst of open + focus = one request)
      await resume(p);
      await waitUntil(versionsDone, 'GET /v1/versions after the resume');
      await sleep(1_500);
      assert(gated().length === 0, `feeds downloaded on resume: ${JSON.stringify(gated())}`);
    },
  );

  let adminToken = null;
  let itemId = null;
  const title = 'e2e גרסאות: עדכון חדש';
  await step(
    'versions: a new item bumps the news version → the resumed app refetches and shows it',
    async () => {
      adminToken = await adminApiToken();
      const res = await globalThis.fetch(`${API}/v1/admin/news`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title, text: 'פורסם כדי לבדוק שגרסה חדשה מורידה את הפיד' }),
      });
      assert(res.ok, `admin news: ${res.status}`);
      itemId = (await res.json()).id;
      reqs.length = 0;
      await sleep(5_500);
      await resume(p);
      await p
        .locator('[data-testid=news-card]')
        .filter({ hasText: title })
        .first()
        .waitFor({ timeout: 15_000 });
      const feed = reqs.find((r) => r.path === '/v1/news' && r.search.startsWith('?limit=15'));
      assert(feed, `the feed was refetched: ${JSON.stringify(reqs)}`);
      assert(feed.inm !== null, 'the refetch is a conditional GET (If-None-Match: the stored ETag)');
      assert(feed.status === 200, `new content → 200, got ${feed.status}`);
      // The Community feed's version didn't move: not downloaded. (Config may be: the API bumps its version on every
      // admin write, even when the config itself is unchanged — but only ever as a conditional GET.)
      assert(!reqs.some((r) => r.path === '/v1/community/posts'), 'community is unchanged: not downloaded');
      for (const r of reqs.filter((x) => GATED_PATHS.includes(x.path)))
        assert(r.inm !== null, `refetches are conditional: ${JSON.stringify(r)}`);
      await noHorizontalScroll(p, 'news after a version change');
    },
  );

  await step('versions: a refresh with nothing new is a bodiless 304 and keeps the feed', async () => {
    // Let the app catch up with the API's current news version first: the API bumps it again as each news key is
    // first re-read after a change (reported to the backend), and a refetch under an older token is a 200.
    const current = async () =>
      (
        await (
          await globalThis.fetch(`${API}/v1/versions`, { headers: { authorization: `Bearer ${token}` } })
        ).json()
      ).news;
    const held = () =>
      p.evaluate(() => {
        const qs = JSON.parse(globalThis.localStorage.getItem('fant.queryCache') ?? 'null')?.clientState
          ?.queries;
        return qs?.find((q) => q.queryKey[0] === 'feed-seen')?.state.data?.['["news","feed"]']?.v ?? null;
      });
    for (let i = 0; i < 4 && (await held()) !== (await current()); i++) {
      await sleep(5_500);
      await resume(p);
      await sleep(2_500);
    }
    assert((await held()) === (await current()), 'the app holds the current news version');
    reqs.length = 0;
    await p.getByTestId('refresh-button').click();
    await waitUntil(
      () => reqs.some((r) => r.path === '/v1/news' && r.search.startsWith('?limit=15') && r.status !== null),
      'the feed revalidation',
    );
    const feed = reqs.find((r) => r.path === '/v1/news' && r.search.startsWith('?limit=15'));
    assert(feed.inm !== null && feed.status === 304, `revalidated with 304: ${JSON.stringify(feed)}`);
    await p.locator('[data-testid=news-card]').filter({ hasText: title }).first().waitFor();
  });

  if (itemId && adminToken)
    await globalThis.fetch(`${API}/v1/admin/news/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${adminToken}` },
    });
  await ctx.close();

  await step(
    'admin: the database usage card renders, and ?card=db-usage opens, scrolls to and focuses it',
    async () => {
      adminToken ??= await adminApiToken();
      const shots = process.env.E2E_DBUSAGE_SHOTS;
      for (const [locale, theme] of [
        ['he', 'light'],
        ['he', 'dark'],
        ['en', 'light'],
        ['en', 'dark'],
      ]) {
        const actx = await newContext(browser, { colorScheme: theme });
        await actx.addInitScript(
          ([tok, loc, th]) => {
            globalThis.localStorage.setItem('fant.token', tok);
            globalThis.localStorage.setItem('fant.locale', loc);
            globalThis.localStorage.setItem('fant.theme', th);
          },
          [adminToken, locale, theme],
        );
        const warn = theme === 'dark'; // the dark runs use a month whose projection is above 70 %
        if (warn)
          await actx.route(
            (u) => u.origin === API && u.pathname === '/v1/admin/db-usage',
            async (r) => {
              if (r.request().method() !== 'GET') return r.continue();
              const res = await r.fetch();
              const body = await res.json();
              const days = Array.from({ length: 6 }, (_, i) => ({
                date: `${body.month}-0${i + 1}`,
                awakeMinutes: [190, 240, 75, 310, 120, 260][i],
              }));
              await r.fulfill({
                response: res,
                json: {
                  ...body,
                  awakeMinutes: 1195,
                  queries: 15668,
                  wakes: 31,
                  estCuHours: 21.9,
                  percent: 21.9,
                  projectedCuHours: 84.2,
                  projectedPercent: 84.2,
                  days,
                  topCauses: [
                    { cause: 'job:live_alerts', minutes: 410 },
                    { cause: 'GET /v1/me', minutes: 220 },
                    { cause: 'PUT /v1/community/posts/:id/like', minutes: 95 },
                  ],
                  lastWakes: [
                    { at: new Date(Date.now() - 3_600_000).toISOString(), cause: 'job:podcast' },
                    { at: new Date(Date.now() - 7_200_000).toISOString(), cause: 'boot' },
                  ],
                },
              });
            },
          );
        const a = await actx.newPage();
        watch(a, `db-usage ${locale}/${theme}`);
        const calls = recordApi(a);
        await a.goto(`${WEB}/admin/?card=db-usage`);
        const card = a.locator('[data-testid=admin-card][data-card="db-usage"][data-open=true]');
        await card.waitFor({ timeout: 15_000 });
        await card.getByTestId('db-usage-used').waitFor();
        const used = await card.getByTestId('db-usage-used').innerText();
        assert(/CU-hours/.test(used), `used line: ${used}`);
        assert((await card.locator('[role=progressbar]').count()) === 1, 'one progress bar');
        assert(
          calls.some((c) => c.path === '/v1/admin/db-usage' && c.status === 200),
          'GET /v1/admin/db-usage',
        );
        const state = await a.evaluate(() => {
          const el = document.querySelector('[data-card="db-usage"]');
          const r = el.getBoundingClientRect();
          return {
            focused: !!document.activeElement?.closest('[data-card="db-usage"]'),
            top: r.top,
            vh: globalThis.innerHeight,
            highlight: el.parentElement?.getAttribute('data-highlight'),
            dir: document.documentElement.dir,
          };
        });
        assert(state.focused, 'the deep link focuses the card');
        assert(state.top >= -1 && state.top < state.vh / 2, `scrolled into view (top ${state.top})`);
        assert(state.highlight === 'true', 'highlighted');
        assert(state.dir === (locale === 'he' ? 'rtl' : 'ltr'), `dir ${state.dir}`);
        const proj = card.getByTestId('db-usage-projection');
        assert((await proj.getAttribute('data-warn')) === (warn ? 'true' : 'false'), `warn=${warn}`);
        if (warn) {
          assert((await card.getByTestId('db-usage-days').locator('li').count()) === 6, 'per-day bars');
          assert(
            (await card.getByTestId('db-usage-causes').innerText()).includes('job:live_alerts'),
            'top causes listed',
          );
          const color = await proj.evaluate((el) => getComputedStyle(el).color);
          const ink = await a.evaluate(() => getComputedStyle(document.body).color);
          assert(color !== ink, 'the projection above 70 % is in the warning colour');
        }
        await noHorizontalScroll(a, `db-usage card ${locale}/${theme}`);
        if (shots) {
          await a.waitForFunction(
            () => getComputedStyle(document.getElementById('boot-splash')).visibility === 'hidden',
            null,
            { timeout: 15_000 },
          ); // the launch splash is gone
          await card.scrollIntoViewIfNeeded();
          await a.screenshot({ path: `${shots}/db-usage-${locale}-${theme}.png` });
          await card.screenshot({ path: `${shots}/db-usage-card-${locale}-${theme}.png` });
        }
        await actx.close();
      }
    },
  );

  await step(
    'admin: a fan opening /admin/?card=db-usage gets no usage card and no usage request',
    async () => {
      const fctx = await newContext(browser);
      await fctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      const f = await fctx.newPage();
      watch(f, 'db-usage fan');
      const calls = recordApi(f);
      await f.goto(`${WEB}/admin/?card=db-usage`);
      await f.waitForURL('**/admin/login/?denied=1');
      await sleep(1_000);
      assert((await f.locator('[data-card="db-usage"]').count()) === 0, 'no usage card for a fan');
      assert(!calls.some((c) => c.path === '/v1/admin/db-usage'), 'no usage request for a fan');
      // And the API refuses a fan anyway.
      const direct = await globalThis.fetch(`${API}/v1/admin/db-usage`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert(direct.status === 403, `fan → 403, got ${direct.status}`);
      await fctx.close();
    },
  );
}

async function avatarJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const auth = { authorization: `Bearer ${token}` };
  const shots = process.env.E2E_AVATAR_SHOTS;
  const shot = async (pg, name) => {
    if (shots) await pg.screenshot({ path: path.join(shots, `${name}.png`) });
  };
  const me = async () => (await globalThis.fetch(`${API}/v1/me`, { headers: auth })).json();
  // Start from "no photo" (an earlier run of this journey may have left one).
  await globalThis.fetch(`${API}/v1/me/avatar`, { method: 'DELETE', headers: auth });
  // A post of the fan's own, so the feed has a card of theirs whatever ran before.
  const POST = 'פוסט עם תמונת פרופיל e2e';
  const created = await globalThis.fetch(`${API}/v1/community/posts`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text: POST }),
  });
  assert(created.ok, `seed post: ${created.status}`);

  const context = async ({ locale = 'he', theme = 'light' } = {}) => {
    const ctx = await newContext(browser, { colorScheme: theme });
    await ctx.addInitScript(
      ([tok, loc, th]) => {
        globalThis.localStorage.setItem('fant.token', tok);
        globalThis.localStorage.setItem('fant.locale', loc);
        globalThis.localStorage.setItem('fant.theme', th);
      },
      [token, locale, theme],
    );
    return ctx;
  };
  const card = (pg) => pg.getByTestId('profile-photo');
  const headerAvatar = (pg) => pg.locator('header a[href="/profile/"] [data-avatar]');
  const pick = (pg, file) => pg.getByTestId('photo-file').setInputFiles(file);
  const png = (w, h) => ({ name: 'me.png', mimeType: 'image/png', buffer: makePng(w, h) });

  const ctx = await context();
  const p = await ctx.newPage();
  watch(p, 'avatar');

  await step('Profile photo: empty state → preview (cancel / save) → photo in Profile + header', async () => {
    await p.goto(`${WEB}/profile/`);
    await card(p).waitFor();
    await card(p).getByText('תמונת פרופיל').waitFor();
    assert(
      (await card(p).locator('[data-testid=profile-photo-avatar] [data-avatar=initials]').count()) === 1,
      'no photo yet: the initials circle',
    );
    assert((await headerAvatar(p).getAttribute('data-avatar')) === 'initials', 'header: initials');
    assert((await p.getByTestId('photo-remove').count()) === 0, 'nothing to remove yet');
    await p.getByTestId('photo-upload').getByText('העלאת תמונה').waitFor();
    const accept = await p.getByTestId('photo-file').getAttribute('accept');
    assert(accept.startsWith('image/*'), `file input accepts images: ${accept}`);
    const tap = await p.getByTestId('photo-upload').boundingBox();
    assert(tap.height >= 44, `upload button is a 44 px target (${tap.height})`);
    await noHorizontalScroll(p, 'profile photo (empty)');
    await shot(p, 'he-light-profile-photo-empty');

    // A wide picture: the preview is a centre-cropped circle, nothing is sent until Save.
    let posts = 0;
    p.on('request', (r) => {
      if (r.method() === 'POST' && r.url() === `${API}/v1/me/avatar`) posts++;
    });
    await pick(p, png(480, 240));
    const preview = p.locator('[data-testid=photo-preview] img');
    await preview.waitFor();
    const fit = await preview.evaluate((el) => ({
      fit: getComputedStyle(el).objectFit,
      w: el.getBoundingClientRect().width,
      h: el.getBoundingClientRect().height,
      round: getComputedStyle(el.parentElement).borderRadius,
    }));
    assert(fit.fit === 'cover' && Math.abs(fit.w - fit.h) < 1, `round centre crop: ${JSON.stringify(fit)}`);
    await shot(p, 'he-light-profile-photo-preview');
    await p.getByTestId('photo-cancel').click();
    await preview.waitFor({ state: 'detached' });
    assert(posts === 0, 'cancel uploads nothing');

    await pick(p, png(480, 240));
    await p.getByTestId('photo-save').click();
    await p.getByTestId('photo-done').getByText('תמונת הפרופיל עודכנה').waitFor();
    assert(posts === 1, `one upload (${posts})`);
    const img = card(p).locator('[data-testid=profile-photo-avatar] img[data-avatar=photo]');
    await img.waitFor();
    const src = await img.getAttribute('src');
    assert(src.startsWith(`${API}/`) && src.endsWith('.jpg'), `photo URL from the API: ${src}`);
    // The server's 256×256 centre crop.
    await p.waitForFunction(
      () => document.querySelector('[data-testid=profile-photo-avatar] img')?.naturalWidth > 0,
    );
    const nat = await img.evaluate((el) => [el.naturalWidth, el.naturalHeight]);
    assert(nat[0] === 256 && nat[1] === 256, `256×256: ${nat}`);
    await headerAvatar(p).and(p.locator('img')).waitFor();
    assert((await headerAvatar(p).getAttribute('src')) === src, 'header shows the new photo at once');
    assert((await me()).avatarUrl === src, 'saved on the account');
    await p.getByTestId('photo-upload').getByText('החלפת תמונה').waitFor();
    await p.getByTestId('photo-remove').waitFor();
    await noHorizontalScroll(p, 'profile photo (set)');
    await shot(p, 'he-light-profile-photo-set');
  });

  await step('Profile photo: Community composer, my posts and the feed show it', async () => {
    const src = (await me()).avatarUrl;
    await p.goto(`${WEB}/community/`);
    const entry = p.locator('section', { has: p.getByTestId('composer-open') });
    await entry.locator('img[data-avatar=photo]').waitFor();
    assert((await entry.locator('img[data-avatar=photo]').getAttribute('src')) === src, 'composer circle');
    const mine = p.locator('[data-testid=post-card]', { hasText: POST });
    await mine.locator('img[data-avatar=photo]').waitFor();
    assert((await mine.locator('img[data-avatar=photo]').getAttribute('src')) === src, 'post circle');
    await p.getByTestId('composer-open').click();
    const composer = p.getByTestId('composer');
    await composer.locator('img[data-avatar=photo]').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('dialog[open]').waitFor({ state: 'detached' });
    await noHorizontalScroll(p, 'community with a photo');
    await mine.scrollIntoViewIfNeeded();
    await shot(p, 'he-light-community-post-photo');
  });

  await step(
    'Community: admin posts show the admin’s own photo + the admin tag with a small logo',
    async () => {
      // Two admin posts injected on top of the real feed: one with a profile photo, one without.
      const PHOTO = 'פוסט מנהל עם תמונה e2e';
      const NOPHOTO = 'פוסט מנהל בלי תמונה e2e';
      // A face-like test photo, visibly different from the logo (served from the web origin, so CSP allows it).
      const adminSrc = `${WEB}/e2e-admin-face.svg`;
      const face =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#e8b48f"/>' +
        '<path d="M0 22Q40-14 80 22V0H0z" fill="#3b2a20"/><circle cx="28" cy="36" r="5"/><circle cx="52" cy="36" r="5"/>' +
        '<path d="M26 54q14 12 28 0" stroke="#000" stroke-width="4" fill="none"/></svg>';
      await ctx.route(adminSrc, (r) => r.fulfill({ contentType: 'image/svg+xml', body: face }));
      const feed = (u) => u.origin === API && u.pathname === '/v1/community/posts';
      await ctx.route(feed, async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const res = await r.fetch();
        if (res.status() === 304) return r.fulfill({ response: res }); // conditional GET: the app keeps its copy
        const body = await res.json();
        const base = body.items.find((i) => i.text === POST) ?? body.items[0];
        const admin = (id, text, avatarUrl) => ({
          ...base,
          id: `e2e-admin-${id}`,
          text,
          image: null,
          team: null,
          mine: false,
          author: {
            id: `e2e-admin-user-${id}`,
            name: 'דור דבוש',
            entryId: null,
            teamName: null,
            role: 'admin',
            avatarUrl,
          },
        });
        const items = r.request().url().includes('cursor=')
          ? body.items
          : [admin('photo', PHOTO, adminSrc), admin('nophoto', NOPHOTO, null), ...body.items];
        await r.fulfill({ response: res, json: { ...body, items } });
      });
      // The cached feed is current (its version token didn't move), so it would never be downloaded again:
      // start from an empty cache so the injected posts arrive. Cleared before the app boots (once), so a pagehide
      // flush of the page being left can't write it back.
      await p.addInitScript(() => {
        if (globalThis.sessionStorage.getItem('e2e.adminPostsCleared')) return;
        globalThis.sessionStorage.setItem('e2e.adminPostsCleared', '1');
        globalThis.localStorage.removeItem('fant.queryCache');
      });
      await p.goto(`${WEB}/community/`);
      const withPhoto = p.locator('[data-testid=post-card]', { hasText: PHOTO });
      const avatar = withPhoto.locator('img[data-avatar=photo]');
      await avatar.waitFor();
      assert((await avatar.getAttribute('src')) === adminSrc, 'admin post shows the admin’s photo');
      const badge = withPhoto.getByTestId('admin-badge');
      assert((await badge.innerText()).trim() === 'מנהל', `admin tag text: ${await badge.innerText()}`);
      const logo = badge.locator('img[src="/brand/logo-320.png"]');
      await logo.waitFor();
      const box = await logo.boundingBox();
      assert(box && Math.round(box.width) === 14, `tag logo is 14 px: ${box?.width}`);
      assert(
        (await withPhoto.locator('img[src="/brand/logo-320.png"]').count()) === 1,
        'the logo is only in the tag (not the avatar)',
      );
      const noPhoto = p.locator('[data-testid=post-card]', { hasText: NOPHOTO });
      await noPhoto.getByTestId('admin-badge').locator('img[src="/brand/logo-320.png"]').waitFor();
      assert(
        (await noPhoto.locator('img[src="/brand/logo-320.png"]').count()) === 2,
        'an admin without a photo keeps the logo circle (+ the tag logo)',
      );
      assert(
        (await noPhoto.locator('[data-avatar]').count()) === 0,
        'no initials circle for a photo-less admin',
      );
      const fan = p.locator('[data-testid=post-card]', { hasText: POST });
      assert((await fan.getByTestId('admin-badge').count()) === 0, 'a fan post has no admin tag');
      await noHorizontalScroll(p, 'community with admin posts');
      await shot(p, 'he-light-community-admin-posts');
      await ctx.unroute(feed);
      await ctx.unroute(adminSrc);
    },
  );

  await step('Profile photo: errors (too big / not an image / 413 / 415 / 429 / 403)', async () => {
    await p.goto(`${WEB}/profile/`);
    await card(p).waitFor();
    const error = p.getByTestId('photo-error');
    // Client-side checks: nothing is sent.
    await pick(p, { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await error.getByText('זה לא קובץ תמונה').waitFor();
    await pick(p, { name: 'huge.png', mimeType: 'image/png', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
    await error.getByText('התמונה גדולה מדי').waitFor();
    // Server answers.
    const answers = [
      [413, 'payload_too_large', 'התמונה גדולה מדי'],
      [415, 'unsupported_media_type', 'זה לא קובץ תמונה'],
      [429, 'rate_limited', 'יותר מדי ניסיונות'],
      [403, 'forbidden', 'החשבון שלכם מושעה'],
    ];
    for (const [status, code, text] of answers) {
      await p.route(`${API}/v1/me/avatar`, (r) => {
        if (r.request().method() !== 'POST') return r.continue();
        return r.fulfill(json({ error: { code, message: code } }, status));
      });
      await pick(p, png(64, 64));
      await p.getByTestId('photo-save').click();
      await error.getByText(text).waitFor();
      // The preview stays, so the fan can try again or cancel.
      await p.getByTestId('photo-preview').waitFor();
      await p.getByTestId('photo-cancel').click();
      await p.unroute(`${API}/v1/me/avatar`);
    }
    assert(Boolean((await me()).avatarUrl), 'a failed upload keeps the current photo');
  });

  await step('Profile photo: a photo that fails to load falls back to the initials circle', async () => {
    const src = (await me()).avatarUrl;
    const f = await context();
    await f.route(
      (u) => u.href === src,
      (r) => r.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '' }),
    );
    const fp = await f.newPage();
    watch(fp, 'avatar-fallback');
    await fp.goto(`${WEB}/community/`);
    const mine = fp.locator('[data-testid=post-card]', { hasText: POST });
    await mine.locator('[data-avatar=initials]').waitFor();
    await headerAvatar(fp).and(fp.locator('span')).waitFor();
    assert((await headerAvatar(fp).innerText()).trim() === 'ET', 'header initials');
    assert((await mine.locator('[data-avatar=initials]').innerText()).trim() === 'ET', 'post initials');
    await f.close();
  });

  await step('League: the manager sheet shows the photo next to the name (league avatars)', async () => {
    const mineSrc = (await me()).avatarUrl;
    const other = { entry: null, url: `${WEB}/icons/icon-512.png` };
    let avatarCalls = 0;
    await ctx.route(
      (u) => u.origin === API && u.pathname === '/v1/league/avatars',
      async (r) => {
        if (r.request().method() === 'OPTIONS') return r.continue();
        avatarCalls++;
        const res = await r.fetch();
        const body = await res.json();
        const extra = other.entry ? [{ entryId: other.entry, url: other.url }] : [];
        await r.fulfill({ response: res, json: { avatars: [...body.avatars, ...extra] } });
      },
    );
    await p.goto(`${WEB}/table/`);
    const rows = p.locator('main li[data-entry]');
    await rows.first().waitFor();
    assert(avatarCalls === 0, 'the table itself never fetches the photos (lazy)');
    assert((await rows.locator('[data-avatar]').count()) === 0, 'no circles added to the table rows');
    const entries = await rows.evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-entry'))));
    const myEntry = Number(DEMO.tripleCaptain);
    other.entry = entries.find((e) => e !== myEntry);
    const noPhoto = entries.find((e) => e !== myEntry && e !== other.entry);
    const sheetAvatar = p.locator('dialog[open] [data-testid=manager-avatar] [data-avatar]');

    await p.locator(`main li[data-entry="${other.entry}"] button`).click();
    await sheetAvatar.and(p.locator('img')).waitFor();
    assert((await sheetAvatar.getAttribute('src')) === other.url, 'another manager: their photo');
    await p.waitForFunction(() => {
      const h = document.querySelector('dialog[open] h1')?.textContent;
      return Boolean(h) && h !== '—';
    });
    await noHorizontalScroll(p, 'manager sheet with a photo');
    await shot(p, 'he-light-manager-sheet-photo');
    await p.keyboard.press('Escape');
    await p.locator('dialog[open]').waitFor({ state: 'detached' });

    await p.locator(`main li[data-entry="${noPhoto}"] button`).click();
    await sheetAvatar.and(p.locator('span')).waitFor();
    await p.keyboard.press('Escape');
    await p.locator('dialog[open]').waitFor({ state: 'detached' });

    if (entries.includes(myEntry)) {
      await p.locator(`main li[data-entry="${myEntry}"] button`).click();
      await sheetAvatar.and(p.locator('img')).waitFor();
      assert((await sheetAvatar.getAttribute('src')) === mineSrc, 'my own row: my photo');
      await p.keyboard.press('Escape');
      await p.locator('dialog[open]').waitFor({ state: 'detached' });
    }
    await ctx.unroute((u) => u.origin === API && u.pathname === '/v1/league/avatars');

    // The production-like build reads them through the same-origin CDN path, without the Authorization header.
    const cp = await ctx.newPage();
    watch(cp, 'avatar-cdn');
    await cp.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
    const before = cdnHits.length;
    await cp.goto(`${WEB_CDN}/table/`);
    await cp.locator(`main li[data-entry="${other.entry}"] button`).click();
    await cp.locator('dialog[open] [data-testid=manager-avatar] [data-avatar]').waitFor();
    await waitUntil(
      () => cdnHits.slice(before).some((h) => h.path.startsWith('/cdn/v1/league/avatars/')),
      'GET /cdn/v1/league/avatars/',
    );
    assert(
      cdnHits
        .slice(before)
        .filter((h) => h.path.startsWith('/cdn/v1/league/avatars'))
        .every((h) => h.authorization === null),
      'league avatars through the CDN are never authenticated',
    );
    await cp.close();
  });

  await step('Season Captain Battle: my rank circle and a host star show profile photos', async () => {
    const mineSrc = (await me()).avatarUrl;
    const bootstrap = await (await globalThis.fetch(`${API}/v1/fpl/bootstrap`)).json();
    const myEntry = Number(DEMO.tripleCaptain);
    const { ctx: sctx, season } = await roundupContext(
      browser,
      token,
      roundupMocks(
        bootstrap.players.map((x) => x.id),
        myEntry,
      ),
    );
    season.body = seasonMock('ready', myEntry);
    const dor = season.body.rows.find((r) => r.host === 'dor');
    const hostUrl = `${WEB}/icons/icon-512.png`;
    await sctx.route(
      (u) => u.origin === API && u.pathname === '/v1/league/avatars',
      (r) =>
        r.request().method() === 'OPTIONS'
          ? r.continue()
          : r.fulfill(json({ avatars: [{ entryId: dor.entryId, url: hostUrl }] })),
    );
    const sp = await sctx.newPage();
    watch(sp, 'avatar-season');
    await sp.goto(`${WEB}/table/?view=season`);
    const meRow = sp.getByTestId('season-me');
    await meRow.locator('img[data-avatar=photo]').waitFor();
    assert((await meRow.locator('img').getAttribute('src')) === mineSrc, 'my rank circle: my photo');
    const dorStar = sp.locator(`[data-testid=season-star][data-key="${dor.key}"] img`);
    await dorStar.waitFor();
    assert((await dorStar.getAttribute('src')) === hostUrl, "Dor's star: his profile photo");
    // The special captains keep their own pictures.
    await sp.locator('[data-testid=season-star][data-key=community] img[src*="logo-320"]').waitFor();
    await sp.locator('[data-testid=season-star][data-key=fpl_lad] [role=img]').waitFor();
    assert(
      (await sp.locator('[data-testid=season-list] [data-avatar]').count()) === 0,
      'no circles added to the leaderboard rows',
    );
    await noHorizontalScroll(sp, 'season leaderboard with photos');
    await shot(sp, 'he-light-season-photo');
    await sctx.close();
  });

  await step('Profile photo screens in English / dark (LTR, theme tokens)', async () => {
    const e = await context({ locale: 'en', theme: 'dark' });
    const ep = await e.newPage();
    watch(ep, 'avatar-en');
    await ep.goto(`${WEB}/profile/`);
    await card(ep).getByText('Profile photo').waitFor();
    await card(ep).locator('img[data-avatar=photo]').waitFor();
    await ep.getByTestId('photo-upload').getByText('Change photo').waitFor();
    assert((await ep.evaluate(() => document.documentElement.dir)) === 'ltr', 'English is LTR');
    await noHorizontalScroll(ep, 'profile photo (en)');
    await shot(ep, 'en-dark-profile-photo-set');
    await pick(ep, png(300, 500));
    await ep.locator('[data-testid=photo-preview] img').waitFor();
    await ep.getByText('This is how it will look').waitFor();
    await shot(ep, 'en-dark-profile-photo-preview');
    await ep.getByTestId('photo-cancel').click();
    await ep.goto(`${WEB}/community/`);
    await ep
      .locator('[data-testid=post-card]', { hasText: POST })
      .locator('img[data-avatar=photo]')
      .waitFor();
    await shot(ep, 'en-dark-community-post-photo');
    await e.close();
  });

  await step('Profile photo: remove (confirm) → initials everywhere', async () => {
    await p.goto(`${WEB}/profile/`);
    await p.getByTestId('photo-remove').click();
    await p.getByTestId('photo-remove-confirm').getByText('להסיר את תמונת הפרופיל?').waitFor();
    await p.getByTestId('photo-remove-yes').click();
    await p.getByTestId('photo-done').getByText('תמונת הפרופיל הוסרה').waitFor();
    await card(p).locator('[data-testid=profile-photo-avatar] [data-avatar=initials]').waitFor();
    await headerAvatar(p).and(p.locator('span')).waitFor();
    assert((await p.getByTestId('photo-remove').count()) === 0, 'no remove button without a photo');
    assert((await me()).avatarUrl === null, 'removed on the account');
    await p.goto(`${WEB}/community/`);
    const mine = p.locator('[data-testid=post-card]', { hasText: POST });
    await mine.locator('[data-avatar=initials]').waitFor();
  });

  await step('Profile photo: guests see a sign-up prompt instead of the upload', async () => {
    const g = await newContext(browser);
    await g.addInitScript(() => globalThis.localStorage.setItem('fant.guest', '1'));
    const gp = await g.newPage();
    watch(gp, 'avatar-guest');
    await gp.goto(`${WEB}/profile/`);
    await gp.getByTestId('profile-photo-guest').getByRole('link', { name: 'הרשמה' }).waitFor();
    assert((await gp.getByTestId('photo-file').count()) === 0, 'no file input for a guest');
    await g.close();
  });

  await step('admin removes a user’s photo from Users (confirm → row shows initials)', async () => {
    // The fan has a photo again (straight through the API).
    const form = new globalThis.FormData();
    form.append('file', new globalThis.Blob([makePng(200, 200)], { type: 'image/png' }), 'a.png');
    const up = await globalThis.fetch(`${API}/v1/me/avatar`, { method: 'POST', headers: auth, body: form });
    assert(up.ok, `upload via API: ${up.status}`);
    const a = await newContext(browser);
    const ap = await a.newPage();
    watch(ap, 'avatar-admin');
    await ap.goto(`${WEB}/admin/login/`);
    await ap.getByLabel('שם משתמש').fill(ADMIN.username);
    await ap.getByLabel('סיסמה').fill(ADMIN.password);
    await ap.getByRole('button', { name: 'כניסה' }).click();
    await ap.waitForURL('**/admin/');
    await ap.goto(`${WEB}/admin/?view=community`);
    await openCard(ap, 'community.users');
    await ap.getByTestId('users-search').fill('E2E Tester');
    const row = ap.locator('[data-testid=user-row]', { hasText: 'E2E Tester' }).first();
    await row.locator('img[data-avatar=photo]').waitFor();
    await row.getByTestId('remove-photo').click();
    const sheet = ap.locator('dialog[open]');
    await sheet.getByText('להסיר את התמונה של E2E Tester?').waitFor();
    await shot(ap, 'he-light-admin-remove-photo');
    await sheet.getByTestId('remove-photo-confirm').click();
    await ap.getByText('התמונה של E2E Tester הוסרה').waitFor();
    await row.locator('[data-avatar=initials]').waitFor();
    assert((await row.getByTestId('remove-photo').count()) === 0, 'no remove button any more');
    assert((await me()).avatarUrl === null, 'removed on the account');
    await noHorizontalScroll(ap, 'admin users with photos');
    await a.close();
  });

  await ctx.close();
}

// ---------- updates reaching installed apps (src/lib/updates.ts) ----------

/** Pretend the page went to the background / came back (headless pages are always "visible"). */
async function setVisibility(p, state) {
  await p.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => s === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

async function resume(p) {
  await setVisibility(p, 'hidden');
  await setVisibility(p, 'visible');
}

const buildOf = (p) => p.evaluate(() => document.documentElement.dataset.build ?? null);

/** Polls across reloads (an evaluate in a page that is navigating just throws). */
async function waitForBuild(p, id, ms = 20_000) {
  const until = Date.now() + ms;
  let seen = null;
  while (Date.now() < until) {
    try {
      seen = await buildOf(p);
      if (seen === id && (await p.evaluate(() => document.readyState)) === 'complete') return;
    } catch {
      // navigating
    }
    await sleep(200);
  }
  throw new Error(`expected build ${id}, still on ${seen}`);
}

/** Counts document loads of a page (`framenavigated` would also count Next's same-document replaceState). */
function countLoads(p) {
  const c = { n: 0 };
  p.on('load', () => c.n++);
  return c;
}

/** Timestamps of a page's document loads and update checks (`/version.json` fetches). */
function trackChecks(p) {
  const t = { load: Date.now(), check: 0 };
  p.on('load', () => (t.load = Date.now()));
  p.on('request', (r) => {
    if (r.url() === `${WEB}/version.json`) t.check = Date.now();
  });
  return t;
}

/** The watcher checks once ~3 s after boot and throttles resume checks to one per 5 s: let that settle. */
async function bootCheckDone(t) {
  const until = Date.now() + 15_000;
  while (t.check <= t.load && Date.now() < until) await sleep(100);
  assert(t.check > t.load, 'the app checks /version.json after boot');
  await sleep(Math.max(0, t.check + 5_500 - Date.now()));
}

async function updateJourneys(ctx) {
  const up = await ctx.newPage();
  watch(up, 'updates');
  const loads = countLoads(up);
  const checks = trackChecks(up);
  deploy.from = null;
  deploy.to = null;

  let A = '';
  let B = '';
  let C = '';
  await step(
    'a deploy reaches an open app on resume: version.json differs → reload into the new build',
    async () => {
      await up.goto(`${WEB}/news/`);
      await up.locator('[data-testid=news-card]').first().waitFor();
      await up.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
      A = (await buildOf(up)) ?? '';
      assert(A, 'the HTML carries its build id');
      const v = await (await globalThis.fetch(`${WEB}/version.json`)).json();
      assert(v.buildId === A, `version.json ${v.buildId} ≠ html ${A}`);
      const sw = await (await globalThis.fetch(`${WEB}/sw.js`)).text();
      assert(sw.includes(`const BUILD_ID = '${A}'`), 'sw.js is stamped with the build id');
      assert(sw.includes("url.pathname.startsWith('/media/')) return;"), 'sw.js never intercepts /media/*');
      await bootCheckDone(checks);
      assert((await buildOf(up)) === A, 'no reload while nothing changed');

      B = `e2eb-${A}`;
      deploy.from = A;
      deploy.to = B;
      const before = loads.n;
      await resume(up);
      await waitForBuild(up, B);
      await up.locator('[data-testid=news-card]').first().waitFor();
      assert(loads.n === before + 1, `exactly one reload (got ${loads.n - before})`);
      // The new worker took over and purged the previous deploy's caches.
      let keys = [];
      for (const until = Date.now() + 15_000; Date.now() < until; await sleep(300)) {
        keys = await up.evaluate(() => caches.keys());
        if (keys.includes(`fant-${B}-shell`) && !keys.some((k) => k.startsWith(`fant-${A}-`))) break;
      }
      assert(
        keys.includes(`fant-${B}-shell`) && !keys.some((k) => k.startsWith(`fant-${A}-`)),
        `caches after the update: ${keys.join(', ')}`,
      );
      const settled = await up.evaluate(() =>
        navigator.serviceWorker.getRegistration().then((r) => !!r?.active && !r.waiting && !r.installing),
      );
      assert(settled, 'the new worker is active, none left waiting');
      await bootCheckDone(checks);
      assert(loads.n === before + 1, 'no second reload once on the new build');
    },
  );

  const DRAFT = 'טיוטה שלא נשלחה e2e — draft';
  await step(
    'a deploy while a post is being typed: toast instead of reload, the draft survives',
    async () => {
      await up.goto(`${WEB}/community/`);
      await up.getByTestId('composer-open').click();
      const box = up.locator('dialog[open] [data-testid=composer] textarea');
      await box.fill(DRAFT);
      await bootCheckDone(checks);
      C = `e2ec-${A}`;
      deploy.to = C;
      const before = loads.n;
      await resume(up);
      await up.getByTestId('update-toast').waitFor();
      await up.getByTestId('update-toast').getByText('גרסה חדשה זמינה — רענון').waitFor();
      await sleep(6_000); // well past the settle delay: still typing → still no reload
      assert(loads.n === before, 'must not reload over a draft');
      assert((await box.inputValue()) === DRAFT, 'the typed text is untouched');
      assert((await buildOf(up)) === B, 'still on the old build');
      // Done with it (sheet closed, nothing left on screen): the app updates by itself a moment later…
      await up.keyboard.press('Escape');
      await waitForBuild(up, C);
      assert(loads.n === before + 1, `one reload after the draft was put away (got ${loads.n - before})`);
      // …and the draft is still there when the composer is reopened.
      await up.getByTestId('composer-open').click();
      const again = up.locator('dialog[open] [data-testid=composer] textarea');
      await again.waitFor();
      assert(
        (await again.inputValue()) === DRAFT,
        `draft restored after the reload: "${await again.inputValue()}"`,
      );
      await again.fill('');
      await up.keyboard.press('Escape');
    },
  );

  await step(
    'a chunk of a vanished build fails to load → one reload to the same URL, never a loop',
    async () => {
      await up.goto(`${WEB}/table/`);
      await bootCheckDone(checks);
      const url = up.url();
      const before = loads.n;
      const missing = () =>
        up.evaluate(() => {
          const s = document.createElement('script');
          s.src = `/_next/static/chunks/e2e-gone-${Date.now()}.js`;
          document.head.appendChild(s);
        });
      await missing();
      const until = Date.now() + 10_000;
      while (loads.n === before && Date.now() < until) await sleep(100);
      assert(loads.n === before + 1, 'one reload after the chunk 404');
      await waitForBuild(up, C);
      assert(up.url() === url, `same URL after the reload (${up.url()})`);
      // Still failing after that reload (a real outage): no more reloads — neither for a script tag…
      await missing();
      // …nor for a webpack-style ChunkLoadError surfacing as an unhandled rejection.
      await up.evaluate(() => {
        const err = Object.assign(new Error('Loading chunk 999 failed.'), { name: 'ChunkLoadError' });
        const promise = Promise.reject(err);
        promise.catch(() => undefined);
        window.dispatchEvent(new PromiseRejectionEvent('unhandledrejection', { promise, reason: err }));
      });
      await sleep(3_000);
      assert(loads.n === before + 1, `no reload loop (got ${loads.n - before} reloads)`);
    },
  );

  await step(
    'reopening the app checks /v1/versions (focus wiring covers iOS resume); News only if it changed',
    async () => {
      const p = await ctx.newPage();
      watch(p, 'resume');
      await p.clock.install();
      const feedCalls = [];
      const versionCalls = [];
      p.on('request', (r) => {
        const u = new URL(r.url());
        if (u.origin !== API) return;
        if (u.pathname === '/v1/versions') versionCalls.push(Date.now());
        if (u.pathname === '/v1/news' && u.searchParams.get('limit') === '15') {
          feedCalls.push(r.headers()['if-none-match'] ?? null);
        }
      });
      await p.goto(`${WEB}/news/`);
      await p.locator('[data-testid=news-card]').first().waitFor();
      const initial = feedCalls.length;
      assert(initial >= 1 || versionCalls.length >= 1, 'feed (or its version check) loaded');
      await sleep(1_000); // the first load's own version check settles
      const feedBefore = feedCalls.length;
      const versionsBefore = versionCalls.length;
      await setVisibility(p, 'hidden');
      await p.clock.fastForward('03:00'); // away for a few minutes
      await sleep(500);
      assert(versionCalls.length === versionsBefore, 'no check while hidden');
      await setVisibility(p, 'visible');
      const until = Date.now() + 5_000;
      while (versionCalls.length === versionsBefore && Date.now() < until) await sleep(100);
      assert(versionCalls.length > versionsBefore, 'versions checked within seconds of reopening');
      await sleep(1_000);
      // The feed is downloaded again only when its version moved, and then as a conditional GET (a 304 keeps it).
      for (const etag of feedCalls.slice(feedBefore))
        assert(etag !== null, 'a News refetch on resume is conditional');
      await p.close();
    },
  );

  deploy.from = null;
  deploy.to = null;
  await up.close();
}

// ---------- Gameweek Roundup (League tab → "סיכום מחזור") ----------
// GET /v1/league/roundup is MOCKED here with page.route (the real endpoint + job are covered by apps/api tests), built from the
// demo bootstrap's real player ids (so photos/names resolve). GW10 = ready with every section, GW9 = ready with
// most sections empty and a 25-team table, GW11 = pending, GW8 = unavailable, GW7 = building, GW6 = 404.
// E2E_ROUNDUP_SHOTS=<dir> also saves phone screenshots (he/en × light/dark).
function roundupMocks(playerIds, me) {
  const pid = (i) => playerIds[i % playerIds.length];
  const team = (i) => ({ entryId: 3000000 + i, entryName: `קבוצה ${i}`, managerName: `Manager ${i}` });
  const mine = { entryId: me, entryName: 'E2E United', managerName: 'E2E Tester' };
  const events = Array.from({ length: 11 }, (_, i) => i + 1);
  const empty = (event, status) => ({
    event,
    status,
    events,
    league: { id: Number(DEMO.league), name: 'ליגת פנטזיונרים' },
    participants: null,
    averages: null,
    king: null,
    table: [],
    biggestClimb: null,
    biggestDrop: null,
    benchPoints: null,
    bestTransfer: null,
    worstTransfer: null,
    captains: [],
    builtAt: null,
  });
  const row = (rank, t, extra = {}) => ({
    ...t,
    rank,
    lastRank: rank,
    eventPoints: 50 + ((rank * 7) % 30),
    total: 700 - rank * 9,
    captainPlayerId: pid(rank),
    chip: null,
    transfers: [],
    transferCost: 0,
    ...extra,
  });
  const gw10 = {
    ...empty(10, 'ready'),
    participants: 7,
    averages: { league: 61.37, world: 54 },
    king: {
      ...team(1),
      points: 98,
      captainPlayerId: pid(10),
      chip: 'bboost',
      topPlayers: [
        { playerId: pid(10), points: 26 },
        { playerId: pid(11), points: 15 },
        { playerId: pid(12), points: 12 },
        { playerId: pid(13), points: 9 },
      ],
      benchBoostPoints: 14,
    },
    table: [
      row(1, team(1), { lastRank: 4, eventPoints: 98, chip: 'bboost', captainPlayerId: pid(10) }),
      row(2, team(2), { lastRank: 1, transfers: [{ playerOut: pid(20), playerIn: pid(21) }] }),
      row(3, mine, {
        lastRank: 3,
        transfers: [
          { playerOut: pid(22), playerIn: pid(23) },
          { playerOut: pid(24), playerIn: pid(25) },
        ],
      }),
      row(4, team(4), {
        lastRank: 2,
        transfers: [
          { playerOut: pid(26), playerIn: pid(27) },
          { playerOut: pid(28), playerIn: pid(29) },
          { playerOut: pid(30), playerIn: pid(31) },
        ],
        transferCost: 4,
      }),
      row(5, team(5), { lastRank: 7, chip: '3xc' }),
      row(6, team(6), { lastRank: 5 }),
      row(7, team(7), { lastRank: null, chip: 'wildcard' }),
    ],
    biggestClimb: { ...team(1), places: 3, eventPoints: 98 },
    biggestDrop: { ...team(4), places: 2, eventPoints: 41 },
    benchPoints: {
      ...team(6),
      points: 17,
      players: [
        { playerId: pid(40), points: 9 },
        { playerId: pid(41), points: 6 },
        { playerId: pid(42), points: 2 },
        { playerId: pid(43), points: 0 },
      ],
    },
    bestTransfer: {
      ...team(2),
      playerOut: { playerId: pid(20), points: 2 },
      playerIn: { playerId: pid(21), points: 15 },
      gain: 13,
      transferCost: 0,
    },
    worstTransfer: {
      ...team(4),
      playerOut: { playerId: pid(26), points: 12 },
      playerIn: { playerId: pid(27), points: 1 },
      gain: -11,
      transferCost: 4,
    },
    captains: [
      {
        key: 'community',
        label: 'קפטן הקהילה',
        kind: 'community',
        playerId: pid(10),
        multiplier: 2,
        captainPoints: 26,
      },
      { key: 'mine', label: 'הקפטן שלי', kind: 'mine', playerId: pid(10), multiplier: 3, captainPoints: 39 },
      {
        key: 'dor',
        label: 'הקפטן של דור',
        kind: 'custom',
        playerId: pid(50),
        multiplier: 2,
        captainPoints: 16,
      },
      {
        key: 'itay',
        label: 'הקפטן של איתי תבקה',
        kind: 'custom',
        playerId: null,
        multiplier: 2,
        captainPoints: 0,
      },
    ].sort((a, b) => b.captainPoints - a.captainPoints),
    builtAt: new Date().toISOString(),
  };
  const gw9 = {
    ...empty(9, 'ready'),
    participants: 25,
    table: Array.from({ length: 25 }, (_, i) =>
      row(i + 1, i + 1 === 12 ? mine : team(i + 1), { lastRank: i + 2 }),
    ),
    biggestClimb: { ...team(5), places: 6, eventPoints: 77 },
    builtAt: new Date().toISOString(),
  };
  return {
    latest: gw10,
    10: gw10,
    9: gw9,
    11: empty(11, 'pending'),
    8: empty(8, 'unavailable'),
    7: empty(7, 'building'),
  };
}

async function roundupContext(browser, token, mocks, { locale = 'he', theme = 'light' } = {}) {
  const ctx = await newContext(browser, { colorScheme: theme });
  await ctx.addInitScript(
    ([tok, loc, th]) => {
      globalThis.localStorage.setItem('fant.token', tok);
      globalThis.localStorage.setItem('fant.locale', loc);
      globalThis.localStorage.setItem('fant.theme', th);
    },
    [token, locale, theme],
  );
  // The league is set (no admin needed for these journeys) and the fan is in it.
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/config',
    async (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      const res = await r.fetch();
      if (res.status() === 304) return r.fulfill({ response: res }); // conditional GET: the app keeps its copy
      const body = await res.json();
      await r.fulfill({
        response: res,
        json: { ...body, league: body.league ?? { id: Number(DEMO.league), name: 'ליגת פנטזיונרים' } },
      });
    },
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/league/position',
    (r) =>
      r.request().method() === 'OPTIONS'
        ? r.continue()
        : r.fulfill(json({ entryId: Number(DEMO.tripleCaptain), page: 1, rank: 3, member: true })),
  );
  // Season Captain Battle: MOCKED too; `season.body` is what the next request gets (a function → called, a status → error).
  const season = { body: null, calls: 0, failWith: null };
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/league/season-captains',
    (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      season.calls++;
      if (season.failWith)
        return r.fulfill(json({ error: { code: 'bad_request', message: 'boom' } }, season.failWith));
      return r.fulfill(json(season.body));
    },
  );
  const calls = [];
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/league/roundup',
    (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      const event = new URL(r.request().url()).searchParams.get('event');
      calls.push(event);
      const body = mocks[event ?? 'latest'];
      return r.fulfill(
        body ? json(body) : json({ error: { code: 'not_found', message: 'no such gameweek' } }, 404),
      );
    },
  );
  return { ctx, calls, season };
}

// ---------- the tab bar never moves ----------
// iOS 26 WebKit misplaces `position: fixed` elements while the DOCUMENT scrolls (the owner saw the tab bar
// mid-screen). The tabs therefore never scroll the document: only the shell's content area scrolls, and the tab
// bar is a plain flex child at the bottom (components/AppShell.tsx).

/** E2E_ONLY_TABBAR: the admin's league setting, straight through the API. */
async function setLeagueViaApi() {
  const login = await globalThis.fetch(`${API}/v1/auth/admin-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ADMIN),
  });
  const { token } = await login.json();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const settings = await (await globalThis.fetch(`${API}/v1/admin/settings`, { headers })).json();
  const put = await globalThis.fetch(`${API}/v1/admin/settings`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...settings, leagueId: Number(DEMO.league) }),
  });
  assert(put.ok, `set league: ${put.status}`);
}

/** The tab bar is at the bottom of the screen, the document isn't scrolled, and the end of the list clears it. */
async function tabBarGeometry(page, lastRowSel) {
  return page.evaluate((sel) => {
    const nav = document.querySelector('[data-tab-bar]');
    const sc = document.querySelector('[data-app-scroller]');
    const header = document.querySelector('header');
    const rows = sel ? document.querySelectorAll(sel) : [];
    const last = rows.length ? rows[rows.length - 1] : null;
    const doc = document.scrollingElement ?? document.documentElement;
    const r = nav?.getBoundingClientRect();
    return {
      vh: globalThis.innerHeight,
      navTop: r?.top ?? -1,
      navBottom: r?.bottom ?? -1,
      navPosition: nav ? getComputedStyle(nav).position : 'none',
      headerTop: header?.getBoundingClientRect().top ?? -1,
      docScrollTop: doc.scrollTop,
      docOverflow: doc.scrollHeight - doc.clientHeight,
      scrollTop: sc?.scrollTop ?? -1,
      scrollMax: sc ? sc.scrollHeight - sc.clientHeight : -1,
      lastBottom: last?.getBoundingClientRect().bottom ?? null,
      rows: rows.length,
    };
  }, lastRowSel);
}

async function assertTabBarPinned(page, where, lastRowSel) {
  const g = await tabBarGeometry(page, lastRowSel);
  const at = `${where}: ${JSON.stringify(g)}`;
  assert(g.navPosition !== 'fixed', `${at} — the tab bar must not be position: fixed`);
  // Chromium/WebKit headless: safe-area-inset-bottom is 0, so the bar ends exactly at the viewport bottom.
  assert(Math.abs(g.navBottom - g.vh) < 1, `${at} — the tab bar is not at the bottom`);
  assert(Math.abs(g.headerTop) < 1, `${at} — the header moved`);
  assert(g.docScrollTop === 0 && g.docOverflow <= 0, `${at} — the document scrolls`);
  return g;
}

/** One browser: long Table (150 rows over 3 pages) and the News feed, scrolled through to the end. */
async function tabBarCheck(browser, token, tag, { shots, dark = false } = {}) {
  const ctx = await newContext(browser, dark ? { colorScheme: 'dark' } : {});
  await ctx.addInitScript(
    ([tok, theme]) => {
      globalThis.localStorage.setItem('fant.token', tok);
      if (theme) globalThis.localStorage.setItem('fant.theme', theme);
    },
    [token, dark ? 'dark' : null],
  );
  await bigLeague(ctx, { page: null, rank: null });
  const p = await ctx.newPage();
  watch(p, tag);

  await p.goto(`${WEB}/table/`);
  const rowsSel = 'main ol > li';
  await p.locator('main ol li button').first().waitFor();
  // All three pages: a long list.
  for (let n = 50; n < 150; n += 50) {
    await scrollContent(p, 'end');
    await p.getByRole('button', { name: 'טענו עוד' }).click();
    await p.waitForFunction(([sel, k]) => document.querySelectorAll(sel).length > k, [rowsSel, n]);
  }
  await scrollContent(p, 0);
  await sleep(200);
  const before = await assertTabBarPinned(p, `${tag} /table/ top`, rowsSel);
  assert(before.scrollMax > before.vh * 2, `${tag}: the table is long (${before.scrollMax})`);

  // Real input: the wheel over the list scrolls the content, never the document.
  await p.mouse.move(195, 400);
  for (let i = 0; i < 6; i++) await p.mouse.wheel(0, 600);
  await p.waitForFunction(() => (document.querySelector('[data-app-scroller]')?.scrollTop ?? 0) > 0);
  await sleep(300);
  await assertTabBarPinned(p, `${tag} /table/ wheel`, rowsSel);
  // Even a script can't scroll the page itself.
  await p.evaluate(() => globalThis.scrollTo(0, 5000));
  await assertTabBarPinned(p, `${tag} /table/ window.scrollTo`, rowsSel);

  await scrollContent(p, Math.round(before.scrollMax / 2));
  await sleep(300);
  await assertTabBarPinned(p, `${tag} /table/ middle`, rowsSel);
  if (shots) await p.screenshot({ path: `${shots}/table-middle.png` });

  await scrollContent(p, 'end');
  await sleep(300);
  const end = await assertTabBarPinned(p, `${tag} /table/ end`, rowsSel);
  assert(Math.abs(end.scrollTop - end.scrollMax) <= 1, `${tag}: scrolled to the end`);
  assert(
    end.lastBottom !== null && end.lastBottom <= end.navTop,
    `${tag}: the last row (${end.lastBottom}) ends above the tab bar (${end.navTop})`,
  );
  if (shots) await p.screenshot({ path: `${shots}/table-bottom.png` });
  await noHorizontalScroll(p, `${tag} /table/ end`);

  // The other tabs: pinned at the top and at the end of their content.
  for (const [path, sel] of [
    ['/news/', '[data-testid=news-feed] > li'],
    ['/community/', null],
    ['/my-team/', null],
    ['/live/', null],
    ['/profile/', null],
  ]) {
    await p.goto(`${WEB}${path}`);
    await p.locator('main').waitFor();
    if (sel) await p.locator(sel).first().waitFor();
    else await p.locator('main [aria-busy=true]').first().waitFor({ state: 'detached' });
    await sleep(300);
    await assertTabBarPinned(p, `${tag} ${path} top`, sel);
    await scrollContent(p, 'end');
    await sleep(300);
    const g = await assertTabBarPinned(p, `${tag} ${path} end`, sel);
    if (sel) {
      assert(
        g.lastBottom !== null && g.lastBottom <= g.navTop,
        `${tag} ${path}: the last item (${g.lastBottom}) ends above the tab bar (${g.navTop})`,
      );
    }
  }
  await ctx.close();
}

async function tabBarJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const shots = process.env.E2E_TABBAR_SHOTS;
  await step('tab bar: never moves while the content scrolls; the document never scrolls (Chromium)', () =>
    tabBarCheck(browser, token, 'tabbar'),
  );

  if (shots) {
    // The owner's report: Hebrew, dark mode, Table scrolled down.
    await step('tab bar: phone screenshots (he, dark, Table middle and bottom)', async () => {
      await tabBarCheck(browser, token, 'tabbar-shots', { shots, dark: true });
    });
  }

  let webkit = null;
  try {
    webkit = await require('playwright').webkit.launch();
  } catch (e) {
    log(`WebKit not available — tab bar check skipped there (${String(e).split('\n')[0].slice(0, 120)})`);
  }
  if (webkit) {
    try {
      await step('tab bar: the same check in WebKit', () => tabBarCheck(webkit, token, 'tabbar-webkit'));
    } finally {
      await webkit.close();
    }
  }
}

async function roundupJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const bootstrap = await (await globalThis.fetch(`${API}/v1/fpl/bootstrap`)).json();
  const playerIds = bootstrap.players.map((p) => p.id);
  const mocks = roundupMocks(playerIds, Number(DEMO.tripleCaptain));
  const nameOf = (id) => bootstrap.players.find((p) => p.id === id)?.webName;

  const { ctx, calls } = await roundupContext(browser, token, mocks);
  const p = await ctx.newPage();
  watch(p, 'roundup');
  const roundup = p.getByTestId('roundup');

  await step('League tab: Table stays the default; the "סיכום מחזור" sub-tab is deep-linkable', async () => {
    await p.goto(`${WEB}/table/`);
    const tabs = p.getByRole('tablist', { name: 'תצוגת הליגה' });
    await tabs.waitFor();
    assert(
      (await tabs.getByRole('tab', { name: 'טבלה' }).getAttribute('aria-selected')) === 'true',
      'Table is the default sub-tab',
    );
    assert(calls.length === 0, 'the roundup is not fetched while the Table sub-tab is open');
    await tabs.getByRole('tab', { name: 'סיכום מחזור' }).click();
    await p.waitForURL('**/table/?view=roundup');
    await roundup.and(p.locator('[data-status=ready]')).waitFor();
    assert(calls[0] === null, `first call asks for the latest GW, got event=${calls[0]}`);
    await p.getByRole('heading', { name: 'סיכום מחזור 10' }).waitFor();
    // Deep link straight into it.
    await p.goto(`${WEB}/table/?view=roundup`);
    await roundup.and(p.locator('[data-status=ready]')).waitFor();
  });

  await step(
    'Roundup (ready): every section, my row highlighted, transfers, hits, no horizontal scroll',
    async () => {
      for (const id of [
        'roundup-king',
        'roundup-averages',
        'roundup-captains',
        'roundup-table',
        'roundup-climb',
        'roundup-drop',
        'roundup-bench',
        'roundup-best-transfer',
        'roundup-worst-transfer',
      ])
        assert((await p.getByTestId(id).count()) === 1, `${id} shown`);
      const king = p.getByTestId('roundup-king');
      assert((await king.getByTestId('chip-icon').getAttribute('data-chip')) === 'bboost', 'king chip');
      assert((await king.locator('li[data-captain=true]').count()) === 1, 'king captain marked');
      assert((await king.textContent()).includes('+14'), 'bench boost points');
      // 61.37 → one decimal.
      assert((await p.getByTestId('roundup-averages').textContent()).includes('61.4'), 'league average 1 dp');
      // Captain battle: my row highlighted, the unknown captain last with a dash.
      const caps = p.getByTestId('roundup-captains').locator('ol > li');
      assert((await caps.count()) === 4, 'four captain rows');
      assert((await caps.first().getAttribute('data-captain-kind')) === 'mine', 'my captain (39) first');
      assert((await caps.last().textContent()).includes('אין קפטן'), 'no-captain row last');
      // Table: 7 rows, no "show all", my row highlighted, movement arrows, transfers.
      const rows = p.locator('[data-testid=roundup-table] li[data-entry]');
      assert((await rows.count()) === 7, '7 rows');
      assert((await p.getByTestId('roundup-show-all').count()) === 0, 'no "show all" for 7 rows');
      const mineRow = p.locator(`[data-testid=roundup-table] li[data-entry="${DEMO.tripleCaptain}"]`);
      assert((await mineRow.getAttribute('data-mine')) === 'true', 'my row flagged');
      assert((await rows.nth(0).locator('[data-move=up]').count()) === 1, 'rank 1 moved up');
      assert((await rows.nth(1).locator('[data-move=down]').count()) === 1, 'rank 2 moved down');
      assert((await rows.nth(6).locator('[data-move=same]').count()) === 1, 'new entry = same');
      const two = await mineRow.getByTestId('roundup-transfers').textContent();
      assert(
        two.includes(nameOf(playerIds[23])) && two.includes(nameOf(playerIds[25])),
        `two transfers: ${two}`,
      );
      const many = await rows.nth(3).getByTestId('roundup-transfers').textContent();
      assert(many.includes('3 חילופים') && many.includes('מינוס 4'), `3 transfers + hit: ${many}`);
      assert(
        (await rows.nth(0).getByTestId('roundup-captain').textContent()).includes(nameOf(playerIds[10])),
        'captain name',
      );
      // The arrow in "out → in" points to the reading end (left in Hebrew): the player in sits left of the player out.
      const [outBox, inBox] = await Promise.all([
        mineRow.getByTestId('roundup-transfers').locator('bdi').nth(0).boundingBox(),
        mineRow.getByTestId('roundup-transfers').locator('bdi').nth(1).boundingBox(),
      ]);
      assert(outBox && inBox && inBox.x < outBox.x, 'RTL: player out on the right, player in on the left');
      assert((await p.getByTestId('roundup-worst-transfer').textContent()).includes('−11'), 'worst gain −11');
      await noHorizontalScroll(p, 'roundup ready');
    },
  );

  await step(
    'Roundup GW picker: next = pending, prev = sparse GW with hidden sections + "show all"',
    async () => {
      await p.getByRole('button', { name: 'למחזור הבא' }).click();
      await p.waitForURL('**/table/?view=roundup&gw=11');
      await p.getByText('חזרו בסוף המחזור!').waitFor();
      assert(await p.getByRole('button', { name: 'למחזור הבא' }).isDisabled(), 'no GW after the current one');
      await noHorizontalScroll(p, 'roundup pending');
      await p.getByRole('button', { name: 'למחזור הקודם' }).click();
      await p.getByRole('heading', { name: 'סיכום מחזור 10' }).waitFor();
      await p.getByRole('button', { name: 'למחזור הקודם' }).click();
      await p.getByRole('heading', { name: 'סיכום מחזור 9' }).waitFor();
      for (const id of [
        'roundup-king',
        'roundup-averages',
        'roundup-captains',
        'roundup-drop',
        'roundup-bench',
        'roundup-best-transfer',
        'roundup-worst-transfer',
      ])
        assert((await p.getByTestId(id).count()) === 0, `${id} hidden when null/empty`);
      assert((await p.getByTestId('roundup-climb').count()) === 1, 'climb shown');
      const rows = p.locator('[data-testid=roundup-table] li[data-entry]');
      assert((await rows.count()) === 10, `top 10 rows first (got ${await rows.count()})`);
      const all = p.getByTestId('roundup-show-all');
      assert((await all.textContent()).includes('15'), 'show all says 15 more');
      await all.click();
      assert((await rows.count()) === 25, 'all 25 rows after expanding');
      await noHorizontalScroll(p, 'roundup sparse');
    },
  );

  await step('Roundup: unavailable / building / unknown GW (404 → error state with retry)', async () => {
    await p.goto(`${WEB}/table/?view=roundup&gw=8`);
    await p.getByText('אין סיכום למחזור הזה').waitFor();
    await p.getByTestId('gw-select').selectOption('7');
    await p.waitForURL('**/table/?view=roundup&gw=7');
    await p.getByText('הסיכום בהכנה').waitFor();
    await p.goto(`${WEB}/table/?view=roundup&gw=6`);
    await p.getByRole('alert').getByRole('button', { name: 'נסו שוב' }).waitFor();
    await noHorizontalScroll(p, 'roundup error');
  });
  await ctx.close();

  const dir = process.env.E2E_ROUNDUP_SHOTS;
  if (dir) {
    await step('Roundup screenshots (he/en × light/dark, 390×844)', async () => {
      for (const locale of ['he', 'en'])
        for (const theme of ['light', 'dark']) {
          const { ctx: c } = await roundupContext(browser, token, mocks, { locale, theme });
          const sp = await c.newPage();
          watch(sp, `roundup-${locale}-${theme}`);
          await sp.goto(`${WEB}/table/?view=roundup`);
          await sp.locator('[data-testid=roundup][data-status=ready]').waitFor();
          await sp.waitForTimeout(400);
          await noHorizontalScroll(sp, `roundup ${locale} ${theme}`);
          await sp.screenshot({ path: `${dir}/roundup-${locale}-${theme}.png`, fullPage: true });
          await sp.screenshot({ path: `${dir}/roundup-${locale}-${theme}-top.png` });
          await sp.goto(`${WEB}/table/?view=roundup&gw=11`);
          await sp.locator('[data-testid=roundup][data-status=pending]').waitFor();
          await sp.screenshot({ path: `${dir}/roundup-${locale}-${theme}-pending.png` });
          await sp.goto(`${WEB}/table/?view=roundup&gw=9`);
          await sp.locator('[data-testid=roundup][data-status=ready]').waitFor();
          await sp.waitForTimeout(300);
          await sp.screenshot({ path: `${dir}/roundup-${locale}-${theme}-gw9.png`, fullPage: true });
          await c.close();
        }
    });
  }
}

// ---------- Mini League tab, Season Captain Battle, captain tags ----------
// GET /v1/league/season-captains and the captain-battle endpoints (GET /v1/captain-battle, GET/PUT /v1/admin/captain-battle) are
// MOCKED with page.route (the real ones are covered by apps/api tests), so the UI is checked against the contract alone.

function seasonMock(status, me, { rows = null, throughEvent = 12, fromEvent = 10, meInList = true } = {}) {
  const team = (i, points) => ({
    kind: 'manager',
    key: String(3000000 + i),
    entryId: 3000000 + i,
    name: `קבוצה ${i}`,
    subtitle: `Manager ${i}`,
    tag: null,
    host: null,
    points,
    gameweeks: 10,
  });
  const base = Array.from({ length: 16 }, (_, i) => team(i + 1, 400 - i * 10));
  if (meInList)
    base[12] = { ...base[12], entryId: me, key: String(me), name: 'E2E United', subtitle: 'E2E Tester' };
  // The hosts' own teams (the API sets `host`): far enough down to fall outside the top 10.
  base[14] = { ...base[14], host: 'dor', name: 'Dorsenal', subtitle: 'Dor Dabush' };
  base[15] = { ...base[15], host: 'itay', name: 'ShawMustGoOn!', subtitle: 'Itay Tebeka' };
  // 410 community, 400 FPL Lad: ties with team 1 (400) so ranks run 1, 2, 2, 4…
  const special = [
    {
      kind: 'community',
      key: 'community',
      entryId: null,
      name: 'קפטן הקהילה',
      subtitle: null,
      tag: null,
      host: null,
      points: 410,
      gameweeks: 10,
    },
    {
      kind: 'fpl_lad',
      key: 'fpl_lad',
      entryId: null,
      name: 'הקפטן של FPL Lad',
      subtitle: null,
      tag: null,
      host: null,
      points: 400,
      gameweeks: 9,
    },
  ];
  const sorted = [...special, ...base].sort((a, b) => b.points - a.points);
  const ranked = sorted.map((r) => ({ ...r, rank: 1 + sorted.filter((o) => o.points > r.points).length }));
  return {
    status,
    league: status === 'unavailable' ? null : { id: Number(DEMO.league), name: 'ליגת פנטזיונרים' },
    fromEvent,
    throughEvent: status === 'ready' ? throughEvent : null,
    rows: status === 'ready' ? (rows ?? ranked) : [],
    updatedAt: new Date().toISOString(),
  };
}

/** A GET /v1/captain-battle body from the entries an admin saved (PUT /v1/admin/captain-battle). */
function battleMock(entries, playerIds, me) {
  const rows = entries.map((e, i) => ({
    key: `row${i}`,
    label: e.label,
    kind: e.kind,
    tag: e.tag ?? null,
    source: e.source,
    entryId: e.source === 'entry' ? e.entryId : null,
    playerId: playerIds[(i * 7) % playerIds.length],
    captainPoints: 30 - i * 4,
    multiplier: 2,
    live: null,
  }));
  rows.push({
    key: 'me',
    label: 'הקפטן שלי',
    kind: 'mine',
    tag: null,
    source: 'mine',
    entryId: me,
    playerId: playerIds[3],
    captainPoints: 12,
    multiplier: 2,
    live: null,
  });
  return { event: 10, rows, updatedAt: new Date().toISOString() };
}

async function seasonJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const me = Number(DEMO.tripleCaptain);
  const bootstrap = await (await globalThis.fetch(`${API}/v1/fpl/bootstrap`)).json();
  const playerIds = bootstrap.players.map((p) => p.id);
  const shots = process.env.E2E_SEASON_SHOTS;

  const { ctx, season } = await roundupContext(browser, token, roundupMocks(playerIds, me));
  const p = await ctx.newPage();
  watch(p, 'season');
  season.body = seasonMock('ready', me);
  const tabs = p.getByRole('tablist', { name: 'תצוגת הליגה' });

  await step(
    'Mini League: renamed tab + header, three sub-tabs that fit at 390 px, season is lazy',
    async () => {
      await p.goto(`${WEB}/table/`);
      await tabs.waitFor();
      await p
        .getByRole('navigation', { name: 'ניווט ראשי' })
        .getByRole('link', { name: 'מיני ליג' })
        .waitFor();
      assert(
        (await p.locator('header').first().innerText()).includes('מיני ליג'),
        'screen header title is "מיני ליג"',
      );
      const names = await tabs.getByRole('tab').allInnerTexts();
      assert(names.join('|') === 'טבלה|סיכום מחזור|קרב קפטנים עונתי', `sub-tabs: ${names.join('|')}`);
      const fits = await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth);
      assert(fits, 'the three-way segmented control fits without scrolling');
      await noHorizontalScroll(p, 'mini league tabs');
      assert(season.calls === 0, 'the season leaderboard is not fetched while the Table sub-tab is open');
    },
  );

  const root = p.getByTestId('season-captains');
  await step(
    'Season Captain Battle (ready): ranking by total points, ties, special rows, my row',
    async () => {
      await tabs.getByRole('tab', { name: 'קרב קפטנים עונתי' }).click();
      await p.waitForURL('**/table/?view=season');
      await root.waitFor();
      await p.getByRole('heading', { name: 'קרב קפטנים עונתי' }).waitFor();
      assert(
        (await p.getByTestId('season-subtitle').innerText())
          .replace(/\s+/g, ' ')
          .includes('ממחזור 10 עד מחזור 12'),
        'subtitle names the GW',
      );
      await p.getByText('לא לפי מספר ניצחונות').waitFor();
      assert(
        (await p.getByTestId('season-explain').innerText()).includes('התחרות מתחילה ממחזור 10'),
        'the explanation notes the start GW',
      );
      const rows = p.locator('[data-testid=season-list] > li[data-key]');
      // Collapsed: the top 10 + the viewer (rank 15) + Dor and Itay (beyond rank 10), "⋮" between the runs.
      assert((await rows.count()) === 13, `preview rows: ${await rows.count()}`);
      assert((await p.locator('[data-testid=season-list] > li[data-gap]').count()) === 2, 'two gap markers');
      const order = await p
        .locator('[data-testid=season-list] > li')
        .evaluateAll((els) => els.map((el) => (el.hasAttribute('data-gap') ? '⋮' : 'r')).join(''));
      assert(order === 'rrrrrrrrrr⋮r⋮rr', `preview shape: ${order}`);
      const ranks = await rows.evaluateAll((els) =>
        els.map((el) => el.querySelector('span')?.textContent?.trim()),
      );
      assert(ranks.slice(0, 4).join(',') === '1,2,2,4', `ties share a rank: ${ranks.slice(0, 4)}`);
      const special = p.locator('[data-testid=season-list] > li[data-kind=community]');
      await special.getByText('קהילה', { exact: true }).waitFor();
      await special.getByText('קפטן הקהילה').waitFor();
      const lad = p.locator('[data-testid=season-list] > li[data-kind=fpl_lad]');
      const logo = lad.getByRole('img', { name: 'FPL Lad' });
      await logo.waitFor();
      assert(
        (await lad.getByTestId('captain-tag').count()) === 0,
        'FPL Lad without a custom tag shows the logo alone',
      );
      assert((await lad.innerText()).includes('9 מחזורים'), 'gameweeks counted shown');
      const mine = p.locator(`[data-testid=season-list] > li[data-entry="${me}"]`);
      await p.getByTestId('season-show-all').click();
      assert((await rows.count()) === 18, 'show all expands to every row');
      assert((await p.locator('[data-testid=season-list] > li[data-gap]').count()) === 0, 'no markers');
      assert((await mine.getAttribute('data-mine')) === 'true', 'my team is highlighted');
      assert((await mine.innerText()).includes('E2E United'), 'my row shows the team name');
      await noHorizontalScroll(p, 'season ready');
    },
  );

  await step('Season: highlighted rows + "you vs. the stars" summary with signed gaps', async () => {
    await p.goto(`${WEB}/table/?view=season`);
    await root.waitFor();
    const body = season.body;
    const meRow = body.rows.find((r) => r.entryId === me);
    const summary = p.getByTestId('season-summary');
    await summary.getByRole('heading', { name: 'איפה אתם מול הכוכבים' }).waitFor();
    const mine = (await p.getByTestId('season-me').innerText()).replace(/[\u2066-\u2069]/g, '');
    assert(
      mine.includes('הדירוג שלך') &&
        mine.includes(`#${meRow.rank}`) &&
        mine.includes(String(meRow.points)) &&
        mine.includes("נק' קפטן"),
      `hero: ${mine}`,
    );
    // The viewer's place is one flat gold (no gradient), with dark ink on it.
    const gold = await p.getByTestId('season-me-rank').evaluate((el) => {
      const c = getComputedStyle(el);
      return { bg: c.backgroundColor, image: c.backgroundImage, ink: c.color };
    });
    assert(
      gold.image === 'none' && gold.bg !== 'rgba(0, 0, 0, 0)' && gold.bg !== gold.ink,
      `gold: ${JSON.stringify(gold)}`,
    );
    const lines = p.getByTestId('season-star');
    assert((await lines.count()) === 4, 'four star lines');
    const text = (await lines.allInnerTexts()).map((t) =>
      t.replace(/[\u2066-\u2069]/g, '').replace(/\s+/g, ' '),
    );
    const names = ['קפטן הקהילה', 'הקפטן של FPL Lad', 'דור דבוש', 'איתי טבקה'];
    names.forEach((n, i) => assert(text[i].includes(n), `line ${i} names ${n}: ${text[i]}`));
    const ranksOrdered = body.rows.filter((r) => r.kind !== 'manager' || r.host).map((r) => r.rank);
    assert(
      ranksOrdered.join() === [...ranksOrdered].sort((a, b) => a - b).join(),
      'mock rows are in rank order',
    );
    names.forEach((_, i) => {
      const r = body.rows.filter((x) => x.kind !== 'manager' || x.host)[i];
      assert(text[i].includes(`#${r.rank}`) && text[i].includes(String(r.points)), `rank/points ${text[i]}`);
    });
    // Me 280: behind the community (410) and FPL Lad (400), ahead of Dor (260) and Itay (250).
    const gaps = await lines.evaluateAll((els) =>
      els.map((el) => el.querySelector('[data-testid=season-gap]')?.getAttribute('data-gap')),
    );
    assert(gaps.join() === 'behind,behind,ahead,ahead', `gap kinds: ${gaps}`);
    assert(text[0].includes('−130') && text[1].includes('−120'), `behind gaps: ${text[0]} / ${text[1]}`);
    assert(text[2].includes('+20') && text[3].includes('+30'), `ahead gaps: ${text[2]} / ${text[3]}`);
    assert(text[0].includes('▼') && text[2].includes('▲'), 'gap pills carry ▼ / ▲');
    const colours = await lines.evaluateAll((els) =>
      els.map((el) => {
        const v = el.querySelector('[data-testid=season-gap] > span');
        return v ? getComputedStyle(v).color : null;
      }),
    );
    assert(colours[0] !== colours[2], 'behind and ahead gaps have different colours');
    // Round avatars: logo for the community captain, the FPL Lad chip, initials for the hosts (no photos yet).
    const av = await lines.evaluateAll((els) =>
      els.map((el) => ({
        img: el.querySelector('img')?.getAttribute('src') ?? null,
        role: el.querySelector('[role=img]')?.getAttribute('aria-label') ?? null,
        radius: getComputedStyle(el.querySelector('.border-2')).borderRadius,
        rank: el.querySelector('[data-testid=star-rank]')?.textContent?.replace(/[\u2066-\u2069]/g, ''),
      })),
    );
    assert(av[0].img === '/brand/logo-320.png', `community avatar is the app logo: ${av[0].img}`);
    assert(av[1].role === 'FPL Lad' && av[1].img === null, 'FPL Lad chip avatar');
    assert(text[2].includes('דד') && text[3].includes('אט') && av[2].img === null, 'host initials');
    assert(av.map((a) => a.rank).join() === '#1,#2,#17,#18', `rank pills: ${av.map((a) => a.rank)}`);
    assert(
      av.every((a) => parseFloat(a.radius) > 0),
      'round avatars',
    );
    // Highlighted table rows: host badge, accent edge, tinted background; mine keeps its own ring.
    const stars = p.locator('[data-testid=season-list] > li[data-star=true]');
    assert((await stars.count()) === 4, 'four highlighted rows');
    const dor = p.locator('[data-testid=season-list] > li[data-host=dor]');
    await dor.getByText('דור דבוש', { exact: true }).waitFor();
    await p.locator('[data-testid=season-list] > li[data-host=itay]').getByText('איתי טבקה').waitFor();
    const style = await dor.locator('button').evaluate((el) => {
      const c = getComputedStyle(el);
      return { edge: c.borderInlineStartWidth, bg: c.backgroundColor };
    });
    assert(
      style.edge === '4px' && style.bg !== 'rgba(0, 0, 0, 0)',
      `host row style ${JSON.stringify(style)}`,
    );
    // My row: a flat gold start edge and a gold rank badge, no tint (the same gold as the hero).
    const myRow = await p
      .locator(`[data-testid=season-list] > li[data-entry="${me}"] button`)
      .evaluate((el) => {
        const c = getComputedStyle(el);
        return {
          edge: c.borderInlineStartColor,
          width: c.borderInlineStartWidth,
          bg: c.backgroundColor,
          badge: getComputedStyle(el.querySelector('[data-testid=my-rank-gold]')).backgroundColor,
        };
      });
    assert(
      myRow.width === '4px' && myRow.edge === gold.bg && myRow.badge === gold.bg,
      `my row: ${JSON.stringify(myRow)}`,
    );
    assert(myRow.bg === 'rgba(0, 0, 0, 0)', 'my row has no tint');
    const hostEdge = await dor
      .locator('button')
      .evaluate((el) => getComputedStyle(el).borderInlineStartColor);
    assert(hostEdge !== gold.bg, 'hosts use the primary edge, not gold');
    await noHorizontalScroll(p, 'season summary');
    // Tapping a line brings that row into view.
    await lines.nth(3).click();
    await p.waitForFunction(() => {
      const li = document.querySelector('[data-testid=season-list] li[data-host=itay]');
      const sc = document.querySelector('[data-app-scroller]');
      if (!li || !sc) return false;
      const r = li.getBoundingClientRect();
      const c = sc.getBoundingClientRect();
      return r.top >= c.top && r.bottom <= c.bottom;
    });
  });

  await step(
    'Season: a viewer who is not in the league sees the stars without their line or gaps',
    async () => {
      season.body = seasonMock('ready', me, { meInList: false });
      await p.goto(`${WEB}/table/?view=season`);
      await root.waitFor();
      await p.getByTestId('season-summary').waitFor();
      assert((await p.getByTestId('season-me').count()) === 0, 'no "your rank" line');
      assert((await p.getByTestId('season-star').count()) === 4, 'still four stars');
      const gapText = (await p.getByTestId('season-gap').allInnerTexts()).join('').trim();
      assert(gapText === '', `no gaps: "${gapText}"`);
      assert(
        (await p.locator('[data-testid=season-list] > li[data-star=true]').count()) === 4,
        'rows highlighted',
      );
      await noHorizontalScroll(p, 'season summary (not in league)');
      season.body = seasonMock('ready', me);
    },
  );

  await step('Season: find-my-team jumps to my row below the fold; deep link works', async () => {
    await p.goto(`${WEB}/table/?view=season`);
    await root.waitFor();
    await p.getByTestId('find-my-team').click();
    await p.locator(`[data-testid=season-list] > li[data-entry="${me}"]`).waitFor();
    await p.waitForFunction((id) => {
      const li = document.querySelector(`[data-testid=season-list] > li[data-entry="${id}"]`);
      const sc = document.querySelector('[data-app-scroller]');
      if (!li || !sc) return false;
      const r = li.getBoundingClientRect();
      const c = sc.getBoundingClientRect();
      return r.top >= c.top && r.bottom <= c.bottom;
    }, String(me));
  });

  await step('Season: subtitle variants (one GW, old API without fromEvent)', async () => {
    season.body = seasonMock('ready', me, { fromEvent: 10, throughEvent: 10 });
    await p.goto(`${WEB}/table/?view=season`);
    await root.waitFor();
    // The device-kept copy shows first; wait for the refetched (single-GW) subtitle instead of racing it.
    await p
      .waitForFunction(() => {
        const t = document.querySelector('[data-testid=season-subtitle]')?.textContent ?? '';
        return t.includes('מחזור 10') && !t.includes('עד');
      })
      .catch(() => undefined);
    const one = (await p.getByTestId('season-subtitle').innerText()).replace(/\s+/g, ' ');
    assert(one.includes('מחזור 10') && !one.includes('עד'), `single GW: ${one}`);
    season.body = seasonMock('ready', me, { fromEvent: null });
    await p.goto(`${WEB}/table/?view=season`);
    await root.waitFor();
    await p
      .waitForFunction(() => {
        const t = document.querySelector('[data-testid=season-subtitle]')?.textContent ?? '';
        return t.includes('עד מחזור 12') && !t.includes('ממחזור');
      })
      .catch(() => undefined);
    const legacy = (await p.getByTestId('season-subtitle').innerText()).replace(/\s+/g, ' ');
    assert(legacy.includes('עד מחזור 12') && !legacy.includes('ממחזור'), `legacy: ${legacy}`);
    assert(
      !(await p.getByTestId('season-explain').innerText()).includes('התחרות מתחילה'),
      'no start note without fromEvent',
    );
    season.body = seasonMock('ready', me);
  });

  await step('Season: building (retry), unavailable, empty and error states', async () => {
    season.body = seasonMock('building', me);
    await p.goto(`${WEB}/table/?view=season`);
    await p.getByText('הנתונים בהכנה').waitFor();
    await p.getByText('התחרות מתחילה ממחזור 10 ותתמלא ברגע שהמחזור יהפוך לרשמי').waitFor();
    // An older API response without fromEvent keeps the generic text.
    season.body = seasonMock('building', me, { fromEvent: null });
    await p.goto(`${WEB}/table/?view=season`);
    await p.getByText('הנתונים בהכנה').waitFor();
    await p.getByText('נסו שוב בעוד כמה דקות').waitFor();
    season.body = seasonMock('ready', me);
    await p.getByRole('button', { name: 'נסו שוב' }).click();
    await root.waitFor();
    season.body = seasonMock('unavailable', me);
    await p.goto(`${WEB}/table/?view=season`);
    await p.getByText('הליגה עוד לא הוגדרה').waitFor();
    season.body = seasonMock('ready', me, { rows: [] });
    await p.goto(`${WEB}/table/?view=season`);
    await p.getByText('עוד אין דירוג').waitFor();
    // Error state: a fresh device (no cached copy), not watched for console errors (the 500 is on purpose).
    const { ctx: ectx, season: eseason } = await roundupContext(browser, token, roundupMocks(playerIds, me));
    eseason.failWith = 400;
    const ep = await ectx.newPage();
    await ep.goto(`${WEB}/table/?view=season`);
    await ep.getByRole('alert').getByRole('button', { name: 'נסו שוב' }).waitFor();
    await noHorizontalScroll(ep, 'season error');
    eseason.failWith = null;
    eseason.body = seasonMock('ready', me);
    await ep.getByRole('alert').getByRole('button', { name: 'נסו שוב' }).click();
    await ep.getByTestId('season-captains').waitFor();
    await ectx.close();
  });

  await step('Season: the leaderboard is kept on the device (public, no viewer key)', async () => {
    const keys = await persistedKeys(p);
    assert(keys.includes('league,season-captains'), `persisted: ${keys.join(' ')}`);
  });
  await ctx.close();

  // ----- admin: permanent rows, tag field, custom captain with a tag; live battle shows it -----
  const saved = { body: null, puts: [] };
  const routeAdminBattle = (c) =>
    c.route(
      (u) => u.origin === API && u.pathname === '/v1/admin/captain-battle',
      (r) => {
        const m = r.request().method();
        if (m === 'OPTIONS') return r.continue();
        if (m === 'PUT') {
          const body = r.request().postDataJSON();
          saved.puts.push(body);
          saved.body = body;
          return r.fulfill(json(body));
        }
        return r.fulfill(json(saved.body));
      },
    );
  const adminCtx = await newContext(browser);
  await routeAdminBattle(adminCtx);
  const a = await adminCtx.newPage();
  watch(a, 'season-admin');
  let adminToken = null;
  await step(
    'Admin editor: pinned permanent rows, per-row tag, custom captain saved with its tag',
    async () => {
      await a.goto(`${WEB}/admin/`);
      await a.waitForURL('**/admin/login/');
      await a.getByLabel('שם משתמש').fill(ADMIN.username);
      await a.getByLabel('סיסמה').fill(ADMIN.password);
      await a.getByRole('button', { name: 'כניסה' }).click();
      await a.waitForURL('**/admin/');
      adminToken = await a.evaluate(() => globalThis.localStorage.getItem('fant.token'));
      const card = await openCard(a, 'settings.battle');
      const rows = card.locator('li[data-battle-kind]');
      assert((await rows.count()) === 4, 'defaults: community, FPL Lad, Dor, Itay');
      const kinds = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-battle-kind')));
      assert(kinds.join(',') === 'community,fpl_lad,custom,custom', `row order: ${kinds}`);
      assert((await card.getByRole('tab', { name: 'רגיל' }).count()) === 0, 'no community/standard switch');
      // Permanent rows: default labels, no move / delete controls.
      for (const k of ['community', 'fpl_lad']) {
        const row = card.locator(`li[data-battle-kind=${k}]`);
        assert((await row.getByRole('button', { name: 'הזזה למעלה' }).count()) === 0, `${k}: not movable`);
        assert((await row.getByRole('button', { name: 'הסרה' }).count()) === 0, `${k}: not deletable`);
      }
      assert(
        (await card.locator('li[data-battle-kind=community] input').first().inputValue()) === 'קפטן הקהילה',
        'community default label',
      );
      assert(
        (await card.locator('li[data-battle-kind=fpl_lad] input').first().inputValue()) ===
          'הקפטן של FPL Lad',
        'FPL Lad default label',
      );
      // FPL Lad's captain is Alfie's automatic pick: no picker, no Team ID / source switch, read-only "not picked yet".
      const lad = card.locator('li[data-battle-kind=fpl_lad]');
      assert(
        (await lad.getByRole('button', { name: 'בחירת שחקן' }).count()) === 0,
        'FPL Lad: no player picker',
      );
      assert((await lad.getByLabel('Team ID של הקבוצה').count()) === 0, 'FPL Lad: no Team ID field');
      assert((await lad.getByRole('tab').count()) === 0, 'FPL Lad: no source switch');
      assert((await lad.getByRole('radio').count()) === 0, 'FPL Lad: no source radios');
      assert(
        (await lad.getByTestId('fpl-lad-pick').getAttribute('data-picked')) === 'false' &&
          (await lad.getByTestId('fpl-lad-pick').textContent()).includes('עוד לא נבחר'),
        'FPL Lad: "not picked yet"',
      );
      await lad.getByText('נבחר אוטומטית על ידי אלפי').waitFor();
      // The link opens the "Ask Alfie (FPL Lad)" card and its automatic captain section.
      await lad.getByTestId('fpl-lad-settings').click();
      await a.locator('[data-card="settings.assistant"][data-open=true]').waitFor();
      await a.getByTestId('alfie-captain').waitFor();
      // Every row has a tag field whose placeholder shows the default.
      const tags = card.getByTestId('battle-tag');
      assert((await tags.count()) === 4, 'a tag input per row');
      assert(
        (await tags.nth(0).getAttribute('placeholder')) === 'ברירת מחדל: קהילה',
        'community default tag placeholder',
      );
      assert(
        ((await tags.nth(2).getAttribute('placeholder')) ?? '').includes('קבוצת FPL'),
        'linked-team default tag placeholder',
      );
      assert((await tags.nth(0).getAttribute('maxlength')) === '24', 'tag max length 24');
      // Fill the rest: a player for the community row only (FPL Lad stays "not picked yet"), Team IDs for Dor / Itay.
      const teamIds = card.getByLabel('Team ID של הקבוצה');
      await teamIds.nth(0).fill(DEMO.normal);
      await teamIds.nth(1).fill(DEMO.vice);
      for (let i = 0; i < 1; i++) {
        await card.getByRole('button', { name: 'בחירת שחקן' }).first().click();
        await a.getByLabel('חיפוש לפי שם שחקן').fill('a');
        await a.locator('dialog[open] ul li button').first().click();
      }
      // A new captain is `custom`, with its own tag (not "קהילה").
      await card.getByRole('button', { name: 'הוספת קפטן' }).click();
      assert((await rows.count()) === 5, 'custom row added');
      const added = rows.nth(4);
      assert((await added.getAttribute('data-battle-kind')) === 'custom', 'added row is custom');
      await added.locator('input').first().fill('אלופת הליגה');
      await added.getByLabel('Team ID של הקבוצה').fill(DEMO.tripleCaptain);
      await added.getByTestId('battle-tag').fill('VIP');
      await card.getByRole('button', { name: 'שמירת קרב הקפטנים' }).click();
      await a.getByText('נשמר', { exact: true }).first().waitFor();
      const put = saved.puts.at(-1);
      assert(put.entries.length === 5, `saved ${put.entries.length} rows`);
      assert(
        put.entries.map((e) => e.kind).join(',') === 'community,fpl_lad,custom,custom,custom',
        `saved kinds: ${put.entries.map((e) => e.kind)}`,
      );
      assert(put.entries[4].tag === 'VIP' && put.entries[0].tag === null, 'tag saved; empty → null');
      assert(put.entries[1].label === 'הקפטן של FPL Lad', 'FPL Lad row sent');
      assert(
        put.entries[1].source === 'player' && put.entries[1].playerId === null,
        'FPL Lad is sent as loaded (player, not picked yet)',
      );
      assert(put.entries[0].playerId !== null, 'the picked community player is sent');
      // Reload: the saved tag is back in the editor.
      await a.reload();
      const card2 = await openCard(a, 'settings.battle');
      await card2.getByTestId('battle-tag').nth(4).waitFor();
      assert((await card2.getByTestId('battle-tag').nth(4).inputValue()) === 'VIP', 'tag survives a reload');
      assert((await card2.locator('li[data-battle-kind]').count()) === 5, 'rows survive a reload');
      await noHorizontalScroll(a, 'admin captain editor');
      // A hand-added community duplicate is impossible: there is no kind switch to make one.
    },
  );
  if (shots) {
    await step('Admin editor + captain screenshots (he/en × light/dark)', async () => {
      for (const locale of ['he', 'en'])
        for (const theme of ['light', 'dark']) {
          const c = await newContext(browser, { colorScheme: theme });
          await c.addInitScript(
            ([tok, loc, th]) => {
              globalThis.localStorage.setItem('fant.token', tok);
              globalThis.localStorage.setItem('fant.locale', loc);
              globalThis.localStorage.setItem('fant.theme', th);
            },
            [adminToken, locale, theme],
          );
          await routeAdminBattle(c);
          const sp = await c.newPage();
          watch(sp, `season-admin-${locale}-${theme}`);
          await sp.goto(`${WEB}/admin/?card=battle`);
          const card = await openCard(sp, 'settings.battle');
          await card.locator('li[data-battle-kind]').nth(4).waitFor();
          await sp.waitForTimeout(400);
          await sp.screenshot({ path: `${shots}/admin-editor-${locale}-${theme}.png`, fullPage: true });
          await c.close();
        }
    });
  }
  await adminCtx.close();

  // ----- the live battle + roundup show the tags and the FPL Lad logo -----
  const battle = battleMock(saved.body.entries, playerIds, me);
  const withBattle = async (opts) => {
    const r = await roundupContext(browser, token, roundupMocks(playerIds, me), opts);
    await r.ctx.route(
      (u) => u.origin === API && u.pathname === '/v1/captain-battle',
      (route) => (route.request().method() === 'OPTIONS' ? route.continue() : route.fulfill(json(battle))),
    );
    r.season.body = seasonMock('ready', me);
    return r;
  };
  const { ctx: lctx } = await withBattle();
  const lp = await lctx.newPage();
  watch(lp, 'season-live');
  await step(
    'Live Captain Battle: renamed; tags shown (VIP not "קהילה"); FPL Lad shows its logo',
    async () => {
      await lp.goto(`${WEB}/live/`);
      await lp.getByRole('tab', { name: 'קרב קפטנים לייב' }).click();
      await lp.waitForURL('**/live/?view=captains');
      await lp.getByRole('heading', { name: 'קרב קפטנים לייב' }).waitFor();
      const list = lp.locator('main ol > li');
      await list.first().waitFor();
      const vip = list.filter({ hasText: 'אלופת הליגה' });
      assert((await vip.getByTestId('captain-tag').innerText()) === 'VIP', 'custom captain shows its tag');
      assert(!(await vip.innerText()).includes('קהילה'), 'custom captain is not tagged "קהילה"');
      const comm = list.filter({ hasText: 'קפטן הקהילה' });
      assert((await comm.getByTestId('captain-tag').innerText()) === 'קהילה', 'community default tag');
      const lad = list.filter({ hasText: 'הקפטן של FPL Lad' });
      const img = lad.getByRole('img', { name: 'FPL Lad' });
      await img.waitFor();
      const dims = await img.evaluate((el) => ({
        w: el.getAttribute('width'),
        h: el.getAttribute('height'),
        ok: el.complete && el.naturalWidth > 0,
        shownH: el.getBoundingClientRect().height,
        chip: getComputedStyle(el.parentElement).backgroundColor,
      }));
      assert(dims.ok, 'the logo loaded');
      assert(dims.w === '58' && dims.h === '14', `explicit width/height: ${dims.w}x${dims.h}`);
      assert(Math.round(dims.shownH) === 14, `logo is ~14 px high (${dims.shownH})`);
      assert(dims.chip !== 'rgba(0, 0, 0, 0)', 'the logo sits on a light chip');
      assert((await lad.getByTestId('captain-tag').count()) === 0, 'default FPL Lad tag is the logo alone');
      const linked = list.filter({ hasText: 'הקפטן של דור' });
      assert(
        (await linked.getByTestId('captain-tag').innerText()) === 'קבוצת FPL',
        'linked-team default tag',
      );
      await noHorizontalScroll(lp, 'live captain battle tags');
    },
  );
  await step('Live Captain Battle: an FPL Lad custom tag shows the logo followed by the text', async () => {
    const tagged = {
      ...battle,
      rows: battle.rows.map((r) => (r.kind === 'fpl_lad' ? { ...r, tag: 'Legend' } : r)),
    };
    await lctx.route(
      (u) => u.origin === API && u.pathname === '/v1/captain-battle',
      (route) => (route.request().method() === 'OPTIONS' ? route.continue() : route.fulfill(json(tagged))),
    );
    await lp.goto(`${WEB}/live/?view=captains`);
    const lad = lp.locator('main ol > li').filter({ hasText: 'הקפטן של FPL Lad' });
    await lad.getByTestId('captain-tag').waitFor();
    const badge = lad.getByTestId('fpl-lad-logo');
    const [b1, b2] = await Promise.all([badge.boundingBox(), lad.getByTestId('captain-tag').boundingBox()]);
    assert(b1 && b2 && Math.abs(b1.y - b2.y) < 12, 'logo and tag text on the same line');
    assert(b1 && b2 && Math.abs(b1.x - b2.x) > 10, 'logo and text side by side');
  });
  await lctx.close();

  await step(
    'Live tab: sub-tab is "קרב קפטנים לייב"; GW Roundup keeps its own captain section title',
    async () => {
      const { ctx: c } = await withBattle();
      const rp = await c.newPage();
      watch(rp, 'season-roundup');
      await rp.goto(`${WEB}/live/`);
      await rp.getByRole('tab', { name: 'קרב קפטנים לייב' }).waitFor();
      await rp.goto(`${WEB}/table/?view=roundup`);
      await rp.getByTestId('roundup-captains').waitFor();
      await rp.getByTestId('roundup-captains').getByRole('heading', { name: 'קרב הקפטנים' }).waitFor();
      await c.close();
    },
  );

  if (shots) {
    await step('Season / live-battle screenshots (he/en × light/dark, 390×844)', async () => {
      for (const locale of ['he', 'en'])
        for (const theme of ['light', 'dark']) {
          const { ctx: c } = await withBattle({ locale, theme });
          const sp = await c.newPage();
          watch(sp, `season-shots-${locale}-${theme}`);
          await sp.goto(`${WEB}/table/?view=season`);
          await sp.getByTestId('season-captains').waitFor();
          await sp.waitForTimeout(500);
          await noHorizontalScroll(sp, `season ${locale} ${theme}`);
          await sp.screenshot({ path: `${shots}/season-${locale}-${theme}.png` });
          await sp.getByTestId('season-show-all').click();
          await sp.screenshot({ path: `${shots}/season-${locale}-${theme}-all.png`, fullPage: true });
          // The guest / not-in-the-league variant: no hero, no gaps.
          const guest = await withBattle({ locale, theme });
          guest.season.body = seasonMock('ready', me, { meInList: false });
          const gp = await guest.ctx.newPage();
          watch(gp, `season-guest-${locale}-${theme}`);
          await gp.goto(`${WEB}/table/?view=season`);
          await gp.getByTestId('season-summary').waitFor();
          await gp.waitForTimeout(500);
          await noHorizontalScroll(gp, `season guest ${locale} ${theme}`);
          await gp.screenshot({ path: `${shots}/season-guest-${locale}-${theme}.png` });
          await guest.ctx.close();
          await sp.goto(`${WEB}/live/?view=captains`);
          await sp.locator('main ol > li').first().waitFor();
          await sp.getByRole('img', { name: 'FPL Lad' }).first().waitFor();
          await sp.waitForTimeout(400);
          await sp.screenshot({ path: `${shots}/live-battle-${locale}-${theme}.png` });
          await c.close();
        }
    });
  }
}

// ---------- My Community Captain (Community → "קפטן הקהילה שלי") + admin vote card + share image ----------
// Every vote endpoint is MOCKED with page.route (the real ones are covered by apps/api tests); bootstrap gets a few
// accented players and the target gameweek's fixtures are canned (home, away, a double gameweek, a blank).

const VOTE_SHOTS = process.env.E2E_VOTE_SHOTS;
const EXTRA = [
  {
    id: 9001,
    webName: 'Højlund',
    firstName: 'Martin',
    secondName: 'Højlund',
    form: 8.4,
    total: 140,
    own: 30,
  },
  { id: 9002, webName: 'Groß', firstName: 'Pascal', secondName: 'Groß', form: 5.1, total: 90, own: 12 },
  {
    id: 9003,
    webName: 'Muharemović',
    firstName: 'Tarik',
    secondName: 'Muharemović',
    form: 4,
    total: 60,
    own: 3,
  },
  {
    id: 9004,
    webName: 'Bergvall',
    firstName: 'Lucas',
    secondName: 'Bergvall',
    form: 2,
    total: 20,
    own: 1,
    status: 'd',
    chance: 50,
  },
];

async function voteMocks(ctx, bootstrap, EV) {
  const T = bootstrap.teams.map((t) => t.id);
  const teamOf = { 9001: T[0], 9002: T[1], 9003: T[2], 9004: T[5] };
  const players = [
    ...bootstrap.players,
    ...EXTRA.map((e) => ({
      id: e.id,
      webName: e.webName,
      firstName: e.firstName,
      secondName: e.secondName,
      teamId: teamOf[e.id],
      position: 'MID',
      nowCost: 70,
      photoCode: String(e.id),
      status: e.status ?? 'a',
      news: e.status ? 'Knock' : '',
      chanceOfPlayingNextRound: e.chance ?? null,
      selectedByPercent: e.own,
      totalPoints: e.total,
      eventPoints: 0,
      form: e.form,
    })),
  ];
  const fx = (id, h, a, day) => ({
    id,
    event: EV,
    kickoffTime: `2030-01-${day}T15:00:00Z`,
    teamH: h,
    teamA: a,
    teamHScore: null,
    teamAScore: null,
    minutes: 0,
    status: 'not_started',
  });
  // T0 home v T1 · T2 home v T3 and (later) T4 home v T2: a double gameweek for T2 · T5 has no game.
  const fixtures = [fx(9101, T[0], T[1], '10'), fx(9102, T[2], T[3], '10'), fx(9103, T[4], T[2], '13')];
  const V = {
    EV,
    T,
    state: null,
    puts: [],
    putFail: null,
    admin: null,
    resolves: [],
    resolveFail: null,
    voters: {},
    votersFail: false,
    votersAsked: [],
    battle: null,
    battleConfig: null,
    battlePuts: [],
    me: null,
  };
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/fpl/bootstrap',
    async (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      await r.fulfill(json({ ...bootstrap, players }));
    },
  );
  await ctx.route(
    (u) =>
      u.origin === API && u.pathname === '/v1/fpl/fixtures' && u.searchParams.get('event') === String(EV),
    (r) => (r.request().method() === 'OPTIONS' ? r.continue() : r.fulfill(json(fixtures))),
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/community-captain',
    async (r) => {
      const m = r.request().method();
      if (m === 'OPTIONS') return r.continue();
      if (m === 'PUT') {
        const body = r.request().postDataJSON();
        V.puts.push(body);
        if (V.putFail)
          return r.fulfill(
            json({ error: { code: V.putFail.code, message: 'voting is closed' } }, V.putFail.status),
          );
        V.state = { ...V.state, myPick: body.playerId, voters: V.state.voters + 1 };
      }
      return r.fulfill(json(V.state));
    },
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/admin/community-captain',
    (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      const ev = r.request().url().includes('event=')
        ? Number(new URL(r.request().url()).searchParams.get('event'))
        : null;
      if (ev !== null && ev !== V.admin.event)
        return r.fulfill(
          json({
            ...V.admin,
            event: ev,
            status: 'not_open',
            result: null,
            tally: [],
            totalVotes: 0,
            battlePlayerId: null,
          }),
        );
      return r.fulfill(json(V.admin));
    },
  );
  // GET /v1/admin/community-captain/voters?event=&playerId= — `V.voters[playerId]` (missing = nobody).
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/admin/community-captain/voters',
    (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      const q = new URL(r.request().url()).searchParams;
      const playerId = Number(q.get('playerId'));
      V.votersAsked.push({ event: Number(q.get('event')), playerId });
      if (V.votersFail) return r.fulfill(json({ error: { code: 'conflict', message: 'boom' } }, 409));
      return r.fulfill(json({ event: Number(q.get('event')), playerId, voters: V.voters[playerId] ?? [] }));
    },
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/admin/community-captain/resolve',
    (r) => {
      if (r.request().method() === 'OPTIONS') return r.continue();
      const body = r.request().postDataJSON();
      V.resolves.push(body);
      if (V.resolveFail) return r.fulfill(json({ error: { code: 'conflict', message: 'boom' } }, 409));
      V.admin = {
        ...V.admin,
        battlePlayerId: body.playerId,
        result: {
          ...V.admin.result,
          status: 'decided',
          source: 'admin',
          winnerPlayerId: body.playerId,
          tiedPlayerIds: [],
        },
      };
      return r.fulfill(json(V.admin));
    },
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/admin/captain-battle',
    (r) => {
      const m = r.request().method();
      if (m === 'OPTIONS') return r.continue();
      if (m === 'PUT') {
        V.battlePuts.push(r.request().postDataJSON());
        return r.fulfill(json(r.request().postDataJSON()));
      }
      return r.fulfill(json(V.battleConfig));
    },
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/captain-battle',
    (r) => (r.request().method() === 'OPTIONS' ? r.continue() : r.fulfill(json(V.battle))),
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/me',
    async (r) => {
      if (r.request().method() !== 'GET' || !V.me) return r.continue();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), ...V.me } });
    },
  );
  return V;
}

const inHours = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
function openState(V, over = {}) {
  return {
    event: V.EV,
    status: 'open',
    opensAfterEvent: V.EV - 1,
    deadline: inHours(30),
    voters: 3,
    myPick: null,
    result: null,
    updatedAt: new Date().toISOString(),
    ...over,
  };
}
const topRows = (rows) => rows.map(([playerId, votes]) => ({ playerId, votes }));
function lockedState(V, result, over = {}) {
  return openState(V, { status: 'locked', deadline: inHours(-2), voters: 7, result, ...over });
}

async function voteContext(browser, { token, locale = 'he', theme = 'light', guest = false, bootstrap, EV }) {
  const ctx = await newContext(browser, { colorScheme: theme });
  await ctx.addInitScript(
    ([tok, loc, th, g]) => {
      if (tok) globalThis.localStorage.setItem('fant.token', tok);
      if (g) globalThis.localStorage.setItem('fant.guest', '1');
      globalThis.localStorage.setItem('fant.locale', loc);
      globalThis.localStorage.setItem('fant.theme', th);
    },
    [token, locale, theme, guest],
  );
  const V = await voteMocks(ctx, bootstrap, EV);
  return { ctx, V };
}

function pngSize(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  assert(
    sig.every((b, i) => bytes[i] === b),
    'the share image is a PNG',
  );
  const dv = new DataView(new Uint8Array(bytes).buffer);
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}

async function voteJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const bootstrap = await (await globalThis.fetch(`${API}/v1/fpl/bootstrap`)).json();
  const EV = bootstrap.nextEvent ?? bootstrap.currentEvent;
  const teamName = (id) => bootstrap.teams.find((t) => t.id === id).shortName;
  const shot = async (p, name) => {
    if (VOTE_SHOTS) await p.screenshot({ path: path.join(VOTE_SHOTS, `${name}.png`) });
  };

  const { ctx, V } = await voteContext(browser, { token, bootstrap, EV });
  const p = await ctx.newPage();
  watch(p, 'vote');
  const T = V.T;
  const vote = p.getByTestId('captain-vote');
  const go = async (state) => {
    V.state = state;
    await p.goto(`${WEB}/community/?view=captain`);
    await vote.waitFor();
  };

  await step('Community: Feed stays the default; "קפטן הקהילה שלי" is a deep-linkable sub-tab', async () => {
    await p.goto(`${WEB}/community/`);
    const tabs = p.getByRole('tablist', { name: 'תצוגת הקהילה' });
    await tabs.waitFor();
    assert(
      (await tabs.getByRole('tab', { name: 'פיד' }).getAttribute('aria-selected')) === 'true',
      'Feed is default',
    );
    assert((await vote.count()) === 0, 'the vote is not rendered on the Feed');
    V.state = openState(V);
    await tabs.getByRole('tab', { name: 'קפטן הקהילה שלי' }).click();
    await p.waitForURL('**/community/?view=captain');
    await vote.waitFor();
    await tabs.getByRole('tab', { name: 'פיד' }).click();
    await p.waitForURL((u) => u.pathname === '/community/' && !u.search);
    await p.goto(`${WEB}/community/?view=captain`);
    await vote.waitFor();
    assert(
      (await p.getByRole('tab', { name: 'קפטן הקהילה שלי' }).getAttribute('aria-selected')) === 'true',
      'deep link selects the sub-tab',
    );
    // The existing ?post= links keep working (no sub-tabs inside a thread).
    await p.goto(`${WEB}/community/?post=nope`);
    await p.waitForFunction(
      () => !document.querySelector('[role=tablist][aria-label="תצוגת הקהילה"]'),
      null,
      { timeout: 15_000 },
    );
  });

  await step('not_open: friendly message with the opening GW and the deadline, no picker', async () => {
    await go(openState(V, { status: 'not_open', voters: 0, deadline: inHours(200) }));
    const t = await p.getByTestId('cv-not-open').textContent();
    assert(t.includes(`מחזור ${EV - 1} מסתיים`), `not-open text: ${t}`);
    assert((await p.getByTestId('cv-deadline').count()) === 1, 'deadline shown');
    assert((await p.getByTestId('cv-search').count()) === 0, 'no picker');
    await noHorizontalScroll(p, 'vote not_open');
  });

  await step(
    'open: header, accent-insensitive search, opponents (H/A, double GW, none), keyboard',
    async () => {
      await go(openState(V));
      assert(
        (await p.getByRole('heading', { name: `קפטן הקהילה למחזור ${EV}` }).count()) === 1,
        'GW heading',
      );
      assert((await p.getByTestId('cv-voters').textContent()).includes('3 הצביעו'), 'voters');
      assert((await p.getByTestId('cv-left').textContent()).includes('שעות'), 'hours left');
      const input = p.getByRole('combobox');
      await input.click();
      await p.getByRole('listbox').waitFor();
      assert((await input.getAttribute('aria-expanded')) === 'true', 'expanded on focus');
      assert((await p.getByRole('option').count()) === 8, 'top 8 suggestions for an empty query');
      const opt = (id) => p.locator(`[role=option][data-player="${id}"]`);
      await input.fill('hojlund');
      // The list filters on the next render: wait for it rather than reading it in the same tick.
      await p
        .waitForFunction(() => document.querySelectorAll('[role=option]').length === 1, null, {
          timeout: 5_000,
        })
        .catch(() => undefined);
      assert((await p.getByRole('option').count()) === 1, 'Højlund found from "hojlund"');
      assert(
        (await opt(9001).getByTestId('cv-opponent').textContent()) === `מול ${teamName(T[1])} (בית)`,
        'home',
      );
      await input.fill('GROSS');
      assert(
        (await opt(9002).getByTestId('cv-opponent').textContent()) === `מול ${teamName(T[0])} (חוץ)`,
        'away',
      );
      await input.fill('muharemovic');
      assert(
        (await opt(9003).getByTestId('cv-opponent').textContent()) ===
          `מול ${teamName(T[3])} (בית) · מול ${teamName(T[4])} (חוץ)`,
        'double gameweek lists both',
      );
      await input.fill('bergv');
      assert((await opt(9004).getByTestId('cv-opponent').textContent()) === 'אין משחק במחזור', 'no game');
      await input.fill('zzzzz');
      await p.getByText('לא נמצא שחקן בשם הזה').waitFor();
      assert((await input.getAttribute('aria-expanded')) === 'false', 'collapsed with no results');
      // Keyboard: ↓ moves the active descendant, Esc closes, Enter picks.
      await input.fill('mar');
      const n = await p.getByRole('option').count();
      assert(n >= 2, `several matches for "mar" (${n})`);
      const second = await p.getByRole('option').nth(1).getAttribute('id');
      await input.press('ArrowDown');
      assert(
        (await input.getAttribute('aria-activedescendant')) === second,
        'aria-activedescendant follows ↓',
      );
      assert(
        (await p.getByRole('option').nth(1).getAttribute('aria-selected')) === 'true',
        'second option selected',
      );
      await input.press('ArrowUp');
      await input.press('ArrowUp');
      assert(
        (await input.getAttribute('aria-activedescendant')) ===
          (await p
            .getByRole('option')
            .nth(n - 1)
            .getAttribute('id')),
        '↑ wraps to the last option',
      );
      await input.press('Escape');
      assert((await input.getAttribute('aria-expanded')) === 'false', 'Esc closes');
      await input.press('ArrowDown');
      assert((await input.getAttribute('aria-expanded')) === 'true', '↓ reopens');
      const active = await input.getAttribute('aria-activedescendant');
      const target = await p.locator(`[id="${active}"]`).getAttribute('data-player');
      await input.press('Enter');
      await p.getByTestId('cv-pick').waitFor();
      assert(
        (await p.getByTestId('cv-pick').getAttribute('data-player')) === target,
        'Enter picked the active option',
      );
      await noHorizontalScroll(p, 'vote open');
    },
  );

  await step(
    'draft → Confirm (PUT) → confirmed → Change pick → new Confirm; Change pick on a draft goes back',
    async () => {
      await go(openState(V));
      V.puts.length = 0;
      const input = p.getByRole('combobox');
      await input.fill('hojl');
      await p.locator('[role=option][data-player="9001"]').click();
      const card = p.getByTestId('cv-pick');
      assert((await card.getAttribute('data-state')) === 'draft', 'draft card');
      const text = await card.textContent();
      assert(
        text.includes('הבחירה שלך:') && text.includes('Højlund') && text.includes('פורמה'),
        `draft card: ${text}`,
      );
      assert((await p.getByTestId('cv-form').textContent()).includes('8.4'), 'form value');
      assert(
        (await p.getByTestId('cv-pick-fixture').textContent()).includes(`מול ${teamName(T[1])} (בית)`),
        'plays',
      );
      assert((await p.getByTestId('cv-confirmed').count()) === 0, 'not confirmed yet');
      // Change pick on a draft: back to the search.
      await p.getByTestId('cv-change').click();
      await p.getByRole('combobox').waitFor();
      assert(V.puts.length === 0, 'nothing sent for a draft');
      await p.getByRole('combobox').fill('hojl');
      await p.locator('[role=option][data-player="9001"]').click();
      await p.getByTestId('cv-confirm').click();
      await p.getByTestId('cv-confirmed').waitFor();
      assert(
        JSON.stringify(V.puts) === JSON.stringify([{ event: EV, playerId: 9001 }]),
        `PUT body ${JSON.stringify(V.puts)}`,
      );
      assert((await p.getByTestId('cv-pick').getAttribute('data-state')) === 'confirmed', 'confirmed card');
      assert((await p.getByTestId('cv-pick-name').textContent()) === 'Højlund', 'name');
      // Reload: the existing myPick shows as confirmed.
      await p.goto(`${WEB}/community/?view=captain`);
      await p.getByTestId('cv-confirmed').waitFor();
      // Change pick → search (with Cancel), a new pick → draft → confirm.
      await p.getByTestId('cv-change').click();
      await p.getByRole('combobox').waitFor();
      await p.getByTestId('cv-cancel').click();
      await p.getByTestId('cv-confirmed').waitFor();
      await p.getByTestId('cv-change').click();
      await p.getByRole('combobox').fill('muhar');
      await p.locator('[role=option][data-player="9003"]').click();
      assert((await p.getByTestId('cv-pick').getAttribute('data-state')) === 'draft', 'new draft');
      await p.getByTestId('cv-confirm').click();
      await p.locator('[data-testid=cv-pick][data-player="9003"][data-state=confirmed]').waitFor();
      assert(
        JSON.stringify(V.puts) ===
          JSON.stringify([
            { event: EV, playerId: 9001 },
            { event: EV, playerId: 9003 },
          ]),
        `PUT bodies ${JSON.stringify(V.puts)}`,
      );
    },
  );

  await step('a "voting closed" 4xx locks the screen (server is the authority) and refetches', async () => {
    await go(openState(V, { myPick: 9001 }));
    await p.getByTestId('cv-change').click();
    await p.getByRole('combobox').fill('gross');
    await p.locator('[role=option][data-player="9002"]').click();
    V.putFail = { status: 409, code: 'conflict' };
    await p.getByTestId('cv-confirm').click();
    await p.getByRole('alert').filter({ hasText: 'ההצבעה לא נשמרה' }).waitFor();
    // The server now says locked.
    V.state = lockedState(
      V,
      { status: 'pending', source: null, winnerPlayerId: null, tiedPlayerIds: [], totalVotes: 7, top: [] },
      { myPick: 9001 },
    );
    V.putFail = null;
    await p.getByTestId('cv-refresh').click();
    await p.locator('[data-testid=captain-vote][data-mode=locked]').waitFor({ timeout: 15_000 });
    assert((await p.getByTestId('cv-search').count()) === 0, 'no editing once locked');
  });

  await step(
    'locked (the normal state until the GW ends): pending → decided / tied / no votes, next-vote line',
    async () => {
      const open = lockedState(
        V,
        { status: 'pending', source: null, winnerPlayerId: null, tiedPlayerIds: [], totalVotes: 7, top: [] },
        { myPick: 9001 },
      );
      await go(open);
      assert((await p.getByTestId('cv-result').getAttribute('data-result')) === 'pending', 'pending');
      assert((await p.getByText('מחשבים את התוצאות').count()) === 1, 'counting text');
      assert(
        (await p.getByTestId('cv-next-opens').textContent()).includes(`תיפתח בסוף מחזור ${EV}`),
        'next vote line',
      );
      assert(
        (await p.getByTestId('cv-pick').getAttribute('data-player')) === '9001',
        'my pick stays visible',
      );
      await shot(p, 'he-light-locked-pending');
      // The result lands: the refresh button re-reads the state.
      V.state = lockedState(
        V,
        {
          status: 'decided',
          source: 'votes',
          winnerPlayerId: 9001,
          tiedPlayerIds: [],
          totalVotes: 7,
          top: topRows([
            [9001, 4],
            [9003, 2],
            [9002, 1],
          ]),
        },
        { myPick: 9001 },
      );
      await p.getByTestId('cv-refresh').click();
      await p.locator('[data-testid=cv-result][data-result=decided]').waitFor();
      assert((await p.getByTestId('cv-winner').textContent()) === 'Højlund', 'winner');
      assert((await p.getByTestId('cv-source').getAttribute('data-source')) === 'votes', 'by votes');
      assert((await p.getByTestId('cv-top').locator('li').count()) === 3, 'top rows');
      assert((await p.getByTestId('cv-top').textContent()).includes('4 קולות'), 'vote counts');
      await noHorizontalScroll(p, 'vote locked decided');
      await shot(p, 'he-light-locked-decided');
      // By the admins.
      V.state = { ...V.state, result: { ...V.state.result, source: 'admin' } };
      await p.goto(`${WEB}/community/?view=captain`);
      await p.getByText('נבחר על ידי האדמינים').waitFor();
      // Tied.
      V.state = lockedState(V, {
        status: 'tied',
        source: null,
        winnerPlayerId: null,
        tiedPlayerIds: [9001, 9003],
        totalVotes: 6,
        top: topRows([
          [9001, 3],
          [9003, 3],
        ]),
      });
      await p.goto(`${WEB}/community/?view=captain`);
      await p.getByText('ממתין להכרעת האדמינים').waitFor();
      assert((await p.getByTestId('cv-no-pick').count()) === 1, 'no pick of mine');
      await shot(p, 'he-light-locked-tied');
      // Nobody voted.
      V.state = lockedState(
        V,
        { status: 'no_votes', source: null, winnerPlayerId: null, tiedPlayerIds: [], totalVotes: 0, top: [] },
        { voters: 0 },
      );
      await p.goto(`${WEB}/community/?view=captain`);
      await p.getByText('אף אחד לא הצביע').first().waitFor();
    },
  );

  await step(
    'guest sees the state and the sign-up prompt, not the picker; a suspended account is blocked',
    async () => {
      const g = await voteContext(browser, { token: null, guest: true, bootstrap, EV });
      const gp = await g.ctx.newPage();
      watch(gp, 'vote-guest');
      g.V.state = openState(g.V);
      await gp.goto(`${WEB}/community/?view=captain`);
      await gp.locator('[data-testid=captain-vote][data-mode=guest]').waitFor();
      await gp.getByTestId('signup-prompt').waitFor();
      assert((await gp.getByRole('combobox').count()) === 0, 'guest has no picker');
      assert((await gp.getByTestId('cv-voters').count()) === 1, 'guest sees the voters count');
      await g.ctx.close();
      V.me = { canPost: false };
      await go(openState(V));
      await p.locator('[data-testid=captain-vote][data-mode=banned]').waitFor();
      await p.getByTestId('banned-notice').waitFor();
      assert((await p.getByRole('combobox').count()) === 0, 'suspended account has no picker');
      V.me = null;
    },
  );

  // ----- screenshots: the four combinations -----
  if (VOTE_SHOTS) {
    for (const [locale, theme] of [
      ['he', 'light'],
      ['he', 'dark'],
      ['en', 'light'],
      ['en', 'dark'],
    ]) {
      await step(`screenshots ${locale}/${theme}`, async () => {
        const c = await voteContext(browser, { token, locale, theme, bootstrap, EV });
        const sp = await c.ctx.newPage();
        watch(sp, `vote-shots-${locale}-${theme}`);
        const tag = `${locale}-${theme}`;
        c.V.state = openState(c.V);
        await sp.goto(`${WEB}/community/?view=captain`);
        await sp.getByTestId('captain-vote').waitFor();
        const input = sp.getByRole('combobox');
        await input.fill('mu');
        await sp.getByRole('listbox').waitFor();
        await sp.waitForTimeout(700);
        await shot(sp, `${tag}-1-picker`);
        await input.fill('hojl');
        await sp.locator('[role=option][data-player="9001"]').click();
        await sp.getByTestId('cv-pick').waitFor();
        await shot(sp, `${tag}-2-draft`);
        await sp.getByTestId('cv-confirm').click();
        await sp.getByTestId('cv-confirmed').waitFor();
        await shot(sp, `${tag}-3-confirmed`);
        c.V.state = lockedState(
          c.V,
          {
            status: 'decided',
            source: 'votes',
            winnerPlayerId: 9001,
            tiedPlayerIds: [],
            totalVotes: 7,
            top: topRows([
              [9001, 4],
              [9003, 2],
              [9002, 1],
            ]),
          },
          { myPick: 9003 },
        );
        await sp.goto(`${WEB}/community/?view=captain`);
        await sp.locator('[data-testid=cv-result][data-result=decided]').waitFor();
        await shot(sp, `${tag}-4-locked-decided`);
        c.V.state = lockedState(
          c.V,
          {
            status: 'tied',
            source: null,
            winnerPlayerId: null,
            tiedPlayerIds: [9001, 9003],
            totalVotes: 6,
            top: topRows([
              [9001, 3],
              [9003, 3],
            ]),
          },
          { myPick: 9003 },
        );
        await sp.goto(`${WEB}/community/?view=captain`);
        await sp.locator('[data-testid=cv-result][data-result=tied]').waitFor();
        await shot(sp, `${tag}-5-locked-tied`);
        await noHorizontalScroll(sp, `vote shots ${tag}`);
        await c.ctx.close();
      });
    }
  }

  // ----- admin -----
  const login = await (
    await globalThis.fetch(`${API}/v1/auth/admin-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ADMIN),
    })
  ).json();
  const adminToken = login.token;
  const adminCard = (a) => a.locator('[data-testid=admin-card][data-card="settings.vote"]');

  const tiedAdmin = (extra = {}) => ({
    event: EV,
    status: 'locked',
    deadline: inHours(-2),
    totalVotes: 6,
    tally: topRows([
      [9001, 3],
      [9003, 3],
      [9002, 0 + 1],
    ]),
    result: {
      status: 'tied',
      source: null,
      winnerPlayerId: null,
      tiedPlayerIds: [9001, 9003],
      totalVotes: 6,
      top: topRows([
        [9001, 3],
        [9003, 3],
      ]),
    },
    battlePlayerId: null,
    ...extra,
  });

  await step('admin: a tie opens the vote card by itself; one tap on a tied player resolves it', async () => {
    const a = await voteContext(browser, { token: adminToken, bootstrap, EV });
    a.V.admin = tiedAdmin();
    const ap = await a.ctx.newPage();
    watch(ap, 'vote-admin');
    await ap.goto(`${WEB}/admin/`);
    const card = adminCard(ap);
    await card.waitFor();
    await ap.locator('[data-testid=admin-card][data-card="settings.vote"][data-open=true]').waitFor();
    await ap.getByTestId('vote-banner').waitFor();
    assert((await ap.getByTestId('vote-tally').locator('li').count()) === 3, 'tally rows');
    assert((await ap.getByTestId('vote-tally').locator('[data-tied=true]').count()) === 2, 'two tied rows');
    assert((await ap.getByTestId('vote-pick').count()) === 2, 'a Pick button on each tied row');
    assert((await ap.getByTestId('vote-total').textContent()).includes('6'), 'total votes');
    assert(
      (await ap.getByTestId('vote-battle').textContent()).includes('עוד לא נבחר'),
      'battle has no community player yet',
    );
    await noHorizontalScroll(ap, 'admin vote card');
    if (VOTE_SHOTS) await card.screenshot({ path: path.join(VOTE_SHOTS, 'he-light-admin-tie.png') });
    // A failing save shows an error and keeps the tie.
    a.V.resolveFail = true;
    await ap.locator('[data-testid=vote-tally] li[data-player="9003"] [data-testid=vote-pick]').click();
    await ap.getByRole('alert').filter({ hasText: /./ }).first().waitFor();
    a.V.resolveFail = null;
    await ap.locator('[data-testid=vote-tally] li[data-player="9003"] [data-testid=vote-pick]').click();
    await ap.getByTestId('vote-done').waitFor();
    assert(
      JSON.stringify(a.V.resolves.at(-1)) === JSON.stringify({ event: EV, playerId: 9003 }),
      `resolve body ${JSON.stringify(a.V.resolves)}`,
    );
    await ap.waitForFunction(() =>
      document.querySelector('[data-testid=vote-battle]')?.textContent?.includes('Muharemović'),
    );
    // Manual override: search any player in the picker sheet.
    await ap.getByTestId('vote-pick-hand').click();
    await ap.getByLabel('חיפוש לפי שם שחקן').fill('groß');
    await ap.locator('dialog[open]').getByRole('button', { name: /Groß/ }).first().click();
    await waitUntil(() => a.V.resolves.length === 3, 'the override POST');
    assert(a.V.resolves.at(-1).playerId === 9002, 'override body');
    // The deep link.
    await ap.goto(`${WEB}/admin/?card=vote`);
    await ap.locator('[data-testid=admin-card][data-card="settings.vote"][data-open=true]').waitFor();
    // An open vote: live tally, no banner.
    a.V.admin = tiedAdmin({ status: 'open', deadline: inHours(20), result: null, battlePlayerId: null });
    await ap.goto(`${WEB}/admin/?card=vote`);
    await ap.getByTestId('vote-summary').waitFor();
    assert((await ap.getByTestId('vote-banner').count()) === 0, 'no banner while open');
    assert((await ap.getByTestId('vote-pick').count()) === 0, 'no one-tap pick while open');
    await a.ctx.close();
  });

  await step(
    'admin: tap a tally row → a pop-up lists who picked that captain; close returns focus',
    async () => {
      const VOTERS_SHOTS = process.env.E2E_VOTERS_SHOTS;
      const a = await voteContext(browser, { token: adminToken, bootstrap, EV, theme: 'dark' });
      a.V.admin = tiedAdmin({ status: 'open', deadline: inHours(20), result: null });
      const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
      a.V.voters = {
        9001: [
          {
            userId: 'u1',
            name: 'דור כהן',
            teamName: 'Dor FC',
            entryId: 1000001,
            avatarUrl: null,
            votedAt: ago(5),
          },
          {
            userId: 'u2',
            name: 'Itay Levi',
            teamName: null,
            entryId: null,
            avatarUrl: null,
            votedAt: ago(90),
          },
          {
            userId: 'u3',
            name: 'דנה',
            teamName: 'הפועל דנה',
            entryId: 1000003,
            avatarUrl: null,
            votedAt: ago(60 * 26),
          },
        ],
      };
      const ap = await a.ctx.newPage();
      watch(ap, 'vote-voters');
      await ap.setViewportSize({ width: 390, height: 844 });
      await ap.goto(`${WEB}/admin/?card=vote`);
      await ap.getByTestId('vote-tally').waitFor();
      assert(a.V.votersAsked.length === 0, 'no voters request before a row is tapped');
      const row = ap.getByRole('button', { name: /מי בחר ב Højlund/ });
      await row.click();
      const sheet = ap.getByTestId('voters-sheet');
      await sheet.getByTestId('voters-list').waitFor();
      const names = await sheet.getByTestId('voter').allTextContents();
      assert(names.length === 3, `three voters, got ${names.length}`);
      for (const n of ['דור כהן', 'Itay Levi', 'דנה'])
        assert(
          names.some((t) => t.includes(n)),
          `voter ${n} listed: ${names}`,
        );
      assert(names[0].includes('Dor FC'), 'team name shown');
      assert(
        JSON.stringify(a.V.votersAsked.at(-1)) === JSON.stringify({ event: EV, playerId: 9001 }),
        'query',
      );
      const title = await ap.locator('dialog[open]').getAttribute('aria-label');
      assert(title.includes('Højlund') && title.includes('3'), `title ${title}`);
      await noHorizontalScroll(ap, 'voters sheet');
      if (VOTERS_SHOTS) await ap.screenshot({ path: path.join(VOTERS_SHOTS, 'he-dark-admin-voters.png') });
      await ap.keyboard.press('Escape');
      await ap.locator('dialog[open]').waitFor({ state: 'detached' });
      assert(await row.evaluate((el) => el === document.activeElement), 'focus returns to the tapped row');
      // Empty state.
      await ap.getByRole('button', { name: /מי בחר ב Groß/ }).click();
      await ap.getByTestId('voters-empty').waitFor();
      await ap.keyboard.press('Escape');
      // Error state + retry.
      a.V.votersFail = true;
      await ap.getByRole('button', { name: /מי בחר ב Muharemović/ }).click();
      await ap.getByTestId('voters-error').waitFor();
      a.V.votersFail = false;
      a.V.voters[9003] = [a.V.voters[9001][0]];
      await ap.getByTestId('voters-error').getByRole('button').click();
      await ap.getByTestId('voters-list').waitFor();
      await ap.keyboard.press('Escape');
      await a.ctx.close();
    },
  );

  await step(
    'admin: share the captain battle as a 1080×1350 PNG (preview sheet, share/download/copy)',
    async () => {
      const a = await voteContext(browser, { token: adminToken, bootstrap, EV });
      const star = bootstrap.players.slice(0, 3);
      a.V.battleConfig = {
        event: EV,
        entries: [
          { source: 'player', label: 'קפטן הקהילה', kind: 'community', tag: null, playerId: 9001 },
          { source: 'player', label: 'FPL Lad', kind: 'fpl_lad', tag: null, playerId: star[0].id },
          { source: 'entry', label: 'הקפטן של דור', kind: 'custom', tag: null, entryId: 1000001 },
          { source: 'entry', label: 'הקפטן של איתי', kind: 'custom', tag: null, entryId: 1000002 },
          { source: 'player', label: 'הבחירה של דנה', kind: 'custom', tag: 'מיוחד', playerId: star[1].id },
        ],
      };
      const row = (key, label, kind, source, playerId, entryId = null) => ({
        key,
        label,
        kind,
        tag: null,
        source,
        entryId,
        playerId,
        captainPoints: 0,
        multiplier: 2,
        live: null,
      });
      a.V.battle = {
        event: EV,
        updatedAt: new Date().toISOString(),
        rows: [
          row('community', 'קפטן הקהילה', 'community', 'player', 9001),
          row('fpl_lad', 'FPL Lad', 'fpl_lad', 'player', star[0].id),
          row('dana', 'הבחירה של דנה', 'custom', 'player', star[1].id),
          row('dor', 'הקפטן של דור', 'custom', 'entry', null, 1000001),
          row('itay', 'הקפטן של איתי', 'custom', 'entry', null, 1000002),
        ],
      };
      await a.ctx.addInitScript(() => {
        navigator.canShare = (d) => Boolean(d && d.files && d.files.length);
        navigator.share = async (d) => {
          globalThis.__shared = {
            title: d.title,
            text: d.text,
            url: d.url,
            files: (d.files || []).map((f) => ({ name: f.name, type: f.type, size: f.size })),
          };
        };
      });
      a.V.admin = tiedAdmin();
      a.V.state = lockedState(a.V, null);
      const ap = await a.ctx.newPage();
      watch(ap, 'share');
      await ap.goto(`${WEB}/admin/?card=battle`);
      await openCard(ap, 'settings.battle');
      // Saving for ANOTHER gameweek drops the community pick the admin did not touch (one GW). FPL Lad is Alfie's
      // automatic pick: read-only here, always sent back exactly as loaded.
      {
        const lad = ap.locator('[data-battle-kind=fpl_lad]');
        assert(
          (await lad.getByRole('button', { name: /בחירת שחקן|Højlund|Raya/ }).count()) === 0,
          'no FPL Lad picker',
        );
        assert((await lad.getByLabel('Team ID של הקבוצה').count()) === 0, 'no FPL Lad Team ID');
        assert(
          (await lad.getByTestId('fpl-lad-pick').getAttribute('data-picked')) === 'true',
          'FPL Lad pick shown',
        );
      }
      const rowOf = (kind) => ap.locator(`[data-battle-kind=${kind}]`);
      const gwField = ap.getByTestId('battle-event');
      const hint = ap.getByText('אם לא שונתה, תתנקה');
      const saveBattle = async () => {
        const n = a.V.battlePuts.length;
        await ap.getByRole('button', { name: 'שמירת קרב הקפטנים' }).click();
        await waitUntil(() => a.V.battlePuts.length > n, 'the battle PUT');
        return a.V.battlePuts.at(-1);
      };
      const picks = (body) =>
        Object.fromEntries(body.entries.map((e) => [e.kind + (e.entryId ? e.label : ''), e.playerId]));
      const reopen = async () => {
        await ap.goto(`${WEB}/admin/?card=battle`);
        await openCard(ap, 'settings.battle');
      };
      // "1" then back to the loaded GW while typing: nothing is cleared, the PUT keeps both picks.
      await gwField.fill('1');
      await hint.waitFor();
      await gwField.fill(String(EV));
      await hint.waitFor({ state: 'detached' });
      let body = await saveBattle();
      assert(
        body.event === EV && picks(body).community === 9001 && picks(body).fpl_lad === star[0].id,
        'same GW keeps picks',
      );
      // Another GW without touching anything: both permanent picks are null, the custom player row stays.
      await reopen();
      await gwField.fill(String(EV + 1));
      await hint.waitFor();
      body = await saveBattle();
      assert(
        picks(body).community === null && picks(body).fpl_lad === star[0].id,
        'untouched community pick cleared; FPL Lad sent as loaded',
      );
      assert(
        body.entries.find((e) => e.label === 'הבחירה של דנה').playerId === star[1].id,
        'custom player kept',
      );
      // After the save the form shows what the server stored: the community row empty, no stale name.
      for (const kind of ['community']) {
        await ap
          .waitForFunction(
            (k) => {
              const t = document.querySelector(`[data-battle-kind=${k}]`)?.textContent ?? '';
              return !t.includes('Højlund') && !t.includes('Raya');
            },
            kind,
            { timeout: 8_000 },
          )
          .catch(() => {
            throw new Error(`${kind} row emptied after the save`);
          });
      }
      // A second save without a reload keeps them cleared (the new GW is not given last week's picks).
      await rowOf('community').getByTestId('battle-tag').fill('קהילה!');
      body = await saveBattle();
      assert(
        picks(body).community === null && picks(body).fpl_lad === star[0].id,
        'second save keeps the community pick cleared',
      );
      // Another GW, then a community pick, then more GW edits: the touched pick survives, FPL Lad is as loaded.
      await reopen();
      await gwField.fill(String(EV + 1));
      await rowOf('community')
        .getByRole('button', { name: /Højlund/ })
        .click();
      await ap.getByLabel('חיפוש לפי שם שחקן').fill('groß');
      await ap.getByRole('button', { name: /Groß/ }).first().click();
      await gwField.fill(String(EV + 2));
      await gwField.fill(String(EV + 1));
      body = await saveBattle();
      assert(
        picks(body).community === 9002 && picks(body).fpl_lad === star[0].id,
        `touched pick kept: ${JSON.stringify(picks(body))}`,
      );
      await reopen();
      await ap.getByTestId('battle-share').click();
      const img = ap.getByTestId('share-image');
      await img.waitFor({ timeout: 30_000 });
      assert((await ap.getByTestId('share-preview').getAttribute('data-state')) === 'ready', 'preview ready');
      const info = await ap.evaluate(async () => {
        const el = document.querySelector('[data-testid=share-image]');
        const bytes = new Uint8Array(await (await fetch(el.src)).arrayBuffer());
        let bin = '';
        for (const b of bytes) bin += String.fromCharCode(b);
        return { w: el.naturalWidth, h: el.naturalHeight, b64: btoa(bin) };
      });
      assert(info.w === 1080 && info.h === 1350, `image ${info.w}x${info.h}`);
      const bytes = Buffer.from(info.b64, 'base64');
      const size = pngSize(bytes);
      assert(size.w === 1080 && size.h === 1350, `PNG header ${size.w}x${size.h}`);
      assert(bytes.length > 20_000, `PNG has content (${bytes.length} bytes)`);
      const honest = await ap.getByTestId('share-honest').textContent();
      assert(honest.includes('QR') && honest.includes('לחיצה'), 'honest copy about links');
      if (VOTE_SHOTS) {
        writeFileSync(path.join(VOTE_SHOTS, 'share-image-he.png'), bytes);
        await ap.screenshot({ path: path.join(VOTE_SHOTS, 'he-light-share-sheet.png') });
      }
      // The system share sheet gets the PNG, a caption and the deep link.
      await ap.getByTestId('share-native').click();
      await ap.waitForFunction(() => globalThis.__shared !== undefined);
      const shared = await ap.evaluate(() => globalThis.__shared);
      assert(
        shared.files.length === 1 &&
          shared.files[0].type === 'image/png' &&
          shared.files[0].name.endsWith('.png'),
        'shared the PNG',
      );
      assert(shared.url.endsWith('/community/?view=captain'), `shared url ${shared.url}`);
      assert(shared.text.includes('בחרו את קפטן הקהילה באפליקציה'), 'caption');
      // Download and copy-link fallbacks.
      const [download] = await Promise.all([
        ap.waitForEvent('download'),
        ap.getByTestId('share-download').click(),
      ]);
      assert(
        download.suggestedFilename() === `captain-battle-gw${EV}.png`,
        `download name ${download.suggestedFilename()}`,
      );
      await ap.getByTestId('share-copy').click();
      await ap.getByText('הקישור הועתק').waitFor();
      await noHorizontalScroll(ap, 'share sheet');
      await a.ctx.close();

      // English: the same picture in LTR, plus the English admin card.
      const en = await voteContext(browser, {
        token: adminToken,
        locale: 'en',
        theme: 'dark',
        bootstrap,
        EV,
      });
      en.V.battleConfig = a.V.battleConfig;
      en.V.battle = a.V.battle;
      en.V.admin = tiedAdmin();
      en.V.state = lockedState(en.V, null);
      const ep = await en.ctx.newPage();
      watch(ep, 'share-en');
      await ep.goto(`${WEB}/admin/?card=battle`);
      await openCard(ep, 'settings.battle');
      await ep.getByTestId('battle-share').click();
      await ep.getByTestId('share-image').waitFor({ timeout: 30_000 });
      if (VOTE_SHOTS) {
        const b64 = await ep.evaluate(async () => {
          const bytes = new Uint8Array(
            await (await fetch(document.querySelector('[data-testid=share-image]').src)).arrayBuffer(),
          );
          let bin = '';
          for (const b of bytes) bin += String.fromCharCode(b);
          return btoa(bin);
        });
        writeFileSync(path.join(VOTE_SHOTS, 'share-image-en.png'), Buffer.from(b64, 'base64'));
        await ep.screenshot({ path: path.join(VOTE_SHOTS, 'en-dark-share-sheet.png') });
        await ep.keyboard.press('Escape');
        await ep.goto(`${WEB}/admin/?card=vote`);
        await adminCard(ep).waitFor();
        await ep.locator('[data-testid=admin-card][data-card="settings.vote"][data-open=true]').waitFor();
        await adminCard(ep).screenshot({ path: path.join(VOTE_SHOTS, 'en-dark-admin-tie.png') });
      }
      await en.ctx.close();
    },
  );

  // ----- the vote-invitation poster (second mode of the share sheet) -----
  const POSTER_SHOTS = process.env.E2E_POSTER_SHOTS;
  const posterShot = async (pg, name) => {
    if (POSTER_SHOTS) await pg.screenshot({ path: path.join(POSTER_SHOTS, `${name}.png`) });
  };
  const imageInfo = (pg) =>
    pg.evaluate(async () => {
      const el = document.querySelector('[data-testid=share-image]');
      const bytes = new Uint8Array(await (await fetch(el.src)).arrayBuffer());
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return { w: el.naturalWidth, h: el.naturalHeight, src: el.src, b64: btoa(bin) };
    });
  const posterContext = async (opts) => {
    const a = await voteContext(browser, { token: adminToken, bootstrap, EV, ...opts });
    const star = bootstrap.players.slice(0, 2);
    a.V.battleConfig = {
      event: EV,
      entries: [
        { source: 'player', label: 'קפטן הקהילה', kind: 'community', tag: null, playerId: 9001 },
        { source: 'player', label: 'FPL Lad', kind: 'fpl_lad', tag: null, playerId: star[0].id },
      ],
    };
    a.V.battle = {
      event: EV,
      updatedAt: new Date().toISOString(),
      rows: [
        {
          key: 'community',
          label: 'קפטן הקהילה',
          kind: 'community',
          tag: null,
          source: 'player',
          entryId: null,
          playerId: 9001,
          captainPoints: 0,
          multiplier: 2,
          live: null,
        },
      ],
    };
    await a.ctx.addInitScript(() => {
      navigator.canShare = (d) => Boolean(d && d.files && d.files.length);
      navigator.share = async (d) => {
        globalThis.__shared = {
          title: d.title,
          text: d.text,
          url: d.url,
          files: (d.files || []).map((f) => ({ name: f.name, type: f.type, size: f.size })),
        };
      };
    });
    return a;
  };

  await step(
    'admin: vote-invitation poster (default mode by status, switching, share, blocked reasons)',
    async () => {
      const a = await posterContext({});
      a.V.state = openState(a.V);
      a.V.admin = tiedAdmin({ status: 'open', deadline: inHours(20), result: null, battlePlayerId: null });
      const ap = await a.ctx.newPage();
      watch(ap, 'poster');
      const open = async () => {
        await ap.goto(`${WEB}/admin/?card=battle`);
        await openCard(ap, 'settings.battle');
        await ap.getByTestId('battle-share').click();
      };
      // Open vote → the sheet starts in vote mode.
      await open();
      await ap.locator('[data-testid=share-sheet][data-mode=vote]').waitFor();
      await ap.getByTestId('share-image').waitFor({ timeout: 30_000 });
      let info = await imageInfo(ap);
      assert(info.w === 1080 && info.h === 1350, `vote poster ${info.w}x${info.h}`);
      const voteBytes = Buffer.from(info.b64, 'base64');
      const sz = pngSize(voteBytes);
      assert(sz.w === 1080 && sz.h === 1350, 'vote poster PNG header');
      assert(
        (await ap.getByTestId('share-mode-vote').getAttribute('aria-selected')) === 'true',
        'vote tab selected',
      );
      if (POSTER_SHOTS) {
        writeFileSync(path.join(POSTER_SHOTS, 'poster-he.png'), voteBytes);
        await posterShot(ap, 'he-light-sheet-vote');
      }
      // Switching to the battle regenerates a different valid PNG, and back again.
      await ap.getByTestId('share-mode-battle').click();
      await ap.waitForFunction(
        (old) => (document.querySelector('[data-testid=share-image]')?.src ?? old) !== old,
        info.src,
      );
      const battleInfo = await imageInfo(ap);
      assert(battleInfo.w === 1080 && battleInfo.h === 1350, 'battle poster size after switching');
      assert(battleInfo.b64 !== info.b64, 'the battle picture differs from the vote picture');
      await ap.getByTestId('share-mode-vote').click();
      await ap.waitForFunction(
        (old) => (document.querySelector('[data-testid=share-image]')?.src ?? old) !== old,
        battleInfo.src,
      );
      // Share: the PNG, the vote title/caption and the deep link.
      await ap.getByTestId('share-native').click();
      await ap.waitForFunction(() => globalThis.__shared !== undefined);
      const shared = await ap.evaluate(() => globalThis.__shared);
      assert(shared.files.length === 1 && shared.files[0].type === 'image/png', 'shared the PNG');
      assert(
        shared.files[0].name === `community-captain-vote-gw${EV}.png`,
        `file name ${shared.files[0].name}`,
      );
      assert(shared.title === `הצביעו לקפטן הקהילה · מחזור ${EV}`, `title ${shared.title}`);
      assert(
        shared.text.includes(`הצביעו עכשיו לקפטן הקהילה של מחזור ${EV}!`) &&
          shared.text.includes('ההצבעה נסגרת ב'),
        `text ${shared.text}`,
      );
      assert(shared.url.endsWith('/community/?view=captain'), `url ${shared.url}`);
      const [download] = await Promise.all([
        ap.waitForEvent('download'),
        ap.getByTestId('share-download').click(),
      ]);
      assert(download.suggestedFilename() === `community-captain-vote-gw${EV}.png`, 'download name');
      await ap.getByTestId('share-copy').click();
      await ap.getByText('הקישור הועתק').waitFor();
      await noHorizontalScroll(ap, 'poster sheet');
      // The vote card's own button opens the sheet straight in vote mode.
      await ap.goto(`${WEB}/admin/?card=vote`);
      await ap.getByTestId('vote-invite').click();
      await ap.locator('[data-testid=share-sheet][data-mode=vote]').waitFor();
      await ap.getByTestId('share-image').waitFor({ timeout: 30_000 });
      // Not open yet: the sheet opens on the battle, the vote tab is disabled with the reason.
      a.V.state = openState(a.V, { status: 'not_open', voters: 0, deadline: inHours(200) });
      await open();
      await ap.locator('[data-testid=share-sheet][data-mode=battle]').waitFor();
      assert(
        await ap.getByTestId('share-mode-vote').isDisabled(),
        'vote tab disabled before the window opens',
      );
      assert(
        (await ap.getByTestId('share-vote-reason').textContent()) === `ההצבעה תיפתח בסוף מחזור ${EV - 1}`,
        'not_open reason',
      );
      // Locked: the reason names the GW; the vote card has no invitation button.
      a.V.state = lockedState(a.V, {
        status: 'pending',
        source: null,
        winnerPlayerId: null,
        tiedPlayerIds: [],
        totalVotes: 7,
        top: [],
      });
      await open();
      await ap.locator('[data-testid=share-sheet][data-mode=battle]').waitFor();
      assert(await ap.getByTestId('share-mode-vote').isDisabled(), 'vote tab disabled when locked');
      assert(
        (await ap.getByTestId('share-vote-reason').textContent()) === `ההצבעה למחזור ${EV} ננעלה`,
        'locked reason',
      );
      a.V.admin = tiedAdmin();
      await ap.goto(`${WEB}/admin/?card=vote`);
      await adminCard(ap).waitFor();
      assert((await ap.getByTestId('vote-invite').count()) === 0, 'no invitation button on a locked vote');
      await a.ctx.close();

      // Screenshots / English poster / dark theme.
      for (const [locale, theme] of [
        ['he', 'dark'],
        ['en', 'light'],
        ['en', 'dark'],
      ]) {
        const b = await posterContext({ locale, theme });
        b.V.state = openState(b.V);
        b.V.admin = tiedAdmin({ status: 'open', deadline: inHours(20), result: null, battlePlayerId: null });
        const bp = await b.ctx.newPage();
        watch(bp, `poster-${locale}-${theme}`);
        await bp.goto(`${WEB}/admin/?card=battle`);
        await openCard(bp, 'settings.battle');
        await bp.getByTestId('battle-share').click();
        await bp.getByTestId('share-image').waitFor({ timeout: 30_000 });
        assert(
          (await bp.locator('[data-testid=share-sheet]').getAttribute('data-mode')) === 'vote',
          'vote mode',
        );
        const i2 = await imageInfo(bp);
        assert(i2.w === 1080 && i2.h === 1350, `poster ${locale} size`);
        if (POSTER_SHOTS) {
          if (locale === 'en' && theme === 'light')
            writeFileSync(path.join(POSTER_SHOTS, 'poster-en.png'), Buffer.from(i2.b64, 'base64'));
          await posterShot(bp, `${locale}-${theme}-sheet-vote`);
        }
        await b.ctx.close();
      }
    },
  );

  await ctx.close();
}

// ---------- Ask Alfie: FPL Lad's AI assistant (components/assistant/, lib/assistant/) ----------
// The launcher, the in-app fallback panel, the embed-script adapter and the admin card. /v1/config and the admin
// settings are mocked (page.route); fpl-lad.com is served by the test: a plain HTML page for the panel's iframe and,
// per test, a fake embed script that records the calls our adapter makes.

const ALFIE_SCRIPT = 'https://www.fpl-lad.com/embed.js';
const alfieConfig = (over = {}) => ({
  visibility: 'everyone',
  scriptUrl: null,
  partnerId: null,
  fallbackUrl: 'https://www.fpl-lad.com/chat',
  testerEntryIds: [],
  ...over,
});
/** The fake FPL Lad widget, as we expect them to ship it (docs/INTEGRATIONS.md): records every call. */
const FAKE_FPL_LAD_JS = `
  window.__fplLad = { calls: [], on: {} };
  window.FPLLad = {
    init: function (o) { window.__fplLad.calls.push(['init', o]); },
    open: function () {
      window.__fplLad.calls.push(['open']);
      var d = document.getElementById('fake-fpllad') || document.createElement('div');
      d.id = 'fake-fpllad';
      d.textContent = 'FPL Lad widget (fake e2e script): Alfie would open here';
      d.setAttribute('style', 'position:fixed;inset:auto 12px 90px 12px;height:55vh;z-index:60;border-radius:20px;background:#fff;color:#111;font:600 16px sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;box-shadow:0 8px 30px rgba(0,0,0,.35)');
      document.body.appendChild(d);
    },
    close: function () { window.__fplLad.calls.push(['close']); var d = document.getElementById('fake-fpllad'); if (d) d.remove(); },
    update: function (o) { window.__fplLad.calls.push(['update', o]); },
    on: function (e, cb) { window.__fplLad.on[e] = cb; },
  };`;
const FPL_LAD_PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>FPL Lad</title>
  <body style="margin:0;font:16px system-ui,sans-serif;background:#0f1630;color:#fff;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;height:100vh;text-align:center">
  <div style="font-size:28px;font-weight:800">FPL <span style="color:#d4ff3a">LAD</span></div>
  <div data-alfie-mock>Alfie (mock fpl-lad.com page)</div>
  <div id="q" style="opacity:.7;font-size:13px;padding:0 16px;word-break:break-all"></div>
  <button id="post-auth" data-testid="mock-post-auth" style="min-height:44px;padding:0 16px">Sign in (mock)</button>
  <div id="received" data-testid="mock-received" style="font-size:11px;padding:0 16px;word-break:break-all"></div>
  <script>
    document.getElementById('q').textContent = location.pathname + location.search;
    // FPL Lad's host bridge, as their live /chat bundle does it (docs/INTEGRATIONS.md §7, "Staying signed in"):
    // sign-in -> post fpl-auth-complete to the parent; restore from an fpl-auth-complete the parent posts back. Like
    // the real page it posts NOTHING else to the parent, and its listener attaches a while after load (~300 ms;
    // ?mockLate=1 = 2.5 s, a slow iPhone cold start). ?mockReady=1 = posts the fpl-ready we asked FPL Lad for once
    // the listener is attached. Each restore is recorded with its time since page start (data-at, ms).
    var params = new URLSearchParams(location.search);
    setTimeout(function () {
      window.addEventListener('message', function (e) {
        if (e.source !== window.parent || !e.data || e.data.type !== 'fpl-auth-complete') return;
        var d = document.createElement('div');
        d.setAttribute('data-replayed', '');
        d.setAttribute('data-at', String(Math.round(performance.now())));
        d.textContent = JSON.stringify(e.data);
        document.getElementById('received').appendChild(d);
      });
      if (params.get('mockReady') === '1' && window.parent !== window) window.parent.postMessage({ type: 'fpl-ready' }, '*');
    }, params.get('mockLate') === '1' ? 2500 : 300);
    var auth = { type: 'fpl-auth-complete', user: { id: 'u-e2e-1', email: 'fan@example.com' }, embedToken: 'et-e2e-1',
      cookies: [{ name: 'sb-e2e-auth-token', value: 'c-e2e-1' }] };
    document.getElementById('post-auth').onclick = function () { window.parent.postMessage(auth, '*'); };
    // A frame that is NOT the panel's own (another origin, or an extra fpl-lad.com frame) posting a sign-in.
    if (/[?&]autopost=1/.test(location.search))
      window.parent.postMessage({ type: 'fpl-auth-complete', user: { id: 'u-intruder' }, embedToken: 'x', cookies: [] }, '*');
  </script></body>`;

/**
 * A phone context with `assistant` in /v1/config, fpl-lad.com mocked (`script`: null = a 404, 'fake', 'silent' =
 * loads but never defines the global), optional session (token / guest), locale and theme. `chatHang`: FPL Lad's
 * /chat never answers the panel's frame (`embed=1`: the request stays pending until the context closes), so the frame
 * never loads; the new-tab page (no `embed`) still loads.
 */
async function alfieContext(
  browser,
  { assistant, token, guest, locale = 'he', theme = 'light', script = null, join, viewport, chatHang } = {},
) {
  const ctx = await newContext(browser, { colorScheme: theme, ...(viewport ? { viewport } : {}) });
  await ctx.addInitScript(
    ([tok, g, loc, th]) => {
      if (tok) globalThis.localStorage.setItem('fant.token', tok);
      if (g) globalThis.localStorage.setItem('fant.guest', '1');
      globalThis.localStorage.setItem('fant.locale', loc);
      globalThis.localStorage.setItem('fant.theme', th);
    },
    [token ?? null, !!guest, locale, theme],
  );
  await ctx.route(
    (u) => u.origin === API && u.pathname === '/v1/config',
    async (r) => {
      const res = await r.fetch();
      if (res.status() === 304) return r.fulfill({ response: res }); // conditional GET: the app keeps its copy
      const body = await res.json();
      await r.fulfill({
        response: res,
        json: {
          ...body,
          assistant: assistant === undefined ? null : assistant,
          ...(join ? { leagueJoin: LEAGUE_JOIN } : {}),
        },
      });
    },
  );
  if (join)
    await ctx.route(
      (u) => u.origin === API && u.pathname === '/v1/league/position',
      (r) => r.fulfill(json({ entryId: Number(DEMO.tripleCaptain), page: null, rank: null, member: false })),
    );
  // A look-alike origin for the host-bridge journey: same page, but not fpl-lad.com.
  await ctx.route(/^https:\/\/fpl-lad\.evil\.test\//, (r) =>
    r.fulfill({ status: 200, contentType: 'text/html', body: FPL_LAD_PAGE }),
  );
  const scriptHits = [];
  await ctx.route(/^https:\/\/([a-z0-9-]+\.)?fpl-lad\.com\//, (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.endsWith('.js')) {
      scriptHits.push(u.href);
      if (script === 'fake')
        return r.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_FPL_LAD_JS });
      if (script === 'silent')
        return r.fulfill({ status: 200, contentType: 'text/javascript', body: '/* no global */' });
      return r.fulfill({ status: 404, body: '' });
    }
    // The panel's page: FPL Lad's /chat (fallbackUrl default) and / (older configs).
    if (u.pathname === '/chat' || u.pathname === '/') {
      if (chatHang && u.searchParams.get('embed') === '1') return new Promise(() => undefined); // a stuck frame
      return r.fulfill({ status: 200, contentType: 'text/html', body: FPL_LAD_PAGE });
    }
    return r.fulfill({ status: 404, body: '' });
  });
  return { ctx, scriptHits };
}

const launcher = (p) => p.getByTestId('alfie-launcher');
/** The launcher mounts ~1.5 s after the shell paints (lazy chunk): wait long enough before asserting it's absent. */
async function assertNoLauncher(p, where) {
  await p.waitForTimeout(3000);
  assert((await launcher(p).count()) === 0, `${where}: no Ask Alfie launcher`);
}

async function alfieJourneys(browser, userPage) {
  const fanToken = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const login = await (
    await globalThis.fetch(`${API}/v1/auth/admin-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ADMIN),
    })
  ).json();
  const adminToken = login.token;
  const fanMe = await (
    await globalThis.fetch(`${API}/v1/me`, { headers: { authorization: `Bearer ${fanToken}` } })
  ).json();
  const fanEntry = fanMe.entryId;
  assert(Number.isInteger(fanEntry) && fanEntry > 0, `the signed-in fan has a Team ID: ${fanEntry}`);
  const shots = process.env.E2E_ALFIE_SHOTS;
  if (shots) spawnSync('mkdir', ['-p', shots]);
  const shot = async (p, name) => {
    if (shots) await p.screenshot({ path: path.join(shots, `${name}.png`) });
  };

  await step(
    'Ask Alfie: hidden when off and for fans in admins mode; shown for an admin, a tester and everyone',
    async () => {
      const cases = [
        {
          what: 'off, admin',
          assistant: alfieConfig({ visibility: 'off' }),
          token: adminToken,
          shown: false,
        },
        { what: 'no config (older API)', assistant: null, token: fanToken, shown: false },
        {
          what: 'admins, fan',
          assistant: alfieConfig({ visibility: 'admins' }),
          token: fanToken,
          shown: false,
        },
        {
          what: 'admins, guest',
          assistant: alfieConfig({ visibility: 'admins' }),
          guest: true,
          shown: false,
        },
        {
          what: 'admins, admin',
          assistant: alfieConfig({ visibility: 'admins' }),
          token: adminToken,
          shown: true,
        },
        {
          what: 'admins, tester fan',
          assistant: alfieConfig({ visibility: 'admins', testerEntryIds: [fanEntry + 1, fanEntry] }),
          token: fanToken,
          shown: true,
        },
        {
          what: 'admins, fan not a tester',
          assistant: alfieConfig({ visibility: 'admins', testerEntryIds: [fanEntry + 1] }),
          token: fanToken,
          shown: false,
        },
        {
          what: 'admins, guest (testers listed)',
          assistant: alfieConfig({ visibility: 'admins', testerEntryIds: [fanEntry] }),
          guest: true,
          shown: false,
        },
        {
          what: 'off, tester fan',
          assistant: alfieConfig({ visibility: 'off', testerEntryIds: [fanEntry] }),
          token: fanToken,
          shown: false,
        },
        { what: 'everyone, fan', assistant: alfieConfig(), token: fanToken, shown: true },
        { what: 'everyone, guest', assistant: alfieConfig(), guest: true, shown: true },
      ];
      for (const c of cases) {
        const { ctx } = await alfieContext(browser, c);
        const p = await ctx.newPage();
        watch(p, `alfie-vis-${c.what}`);
        await p.goto(`${WEB}/news/`);
        await p.getByRole('navigation').first().waitFor();
        if (c.shown) {
          await launcher(p).waitFor();
          await launcher(p).getByText('Ask Alfie').waitFor();
          const label = await launcher(p).getAttribute('aria-label');
          // Hebrew that starts with an English word carries a leading RLM (owner's bidi rule).
          assert(label === '\u200FAsk Alfie – אלפי, עוזר ה-AI של FPL Lad', `${c.what}: aria-label ${label}`);
        } else await assertNoLauncher(p, c.what);
        await ctx.close();
      }
    },
  );

  await step(
    'Ask Alfie: on every tab and Profile; never on onboarding, terms or the admin console',
    async () => {
      const { ctx } = await alfieContext(browser, { assistant: alfieConfig(), token: adminToken });
      const p = await ctx.newPage();
      watch(p, 'alfie-where');
      for (const route of ['news', 'community', 'my-team', 'table', 'live', 'profile']) {
        await p.goto(`${WEB}/${route}/`);
        await launcher(p).waitFor();
      }
      await p.goto(`${WEB}/terms/`);
      await assertNoLauncher(p, 'terms');
      await p.goto(`${WEB}/admin/`);
      await p.locator('[data-admin-console]').waitFor();
      await assertNoLauncher(p, 'admin console');
      await ctx.close();
      // Signed out: onboarding.
      const { ctx: c2 } = await alfieContext(browser, { assistant: alfieConfig() });
      const o = await c2.newPage();
      watch(o, 'alfie-onboarding');
      await o.goto(`${WEB}/onboarding/`);
      await o.getByRole('button', { name: 'בואו נתחיל' }).waitFor();
      await assertNoLauncher(o, 'onboarding');
      await c2.close();
    },
  );

  const geometry = (p) =>
    p.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
      };
      return {
        vw: document.documentElement.clientWidth,
        launcher: box(document.querySelector('[data-testid=alfie-launcher]')),
        circle: box(document.querySelector('[data-testid=alfie-launcher] > img')), // FPL Lad's round badge
        tabBar: box(document.querySelector('[data-tab-bar]')),
        join: box(document.querySelector('[data-testid=join-league]')),
      };
    });
  const overlaps = (a, b) => a && b && a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;

  for (const [locale, theme] of [
    ['he', 'light'],
    ['en', 'dark'],
  ]) {
    await step(
      `Ask Alfie (${locale}/${theme}): inline-end corner above the tab bar, stacked over the Join pill, no horizontal scroll`,
      async () => {
        const { ctx } = await alfieContext(browser, {
          assistant: alfieConfig(),
          token: fanToken,
          locale,
          theme,
          join: true,
        });
        const p = await ctx.newPage();
        watch(p, `alfie-geo-${locale}`);
        await p.goto(`${WEB}/table/`);
        await p.getByTestId('join-league').waitFor();
        await launcher(p).waitFor();
        await p.waitForTimeout(300);
        const g = await geometry(p);
        const at = JSON.stringify(g);
        assert(g.launcher.bottom <= g.tabBar.y + 0.5, `launcher above the tab bar: ${at}`);
        assert(!overlaps(g.launcher, g.join), `launcher must not overlap the Join pill: ${at}`);
        assert(g.launcher.bottom <= g.join.y + 0.5, `launcher stacked above the Join pill: ${at}`);
        assert(g.launcher.w >= 44 && g.launcher.h >= 44, `44px tap target: ${at}`);
        assert(Math.abs(g.circle.w - 52) < 1 && Math.abs(g.circle.h - 52) < 1, `52px circle: ${at}`);
        assert(
          (await launcher(p).locator('img').getAttribute('src')) === '/brand/fpl-lad-badge.png',
          'launcher uses the FPL Lad badge',
        );
        if (locale === 'he') assert(g.launcher.x < g.vw / 2, `RTL: launcher at the left (inline end): ${at}`);
        else assert(g.launcher.x > g.vw / 2, `LTR: launcher at the right (inline end): ${at}`);
        await noHorizontalScroll(p, `alfie ${locale} table`);
        // News (no Join pill): just above the tab bar.
        await p.goto(`${WEB}/news/`);
        await launcher(p).waitFor();
        const n = await geometry(p);
        assert(
          n.launcher.bottom <= n.tabBar.y + 0.5 && n.tabBar.y - n.launcher.bottom < 24,
          `news: ${JSON.stringify(n)}`,
        );
        await noHorizontalScroll(p, `alfie ${locale} news`);
        // A bottom sheet hides it.
        await p.goto(`${WEB}/my-team/`);
        await launcher(p).waitFor();
        if (locale === 'en') await shot(p, 'launcher-my-team-en-dark');
        await p.getByTestId('pitch-player').first().click();
        await p.locator('dialog.sheet[open]').waitFor();
        await launcher(p).waitFor({ state: 'hidden' });
        await p.keyboard.press('Escape');
        await launcher(p).waitFor({ state: 'visible' });
        await ctx.close();
      },
    );
  }

  await step(
    'Ask Alfie: tap opens the in-app panel (/chat iframe with teamId + lang); Escape / close return focus',
    async () => {
      const { ctx } = await alfieContext(browser, { assistant: alfieConfig(), token: fanToken });
      const p = await ctx.newPage();
      watch(p, 'alfie-panel');
      await p.goto(`${WEB}/news/`);
      await booted(p);
      await launcher(p).waitFor();
      await p.waitForTimeout(500);
      await shot(p, 'launcher-news-he-light');
      await launcher(p).click();
      const panel = p.locator('dialog[open][data-testid=alfie-panel]');
      await panel.waitFor();
      const src = await panel.getByTestId('alfie-frame').getAttribute('src');
      const q = new URL(src);
      assert(q.origin === 'https://www.fpl-lad.com' && q.pathname === '/chat', `frame URL: ${src}`);
      // FPL Lad's example order: teamId, lang, embed, partner, theme.
      assert(
        q.search === `?teamId=${DEMO.tripleCaptain}&lang=he&embed=1&partner=fantasyonerim&theme=light`,
        `frame query: ${src}`,
      );
      assert(!q.searchParams.has('locale'), `no locale param: ${src}`);
      assert(
        (await panel.getByTestId('alfie-frame').getAttribute('sandbox')) === null,
        'no sandbox (Google popup sign-in)',
      );
      const tab = new URL(await panel.getByTestId('alfie-open-tab').getAttribute('href'));
      assert(
        tab.pathname === '/chat' &&
          !tab.searchParams.has('embed') &&
          tab.searchParams.get('teamId') === DEMO.tripleCaptain &&
          tab.searchParams.get('lang') === 'he',
        `new-tab link: ${tab}`,
      );
      assert((await panel.getByTestId('alfie-open-tab').getAttribute('target')) === '_blank', 'new tab');
      await p.frameLocator('[data-testid=alfie-frame]').locator('[data-alfie-mock]').waitFor();
      await p.waitForTimeout(400); // the slide-up
      const box = await panel.boundingBox();
      assert(
        box && Math.round(box.y) === 0 && Math.round(box.width) === 390 && Math.round(box.height) === 844,
        `full screen on a phone: ${JSON.stringify(box)}`,
      );
      assert(!(await launcher(p).isVisible()), 'launcher hidden while Alfie is open');
      // A loaded chat never gets the "Not loading?" line (it would read like an error over a working chat).
      await p.waitForTimeout(7000);
      assert(!(await panel.getByTestId('alfie-hint').count()), 'no "not loading" hint once the frame loaded');
      await shot(p, 'panel-mobile-he');
      await panel.getByTestId('alfie-close').click();
      await panel.waitFor({ state: 'detached' }).catch(() => undefined);
      await p.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'alfie-launcher');
      assert(!(await p.locator('dialog[open]').count()), 'closed');
      // Keyboard: Enter opens, Escape closes, focus back on the launcher. Pressed on the launcher itself: a key sent
      // to the page right after the closing panel's iframe gave focus back can land nowhere (seen as a rare flake).
      await launcher(p).press('Enter');
      await panel.waitFor();
      await p.keyboard.press('Escape');
      await p.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'alfie-launcher');
      await ctx.close();
    },
  );

  await step(
    "Ask Alfie: FPL Lad's sign-in from the panel's frame is kept on the device, replayed after a restart, cleared on sign-out",
    async () => {
      const { ctx } = await alfieContext(browser, { assistant: alfieConfig(), token: fanToken });
      // Our sign-out calls /v1/auth/logout: mocked so the shared fan token stays valid for the later journeys.
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/auth/logout',
        (r) => r.fulfill({ status: 204, body: '' }),
      );
      const p = await ctx.newPage();
      watch(p, 'alfie-bridge');
      const stored = () => p.evaluate(() => globalThis.localStorage.getItem('fant.alfie.auth'));
      const panel = p.locator('dialog[open][data-testid=alfie-panel]');
      const frame = p.frameLocator('[data-testid=alfie-frame]');
      const openPanel = async () => {
        await launcher(p).waitFor();
        await launcher(p).click();
        await panel.waitFor();
        await frame.locator('[data-alfie-mock]').waitFor();
      };
      await p.goto(`${WEB}/news/`);
      await openPanel();

      // Intruders: a look-alike origin, a second fpl-lad.com frame that isn't the panel's, and the top page itself.
      await p.evaluate(() => {
        for (const [id, src] of [
          ['intruder-evil', 'https://fpl-lad.evil.test/chat?autopost=1'],
          ['intruder-apex', 'https://fpl-lad.com/chat?autopost=1'],
        ]) {
          const f = document.createElement('iframe');
          f.id = id;
          f.src = src;
          document.body.appendChild(f);
        }
        globalThis.postMessage(
          { type: 'fpl-auth-complete', user: { id: 'u-top' }, embedToken: 'x', cookies: [] },
          '*',
        );
      });
      await p.frameLocator('#intruder-evil').locator('[data-alfie-mock]').waitFor();
      await p.frameLocator('#intruder-apex').locator('[data-alfie-mock]').waitFor();
      await p.waitForTimeout(2500); // past the 1.5 s replay fallback too
      assert((await stored()) === null, 'messages not from the panel frame are ignored and not stored');
      assert((await frame.locator('[data-replayed]').count()) === 0, 'nothing to replay yet');

      // The visitor signs in inside Alfie: their page posts fpl-auth-complete to us.
      await frame.getByTestId('mock-post-auth').click();
      await p.waitForFunction(() => globalThis.localStorage.getItem('fant.alfie.auth') !== null);
      const saved = JSON.parse(await stored());
      assert(
        saved.payload.type === 'fpl-auth-complete' &&
          saved.payload.user.id === 'u-e2e-1' &&
          saved.payload.embedToken === 'et-e2e-1' &&
          saved.payload.cookies.length === 1 &&
          saved.payload.cookies[0].value === 'c-e2e-1' &&
          typeof saved.savedAt === 'number',
        `stored payload: ${JSON.stringify(saved)}`,
      );
      await p.waitForTimeout(2000); // past the +4 s timer: a fresh sign-in stops that load's hand-backs
      assert((await frame.locator('[data-replayed]').count()) === 0, 'a fresh sign-in is not echoed back');
      await panel.getByTestId('alfie-close').click();

      // "Close the app and reopen": a new page load, then Alfie again — their page gets the sign-in back.
      await p.reload();
      await openPanel();
      const replayed = frame.locator('[data-replayed]').first();
      await replayed.waitFor({ timeout: 5000 });
      const got = JSON.parse(await replayed.textContent());
      assert(
        got.type === 'fpl-auth-complete' &&
          got.user.id === 'u-e2e-1' &&
          got.embedToken === 'et-e2e-1' &&
          got.cookies[0].name === 'sb-e2e-auth-token',
        `replayed: ${JSON.stringify(got)}`,
      );
      const at = Number(await replayed.getAttribute('data-at'));
      assert(
        at >= 1000 && at < 3500,
        `first hand-back is the +1.5 s timer (the mock never messages us): ${at} ms`,
      );
      await p.waitForTimeout(3500);
      const n = await frame.locator('[data-replayed]').count();
      assert(n === 2, `handed back on the +1.5 s and +4 s timers: ${n}`);
      await shot(p, 'panel-bridge-replayed');
      await panel.getByTestId('alfie-close').click();

      // Signing out of our app forgets it (a shared phone).
      await p.goto(`${WEB}/profile/`);
      await p.getByRole('button', { name: 'התנתקות' }).click();
      await p.getByRole('button', { name: 'התנתקות' }).first().click();
      await p.waitForURL('**/onboarding/');
      assert((await stored()) === null, 'FPL Lad sign-in cleared on sign-out');
      // Back in (same token, restored by hand) and Alfie again: nothing is replayed.
      await p.evaluate((t) => globalThis.localStorage.setItem('fant.token', t), fanToken);
      await p.goto(`${WEB}/news/`);
      await openPanel();
      await p.waitForTimeout(4800);
      assert((await frame.locator('[data-replayed]').count()) === 0, 'nothing replayed after sign-out');
      await ctx.close();
    },
  );

  for (const variant of ['late', 'late+ready'])
    await step(
      `Ask Alfie: stored FPL Lad sign-in still restores when their listener attaches late (2.5 s, ${variant})`,
      async () => {
        const ready = variant === 'late+ready';
        const { ctx } = await alfieContext(browser, {
          assistant: alfieConfig({
            fallbackUrl: `https://www.fpl-lad.com/chat?mockLate=1${ready ? '&mockReady=1' : ''}`,
          }),
          token: fanToken,
        });
        const saved = {
          payload: {
            type: 'fpl-auth-complete',
            user: { id: 'u-late' },
            embedToken: 'et-late',
            cookies: [{ name: 'sb-e2e-auth-token', value: 'c-late' }],
          },
          savedAt: 1,
        };
        await ctx.addInitScript((v) => {
          if (globalThis.location.origin !== 'https://www.fpl-lad.com')
            globalThis.localStorage.setItem('fant.alfie.auth', v);
        }, JSON.stringify(saved));
        const p = await ctx.newPage();
        watch(p, `alfie-bridge-${variant}`);
        await p.goto(`${WEB}/news/`);
        await launcher(p).waitFor();
        await launcher(p).click();
        const frame = p.frameLocator('[data-testid=alfie-frame]');
        await frame.locator('[data-alfie-mock]').waitFor();
        const replayed = frame.locator('[data-replayed]').first();
        await replayed.waitFor({ timeout: 8000 });
        const got = JSON.parse(await replayed.textContent());
        assert(got.user.id === 'u-late' && got.embedToken === 'et-late', `restored: ${JSON.stringify(got)}`);
        const at = Number(await replayed.getAttribute('data-at'));
        if (ready)
          assert(
            at >= 2400 && at < 3800,
            `handed back on fpl-ready (~2.5 s), before the +4 s timer: ${at} ms`,
          );
        else assert(at >= 3500, `the +1.5 s post was missed; the +4 s one restored: ${at} ms`);
        await p.waitForTimeout(2500);
        const n = await frame.locator('[data-replayed]').count();
        assert(n === (ready ? 2 : 1), `${variant}: received ${n} (max 3 posts per load)`);
        await ctx.close();
      },
    );

  await step(
    'Ask Alfie: a frame that never loads gets the "Not loading? Open in fpl-lad.com" line',
    async () => {
      const { ctx } = await alfieContext(browser, {
        assistant: alfieConfig(),
        token: fanToken,
        chatHang: true,
      });
      const p = await ctx.newPage();
      watch(p, 'alfie-hang');
      await p.goto(`${WEB}/news/`);
      await launcher(p).click();
      const panel = p.locator('dialog[open][data-testid=alfie-panel]');
      await panel.waitFor();
      const panelOpenedAt = Date.now();
      assert(!(await panel.getByTestId('alfie-hint').count()), 'no hint straight away');
      const hint = panel.getByTestId('alfie-hint');
      await hint.waitFor({ timeout: 8000 });
      assert(Date.now() - panelOpenedAt >= 5000, `hint waits ~6 s (${Date.now() - panelOpenedAt} ms)`);
      assert(await panel.getByRole('status').isVisible(), 'still loading underneath');
      await shot(p, 'panel-hint-mobile-he');
      const link = hint.getByRole('link');
      const href = new URL(await link.getAttribute('href'));
      assert(
        href.origin === 'https://www.fpl-lad.com' &&
          href.pathname === '/chat' &&
          !href.searchParams.has('embed') &&
          href.searchParams.get('teamId') === DEMO.tripleCaptain,
        `hint link: ${href}`,
      );
      const opened = ctx.waitForEvent('page');
      await link.click();
      const tab = await opened;
      await tab.locator('[data-alfie-mock]').waitFor();
      assert(tab.url() === href.href, `hint opened FPL Lad in a new tab: ${tab.url()}`);
      await tab.close();
      await ctx.close();
    },
  );

  await step('Ask Alfie: wide screen = a 420×640 panel in the inline-end corner', async () => {
    const { ctx } = await alfieContext(browser, {
      assistant: alfieConfig(),
      token: fanToken,
      locale: 'en',
      viewport: { width: 1280, height: 800 },
    });
    const p = await ctx.newPage();
    watch(p, 'alfie-desktop');
    await p.goto(`${WEB}/news/`);
    await launcher(p).click();
    const panel = p.locator('dialog[open][data-testid=alfie-panel]');
    await panel.waitFor();
    await p.frameLocator('[data-testid=alfie-frame]').locator('[data-alfie-mock]').waitFor();
    await p.waitForTimeout(400);
    const box = await panel.boundingBox();
    assert(
      box && Math.round(box.width) === 420 && Math.round(box.height) === 640,
      `panel size: ${JSON.stringify(box)}`,
    );
    assert(box.x + box.width > 1200, `LTR: right corner: ${JSON.stringify(box)}`);
    assert(
      new URL(await panel.getByTestId('alfie-frame').getAttribute('src')).searchParams.get('lang') === 'en',
      'lang=en',
    );
    await shot(p, 'panel-desktop-en');
    await ctx.close();
  });

  await step(
    "Ask Alfie with FPL Lad's script: init({partner, teamId, locale, lang, launcher:false}) + open(), no in-app panel",
    async () => {
      const { ctx, scriptHits } = await alfieContext(browser, {
        assistant: alfieConfig({ scriptUrl: ALFIE_SCRIPT, partnerId: 'fant-e2e' }),
        token: fanToken,
        theme: 'dark',
        script: 'fake',
      });
      const p = await ctx.newPage();
      watch(p, 'alfie-script');
      await p.goto(`${WEB}/news/`);
      await launcher(p).click();
      await p.waitForFunction(() => globalThis.__fplLad?.calls.some((c) => c[0] === 'open'));
      const calls = await p.evaluate(() => globalThis.__fplLad.calls);
      const init = calls.find((c) => c[0] === 'init')?.[1];
      assert(calls.map((c) => c[0]).join(',') === 'init,open', `calls: ${JSON.stringify(calls)}`);
      assert(
        init.partner === 'fant-e2e' &&
          init.teamId === Number(DEMO.tripleCaptain) &&
          init.locale === 'he' &&
          init.lang === 'he' &&
          init.theme === 'dark' &&
          init.launcher === false &&
          typeof init.colors.primary === 'string' &&
          init.colors.primary.length > 0 &&
          init.bottomOffset >= 64,
        `init options: ${JSON.stringify(init)}`,
      );
      const tag = await p
        .locator(`script[src="${ALFIE_SCRIPT}"]`)
        .evaluate((s) => ({ async: s.async, partner: s.dataset.partner }));
      assert(tag.async && tag.partner === 'fant-e2e', `script tag: ${JSON.stringify(tag)}`);
      assert((await p.locator('dialog[open]').count()) === 0, 'our panel stays closed');
      await p.locator('#fake-fpllad').waitFor();
      assert(!(await launcher(p).isVisible()), 'launcher hidden while their widget is open');
      await shot(p, 'widget-script-he-dark');
      // Their 'close' event brings the launcher back; 'identity' is kept first-party and passed back next time.
      await p.evaluate(() => {
        globalThis.FPLLad.close();
        globalThis.__fplLad.on.close();
        globalThis.__fplLad.on.identity({ visitorToken: 'vt-e2e-1' });
      });
      await launcher(p).waitFor({ state: 'visible' });
      assert(
        (await p.evaluate(() => globalThis.localStorage.getItem('fant.alfie.visitor'))) === 'vt-e2e-1',
        'visitor token stored',
      );
      await launcher(p).click();
      await p.waitForFunction(() => globalThis.__fplLad.calls.filter((c) => c[0] === 'open').length === 2);
      assert(scriptHits.length === 1, `script loaded once: ${scriptHits.length}`);
      await p.reload();
      await launcher(p).click();
      await p.waitForFunction(() => globalThis.__fplLad?.calls.some((c) => c[0] === 'open'));
      const init2 = await p.evaluate(() => globalThis.__fplLad.calls.find((c) => c[0] === 'init')[1]);
      assert(init2.visitorToken === 'vt-e2e-1', `visitor token passed back: ${JSON.stringify(init2)}`);
      await ctx.close();
    },
  );

  await step(
    'Ask Alfie: a script that never defines window.FPLLad falls back to the in-app panel (one warning)',
    async () => {
      const { ctx } = await alfieContext(browser, {
        assistant: alfieConfig({ scriptUrl: ALFIE_SCRIPT }),
        guest: true,
        script: 'silent',
      });
      const p = await ctx.newPage();
      watch(p, 'alfie-silent');
      const warnings = [];
      p.on('console', (m) => {
        if (m.type() === 'warning' && m.text().includes('[Ask Alfie]')) warnings.push(m.text());
      });
      await p.goto(`${WEB}/news/`);
      await launcher(p).click();
      const panel = p.locator('dialog[open][data-testid=alfie-panel]');
      await panel.waitFor({ timeout: 15_000 });
      const src = new URL(await panel.getByTestId('alfie-frame').getAttribute('src'));
      assert(!src.searchParams.has('teamId'), `guest without a Team ID: no teamId (${src})`);
      await panel.getByTestId('alfie-close').click();
      // The second tap goes straight to the panel (no second 8 s wait).
      const t0 = Date.now();
      await launcher(p).click();
      await panel.waitFor();
      assert(Date.now() - t0 < 3000, 'no second wait');
      assert(warnings.length === 1, `one console warning: ${warnings.length}`);
      await ctx.close();
    },
  );

  await step(
    'Admin → Settings → Ask Alfie: saves visibility + script URL, rejects another host, Preview opens Alfie',
    async () => {
      const { ctx } = await alfieContext(browser, {
        assistant: alfieConfig({ visibility: 'admins' }),
        token: adminToken,
      });
      const real = await (
        await globalThis.fetch(`${API}/v1/admin/settings`, {
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).json();
      let stored = { ...real, assistant: alfieConfig({ visibility: 'admins' }) };
      const puts = [];
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/admin/settings',
        async (r) => {
          if (r.request().method() === 'PUT') {
            const body = JSON.parse(r.request().postData() ?? '{}');
            puts.push(body);
            stored = { ...body, leagueName: real.leagueName ?? null };
          }
          await r.fulfill(json(stored));
        },
      );
      const p = await ctx.newPage();
      watch(p, 'alfie-admin');
      await p.goto(`${WEB}/admin/`);
      const card = await openCard(p, 'settings.assistant');
      await card.getByTestId('alfie-status').getByText('פעיל: אלפי נפתח ב-').waitFor();
      assert(
        (await card.getByTestId('alfie-status').getAttribute('data-mode')) === 'panel',
        'status: in-app panel',
      );
      await card.getByTestId('alfie-script-url').fill('https://evil.example.com/embed.js');
      await card.getByTestId('alfie-save').click();
      await card.getByText('ולהיות בדומיין של FPL Lad').waitFor();
      assert(puts.length === 0, 'nothing saved with a disallowed host');
      await card.getByTestId('alfie-script-url').fill(ALFIE_SCRIPT);
      await card.getByRole('tab', { name: 'כולם' }).click();
      await card.getByTestId('alfie-partner-id').fill('fant-e2e');
      await card.scrollIntoViewIfNeeded();
      await shot(p, 'admin-card-he');
      await card.getByTestId('alfie-save').click();
      await card.getByText('נשמר').waitFor();
      assert(puts.length === 1, `one PUT: ${puts.length}`);
      const body = puts[0];
      assert(
        JSON.stringify(body.assistant) ===
          JSON.stringify(alfieConfig({ scriptUrl: ALFIE_SCRIPT, partnerId: 'fant-e2e' })),
        `saved assistant: ${JSON.stringify(body.assistant)}`,
      );
      assert(
        body.leagueId === real.leagueId &&
          JSON.stringify(body.socials) === JSON.stringify(real.socials) &&
          JSON.stringify(body.deadlineReminderMinutes) === JSON.stringify(real.deadlineReminderMinutes),
        'other settings kept',
      );
      await card.getByTestId('alfie-status').getByText('הסקריפט של FPL Lad מוגדר').waitFor();
      // Preview with no script: the in-app panel, right in the admin console.
      await card.getByTestId('alfie-script-url').fill('');
      await card.getByTestId('alfie-preview').click();
      const panel = p.locator('dialog[open][data-testid=alfie-panel]');
      await panel.waitFor();
      await p.keyboard.press('Escape');
      await panel.waitFor({ state: 'hidden' });
      await noHorizontalScroll(p, 'admin alfie card');
      await ctx.close();
    },
  );

  await step(
    'Admin → Settings → Ask Alfie → Testers: chips with team names, add (validated) / remove, saved in testerEntryIds',
    async () => {
      const other = Number(DEMO.normal) === fanEntry ? Number(DEMO.vice) : Number(DEMO.normal);
      const start = alfieConfig({ visibility: 'admins', testerEntryIds: [other] });
      const { ctx } = await alfieContext(browser, { assistant: start, token: adminToken });
      const real = await (
        await globalThis.fetch(`${API}/v1/admin/settings`, {
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).json();
      let stored = { ...real, assistant: start };
      const puts = [];
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/admin/settings',
        async (r) => {
          if (r.request().method() === 'PUT') {
            const body = JSON.parse(r.request().postData() ?? '{}');
            puts.push(body);
            stored = { ...body, leagueName: real.leagueName ?? null };
          }
          await r.fulfill(json(stored));
        },
      );
      const p = await ctx.newPage();
      watch(p, 'alfie-testers');
      await p.goto(`${WEB}/admin/`);
      const card = await openCard(p, 'settings.assistant');
      const testers = card.getByTestId('alfie-testers');
      await testers.getByText('אוהדים עם מספרי הקבוצה האלה רואים את הכפתור').waitFor();
      const chip = (id) => testers.locator(`[data-testid=alfie-tester][data-entry-id="${id}"]`);
      await chip(other).waitFor();
      // The chip names the team once the existing entry lookup answers.
      const otherEntry = await (
        await globalThis.fetch(`${API}/v1/fpl/entries/${other}`, {
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).json();
      if (otherEntry.teamName) await chip(other).getByText(otherEntry.teamName).waitFor();
      const input = testers.getByTestId('alfie-tester-input');
      const add = testers.getByTestId('alfie-tester-add');
      await input.fill('abc');
      await add.click();
      await testers.getByText('מספר קבוצה חייב להיות מספר שלם חיובי').waitFor();
      await input.fill(String(other));
      await input.press('Enter'); // Enter adds (not the whole form's submit)
      await testers.getByText('מספר הקבוצה הזה כבר ברשימה').waitFor();
      assert(puts.length === 0, 'Enter in the testers input does not save the form');
      await input.fill(` ${fanEntry} `);
      await add.click();
      await chip(fanEntry).waitFor();
      assert((await input.inputValue()) === '', 'input cleared after adding');
      await noHorizontalScroll(p, 'admin alfie testers');
      await testers.scrollIntoViewIfNeeded();
      await p.waitForTimeout(300);
      await shot(p, 'admin-testers-he');
      await chip(other).getByTestId('alfie-tester-remove').click();
      await chip(other).waitFor({ state: 'detached' });
      await card.getByTestId('alfie-save').click();
      await card.getByText('נשמר').waitFor();
      assert(puts.length === 1, `one PUT: ${puts.length}`);
      assert(
        JSON.stringify(puts[0].assistant) ===
          JSON.stringify(alfieConfig({ visibility: 'admins', testerEntryIds: [fanEntry] })),
        `saved assistant: ${JSON.stringify(puts[0].assistant)}`,
      );
      assert(puts[0].leagueId === real.leagueId, 'other settings kept');
      // Removing the last tester saves an explicit empty list (= no testers).
      await chip(fanEntry).getByTestId('alfie-tester-remove').click();
      await testers.getByTestId('alfie-testers-empty').waitFor();
      await card.getByTestId('alfie-save').click();
      await waitUntil(() => puts.length === 2, 'second PUT');
      assert(
        JSON.stringify(puts[1].assistant.testerEntryIds) === '[]',
        `saved empty testers: ${JSON.stringify(puts[1].assistant.testerEntryIds)}`,
      );
      await ctx.close();
    },
  );

  await step(
    "Admin → Settings → Ask Alfie → Alfie's captain pick: status, on/off (PUT), ask now with a confirm (POST, notify false/true), 409, no Team ID (all PL players)",
    async () => {
      const boot = await (await globalThis.fetch(`${API}/v1/fpl/bootstrap`)).json();
      const player = boot.players.find((pl) => boot.teams.some((tm) => tm.id === pl.teamId));
      const team = boot.teams.find((tm) => tm.id === player.teamId);
      const nextAskAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
      // The card's "DD.MM HH:mm" in Israel time (lib/fplLadCaptain.ts shortDateTime).
      const short = (iso) => {
        const parts = Object.fromEntries(
          new Intl.DateTimeFormat('en-GB', {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
            timeZone: 'Asia/Jerusalem',
          })
            .formatToParts(new Date(iso))
            .map((x) => [x.type, x.value]),
        );
        return `${parts.day}.${parts.month} ${parts.hour}:${parts.minute}`;
      };
      const askedAt = new Date(Date.now() - 3600_000).toISOString();
      const failedRun = {
        event: 14,
        status: 'failed',
        askedAt,
        answer: 'Hard to call this week: Haaland or Salah, both have great fixtures.',
        playerId: null,
        playerName: null,
        creditsBalance: 17,
        attempts: 3,
        error: 'Ambiguous answer: 2 players matched',
      };
      const C = {
        state: { enabled: true, teamId: 28060, hasGuestToken: true, lastRun: failedRun, nextAskAt },
        puts: [],
        posts: [],
        askNext: [],
      };
      const { ctx } = await alfieContext(browser, { assistant: alfieConfig(), token: adminToken });
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/admin/fpl-lad-captain',
        async (r) => {
          if (r.request().method() === 'PUT') {
            const body = JSON.parse(r.request().postData() ?? '{}');
            C.puts.push(body);
            C.state = { ...C.state, ...body, nextAskAt: body.enabled ? nextAskAt : null };
          }
          await r.fulfill(json(C.state));
        },
      );
      await ctx.route(
        (u) => u.origin === API && u.pathname === '/v1/admin/fpl-lad-captain/ask',
        async (r) => {
          C.posts.push(JSON.parse(r.request().postData() ?? '{}'));
          await sleep(400); // Alfie takes a while: the confirm shows "asking…"
          const next = C.askNext.shift();
          if (next === 409)
            return r.fulfill(
              json({ error: { code: 'conflict', message: 'No gameweek ahead to ask about' } }, 409),
            );
          C.state = { ...C.state, lastRun: next };
          await r.fulfill(json(C.state));
        },
      );
      const p = await ctx.newPage();
      watch(p, 'alfie-captain');
      await p.goto(`${WEB}/admin/`);
      const card = await openCard(p, 'settings.assistant');
      const sec = card.getByTestId('alfie-captain');
      await sec.getByText('הקפטן של אלפי (אוטומטי)').waitFor();
      // The help says Alfie picks out of ALL Premier League players, not for any team.
      await sec
        .getByText('מי הקפטן הכי טוב למחזור מכל שחקני הפרמייר ליג (לא קשור לאף קבוצה)', { exact: false })
        .waitFor();
      // Status: next ask in local (Israel) time, the failed run with answer, credits, attempts and the error.
      const next = sec.getByTestId('alfie-captain-next');
      await next.getByText(`ישאל ב־${short(nextAskAt)}`).waitFor();
      const run = sec.getByTestId('alfie-captain-run');
      assert((await run.getAttribute('data-status')) === 'failed', 'failed run');
      await run.getByText('הריצה האחרונה: מחזור 14').waitFor();
      await run.getByText('נכשל', { exact: true }).waitFor();
      await run.getByText(failedRun.answer).waitFor();
      await run.getByText('לא זוהה שחקן').waitFor();
      await run.getByText('קרדיטים שנותרו: 17').waitFor();
      await run.getByText('ניסיונות: 3').waitFor();
      await run.getByText(`נשאל ב־${short(askedAt)}`).waitFor();
      await run.getByTestId('alfie-captain-error-text').getByText(failedRun.error).waitFor();
      assert((await sec.getByText('ייווצר בשאלה הראשונה').count()) === 0, 'guest account exists');

      // On/off: PUT { enabled, teamId } with the server's internal technical team id echoed back unchanged (the
      // contract requires it; it is never shown); off = no next ask.
      const sw = sec.getByRole('switch', { name: 'בחירה אוטומטית' });
      assert((await sw.getAttribute('aria-checked')) === 'true', 'switch on');
      await sw.click();
      await waitUntil(() => C.puts.length === 1, 'PUT off');
      assert(
        JSON.stringify(C.puts[0]) === JSON.stringify({ enabled: false, teamId: 28060 }),
        `PUT ${JSON.stringify(C.puts[0])}`,
      );
      await p.locator('[data-testid=alfie-captain-next][data-kind=off]').waitFor();
      await next.getByText('לא ישאל: הבחירה האוטומטית כבויה').waitFor();
      assert((await sw.getAttribute('aria-checked')) === 'false', 'switch off');
      await sw.click();
      await waitUntil(() => C.puts.length === 2, 'PUT on');
      assert(C.puts[1].enabled === true, 'PUT on');
      await p.locator('[data-testid=alfie-captain-next][data-kind=at]').waitFor();

      // Ask now (test): the confirm says fans are NOT notified; cancel sends nothing.
      await sec.getByTestId('alfie-captain-ask-now').click();
      const confirm = sec.getByTestId('alfie-captain-confirm');
      await confirm.getByText('האוהדים לא יקבלו התראה').waitFor();
      assert((await confirm.getAttribute('data-mode')) === 'test', 'test confirm');
      await confirm.getByRole('button', { name: 'ביטול' }).click();
      await confirm.waitFor({ state: 'detached' });
      assert(C.posts.length === 0, 'cancel sends nothing');
      C.askNext.push({
        event: 15,
        status: 'picked',
        askedAt: new Date().toISOString(),
        answer: `${player.webName} is my captain for GW15 — great home fixture.`,
        playerId: player.id,
        playerName: `${player.webName} (${team.shortName})`,
        creditsBalance: 16,
        attempts: 1,
        error: null,
      });
      await sec.getByTestId('alfie-captain-ask-now').click();
      await sec.getByTestId('alfie-captain-confirm-yes').click();
      await confirm.getByText('שואלים את אלפי').waitFor();
      await waitUntil(() => C.posts.length === 1, 'POST ask');
      assert(
        JSON.stringify(C.posts[0]) === JSON.stringify({ notify: false }),
        `POST ${JSON.stringify(C.posts[0])}`,
      );
      const result = sec.getByTestId('alfie-captain-result');
      // The player name is isolated (FSI…PDI) inside the Hebrew sentence ("Alfie" is אלפי in Hebrew).
      await result
        .getByText(`אלפי בחר ב \u2068${player.webName} (${team.shortName})\u2069 למחזור 15.`, {
          exact: true,
        })
        .waitFor();
      await p.locator('[data-testid=alfie-captain-run][data-status=picked][data-event="15"]').waitFor();
      await run.getByText('נבחר', { exact: true }).waitFor();
      const row = run.getByTestId('alfie-captain-player');
      assert(Number(await row.getAttribute('data-player')) === player.id, 'matched player row');
      await row.getByText(player.webName, { exact: true }).waitFor();
      await row.getByText(team.shortName, { exact: true }).waitFor();
      await run.getByText('קרדיטים שנותרו: 16').waitFor();
      assert((await run.getByTestId('alfie-captain-error-text').count()) === 0, 'no error after a pick');
      await noHorizontalScroll(p, 'alfie captain section');
      await sec.scrollIntoViewIfNeeded();
      await p.waitForTimeout(300);
      await shot(p, 'admin-captain-he');
      if (shots) await sec.screenshot({ path: path.join(shots, 'admin-captain-section-he.png') });

      // Ask now and notify fans: its own confirm; a 409 (no GW ahead) explains itself.
      await sec.getByTestId('alfie-captain-ask-notify').click();
      await p.locator('[data-testid=alfie-captain-confirm][data-mode=notify]').waitFor();
      await confirm.getByText('ולשלוח לכל האוהדים').waitFor();
      C.askNext.push(409);
      await sec.getByTestId('alfie-captain-confirm-yes').click();
      await waitUntil(() => C.posts.length === 2, 'POST ask notify');
      assert(
        JSON.stringify(C.posts[1]) === JSON.stringify({ notify: true }),
        `POST ${JSON.stringify(C.posts[1])}`,
      );
      await sec.getByTestId('alfie-captain-ask-error').getByText('אין מחזור קרוב לשאול עליו.').waitFor();
      assert((await result.count()) === 0, 'no stale result after a 409');
      await p.locator('[data-testid=alfie-captain-run][data-status=picked]').waitFor(); // last run unchanged

      // No Team ID anywhere: Alfie picks out of all Premier League players (not tied to any team).
      assert((await sec.getByTestId('alfie-captain-advanced').count()) === 0, 'no Advanced toggle');
      assert((await sec.getByTestId('alfie-captain-team').count()) === 0, 'no Team ID field');
      assert((await sec.getByText('Team ID').count()) === 0, 'no Team ID wording');
      assert((await sec.getByText('מספר הקבוצה').count()) === 0, 'no team-number wording');
      assert(C.puts.length === 2, 'only the two switch PUTs');

      // The other statuses as the GET reports them: pending (not asked yet), manual (an admin's pick); no guest yet.
      C.state = {
        ...C.state,
        hasGuestToken: false,
        lastRun: {
          ...failedRun,
          event: 16,
          status: 'pending',
          askedAt: null,
          answer: null,
          error: null,
          creditsBalance: null,
          attempts: 0,
        },
      };
      await p.reload();
      await card.waitFor();
      await p.locator('[data-testid=alfie-captain-run][data-status=pending]').waitFor();
      await run.getByText('ממתין', { exact: true }).waitFor();
      await run.getByText('לא נשאל במחזור הזה.').waitFor();
      assert((await run.getByTestId('alfie-captain-credits').count()) === 0, 'unknown credits hidden');
      await sec.getByText('חשבון ה-FPL Lad של האפליקציה ייווצר בשאלה הראשונה.').waitFor();
      C.state = {
        ...C.state,
        hasGuestToken: true,
        lastRun: { ...failedRun, status: 'manual', error: null, answer: null, askedAt: null },
      };
      await p.reload();
      await p.locator('[data-testid=alfie-captain-run][data-status=manual]').waitFor();
      await run.getByText('בחירת אדמין', { exact: true }).waitFor();
      // Never run, season over.
      C.state = { ...C.state, lastRun: null, nextAskAt: null };
      await p.reload();
      await p.locator('[data-testid=alfie-captain-run][data-status=none]').waitFor();
      await p.locator('[data-testid=alfie-captain-next][data-kind=none]').waitFor();
      await ctx.close();

      // English (LTR), dark: the same section, translated.
      const { ctx: en } = await alfieContext(browser, {
        assistant: alfieConfig(),
        token: adminToken,
        locale: 'en',
        theme: 'dark',
      });
      C.state = {
        ...C.state,
        nextAskAt,
        lastRun: {
          event: 15,
          status: 'picked',
          askedAt,
          answer: `${player.webName} is my captain for GW15.`,
          playerId: player.id,
          playerName: `${player.webName} (${team.shortName})`,
          creditsBalance: 16,
          attempts: 1,
          error: null,
        },
      };
      await en.route(
        (u) => u.origin === API && u.pathname === '/v1/admin/fpl-lad-captain',
        (r) => r.fulfill(json(C.state)),
      );
      const pe = await en.newPage();
      watch(pe, 'alfie-captain-en');
      await pe.goto(`${WEB}/admin/`);
      const cardEn = await openCard(pe, 'settings.assistant');
      const secEn = cardEn.getByTestId('alfie-captain');
      await secEn.getByText("Alfie's captain pick (automatic)").waitFor();
      await secEn
        .getByText('among all Premier League players (not tied to any team)', { exact: false })
        .waitFor();
      assert((await secEn.getByText('Team ID').count()) === 0, 'no Team ID wording (en)');
      await secEn.getByText(`Asks at ${short(nextAskAt)}`).waitFor();
      await secEn.getByText('Last run: GW15').waitFor();
      await secEn.getByText('Picked', { exact: true }).waitFor();
      await secEn.getByRole('button', { name: 'Ask now and notify fans' }).waitFor();
      assert((await pe.evaluate(() => document.documentElement.dir)) === 'ltr', 'English is LTR');
      await noHorizontalScroll(pe, 'alfie captain section (en)');
      if (shots) {
        await secEn.scrollIntoViewIfNeeded();
        await secEn.screenshot({ path: path.join(shots, 'admin-captain-section-en-dark.png') });
      }
      await en.close();

      // Hebrew, dark: the same section (screenshots only).
      if (shots) {
        const { ctx: heDark } = await alfieContext(browser, {
          assistant: alfieConfig(),
          token: adminToken,
          theme: 'dark',
        });
        await heDark.route(
          (u) => u.origin === API && u.pathname === '/v1/admin/fpl-lad-captain',
          (r) => r.fulfill(json(C.state)),
        );
        const ph = await heDark.newPage();
        watch(ph, 'alfie-captain-he-dark');
        await ph.goto(`${WEB}/admin/`);
        const secHe = (await openCard(ph, 'settings.assistant')).getByTestId('alfie-captain');
        await secHe.getByText('מכל שחקני הפרמייר ליג', { exact: false }).waitFor();
        await secHe.getByText('הריצה האחרונה: מחזור 15').waitFor();
        await noHorizontalScroll(ph, 'alfie captain section (he dark)');
        await secHe.scrollIntoViewIfNeeded();
        await ph.waitForTimeout(300);
        await shot(ph, 'admin-captain-he-dark');
        await secHe.screenshot({ path: path.join(shots, 'admin-captain-section-he-dark.png') });
        await heDark.close();
      }
    },
  );

  if (shots) {
    await step('Ask Alfie: screenshots (Mini League he/dark)', async () => {
      const { ctx } = await alfieContext(browser, {
        assistant: alfieConfig(),
        token: fanToken,
        theme: 'dark',
        join: true,
      });
      const p = await ctx.newPage();
      watch(p, 'alfie-shots');
      await p.goto(`${WEB}/table/`);
      await p.getByTestId('join-league').waitFor();
      await launcher(p).waitFor();
      await p.waitForTimeout(600);
      await shot(p, 'launcher-table-he-dark');
      await ctx.close();
    });
  }
}

// ---------- database outage ----------
// The database is down (e.g. the hosting quota ran out): DB-backed routes answer 503 upstream_unavailable
// "Database temporarily unavailable" while the FPL-backed ones (bootstrap, entries, picks, live, fixtures, the league
// tables and /v1/config via their fallbacks) keep working. The app must stay useful and never sign anyone out.

/** DB-backed API routes (everything but FPL data, the league tables and the config). */
const DB_ROUTE =
  /^\/v1\/(me|news|community|captain-battle|uploads|push|league\/(roundup|season-captains|position|avatars|captain-vote))(\/|$)/;
const DB_DOWN_BODY = JSON.stringify({
  error: { code: 'upstream_unavailable', message: 'Database temporarily unavailable' },
});

/** Makes the DB-backed routes 503 (CORS preflights still reach the real API) and `/health` say `db: down`. */
async function dbOutage(target, hits = []) {
  await target.route(
    (u) => u.origin === API && DB_ROUTE.test(u.pathname),
    (r) => {
      if (r.request().method() === 'OPTIONS') return r.fallback();
      hits.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`);
      return r.fulfill({
        status: 503,
        headers: {
          'access-control-allow-origin': WEB,
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'retry-after': '30',
          'access-control-expose-headers': 'retry-after',
        },
        body: DB_DOWN_BODY,
      });
    },
  );
  await target.route(`${API}/health`, (r) =>
    r.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, fpl: 'ok', db: 'down' }),
    }),
  );
  return hits;
}

/** Like watch(), but the 503s the outage answers on purpose are expected resource loads. */
function watchOutage(page, tag) {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    if (/Failed to load resource: the server responded with a status of (4\d\d|503)/.test(text)) return;
    if (/resources\.premierleague\.com|fantasy\.premierleague\.com/.test(m.location().url)) return;
    if (/does not support the Push API in incognito mode/.test(text)) return;
    consoleErrors.push(`${tag}: ${text}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`${tag}: ${e.message}`));
}

async function outageJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const shots = process.env.E2E_OUTAGE_SHOTS;
  const shot = async (p, name) => {
    if (shots) await p.screenshot({ path: path.join(shots, `${name}.png`) });
  };
  const ctx = await newContext(browser);
  await ctx.addInitScript((tok) => {
    if (!globalThis.sessionStorage.getItem('e2e-init')) {
      globalThis.localStorage.setItem('fant.token', tok);
      globalThis.sessionStorage.setItem('e2e-init', '1');
    }
  }, token);
  const p = await ctx.newPage();
  watchOutage(p, 'outage');
  const banner = p.getByTestId('outage-banner');
  const pitch = p.getByTestId('pitch-player');

  await step(
    'DB outage: a signed-in fan stays signed in after reload and My Team shows the squad',
    async () => {
      // Healthy first: News and My Team load and are kept on the device.
      await p.goto(`${WEB}/news/`);
      await p.locator('[data-testid=news-card]').first().waitFor();
      await p.goto(`${WEB}/my-team/`);
      await pitch.first().waitFor();
      await p.waitForFunction(() =>
        (globalThis.localStorage.getItem('fant.queryCache') ?? '').includes('"me"'),
      );
      await p.waitForFunction(() => globalThis.localStorage.getItem('fant.last.me') !== null);

      const hits = await dbOutage(p);
      await p.reload();
      await pitch.first().waitFor();
      assert(
        (await pitch.count()) === 15,
        `the squad from the FPL endpoints: ${await pitch.count()} players`,
      );
      // The /v1/me revalidation (after first paint) gets the 503: the banner comes up, nobody is signed out.
      await banner.getByText('חלק מהתכונות לא זמינות זמנית. הקבוצה, הטבלה והלייב ממשיכים לעבוד.').waitFor({
        timeout: 15_000,
      });
      await sleep(4_000); // room for any retry
      const meCalls = hits.filter((h) => h === 'GET /v1/me').length;
      assert(meCalls >= 1 && meCalls <= 2, `GET /v1/me retried at most once, got ${meCalls}`);
      assert(p.url().endsWith('/my-team/'), `still on My Team: ${p.url()}`);
      assert(
        (await p.evaluate(() => globalThis.localStorage.getItem('fant.token'))) === token,
        'the token is kept on a 503',
      );
      const alerts = await p.locator('main [role=alert]').allInnerTexts();
      assert(alerts.length === 0, `no error state on My Team: ${JSON.stringify(alerts)}`);
      await pitch.first().waitFor();
      assert((await p.getByTestId('waking-notice').count()) === 0, 'no "waking up the server" for an outage');
      await noHorizontalScroll(p, 'my-team outage banner');
      // The banner sits in the shell (under the header), above the content — never over the tab bar.
      const geo = await p.evaluate(() => {
        const b = document.querySelector('[data-testid=outage-banner]').getBoundingClientRect();
        const tab = document.querySelector('[data-tab-bar]').getBoundingClientRect();
        const head = document.querySelector('header').getBoundingClientRect();
        return { bTop: b.top, bBottom: b.bottom, tabTop: tab.top, headBottom: head.bottom };
      });
      assert(
        geo.bTop >= geo.headBottom - 1 && geo.bBottom < geo.tabTop,
        `banner placement ${JSON.stringify(geo)}`,
      );
      await p.waitForTimeout(400);
      await shot(p, 'my-team-outage-he');
      // Profile still opens from the cached account.
      await p.goto(`${WEB}/profile/`);
      await p.getByText('E2E Tester').first().waitFor();
      assert((await p.locator('main [role=alert]').count()) === 0, 'Profile renders from the cached me');
    },
  );

  await step('DB outage: News shows the cached items (no endless spinner) under the banner', async () => {
    await p.goto(`${WEB}/news/`);
    await p.locator('[data-testid=news-card][data-source=podcast]').first().waitFor();
    await banner.waitFor({ timeout: 15_000 });
    await sleep(3_000); // the feed's revalidation fails (503, one retry) — the cached cards stay
    assert(
      (await p.locator('[data-testid=news-card][data-source=podcast]').count()) === 3,
      'the 3 cached episodes stay on screen',
    );
    assert((await p.locator('main [aria-busy=true]').count()) === 0, 'no skeleton / spinner left');
    assert((await p.locator('main [role=alert]').count()) === 0, 'no error state over cached News');
    await noHorizontalScroll(p, 'news outage banner');
    await p.waitForTimeout(400);
    await shot(p, 'news-outage-he');
  });

  await step('DB outage: posting shows the "temporarily unavailable" toast', async () => {
    await p.goto(`${WEB}/community/`);
    await p.getByTestId('composer-open').click();
    await p.locator('dialog[open] [data-testid=composer]').waitFor();
    await p.getByLabel('הטקסט של הפוסט').fill('פוסט בזמן תקלה');
    await p.getByTestId('composer-submit').click();
    const msg = 'לא זמין זמנית. נחזור בקרוב — נסו שוב מאוחר יותר.';
    // In the composer (a modal sheet) and as the app-wide toast once it is closed.
    await p.locator('dialog[open] [role=alert]').getByText(msg, { exact: true }).waitFor();
    await p.keyboard.press('Escape');
    await p.locator('dialog[open]').waitFor({ state: 'detached' });
    await p
      .locator('body > div [role=alert], [role=alert]')
      .getByText(msg, { exact: true })
      .first()
      .waitFor();
    await shot(p, 'community-post-outage-he');
  });

  await step(
    'DB outage after a deploy (device cache emptied): My Team comes from the last good me',
    async () => {
      await p.evaluate(() => globalThis.localStorage.removeItem('fant.queryCache'));
      await p.goto(`${WEB}/my-team/`);
      await pitch.first().waitFor({ timeout: 15_000 });
      assert((await pitch.count()) === 15, 'the squad');
      assert((await p.locator('main [role=alert]').count()) === 0, 'no error state');
    },
  );

  await step(
    'DB outage on the first start of a new build: me is carried over from the old build cache',
    async () => {
      // The previous build only kept `me` in its query cache (another buster, no fant.last.me yet).
      const me = await (
        await globalThis.fetch(`${API}/v1/me`, { headers: { authorization: `Bearer ${token}` } })
      ).json();
      const oldCache = JSON.stringify({
        buster: 'an-older-build',
        timestamp: Date.now() - 60_000,
        clientState: {
          mutations: [],
          queries: [
            {
              queryKey: ['me'],
              queryHash: '["me"]',
              state: { data: me, status: 'success', dataUpdatedAt: Date.now() - 60_000, fetchStatus: 'idle' },
            },
          ],
        },
      });
      const old = await newContext(browser);
      await old.addInitScript(
        ([tok, cache]) => {
          if (globalThis.sessionStorage.getItem('e2e-init')) return;
          globalThis.sessionStorage.setItem('e2e-init', '1');
          globalThis.localStorage.setItem('fant.token', tok);
          globalThis.localStorage.setItem('fant.queryCache', cache);
        },
        [token, oldCache],
      );
      await dbOutage(old);
      const o = await old.newPage();
      watchOutage(o, 'outage-old-build');
      await o.goto(`${WEB}/my-team/`);
      await o.getByTestId('pitch-player').first().waitFor({ timeout: 15_000 });
      assert((await o.getByTestId('pitch-player').count()) === 15, 'the squad');
      assert(
        (await o.locator('main [role=alert], main [data-outage]').count()) === 0,
        'no error / outage state',
      );
      assert(
        (await o.evaluate(() => globalThis.localStorage.getItem('fant.last.me'))) !== null,
        'the last good me is now kept apart',
      );
      await old.close();
    },
  );

  await step(
    'DB outage on a device with nothing cached: News shows "temporarily unavailable" fast',
    async () => {
      const cold = await newContext(browser);
      await cold.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
      await dbOutage(cold);
      const c = await cold.newPage();
      watchOutage(c, 'outage-cold');
      const t0 = Date.now();
      await c.goto(`${WEB}/news/`);
      await c.locator('main [data-outage]').getByText('לא זמין זמנית').waitFor({ timeout: 10_000 });
      log(`  outage state after ${Date.now() - t0} ms`);
      assert((await c.getByTestId('waking-notice').count()) === 0, 'no "waking up" notice');
      await c.getByTestId('outage-banner').waitFor();
      assert(c.url().endsWith('/news/'), 'still signed in');
      await cold.close();
    },
  );

  await step('DB outage banner in English / dark (LTR, theme tokens)', async () => {
    await p.evaluate(() => {
      globalThis.localStorage.setItem('fant.locale', 'en');
      globalThis.localStorage.setItem('fant.theme', 'dark');
    });
    await p.goto(`${WEB}/my-team/`);
    await pitch.first().waitFor();
    await banner
      .getByText(
        'Some features are temporarily unavailable. My Team, the table and live scores keep working.',
      )
      .waitFor({ timeout: 15_000 });
    assert((await p.evaluate(() => document.documentElement.dir)) === 'ltr', 'LTR in English');
    await noHorizontalScroll(p, 'outage banner en');
    await p.waitForTimeout(400);
    await shot(p, 'my-team-outage-en-dark');
    await p.evaluate(() => {
      globalThis.localStorage.setItem('fant.locale', 'he');
      globalThis.localStorage.setItem('fant.theme', 'light');
    });
  });

  await step('DB outage: the banner is dismissible for the session', async () => {
    await p.goto(`${WEB}/table/`);
    await banner.waitFor({ timeout: 15_000 });
    await banner.getByRole('button', { name: 'סגירת ההודעה' }).click();
    await banner.waitFor({ state: 'detached' });
    await p.goto(`${WEB}/news/`);
    await p.locator('[data-testid=news-card]').first().waitFor();
    await sleep(3_000);
    assert((await banner.count()) === 0, 'stays dismissed in this session');
  });

  await step('the database is back: the banner goes away by itself', async () => {
    await p.evaluate(() => globalThis.sessionStorage.removeItem('fant.outage.dismissed'));
    await p.reload();
    await banner.waitFor({ timeout: 15_000 });
    await p.unrouteAll({ behavior: 'ignoreErrors' });
    await p.getByRole('button', { name: 'רענון' }).first().click();
    await banner.waitFor({ state: 'detached', timeout: 15_000 });
  });

  await step(
    'the database is back: what failed meanwhile reloads by itself (no "try again" tap)',
    async () => {
      await dbOutage(p);
      await p.goto(`${WEB}/community/`);
      await p.locator('main [data-outage]').waitFor({ timeout: 15_000 });
      await banner.waitFor({ timeout: 15_000 });
      // Back: the banner's /health poll (every 60 s) sees `db: ok`, hides it, and the Community feed reloads.
      await p.unrouteAll({ behavior: 'ignoreErrors' });
      await p.route(`${API}/health`, (r) =>
        r.fulfill({
          status: 200,
          headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true, fpl: 'ok', db: 'ok' }),
        }),
      );
      await banner.waitFor({ state: 'detached', timeout: 80_000 });
      await p.locator('main [data-outage]').waitFor({ state: 'detached', timeout: 15_000 });
      await p.getByTestId('composer-open').waitFor();
      await p.unrouteAll({ behavior: 'ignoreErrors' });
    },
  );

  await step('a real 401 still signs out', async () => {
    await p.route(
      (u) => u.origin === API && u.pathname === '/v1/me',
      (r) =>
        r.request().method() === 'OPTIONS'
          ? r.fallback()
          : r.fulfill({
              status: 401,
              headers: { 'access-control-allow-origin': WEB, 'content-type': 'application/json' },
              body: JSON.stringify({ error: { code: 'unauthorized', message: 'Session expired' } }),
            }),
    );
    await p.goto(`${WEB}/my-team/`);
    await p.waitForURL('**/onboarding/', { timeout: 15_000 });
    assert(
      (await p.evaluate(() => globalThis.localStorage.getItem('fant.token'))) === null,
      'the token is cleared on 401',
    );
    assert(
      (await p.evaluate(() => globalThis.localStorage.getItem('fant.last.me'))) === null,
      'the last good me is forgotten on sign-out',
    );
  });

  await ctx.close();
}

// ---------- launch splash (app/bootSplash.ts) ----------
/** The splash's state as rendered: shown or not, its colours, the credit's text and direction. */
async function splashState(p) {
  return p.evaluate(() => {
    const el = document.getElementById('boot-splash');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const credit = el.querySelector('.bs-credit');
    const root = getComputedStyle(document.documentElement);
    return {
      visible: cs.visibility === 'visible' && Number(cs.opacity) > 0,
      bg: cs.backgroundColor,
      ink: cs.color,
      splashBg: root.getPropertyValue('--splash-bg').trim(),
      theme: document.documentElement.dataset.theme,
      credit: credit?.textContent ?? null,
      creditDir: credit ? getComputedStyle(credit).direction : null,
      pageDir: document.documentElement.dir,
      credRect: credit?.getBoundingClientRect().bottom ?? 0,
      vh: globalThis.innerHeight,
    };
  });
}

/**
 * The launch splash is up (and takes every tap) until the app has loaded its first screen: ≥ 1.8 s and ≤ 4.5 s
 * after navigation start (app/bootSplash.ts). Journeys that tap right after a page load wait for it here.
 */
async function booted(p, timeout = 10_000) {
  await p.waitForFunction(() => document.documentElement.hasAttribute('data-booted'), null, { timeout });
}

/** `#c7efd5` → `rgb(199, 239, 213)` (computed colours). */
function rgbOf(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

async function splashJourneys(browser, userPage) {
  const token = await userPage.evaluate(() => globalThis.localStorage.getItem('fant.token'));
  const shots = process.env.E2E_SPLASH_SHOTS;

  await step('launch splash: in the static HTML of every page, credit left-to-right', async () => {
    for (const route of ['/', '/news/', '/community/', '/onboarding/', '/admin/']) {
      const html = await (await globalThis.fetch(`${WEB}${route}`)).text();
      const at = html.indexOf('<div id="boot-splash" aria-hidden="true">');
      assert(at > 0, `${route}: no splash in the HTML`);
      const splash = html.slice(at, html.indexOf('</div></div>', at));
      assert(splash.includes('src="/brand/logo-320.png"'), `${route}: splash logo`);
      assert(splash.includes('פנטזיונרים'), `${route}: splash name`);
      assert(
        /<div class="bs-credit" dir="ltr" lang="en">App by Roey Deljou<\/div>/.test(html.slice(at)),
        `${route}: LTR credit`,
      );
      assert(/<style>#boot-splash\{/.test(html), `${route}: inline splash CSS in <head>`);
    }
    const html = await (await globalThis.fetch(`${WEB}/news/`)).text();
    assert(
      (html.match(/rel="apple-touch-startup-image"/g) ?? []).length >= 20,
      'iPhone launch images linked in <head>',
    );
  });

  // [system scheme, stored fant.theme, expected theme]
  for (const [scheme, pref, theme] of [
    ['light', null, 'light'],
    ['dark', null, 'dark'],
    ['light', 'dark', 'dark'], // the app's own setting wins over the system
  ]) {
    await step(
      `launch splash: first paint, gone once the app is up (${theme}, system ${scheme})`,
      async () => {
        const ctx = await newContext(browser, { colorScheme: scheme });
        await ctx.addInitScript(
          ([tok, th]) => {
            globalThis.localStorage.setItem('fant.token', tok);
            if (th) globalThis.localStorage.setItem('fant.theme', th);
          },
          [token, pref],
        );
        // Hold the app's JavaScript back: what's on screen is the first paint of the static HTML.
        let release;
        const gate = new Promise((r) => (release = r));
        await ctx.route(/\/_next\/static\/chunks\/.*\.js$/, async (r) => {
          await gate;
          await r.continue();
        });
        const p = await ctx.newPage();
        watch(p, `splash-${theme}`);
        await p.goto(`${WEB}/news/`, { waitUntil: 'domcontentloaded' });
        await p.waitForFunction(() => document.querySelector('#boot-splash img')?.complete === true);
        const first = await splashState(p);
        assert(first?.visible, `splash shown before the app runs: ${JSON.stringify(first)}`);
        assert(first.theme === theme, `theme ${first.theme}, expected ${theme}`);
        assert(
          first.bg === rgbOf(first.splashBg),
          `splash background ${first.bg} is --splash-bg ${first.splashBg}`,
        );
        assert(first.bg === rgbOf(theme === 'dark' ? '#150a1f' : '#c7efd5'), `splash background ${first.bg}`);
        assert(first.ink === rgbOf(theme === 'dark' ? '#c7efd5' : '#3d185b'), `splash text ${first.ink}`);
        assert(first.credit === 'App by Roey Deljou', `credit: ${first.credit}`);
        assert(
          first.creditDir === 'ltr' && first.pageDir === 'rtl',
          `credit ${first.creditDir} on ${first.pageDir}`,
        );
        assert(first.credRect <= first.vh - 42 + 0.5, `credit sits above the bottom edge: ${first.credRect}`);
        await noHorizontalScroll(p, `splash ${theme}`);
        if (shots && pref === null) {
          await p.evaluate(() => document.fonts.ready);
          await p.screenshot({ path: `${shots}/splash-${theme}.png` });
        }
        release();
        await p.waitForFunction(() => document.documentElement.hasAttribute('data-booted'), null, {
          timeout: 15_000,
        });
        await p.waitForFunction(
          () => getComputedStyle(document.getElementById('boot-splash')).visibility === 'hidden',
          null,
          { timeout: 2_000 },
        );
        // The app underneath is usable: the tab bar takes the tap, not the (hidden) splash.
        await p.getByRole('link', { name: 'קהילה' }).first().click({ timeout: 5_000 });
        await p.waitForURL('**/community/');
        await ctx.close();
      },
    );
  }

  /** A page with the token whose `__bootedAt` is the `performance.now()` when `data-booted` was set. */
  const timedPage = async (opts = {}, tag = 'splash-timing') => {
    const ctx = await newContext(browser, opts);
    await ctx.addInitScript((tok) => {
      globalThis.localStorage.setItem('fant.token', tok);
      new MutationObserver((_, obs) => {
        if (!document.documentElement.hasAttribute('data-booted')) return;
        globalThis.__bootedAt = performance.now();
        obs.disconnect();
      }).observe(document, { attributes: true, subtree: true, attributeFilter: ['data-booted'] }); // before <html> exists
    }, token);
    const p = await ctx.newPage();
    watch(p, tag);
    return { ctx, p };
  };
  const bootedAt = async (p, timeout = 10_000) => {
    await booted(p, timeout);
    return p.evaluate(() => globalThis.__bootedAt);
  };
  const splashVisible = (p) =>
    p.evaluate(() => getComputedStyle(document.getElementById('boot-splash')).visibility === 'visible');

  await step('launch splash: stays up for the minimum time on a fast load, then goes promptly', async () => {
    const { ctx, p } = await timedPage();
    await p.goto(`${WEB}/news/`);
    // The app renders and loads its data behind the splash.
    await p.locator('[data-testid=news-card]').first().waitFor({ state: 'attached' });
    const visibleAt = await p.evaluate(() => performance.now());
    if (visibleAt < 1_650) assert(await splashVisible(p), `splash still up at ${Math.round(visibleAt)} ms`);
    const at = await bootedAt(p);
    log(`  splash released at ${Math.round(at)} ms`);
    assert(at >= 1_700, `splash released at ${Math.round(at)} ms (minimum 1800)`);
    assert(at < 2_600, `ready app: splash released promptly after the minimum, got ${Math.round(at)} ms`);
    await p.waitForFunction(
      () => getComputedStyle(document.getElementById('boot-splash')).visibility === 'hidden',
      null,
      { timeout: 1_000 },
    );
    await ctx.close();
  });

  await step('launch splash: waits for the first screen\u2019s data (API answering in ~1.2 s)', async () => {
    const { ctx, p } = await timedPage();
    await slowApi(p, 1_200); // every call: `me`, then the screen's own queries
    await p.goto(`${WEB}/news/`, { waitUntil: 'domcontentloaded' });
    const at = await bootedAt(p);
    log(`  splash released at ${Math.round(at)} ms`);
    assert(
      at >= 2_000 && at < 4_400,
      `splash released at ${Math.round(at)} ms, after the data (not the cap)`,
    );
    assert((await p.locator('[data-testid=news-card]').count()) > 0, 'the feed is on screen when it goes');
    await ctx.close();
  });

  await step('launch splash: a slow API never holds it past ~4.5 s', async () => {
    const { ctx, p } = await timedPage();
    await slowApi(p, 15_000);
    await p.goto(`${WEB}/news/`, { waitUntil: 'domcontentloaded' });
    const at = await bootedAt(p);
    log(`  splash released at ${Math.round(at)} ms`);
    assert(at >= 4_450 && at <= 4_700, `splash released at ${Math.round(at)} ms (cap 4500)`);
    await p.waitForFunction(
      () => getComputedStyle(document.getElementById('boot-splash')).visibility === 'hidden',
      null,
      { timeout: 500 },
    );
    await ctx.close();
  });

  await step('launch splash: reduced motion still shows it for the minimum, without a fade', async () => {
    const { ctx, p } = await timedPage({ reducedMotion: 'reduce' });
    await p.goto(`${WEB}/news/`);
    const at = await bootedAt(p);
    log(`  splash released at ${Math.round(at)} ms`);
    assert(at >= 1_700, `splash released at ${Math.round(at)} ms (minimum 1800)`);
    const st = await p.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('boot-splash'));
      return { visibility: cs.visibility, transition: cs.transitionDuration };
    });
    assert(
      st.visibility === 'hidden' && parseFloat(st.transition) < 0.01,
      `hidden at once, no fade: ${JSON.stringify(st)}`,
    );
    await ctx.close();
  });

  await step('launch splash: a back/forward-cache restore never shows it (no minimum)', async () => {
    // Playwright's Chromium runs with the back/forward cache off, so the restore's `pageshow` is dispatched
    // directly while the splash is still up.
    const { ctx, p } = await timedPage();
    await p.goto(`${WEB}/news/`);
    await p.locator('[data-testid=news-card]').first().waitFor({ state: 'attached' });
    const now = await p.evaluate(() => performance.now());
    assert(now < 1_700, `still inside the minimum (${Math.round(now)} ms)`);
    await p.evaluate(() =>
      globalThis.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
    );
    const at = await bootedAt(p, 200);
    assert(at < 1_750, `hidden on the restore at ${Math.round(at)} ms`);
    // A normal (non-persisted) pageshow, i.e. the first load, never shortcuts the minimum: covered above.
    await ctx.close();
  });

  await step('launch splash: never shown again on in-app navigation', async () => {
    const ctx = await newContext(browser);
    await ctx.addInitScript((tok) => globalThis.localStorage.setItem('fant.token', tok), token);
    const p = await ctx.newPage();
    watch(p, 'splash-nav');
    await p.goto(`${WEB}/news/`);
    await p.waitForFunction(
      () => getComputedStyle(document.getElementById('boot-splash')).visibility === 'hidden',
    );
    // Every frame from here on: was the splash ever painted?
    await p.evaluate(() => {
      globalThis.__splashSeen = 0;
      const tick = () => {
        const cs = getComputedStyle(document.getElementById('boot-splash'));
        if (cs.visibility !== 'hidden' || Number(cs.opacity) > 0) globalThis.__splashSeen++;
        globalThis.requestAnimationFrame(tick);
      };
      globalThis.requestAnimationFrame(tick);
    });
    for (const [name, url] of [
      ['קהילה', '**/community/'],
      ['מיני ליג', '**/table/'],
      ['חדשות', '**/news/'],
    ]) {
      await p.getByRole('link', { name }).first().click();
      await p.waitForURL(url);
    }
    await p.getByRole('link', { name: 'פרופיל והגדרות' }).click();
    await p.waitForURL('**/profile/');
    await p.waitForTimeout(300);
    const seen = await p.evaluate(() => globalThis.__splashSeen);
    assert(seen === 0, `splash painted on ${seen} frames during in-app navigation`);
    await ctx.close();
  });
}

// ---------- main ----------
let api = null;
let web = null;
let webCdn = null;
let browser = null;
let failed = false;
try {
  resetDatabase();
  if (!process.env.E2E_SKIP_DB_RESET) seedNews();
  buildWeb();
  buildWeb(CDN_DIST, { FANT_CDN_JSON: '1' });
  api = startApi();
  web = await startStatic();
  webCdn = await startStatic(CDN_DIST, WEB_CDN_PORT, true);
  await waitFor(`${API}/health`, 60_000);
  browser = await chromium.launch({ headless: !process.env.E2E_HEADED });
  globalThis.__browser = browser;
  await journeys(browser);
} catch (e) {
  failed = true;
  if (!results.some((r) => !r.ok)) log('setup failed:', e instanceof Error ? e.message : e);
} finally {
  await browser?.close();
  web?.close();
  webCdn?.close();
  rmSync(MEDIA_DIR, { recursive: true, force: true });
  if (api?.pid) {
    try {
      process.kill(-api.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

if (consoleErrors.length) {
  failed = true;
  log('unexpected console errors:\n  ' + consoleErrors.join('\n  '));
}
const passed = results.filter((r) => r.ok).length;
log(`${passed}/${results.length} journeys passed${failed ? ' — FAILED' : ''}`);
process.exit(failed ? 1 : 0);
