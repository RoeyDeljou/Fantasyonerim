import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createGzip } from 'node:zlib';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { latestMigration, listTables, quoteIdent, type RawSql, type TableInfo } from './catalog.js';

/**
 * Logical export of every application table, without pg_dump (Render has no Postgres binaries): one REPEATABLE
 * READ transaction (a consistent snapshot: counts, foreign keys and rows agree), rows read in primary-key pages as
 * `to_jsonb(row)` (lossless for every column type we use; restored with `jsonb_populate_recordset`), streamed into
 * gzip'd NDJSON:
 *
 *   {"kind":"manifest","format":1,"createdAt":…,"migration":…,"signature":…,"tables":[{name,columns,rows}…]}
 *   {"t":"User","r":{…}}            one line per row, tables in foreign-key order (parents first)
 *   {"kind":"end","rows":<total>}
 *
 * Before anything is exported, a content signature of the whole database (per table: row count + an md5 over the
 * rows, computed by Postgres, so only a few bytes leave Neon) is compared with the last backup's: unchanged → no
 * export at all (saves Neon transfer).
 */
export const BACKUP_FORMAT = 1;
export const DUMP_PAGE_ROWS = 1000;
/** The snapshot transaction's ceiling (a few seconds for today's database). */
export const DUMP_TIMEOUT_MS = 10 * 60_000;

/** Bookkeeping columns that change without a real data change: left out of the signature (still exported). */
export const SIGNATURE_IGNORED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  Session: ['lastUsedAt', 'expiresAt'],
  PushSubscription: ['lastSuccessAt', 'failureCount'],
  IntegrationConfig: ['lastRunAt', 'lastSuccessAt', 'lastError', 'cursor', 'updatedAt'],
};
/** Tables left out of the signature entirely (job leases change on every run; still exported). */
export const SIGNATURE_IGNORED_TABLES: ReadonlySet<string> = new Set(['JobLease']);

export const ManifestSchema = z.object({
  kind: z.literal('manifest'),
  format: z.literal(BACKUP_FORMAT),
  createdAt: z.string(),
  migration: z.string().nullable(),
  signature: z.string(),
  tables: z.array(
    z.object({ name: z.string(), columns: z.array(z.string()), rows: z.number().int().nonnegative() }),
  ),
});
export type BackupManifest = z.infer<typeof ManifestSchema>;

export type DumpResult =
  | { kind: 'unchanged'; signature: string; rows: number }
  | { kind: 'dump'; manifest: BackupManifest; gzip: Buffer; plainBytes: number };

/** Content signature + row count of every table, in one statement. */
export async function databaseSignature(
  sql: RawSql,
  tables: readonly TableInfo[],
): Promise<{ signature: string; counts: Map<string, number> }> {
  if (tables.length === 0) return { signature: createHash('sha256').digest('hex'), counts: new Map() };
  const parts = tables.map((t, i) => {
    const ignored = SIGNATURE_IGNORED_COLUMNS[t.name] ?? [];
    const row =
      ignored.length === 0
        ? 'to_jsonb(x)'
        : `to_jsonb(x) - ARRAY[${ignored.map((c) => `'${c.replaceAll("'", "''")}'`).join(', ')}]::text[]`;
    const hash = SIGNATURE_IGNORED_TABLES.has(t.name)
      ? `''`
      : `md5(coalesce(string_agg(md5((${row})::text), '' ORDER BY md5((${row})::text)), ''))`;
    return `SELECT ${i} AS i, count(*)::int AS n, ${hash} AS h FROM ${quoteIdent(t.name)} x`;
  });
  const rows = await sql.$queryRawUnsafe<{ i: number; n: number; h: string }[]>(parts.join('\nUNION ALL\n'));
  const counts = new Map<string, number>();
  const digest = createHash('sha256');
  for (const r of [...rows].sort((a, b) => a.i - b.i)) {
    const table = tables[r.i];
    if (table === undefined) continue;
    counts.set(table.name, r.n);
    if (SIGNATURE_IGNORED_TABLES.has(table.name)) continue;
    digest.update(`${table.name}:${r.n}:${r.h}\n`);
  }
  return { signature: digest.digest('hex'), counts };
}

/** Exports the database unless its signature equals `previousSignature`. */
export async function dumpDatabase(
  prisma: PrismaClient,
  options: { now: Date; previousSignature: string | null; pageRows?: number },
): Promise<DumpResult> {
  const pageRows = options.pageRows ?? DUMP_PAGE_ROWS;
  return prisma.$transaction(
    async (tx): Promise<DumpResult> => {
      const tables = await listTables(tx);
      const { signature, counts } = await databaseSignature(tx, tables);
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      if (signature === options.previousSignature) return { kind: 'unchanged', signature, rows: total };

      const manifest: BackupManifest = {
        kind: 'manifest',
        format: BACKUP_FORMAT,
        createdAt: options.now.toISOString(),
        migration: await latestMigration(tx),
        signature,
        tables: tables.map((t) => ({ name: t.name, columns: t.columns, rows: counts.get(t.name) ?? 0 })),
      };

      const gzip = createGzip({ level: 9 });
      const chunks: Buffer[] = [];
      gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
      const ended = once(gzip, 'end');
      let plainBytes = 0;
      const write = async (text: string): Promise<void> => {
        plainBytes += Buffer.byteLength(text, 'utf8');
        if (!gzip.write(text)) await once(gzip, 'drain');
      };

      await write(`${JSON.stringify(manifest)}\n`);
      let written = 0;
      for (const table of tables) {
        let n = 0;
        for await (const page of pages(tx, table, pageRows)) {
          await write(page.map((r) => `${JSON.stringify({ t: table.name, r })}\n`).join(''));
          n += page.length;
        }
        // Same snapshot: a mismatch would mean a bug in the pagination, never a concurrent write.
        if (n !== (counts.get(table.name) ?? 0)) {
          throw new Error(
            `backup: ${table.name} exported ${n} rows, expected ${counts.get(table.name) ?? 0}`,
          );
        }
        written += n;
      }
      await write(`${JSON.stringify({ kind: 'end', rows: written })}\n`);
      gzip.end();
      await ended;
      return { kind: 'dump', manifest, gzip: Buffer.concat(chunks), plainBytes };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: DUMP_TIMEOUT_MS,
      maxWait: 30_000,
    },
  );
}

/** A table's rows in primary-key order, `pageRows` at a time (keyset pagination: each page is an index range). */
async function* pages(
  sql: RawSql,
  table: TableInfo,
  pageRows: number,
): AsyncGenerator<Record<string, unknown>[]> {
  const from = `FROM ${quoteIdent(table.name)} x`;
  if (table.pk.length === 0) {
    const rows = await sql.$queryRawUnsafe<{ r: Record<string, unknown> }[]>(
      `SELECT to_jsonb(x) AS r ${from}`,
    );
    if (rows.length > 0) yield rows.map((row) => row.r);
    return;
  }
  const keys = table.pk.map((c) => `x.${quoteIdent(c)}`).join(', ');
  const params = table.pkTypes.map((type, i) => `$${i + 1}::text::${type}`).join(', ');
  let after: string[] | null = null;
  for (;;) {
    const where: string = after === null ? '' : `WHERE (${keys}) > (${params})`;
    const rows: { r: Record<string, unknown> }[] = await sql.$queryRawUnsafe(
      `SELECT to_jsonb(x) AS r ${from} ${where} ORDER BY ${keys} LIMIT ${pageRows}`,
      ...(after ?? []),
    );
    if (rows.length === 0) return;
    const page = rows.map((row) => row.r);
    yield page;
    if (rows.length < pageRows) return;
    const last = page[page.length - 1] ?? {};
    after = table.pk.map((c) => String(last[c]));
  }
}
