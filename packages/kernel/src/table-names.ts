/**
 * Table names as an app writes them down for the kernel: `table` or `schema.table`. One place for their form and for
 * which of them are the kernel's own — the projector's declarations (projection-tables.ts) and `outsideLedger` (storage.ts)
 * judge by the same rule.
 *
 * Internal module: not exported through index.ts.
 */

/** Each part a plain identifier (no quoting, no further dots) */
const TABLE_PART = '[A-Za-z_][A-Za-z0-9_]*'
export const TABLE_NAME_RE = new RegExp(`^${TABLE_PART}(\\.${TABLE_PART})?$`)

export const splitTableName = (name: string): { schema?: string; table: string } => {
  const dot = name.indexOf('.')
  return dot < 0 ? { table: name } : { schema: name.slice(0, dot), table: name.slice(dot + 1) }
}

/** The ledger with its audit rows, the idempotency records, and the attempts that did not succeed. Wiping or editing them
 * would change the past, run the same requests again, or lose who tried what */
const KERNEL_TABLES: readonly string[] = ['events', 'idempotency', 'attempts']

/** Whether a name means one of them. A bare name always does. A qualified one (`app.events`) may be the app's own table
 * in another schema: which schema is the kernel's is the storage engine's knowledge (`StoragePort.kernelSchema`). Compared
 * without case, because SQLite does not distinguish it. */
export function isKernelTable(name: string, kernelSchema?: string): boolean {
  const { schema, table } = splitTableName(name)
  return KERNEL_TABLES.includes(table.toLowerCase()) && (schema === undefined || schema.toLowerCase() === kernelSchema?.toLowerCase())
}
