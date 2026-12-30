/**
 * The single reader of a ledger row's operation envelope — the undo planner, the redelivery
 * rights checks and the reading of an event (event-translations.ts) all parse `row.meta` through here, so the
 * envelope-vs-row precedence can never drift between two readers.
 *
 * eventVersion precedence (the kernel contract): the envelope's value wins; the row's own version
 * column is the fallback. Rows carrying neither are legacy and answer undefined — callers resolve
 * that as format version 1.
 */
import type { EventOperationMeta } from './types.js'
import type { LedgerRow } from './storage.js'

/** The operation envelope a row carries — undefined when absent or non-JSON (a hand-edited row);
 * the read never fails. */
export type OperationMeta = Partial<EventOperationMeta>

export function operationMetaOf(row: LedgerRow): OperationMeta | undefined {
  if (!row.meta) return undefined
  try {
    return JSON.parse(row.meta) as OperationMeta
  } catch {
    return undefined
  }
}

/** The format version of an event nobody versioned (registerEventVersions) — what a projection rule is told, live
 * and on replay alike */
export const DEFAULT_EVENT_VERSION = 1

/** The event format version a stored row carries — envelope first, then the row's version column. */
export function ledgerEventVersionOf(row: LedgerRow): number | undefined {
  return operationMetaOf(row)?.eventVersion ?? row.version
}
