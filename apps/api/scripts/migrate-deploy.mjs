// `npm run prisma:deploy` (Render's build step): applies pending migrations.
//
// If the database can't be reached at all (P1001/P1002/P1017 — e.g. the Neon free plan's monthly compute quota is
// used up and the compute is suspended), the build must still succeed so a fix can ship: the API runs in DB outage
// mode until the database is back (docs/ARCHITECTURE.md). Pending migrations are then applied by the next deploy —
// redeploy once the database is reachable again. Any OTHER migration failure (a bad migration, a lock, a drift)
// still fails the build.
import { spawnSync } from 'node:child_process';

const UNREACHABLE =
  /\b(P1001|P1002|P1017)\b|Can't reach database server|endpoint is disabled|exceeded the compute time quota/i;

const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  encoding: 'utf8',
  shell: process.platform === 'win32',
});
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');

if (result.status === 0) process.exit(0);

const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
if (UNREACHABLE.test(output)) {
  console.warn(
    '\n[migrate-deploy] WARNING: the database is unreachable, so migrations were NOT applied. Continuing the build;\n' +
      '[migrate-deploy] the API starts in DB outage mode. Redeploy once the database is back to apply pending migrations.\n',
  );
  process.exit(0);
}
process.exit(result.status ?? 1);
