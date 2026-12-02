# Operations

## Backups

The API backs up the whole database by itself — no extra service, no new secret (`apps/api/src/jobs/backup.ts`).

| What          | How                                                                                                                                                                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content       | Every table except Prisma's `_prisma_migrations`, from one consistent snapshot (`REPEATABLE READ`), as gzip'd NDJSON: a manifest line (format, time, latest migration, per-table columns and row counts, content signature), one line per row (`to_jsonb`), an end marker. Tables in foreign-key order.                          |
| Encryption    | AES-256-GCM, random IV, auth tag. Key = HKDF-SHA256 of `SECRETS_KEY` (never `SECRETS_KEY` itself). Without `SECRETS_KEY` a backup is useless — **keep a copy of `SECRETS_KEY` outside Render** (password manager).                                                                                                               |
| Where         | The media bucket (B2), `backups/<Israel date>-<24 random chars>.fbk`, `Cache-Control: private, no-store`. The bucket is public-read, so the name is unguessable and the content encrypted. Backups are never listed by the API or the web app.                                                                                   |
| When          | Once a day from 04:00 Israel time, at the first moment the database is awake anyway (another job, a user); if none came by 12:00 it wakes the database itself. A day where nothing changed is skipped after a signature check that costs a few bytes of Neon transfer.                                                           |
| How often     | `DB_BACKUPS=auto` (default): daily while a full export reads ≤ 16 MB from Neon; weekly once it is bigger (a daily one would then use > ~10 % of the free plan's 5 GB monthly transfer). `daily`, `weekly` or `off` force it. Only with `MEDIA_STORE=s3`.                                                                         |
| Retention     | Every backup of the last 14 days + one per week (the newest on or before each Sunday) for 8 weeks; older ones are deleted (best effort, retried at the next backup).                                                                                                                                                             |
| Where to look | The `db_backup` job state (`SELECT state FROM "JobLease" WHERE name = 'db_backup'`: last backup time, object key, size, row counts, migration, the kept list, the last failure) and the server log line `db backup stored` (object key, sizes). With the database lost: the B2 console (bucket → `backups/`), or `--list` below. |
| Failures      | Recorded in the job state and retried after 2 h. Never while the database is down (DB outage mode).                                                                                                                                                                                                                              |

"Changed" ignores pure bookkeeping (session last-use / expiry, push-subscription delivery counters, integration
last-run times and cursors, job leases): those are still in every backup, they just don't trigger one.

**Size (measured, Dec 2026)** on a realistic end-of-season database (300 users, 7,500 community posts, 22,500
comments, 37,500 likes, 2,000 news items, 38 roundups, 90 days of notification log ≈ 120,000 rows, 50 MB on disk):
32 MB of NDJSON read from Neon, **4.6 MB** stored (gzip + encryption), ~2 s. A daily full backup of that size would
read ~960 MB a month (19 % of Neon's 5 GB transfer) — hence `auto` switches to weekly (~140 MB a month, < 3 %) once
an export passes 16 MB. B2 storage for 14 + 8 backups of that size: ~100 MB of the free 10 GB.

## Restore a backup

The restore is a script that runs on any machine with Node 22 and this repository (`npm install` done). It loads a
backup into an **empty** database that already has the migrations applied, in one transaction (all or nothing),
then checks every table's row count against the manifest.

You need:

- `SECRETS_KEY` — the production value (Render → fantasyonerim-api → Environment).
- To download from the bucket: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
  (same values as on Render). Or download the file in the B2 console and pass its path instead.

### 1. Pick the backup

```bash
export SECRETS_KEY='…' S3_ENDPOINT='https://s3.eu-central-003.backblazeb2.com' S3_REGION='eu-central-003' \
       S3_BUCKET='fantasyonerim-media' S3_ACCESS_KEY_ID='…' S3_SECRET_ACCESS_KEY='…'
node apps/api/scripts/restore-backup.mjs --list            # newest first: time, size, object key
```

(Or read `last.key` from the `db_backup` job state, or the `db backup stored` log line on Render.)

### 2. Verify it (no database touched)

```bash
node apps/api/scripts/restore-backup.mjs backups/2026-12-02-AbC….fbk --dry-run
```

It downloads, decrypts (a modified or truncated file, or another `SECRETS_KEY`, is refused), checks the manifest
and prints the row count of every table.

### 3. Prepare an empty database with the migrations

The backup's manifest names the latest migration it was taken on; the target needs at least that one. From the
commit that is deployed (or newer):

```bash
cd apps/api && DATABASE_URL='postgresql://…' npx prisma migrate deploy && cd ../..
```

(Not `npm run prisma:deploy`: that wrapper tolerates an unreachable database for Render builds.)

### 4. Restore

```bash
node apps/api/scripts/restore-backup.mjs backups/2026-12-02-AbC….fbk --database-url 'postgresql://…' --dry-run
node apps/api/scripts/restore-backup.mjs backups/2026-12-02-AbC….fbk --database-url 'postgresql://…'
```

`--dry-run` with a database does the whole load and then rolls it back (a full rehearsal). The real run refuses a
database that has any row in an application table, a target missing a table/column of the backup, or a target on
an older migration. It resets serial sequences afterwards (none in today's schema: ids are cuids).

### Restore into a new Neon project (the old one is gone or suspended)

1. neon.tech → New project (Postgres 16, Europe Central / Frankfurt, like the API).
2. Connection details → copy **both** strings: the **direct** one (host without `-pooler`) for migrations and the
   restore (long transaction), the **pooled** one for the API.
3. `cd apps/api && DATABASE_URL='<direct>' npx prisma migrate deploy && cd ../..`
4. `node apps/api/scripts/restore-backup.mjs <key> --database-url '<direct>'` (steps 1–2 above first).
5. Render → fantasyonerim-api → Environment → `DATABASE_URL` = the **pooled** string → Save (redeploys). Keep the
   same `SECRETS_KEY` (it also decrypts the stored Spotify/X/Instagram credentials).
6. Check `https://<api>/health`, sign in to the admin console, open News / Table / Community.
7. Push subscriptions, sessions, settings and integrations are in the backup: fans stay signed in and keep getting
   notifications. Anything written after the backup's time is lost (posts, new accounts); content jobs re-import
   news published since then by themselves.

The restored `JobLease` rows carry the jobs' state as of the backup (e.g. content cursors): jobs simply catch up.
