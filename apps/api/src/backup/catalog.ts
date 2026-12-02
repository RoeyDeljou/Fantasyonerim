import type { Prisma } from '@prisma/client';

/** The raw-SQL subset of a PrismaClient / transaction client the backup code needs. */
export type RawSql = Pick<Prisma.TransactionClient, '$queryRawUnsafe' | '$executeRawUnsafe'>;

export interface TableInfo {
  name: string;
  /** Every column, in table order. */
  columns: string[];
  /** Primary key columns (keyset pagination) and their SQL types. Empty = no primary key. */
  pk: string[];
  pkTypes: string[];
}

/** Prisma's own bookkeeping: the target database gets it from `prisma migrate deploy`, never from a backup. */
export const MIGRATIONS_TABLE = '_prisma_migrations';

export const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Every application table (public schema), parents before children (FK order), ties alphabetical. */
export async function listTables(sql: RawSql): Promise<TableInfo[]> {
  const rows = await sql.$queryRawUnsafe<
    { name: string; columns: string[]; pk: string[] | null; pkTypes: string[] | null }[]
  >(`
    SELECT c.relname::text AS name,
      (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT array_agg(a.attname::text ORDER BY k.ord)
        FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
        WHERE i.indrelid = c.oid AND i.indisprimary) AS pk,
      (SELECT array_agg(format_type(a.atttypid, a.atttypmod) ORDER BY k.ord)
        FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
        WHERE i.indrelid = c.oid AND i.indisprimary) AS "pkTypes"
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '${MIGRATIONS_TABLE}'
    ORDER BY c.relname`);
  const edges = await sql.$queryRawUnsafe<{ child: string; parent: string }[]>(`
    SELECT ch.relname::text AS child, pa.relname::text AS parent
    FROM pg_constraint f
    JOIN pg_class ch ON ch.oid = f.conrelid
    JOIN pg_class pa ON pa.oid = f.confrelid
    JOIN pg_namespace n ON n.oid = ch.relnamespace
    WHERE f.contype = 'f' AND n.nspname = 'public'`);
  const tables = rows.map((r) => ({
    name: r.name,
    columns: r.columns,
    pk: r.pk ?? [],
    pkTypes: r.pkTypes ?? [],
  }));
  const order = fkOrder(
    tables.map((t) => t.name),
    edges,
  );
  const byName = new Map(tables.map((t) => [t.name, t]));
  return order.flatMap((name) => {
    const table = byName.get(name);
    return table === undefined ? [] : [table];
  });
}

/** Kahn's algorithm: parents first; self-references ignored; a cycle (none today) keeps alphabetical order. */
export function fkOrder(
  names: readonly string[],
  edges: readonly { child: string; parent: string }[],
): string[] {
  const known = new Set(names);
  const parents = new Map<string, Set<string>>(names.map((n) => [n, new Set<string>()]));
  for (const { child, parent } of edges) {
    if (child === parent || !known.has(child) || !known.has(parent)) continue;
    parents.get(child)?.add(parent);
  }
  const done = new Set<string>();
  const out: string[] = [];
  const sorted = [...names].sort();
  while (out.length < sorted.length) {
    const ready = sorted.find((n) => !done.has(n) && [...(parents.get(n) ?? [])].every((p) => done.has(p)));
    const next = ready ?? sorted.find((n) => !done.has(n));
    if (next === undefined) break;
    done.add(next);
    out.push(next);
  }
  return out;
}

/** The newest applied migration (names sort chronologically), or null without Prisma's table. */
export async function latestMigration(sql: RawSql): Promise<string | null> {
  const exists = await sql.$queryRawUnsafe<{ ok: boolean }[]>(
    `SELECT to_regclass('public.${MIGRATIONS_TABLE}') IS NOT NULL AS ok`,
  );
  if (exists[0]?.ok !== true) return null;
  const rows = await sql.$queryRawUnsafe<{ name: string | null }[]>(
    `SELECT max(migration_name) AS name FROM ${quoteIdent(MIGRATIONS_TABLE)}
     WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  return rows[0]?.name ?? null;
}
