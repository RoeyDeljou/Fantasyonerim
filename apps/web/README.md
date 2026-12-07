# @fant/web

The Fantasyonerim PWA: Next.js App Router as a **static export** (`out/`, also wrapped later by Capacitor), Tailwind 4,
TanStack Query, Hebrew (RTL, default) + English, light/dark themes from the logo.

```bash
npm run dev -w @fant/web        # http://localhost:3000 (API from NEXT_PUBLIC_API_URL, default http://localhost:4000)
npm run build -w @fant/web      # static export → apps/web/out
npm run typecheck -w @fant/web
npm run icons -w @fant/web      # regenerate PWA icons from public/brand/logo.png (outputs are committed)
npm run splash -w @fant/web     # regenerate the iPhone launch images (public/splash/) from the built splash (after build)
npm run e2e -w @fant/web        # end-to-end suite (below)
```

## Layout

```
src/app/            routes (thin pages), root layout, theme.css (the only place colours live), providers
src/screens/        one component per screen: Onboarding, MyTeam, Table, LiveAction, Profile, admin/*
src/components/     AppShell (top bar + tab bar), ui primitives, BottomSheet, icons, team/* (Pitch, sheets…)
src/lib/            api.ts (typed client, every response parsed with @fant/shared), queries.ts (TanStack hooks,
                    live polling), tokenStore.ts (swappable token storage), session, theme, pwa
src/i18n/           he.ts (defines the keys) + en.ts (type-checked against he) + useT()/useI18n()
public/             manifest.webmanifest, sw.js (offline shell + push), icons/, splash/ (iPhone launch images)
e2e/run.mjs         Playwright end-to-end suite
```

## Download only when changed (`src/lib/versions.ts`)

New episodes, shorts and posts are events: the API bumps a memory-only version token per feed and answers
`GET /v1/versions` without the database. The app keeps, next to each cached feed in the persisted query cache
(`['feed-seen']`, saved in the same write as the feeds), the token it was fetched under and its ETag:

- app open / resume (and the News 5-min / Community 2-min checks while those screens are up, paused when hidden or
  away) ask `/v1/versions` only — an unchanged app makes that one small request and downloads no feed;
- a feed whose token moved is refetched as a conditional GET (`If-None-Match`, 304 = keep the cached copy): at
  once on open / resume, as the "new posts" pill during a poll (its head is fetched once per new token);
- gated: the News feeds (All + chips), filter chips, stories (also refetched when the first one expires — no
  token announces that), the Community feed head and `/v1/config`. Live data keeps `lib/livePoll.ts`;
- a warm start's inline early fetch (`lib/earlyFetch.ts`) asks `/v1/versions` instead of the cached feeds;
- `/v1/versions` failing (an older API, an outage) falls back to refetching as before.

Admin → Settings → "Database usage" (`/admin/?card=db-usage`, lazy chunk `screens/admin/DbUsageCard.tsx`): the
month's Neon estimate from `GET /v1/admin/db-usage`.

## Launch splash

`src/app/bootSplash.ts`: logo, name, pulsing dots and the "App by Roey Deljou" credit, full screen, in the static HTML
of every page (inline CSS, `--splash-*` tokens of theme.css, no client JS). The app sets `data-booted` on `<html>` once
hydrated (providers.tsx) and it fades out; it hides itself after 8 s if the app never boots; the root layout survives
client navigations, so it shows on a page load only. The installed iPhone app gets the same picture as its launch image
(`apple-touch-startup-image`, light + dark per screen size): `npm run splash` renders the built page with its JS held
back and writes `public/splash/*.png` — rerun it after changing the splash or adding a screen to `STARTUP_DEVICES`.

## News, push, integrations (Phase 2)

- **News** (`screens/News.tsx`, `components/news/*`): Instagram-profile-style header (logo + story ring:
  gradient = unseen stories, thin muted = all seen, none = no unexpired stories; seen ids in localStorage) →
  full-screen `StoryViewer` · push prompt card · deep-linked item (`/news/?item=<id>`, highlighted, not repeated)
  · infinite feed (cursor, IntersectionObserver) with one card per source and a "new posts" pill (the 5-min
  versions check while visible, see "Download only when changed"). Admins get a "hide" action per card.
- **No in-app audio** (owner decision — listens must count in Spotify/Apple creator stats): "Listen" opens the
  only available platform, the remembered one (Profile → Podcast app), or a chooser sheet. Every external link
  goes through `lib/external.ts` `openExternal()` so the Capacitor shell can swap in the App Launcher.
- **Push** (`lib/push.ts`, `components/NotificationsCard.tsx`, `public/sw.js`): support / iOS-needs-install /
  blocked / off / on states, VAPID subscribe → `POST /v1/push/subscriptions`, re-sync on every signed-in start
  (covers `pushsubscriptionchange`), per-account preferences.
- **Admin → Integrations** (`/admin/?view=integrations`, `screens/admin/Integrations.tsx`): five source cards
  (status, last sync/success, items, last error, sync now, enable, settings + write-only secrets), Instagram
  OAuth connect/return (`/admin/?instagram=connected|error`), X paid-feature note, manual post + push-to-all.

## Community (Phase 3)

- **Feed** (`/community/`, `screens/Community.tsx`, `components/community/*`): composer entry → `ComposerSheet`,
  infinite feed (cursor, IntersectionObserver) and a "new posts" pill (the 2-min versions check while visible,
  see "Download only when changed"); the "⋯" menu's sheet is its own chunk (`ContentMenuSheet`). `PostCard`: initials avatar (admins get the logo + "פנטזיונרים" badge), team name, relative time,
  linkified text (`dir="auto"`, LTR-isolated URLs), photo → full-screen zoomable `ImageViewer` (pinch / wheel /
  double-tap), shared team → compact `Pitch` (`compact` prop) → `SnapshotSheet` (per-player points from that GW's
  live data), optimistic like with a reduced-motion-safe pop, comment count → thread, "⋯" `ContentMenu`
  (delete own/admin with confirm · report others with reason + note).
- **Composer**: 1000-char live counter, photo via `api.upload()` (XHR for progress; 10 MB / type pre-checks; 413 /
  415 / 429 / 403 mapped to friendly copy), "share my team" with a GW picker limited to GWs whose deadline passed
  (default = current) and a live preview; accounts without an FPL team can't share one.
- **Thread** (`/community/?post=<id>`, `Thread.tsx`): post + comments oldest-first ("more comments" cursor), sticky
  reply bar above the tab bar that follows the on-screen keyboard (`visualViewport`). Target of comment pushes.
- **Banned** accounts (`Me.canPost === false`, `lib/banned.ts`): permanent notice on the feed / thread / composer;
  composer, reply bar, like and report are disabled; deleting their own content still works. A 403 on any write
  refetches `/v1/me`.
- **Profile → הפוסטים שלי** (`MyPostsCard`): the `authorId`-filtered feed as rows linking to threads.
- **Admin → קהילה** (`/admin/?view=community`, `screens/admin/Moderation.tsx`): open reports grouped by target
  (preview, reasons, notes, count) → remove / dismiss with confirm; user search (name / team / Team ID) with ban
  (reason required) / unban and post counts; hidden News items with "שחזור".

## Live updates, admin account, terms, native readiness (Phase 4)

- **Live update composer** (`/admin/?view=broadcast`, `screens/admin/Broadcast.tsx`): the admin home opens with a
  big "עדכון חי" card, and admins get a quick entry at the top of Profile. Quick-template chips (goal, assist, red
  card, lineups, deadline reminder with the next GW, new episode) insert editable text and select the first
  `[placeholder]`; large textarea with a 1000-char counter plus an X-weighted counter (`lib/xLength.ts`: URL = 23,
  emoji/CJK = 2 — approximate, the API decides) that is shown and enforced only while X is selected; optional
  headline; optional photo (shared `components/PhotoUpload.tsx`, also used by the Community composer); News /
  Push / X toggles from `GET /v1/admin/broadcast/targets` (unavailable = disabled with the reason; X shows the
  paid-feature note); confirm sheet → per-target results (ok / skipped / error + detail; the News link opens in
  the app, the X link via `openExternal`) → "new update" resets; the last targets are remembered on the device;
  history of the last 50 (who / when / where / results).
- **Account** (`/admin/?view=account`, `screens/admin/Account.tsx`): change the admin password (current / new /
  confirm, ≥ 10 chars, show-password toggles). A 401 here means "wrong current password" — `api.ts` doesn't treat
  it as a session end (`credentialCheck`). Other devices are signed out by the API.
- **`/terms/`** (`screens/Terms.tsx`): community rules + privacy note (he/en, public), linked from onboarding
  ("by continuing you agree…") and Profile.
- **Native readiness**: `capacitor.config.json` (no Capacitor packages installed) and `docs/NATIVE.md`.
  `lib/platform.ts` `isNativeShell()` switches off the service worker, web push and the install card inside the
  shell; `lib/external.ts` has `openExternal()` and `navigateExternal()` (OAuth) seams.

Detail views and sub-tabs live in query params (`/my-team/?view=live&gw=7`, `/table/?entry=123`,
`/live/?view=captains`) because a static export has no dynamic route segments.

## End-to-end suite

`npm run e2e -w @fant/web` runs the real API against a throwaway database and drives the real static build:

1. drops and recreates the Postgres database `fantasyonerim_e2e` (via `sudo -u postgres`, falling back to
   `createdb` as user `fant`) and runs `prisma migrate deploy`;
2. builds the static export into `apps/web/out/.e2e` with `NEXT_PUBLIC_API_URL=http://localhost:4100`
   (your normal `.next/` and `out/` are not touched);
3. starts `apps/api` on :4100 with `FPL_MODE=demo` (offline, deterministic FPL data; GW9 is "live"), its own
   bootstrap admin and `CORS_ORIGINS=http://localhost:5100`, and serves the export on :5100;
4. runs these journeys in Chromium at 390×844 and fails on any unexpected console error or horizontal scroll:
   register with a name, an email and demo Team ID 1000003 → reload stays signed in → My Team shows the Triple Captain chip and the
   pitch → Live sub-view → Table/Live show "league not set" without calling `/v1/league/*` → non-admin is
   blocked from `/admin` → admin signs in, sets league 314159 and saves the default Live Captain Battle (the permanent community + FPL Lad rows, two linked
   teams) → Mini League's Table shows the league and opens a manager's team → Live Captain Battle
   shows the rows plus "my captain" → sign out → sign back in with email + Team ID (a wrong pair is refused) → admin sign-in on the fan's
   device keeps the fan session and restores it on admin sign-out. The Mini League tab also has a Gameweek Roundup and a Season Captain Battle sub-tab (`?view=season`, total captain points
   over the season incl. the community and FPL Lad captains; mocked in e2e with `page.route`), and the admin editor
   has per-row captain tags. Phase 2 adds: News shows the seeded podcast
   cards (badge, de-duplicated title, duration, no `<audio>`), the Listen sheet has the exact Spotify/Apple hrefs
   and a single-platform episode opens directly, the story ring goes unseen → seen through the viewer, the
   `?item=` deep link (and a missing item), notification state + a preference toggle that persists across a
   reload, admin Integrations with all five cards and the X paid note, the Instagram OAuth error return, and a
   manual post that appears in News and is hidden again by the admin. Phase 3 adds: Community empty state → a text
   post (linkified URL) → a photo post (generated PNG uploaded through `/v1/uploads`, preview, full-screen viewer) →
   a shared demo team (default GW 9, compact pitch, snapshot sheet) → like / unlike (optimistic + persisted) →
   comment and delete own comment → Profile "my posts" → a second fan reports the post (reason + note) → the admin
   removes it from the reports queue → the admin bans the second fan (reason required) and their composer, reply
   bar and like are blocked with the notice → unban and they can post again → the admin fixes the second fan's email in Admin → Users and the fan signs in
   with it on a new device → the admin clears it and the fan gets the blocking "add your email" pop-up on load,
   saves one (409 shown inline) and isn't asked again → the admin hides a News episode and
   restores it from Admin → Community. Phase 4 adds: the admin home leads with the live-update card → X is
   disabled with the paid note, News + Push on by default → a template chip inserts text with its first
   placeholder selected → the X counter appears and blocks only while X is selected (X availability is simulated
   on the client; the paid keys aren't available) → a live update with a photo goes to News + Push with
   per-target results, opens in News, shows in the fan's feed and in the history; remembered targets → password
   change: validation, wrong current password (stays signed in), success, the new password signs in and the old
   one doesn't, then it is changed back → `/terms/` from Profile and from onboarding (signed out). Uploaded files
   go to a throwaway `MEDIA_DIR` that is deleted afterwards.

The content jobs are disabled in e2e (`JOBS_ENABLED=false`, no network): three episodes and one story are seeded
into the throwaway database, and a throwaway VAPID pair is generated. Headless Chromium contexts are incognito,
where `pushManager.subscribe()` is unsupported, so enabling push is asserted to fail gracefully (or succeed).

Requirements: Postgres on localhost:5432 with the `fant`/`fant` role (see `apps/api/.env.example`), ports 4100 and
5100 free, and Playwright with Chromium available to Node (`require('playwright')`; it is not a repo dependency).

Env overrides: `E2E_DATABASE_URL`, `E2E_API_PORT`, `E2E_WEB_PORT`, `E2E_SKIP_BUILD=1` (reuse `out/.e2e`),
`E2E_SKIP_DB_RESET=1`, `E2E_HEADED=1`.
