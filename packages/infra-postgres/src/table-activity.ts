import type { Client } from './open-transaction.js'

/** One running observation. A change counts for every observation around it */
export interface Watch {
  written: Set<string>
  outer?: Watch
}

/** What a transaction has done to each table so far: its row counts, and the file its rows are in */
export type TableCounts = Map<string, { table: string; rows: string; file: string }>

/**
 * Reads Postgres' own statistics of the running transaction (what pg_stat_xact_all_tables shows). They are kept by the
 * backend itself, in memory, so they are exact and there at once; only the connection of the transaction can read them.
 *
 * Only a difference between two reads means anything. The counts are not zero when a transaction begins: a backend
 * reports them at most once a second, and until then those of earlier transactions on the connection are still in them.
 *
 * The file number stands for TRUNCATE, which counts no rows and gives the table a new file. Unlike the counts it is not
 * about this transaction alone (changedBetween). A partition is reported as
 * the table it is a part of, which is the name an app writes to. Temporary tables are left out.
 *
 * Reads are deliberately not derived from the scan counts next to these: a foreign key scans the table it points to, the
 * planner scans an index to estimate a range, and a table that a statement names but does not get to counts nothing.
 */
export async function tableCounts(tx: Client): Promise<TableCounts> {
  const rows = (await tx.unsafe(`
    SELECT c.oid::text AS oid, n.nspname || '.' || r.relname AS name, current_setting('track_counts') AS counting,
      concat_ws(' ', pg_catalog.pg_stat_get_xact_tuples_inserted(c.oid), pg_catalog.pg_stat_get_xact_tuples_updated(c.oid), pg_catalog.pg_stat_get_xact_tuples_deleted(c.oid)) AS rows,
      c.relfilenode::text AS file
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_class r ON r.oid = coalesce(pg_catalog.pg_partition_root(c.oid), c.oid)
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE c.relkind IN ('r', 'm') AND c.relpersistence <> 't' AND n.nspname NOT IN ('pg_catalog', 'information_schema')`)) as unknown as Array<{ oid: string; name: string; counting: string; rows: string; file: string }>
  if (rows.some((r) => r.counting !== 'on')) throw new Error('Table changes cannot be observed: this Postgres does not count them (track_counts is off)')
  return new Map(rows.map((r) => [r.oid, { table: r.name, rows: r.rows, file: r.file }]))
}

/** The tables this transaction changed between two reads. One that is new counts only if rows went into it.
 *
 * The counts are the backend's own, but a table with another file, or a table that is gone, may as well be the work of
 * another session that has committed meanwhile. It is ours if we hold the lock that such a change takes and keeps to the
 * end of the transaction. */
export async function changedBetween(tx: Client, before: TableCounts, after: TableCounts): Promise<Set<string>> {
  const changed = new Set<string>()
  const maybeOurs = new Map<string, string>()
  for (const [oid, { table, rows, file }] of after) {
    const was = before.get(oid)
    if (rows !== (was?.rows ?? '0 0 0')) changed.add(table)
    else if (was && was.file !== file) maybeOurs.set(oid, table)
  }
  for (const [oid, { table }] of before) if (!after.has(oid)) maybeOurs.set(oid, table)
  if (maybeOurs.size > 0) {
    const locked = (await tx.unsafe(
      "SELECT relation::text AS oid FROM pg_catalog.pg_locks WHERE pid = pg_catalog.pg_backend_pid() AND locktype = 'relation' AND mode = 'AccessExclusiveLock' AND granted",
    )) as unknown as Array<{ oid: string }>
    for (const { oid } of locked) if (maybeOurs.has(oid)) changed.add(maybeOurs.get(oid)!)
  }
  return changed
}
