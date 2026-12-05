/**
 * The launch splash (app/layout.tsx): the round logo, the app's name, three pulsing dots and the "App by" credit,
 * full screen, on the very first paint of a page load — before any JavaScript has run.
 *
 * It is plain HTML + the CSS below, inlined in the static HTML: no client JS ships for it. Its colours are the
 * `--splash-*` tokens of theme.css (the stylesheet is render-blocking, so they exist at first paint): light = mint
 * with purple text, dark = the purple canvas with mint text. `data-theme` / `lang` on <html> come from BOOT_SCRIPT
 * (lib/prefs.ts), so it follows the app's own theme and language settings.
 *
 * Hiding it: the app sets `data-booted` on <html> (app/providers.tsx; timing: app/splashTiming.ts) — a short fade,
 * then `visibility: hidden` (React owns the node, so it stays in the DOM). The app hydrates and loads its data
 * behind it; the splash stays up at least SPLASH_MIN_MS from navigation start (the owner wants it seen on every
 * open, with its animation and credit), then until the first screen's queries have settled, but never past
 * SPLASH_MAX_MS (a slow API never holds it). The root layout survives client navigations, so it never shows again
 * until the next page load; a back/forward-cache restore hides it at once. If the app never boots (a chunk failed
 * to load…), the CSS hides it on its own after SAFETY_MS so the static page underneath is still reachable. Reduced
 * motion: no pulse, no fade (the minimum still applies).
 *
 * The installed iPhone app shows a launch image before the page exists: public/splash/*.png, drawn from this same
 * splash by scripts/gen-splash.mjs (STARTUP_DEVICES below lists the screens; the links are in app/layout.tsx).
 */

/** The DOM id of the splash element. */
export const BOOT_SPLASH_ID = 'boot-splash';

/** The owner's credit at the bottom of the splash: a signature (a person's name), identical in every language. */
export const BOOT_SPLASH_CREDIT = 'App by Roey Deljou';

/** Hide even if the app never says it booted (> SPLASH_MAX_MS, app/splashTiming.ts). */
const SAFETY_MS = 8000;
/** The fade-out once the app is up. */
const FADE_MS = 220;

const S = `#${BOOT_SPLASH_ID}`;
export const BOOT_SPLASH_CSS = [
  `${S}{position:fixed;inset:0;z-index:100;display:flex;flex-direction:column;align-items:center;justify-content:center;background:var(--splash-bg);color:var(--splash-ink);user-select:none;-webkit-user-select:none;animation:bs-gone 0s ${SAFETY_MS}ms forwards}`,
  `:root[data-booted] ${S}{opacity:0;visibility:hidden;pointer-events:none;transition:opacity ${FADE_MS}ms ease-out,visibility 0s linear ${FADE_MS}ms}`,
  `@keyframes bs-gone{to{opacity:0;visibility:hidden}}`,
  `${S} .bs-logo{display:block;width:168px;height:168px;max-width:none;border-radius:50%;box-shadow:var(--splash-shadow)}`,
  `${S} .bs-name{margin-top:22px;font-size:30px;line-height:1.25;font-weight:800;letter-spacing:.2px}`,
  `${S} .bs-en,:root[lang='en'] ${S} .bs-he{display:none}`,
  `:root[lang='en'] ${S} .bs-en{display:inline}`,
  `${S} .bs-dots{display:flex;gap:7px;margin-top:22px}`,
  `${S} .bs-dots i{width:8px;height:8px;border-radius:50%;background:currentColor;opacity:.35;animation:bs-pulse 1.2s ease-in-out infinite}`,
  `${S} .bs-dots i:nth-child(2){opacity:.6;animation-delay:.2s}`,
  `${S} .bs-dots i:nth-child(3){opacity:.9;animation-delay:.4s}`,
  // Once booted the splash is hidden: stop the dots so nothing keeps animating (battery / CPU).
  `:root[data-booted] ${S} .bs-dots i{animation:none}`,
  `@keyframes bs-pulse{0%,100%{opacity:.3}50%{opacity:1}}`,
  `${S} .bs-credit{position:absolute;inset-inline:0;inset-block-end:max(42px,calc(env(safe-area-inset-bottom) + 8px));text-align:center;direction:ltr;font-size:12.5px;font-weight:500;letter-spacing:.6px;opacity:.55}`,
  // Reduced motion: static dots (the staggered opacities above) and no fade; the safety hide stays (0 s long).
  `@media (prefers-reduced-motion:reduce){${S} .bs-dots i{animation:none}:root[data-booted] ${S}{transition:none}}`,
].join('');

/**
 * iPhone screens that get a launch image (CSS points, device pixel ratio). `apple-touch-startup-image` is matched
 * by exact media query, so every screen size needs its own file; portrait only (the manifest locks portrait).
 */
export const STARTUP_DEVICES: ReadonlyArray<{ w: number; h: number; dpr: 2 | 3 }> = [
  { w: 440, h: 956, dpr: 3 }, // 1320×2868 — 16 Pro Max, 17 Pro Max
  { w: 430, h: 932, dpr: 3 }, // 1290×2796 — 14 Pro Max, 15/16 Plus, 15 Pro Max
  { w: 420, h: 912, dpr: 3 }, // 1260×2736 — iPhone Air
  { w: 428, h: 926, dpr: 3 }, // 1284×2778 — 12/13 Pro Max, 14 Plus
  { w: 414, h: 896, dpr: 3 }, // 1242×2688 — XS Max, 11 Pro Max
  { w: 414, h: 896, dpr: 2 }, // 828×1792 — XR, 11
  { w: 414, h: 736, dpr: 3 }, // 1242×2208 — 6/7/8 Plus
  { w: 402, h: 874, dpr: 3 }, // 1206×2622 — 16 Pro, 17, 17 Pro
  { w: 393, h: 852, dpr: 3 }, // 1179×2556 — 14 Pro, 15, 15 Pro, 16
  { w: 390, h: 844, dpr: 3 }, // 1170×2532 — 12, 13, 14, 16e
  { w: 375, h: 812, dpr: 3 }, // 1125×2436 — X, XS, 11 Pro, 12/13 mini
  { w: 375, h: 667, dpr: 2 }, // 750×1334 — 6/7/8, SE (2nd/3rd gen)
  { w: 320, h: 568, dpr: 2 }, // 640×1136 — SE (1st gen), 5s
];

export type SplashScheme = 'light' | 'dark';

/** public/splash/ file of one screen + colour scheme, named by its pixel size. */
export function startupImageUrl(d: { w: number; h: number; dpr: number }, scheme: SplashScheme): string {
  return `/splash/apple-splash-${d.w * d.dpr}x${d.h * d.dpr}-${scheme}.png`;
}

/** The media query iOS matches a launch image against. */
export function startupImageMedia(d: { w: number; h: number; dpr: number }, scheme: SplashScheme): string {
  return (
    `(device-width: ${d.w}px) and (device-height: ${d.h}px) and (-webkit-device-pixel-ratio: ${d.dpr}) ` +
    `and (orientation: portrait) and (prefers-color-scheme: ${scheme})`
  );
}

/** Every launch image, light and dark: Next's `appleWebApp.startupImage` (one <link> each). */
export function startupImages(): Array<{ url: string; media: string }> {
  return STARTUP_DEVICES.flatMap((d) =>
    (['light', 'dark'] as const).map((s) => ({ url: startupImageUrl(d, s), media: startupImageMedia(d, s) })),
  );
}
