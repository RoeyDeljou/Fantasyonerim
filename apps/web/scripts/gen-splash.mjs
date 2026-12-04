// Generates the installed iPhone app's launch images (public/splash/*.png) from the app's own launch splash.
//
//   npm run build -w @fant/web && npm run splash -w @fant/web      (outputs are committed)
//
// Every `<link rel="apple-touch-startup-image">` of the built home page (app/layout.tsx ← app/bootSplash.ts) is
// rendered by Playwright Chromium at its screen size, pixel ratio and colour scheme: the built page is served with
// the app's JavaScript held back, so what is captured is exactly the splash of the first paint (reduced motion:
// static dots). Then the PNG is palette-quantized with sharp to keep each file small.
//
// Needs the static export (default `out/`, or pass another dir) and Playwright (globally installed, like e2e).
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright'); // globally installed; not a dependency of the repo

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(WEB_DIR, process.argv[2] ?? 'out');
const PUBLIC = path.join(WEB_DIR, 'public');
const print = (line) => process.stdout.write(`${line}\n`);

const indexHtml = path.join(out, 'index.html');
if (!existsSync(indexHtml)) {
  console.error(`gen-splash: no static export in ${out} (run the build first)`);
  process.exit(1);
}

/** The launch-image links of the built page: file + the screen they are for. */
function startupLinks(html) {
  const links = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/g)) {
    if (!/rel="apple-touch-startup-image"/.test(tag)) continue;
    const href = tag.match(/href="([^"]+)"/)?.[1];
    const media = tag.match(/media="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&');
    const num = (re) => Number(media?.match(re)?.[1]);
    const link = {
      href,
      width: num(/device-width:\s*(\d+)px/),
      height: num(/device-height:\s*(\d+)px/),
      dpr: num(/-webkit-device-pixel-ratio:\s*(\d+)/),
      scheme: media?.match(/prefers-color-scheme:\s*(light|dark)/)?.[1],
    };
    if (!href?.startsWith('/splash/') || !link.width || !link.height || !link.dpr || !link.scheme)
      throw new Error(`gen-splash: unexpected startup-image link ${tag}`);
    links.push(link);
  }
  if (links.length === 0)
    throw new Error('gen-splash: the built page has no apple-touch-startup-image links');
  return links;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

/** The export, served as the static host would (trailing-slash routes → index.html). */
function serve() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let file = path.join(out, decodeURIComponent(url.pathname));
    if (!file.startsWith(out)) return void res.writeHead(403).end();
    if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
    try {
      const body = await readFile(file);
      res
        .writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' })
        .end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const links = startupLinks(readFileSync(indexHtml, 'utf8'));
const server = await serve();
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
await mkdir(path.join(PUBLIC, 'splash'), { recursive: true });
let total = 0;
try {
  for (const l of links) {
    const ctx = await browser.newContext({
      viewport: { width: l.width, height: l.height },
      deviceScaleFactor: l.dpr,
      colorScheme: l.scheme, // empty storage: the app's theme follows the system (BOOT_SCRIPT)
      reducedMotion: 'reduce', // static dots
      locale: 'he-IL',
    });
    // Only the export itself; the app's JavaScript is held back so the splash stays up (the inline boot scripts
    // still run: theme + language on <html>).
    await ctx.route(
      () => true,
      (r) => {
        const u = new URL(r.request().url());
        if (u.origin !== origin || /^\/_next\/.*\.js$/.test(u.pathname)) return r.abort();
        return r.continue();
      },
    );
    const page = await ctx.newPage();
    await page.goto(`${origin}/`, { waitUntil: 'load' });
    await page.evaluate(async () => {
      await globalThis.document.fonts.ready;
      const img = globalThis.document.querySelector('#boot-splash img');
      if (img && !img.complete) await new Promise((r) => img.addEventListener('load', r, { once: true }));
    });
    const raw = await page.screenshot({ type: 'png' });
    await ctx.close();
    const png = await sharp(raw)
      .png({ palette: true, colours: 256, compressionLevel: 9, effort: 10 })
      .toBuffer();
    const meta = await sharp(png).metadata();
    const expected = [l.width * l.dpr, l.height * l.dpr];
    if (meta.width !== expected[0] || meta.height !== expected[1])
      throw new Error(
        `gen-splash: ${l.href} is ${meta.width}×${meta.height}, expected ${expected.join('×')}`,
      );
    await writeFile(path.join(PUBLIC, l.href), png);
    total += png.length;
    print(`${l.href}  ${meta.width}×${meta.height}  ${(png.length / 1024).toFixed(1)} KB`);
  }
} finally {
  await browser.close();
  server.close();
}
print(`${links.length} launch images, ${(total / 1024).toFixed(0)} KB total`);
