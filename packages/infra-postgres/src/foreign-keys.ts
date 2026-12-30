import type { ForeignKeyEffect } from '@sudoke/kernel'
import type { Client } from './open-transaction.js'

/**
 * The foreign keys by which a `DELETE FROM` on some tables changes tables besides them (the port's `changedByEmptying`),
 * read from the catalog.
 *
 * A `DELETE` on a partitioned table empties its partitions, and one on a table with inheriting tables empties those, so both
 * belong to what is emptied. The catalog holds a key to a partitioned table once more for each of its partitions, which is
 * how a key to the whole is found when one partition is emptied. Partitions are told as the table they are a part of, like
 * everywhere in this package (table-activity.ts).
 */
export async function keysReachingBeyond(client: Client, tables: ReadonlyArray<{ schema: string; table: string }>): Promise<ForeignKeyEffect[]> {
  if (tables.length === 0) return []
  const pairs = tables.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`).join(', ')
  const rows = await client.unsafe(
    `WITH RECURSIVE emptied AS (
      SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE (n.nspname, c.relname) IN (${pairs})
      UNION SELECT i.inhrelid FROM pg_catalog.pg_inherits i JOIN emptied e ON i.inhparent = e.oid
    ), named AS (
      SELECT c.oid, n.nspname || '.' || r.relname AS name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_class r ON r.oid = coalesce(pg_catalog.pg_partition_root(c.oid), c.oid)
      JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    )
    SELECT DISTINCT pointing.name AS "table", pointed.name AS "references", CASE k.confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' ELSE 'SET DEFAULT' END AS "onDelete"
    FROM pg_catalog.pg_constraint k
    JOIN named pointing ON pointing.oid = k.conrelid
    JOIN named pointed ON pointed.oid = k.confrelid
    WHERE k.contype = 'f' AND k.confdeltype IN ('c', 'n', 'd') AND k.confrelid IN (SELECT oid FROM emptied) AND k.conrelid NOT IN (SELECT oid FROM emptied)
    ORDER BY 1, 2, 3`,
    tables.flatMap((t) => [t.schema, t.table]),
  )
  return (rows as unknown as ForeignKeyEffect[]).map((r) => ({ ...r }))
}
