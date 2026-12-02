# Architecture

```
            ┌──────────── apps/web (Next.js static export, PWA) ────────────┐
 phone ───▶ │ tabs · admin console · service worker (push) · i18n he/en      │ ──┐ later: same bundle in
            └───────────────────────────────────────────────────────────────┘   │ Capacitor (iOS/Android)
                          │ HTTPS + Bearer token, @fant/shared schemas
            ┌──────────── apps/api (Fastify + Prisma/Postgres) ─────────────┐
            │ auth · fpl proxy+cache · league/captain battle · news · comm. │
            │ jobs: poll sources, deadline reminders, token refresh          │◀── external cron → /internal/jobs/tick
            │ PushProvider (web-push → FCM/APNs) · MediaStore (S3/R2)        │
            └──────┬──────────────────────────────┬─────────────────────────┘
                   │ FplService                    │ ContentSource / Publisher
            packages/fpl                     packages/integrations
            fantasy.premierleague.com        RSS · Spotify · Apple · Instagram · X · WhatsApp
```

- **Why a static export?** One bundle runs on Vercel, as an installed PWA, and inside Capacitor for the stores.
- **Why polling content sources?** Instagram, Spotify and Apple offer no "new post" webhook for this use; X
  webhooks need enterprise access. Polling every 5–10 minutes with idempotent dedupe keys is reliable and cheap.
- **Why an external cron?** Render's free tier sleeps after 15 min idle; a GitHub Actions schedule calling
  `/internal/jobs/tick` keeps ingestion and deadline reminders running (and wakes the service).
- **Why does nothing keep the database awake?** Neon's free compute counts until it suspends (~5 idle minutes).
  Jobs keep their state in memory and check upstream / FPL caches DB-free, so the database is only touched when
  there is something to write or a user needs it (docs/PERFORMANCE.md "Keeping Neon asleep").
- **Why store the Gameweek Roundup?** It is built once per official GW by the `gameweek_roundup` job (a bounded
  batch of FPL requests per run, back-filling older GWs over several runs) and served from Postgres to everybody,
  so a busy Monday never fans out ~500 FPL requests per user. Details in `docs/API.md` ("Gameweek Roundup").
- **Why a DB outage mode?** The database can disappear for days (Neon suspends a free-plan project once its monthly
  compute quota is used up; the daily encrypted backup — docs/OPERATIONS.md — needs a manual restore). The API keeps
  serving everything that FPL and memory can answer — see "DB outage mode" below.

## DB outage mode

`apps/api/src/db/outage.ts`. Connection-level failures (Prisma `P1001`, `P1002`, `P1008`, `P1017`, "Can't
reach database server", Neon's "compute time quota" / "endpoint is disabled") are classified as _database
unavailable_; query errors (unique violations, missing rows) and pool timeouts under load (`P2024`) are not.

- **Circuit breaker.** One such failure opens an in-memory circuit for 60 s. While open, every Prisma call (model
  calls, raw SQL, `$transaction`) fails at once with `DbUnavailableError` — no connection attempt, not counted as a
  query. After 60 s exactly one call goes through as a probe: success closes the circuit, failure re-opens it for
  another 60 s. So a dead database costs at most one connection attempt per minute per instance, whatever the
  traffic, and one log line per state change ("entering DB outage mode" / "reachable again").
- **`/health`** is always 200 and reports `"db": "ok" | "down"` from the circuit (in memory, never a query; Render
  must not restart a healthy instance because of the database).
- **Errors.** `DbUnavailableError` and raw connection errors → `503 { error: { code: 'upstream_unavailable', message:
'Database temporarily unavailable' } }` with `Retry-After: 60` and `Cache-Control: no-store` (a CDN never keeps
  the outage). Session lookups surface the 503 — never 401 — so clients keep their token.
- **Settings.** `/v1/config`, the league routes and the pre-warmer use the settings in this order: the last row read
  in this process (refreshed on every successful read) → its copy under the OS temp dir
  (`$TMPDIR/fantasyonerim/last-settings-<hash of DATABASE_URL>.json`, survives a process restart on the same Render instance) →
  `SETTINGS_FALLBACK_JSON` → defaults. Socials fall back to the last-known derived ones, else the integration
  defaults; the captain-battle GW to the last battle read, else null. A config built from the fallback is kept only
  30 s (`config:fallback`), so the real one is back within seconds of the database.
- **What keeps working:** `/health`, `/v1/config`, `/v1/fpl/*` (bootstrap, fixtures, match sheets, entries, picks,
  live), `/v1/league/standings`, `/v1/league/live`, `/v1/league/avatars` (empty list, `no-store`, unless already in
  memory), `/v1/captain-battle` when the battle was read before the outage (served as to a guest), news pages
  already in memory (stale-if-error up to 24 h), and any GET by a user whose session is in the 30-minute session
  cache (e.g. `/v1/league/position`, `/v1/me`). Everything else — news not in memory, community, votes, roundup,
  season captains, sign-in/register, admin — answers the 503 above, fast.
- **Jobs.** While the circuit is open the runner skips the tick (no query, one "jobs paused" warn per outage); the
  cron tick answers `{ "ran": [] }`. Content jobs resume where they left off: their cursors are in the database.
- **Boot.** A database that is down at boot no longer crashes the server: it starts in outage mode, and the boot
  seeding (integration rows, env secrets, bootstrap admin, captain-kind upgrade) runs once the database is back.

`SETTINGS_FALLBACK_JSON` is any subset of the admin settings (unknown keys are refused at boot), e.g.
`{"leagueId":4611,"leagueName":"Fantasyonerim","leagueCode":"KJJGKB"}`; optional keys are
`deadlineReminderMinutes`, `socials` (`spotifyUrl`, `appleUrl`, `instagramUrl`, `xUrl`, `whatsappUrl`, https only)
and `assistant`.
