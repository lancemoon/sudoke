/** The page a display read answers */
export interface PageOptions {
  after?: number
  before?: number
  limit?: number
  ascending?: boolean
}
/** Judges the page a caller asked for. null counts as "not given" like everywhere else: it is what a missing URL parameter
 * reads as, and as a bound it would silently match no row. What a URL carries arrives here: text, NaN or a negative limit
 * would be an engine error on one engine and the whole table on the other */
export function pageOf(opts: PageOptions, sequence: string): Required<Omit<PageOptions, 'before'>> & { before?: number } {
  const after = opts.after ?? 0
  const before = opts.before ?? undefined
  const limit = opts.limit ?? 50
  for (const [name, value] of [['after', after], ['before', before]] as const)
    if (value !== undefined && !Number.isSafeInteger(value)) throw malformedOption(name, sequence, value)
  if (!Number.isSafeInteger(limit) || limit < 0) throw malformedOption('limit', 'a whole number of rows, 0 or more', limit)
  if (opts.ascending != null && typeof opts.ascending !== 'boolean') throw malformedOption('ascending', 'true or false', opts.ascending)
  return { after, limit, ascending: opts.ascending ?? true, ...(before !== undefined ? { before } : {}) }
}

/**
 * The kernel's ledger read paths — two lanes with two payload standards, kept apart on purpose:
 *  - readLedger is the DISPLAY lane (event log + audit trail): payloads leave with secret fields removed;
 *  - readDomainEvent·readLatestDomainEvent·readDomainEventsAfter are the DOMAIN lane: raw payloads for
 *    command and undo handlers, never for a screen.
 * Both hand out events in the present shape of their type, whatever version they were recorded in (event-translations.ts).
 * Attempts that did not succeed are not in the ledger; they have a display read of their own (attempts.ts).
 * Which rows a caller may see is business interpretation and stays with the caller. There is no append
 * here: the ledger is written only by the gate (see storage.ts).
 */
import { presentEventOf } from './event-translations.js'
import { countsAfter } from './operation-effect.js'
import { isSecretField } from './options.js'
import { malformedOption } from './request-options.js'
import { storageOf, type LedgerRow } from './storage.js'
import type { ContentErasure, EventOperationMeta } from './types.js'

/** Leaves out every field named like a secret (isSecretField) of a value, at any depth. Recorded input, both display reads
 * and undo previews share this function, so they can never drift apart. What a contract marks as secret is left out before,
 * where the contract is at hand (contract-marks.ts). */
export function maskSecrets<T>(v: T): T {
  if (Array.isArray(v)) return v.map(maskSecrets) as unknown as T
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (isSecretField(k)) continue
      out[k] = maskSecrets(val)
    }
    return out as T
  }
  return v
}

/** One ledger row as the kernel read path returns it — payload parsed and masked (secret fields removed) */
export interface LedgerReadRow {
  seq: number
  ts: string
  kind: string
  type: string
  aggregate_type: string | null
  aggregate_id: string | null
  payload: unknown
  /** Domain events only: the version of the shape `payload` has, which is the present one of its type */
  eventVersion?: number
  /** Domain events only: the version it was recorded in, where that is another one and the payload was translated */
  recordedVersion?: number
  /** Event envelope as recorded, parsed when the row carries one — its eventVersion is the recorded one too */
  meta?: EventOperationMeta
  /** Domain events only: what was erased from the payload, where something was. An audit record has the same note in its payload */
  contentErased?: ContentErasure[]
}

/** Ledger payloads are kernel-written JSON; a non-JSON payload (hand-edited row) passes through raw rather than failing the read */
export const parsePayload = (raw: string): unknown => {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * The kernel's ledger read path — the sanctioned way to show the ledger (event log + audit trail) to the
 * outside: payloads are parsed and passed through the same secret-field rule as audit input masking, so
 * password-like fields never leave through this route, domain and audit rows alike. When a surface exposes
 * the ledger, it reads through this function.
 * Which rows a given caller may see (row-range filtering, role limits) is business interpretation and stays
 * with the caller — the kernel does not decide it.
 *
 * `after` and `before` are exclusive sequence bounds: poll forward with `after` = the last sequence seen; page a
 * history screen backwards with `ascending: false` and `before` = the oldest sequence shown. `kind` keeps only
 * domain events or only audit records — narrowed before the limit is counted, so a page is a full page.
 *
 * The audit records are those of the successes. A refusal, a dry run or a redelivery is among them only if a kernel before
 * 0.15 recorded it; since then `readAttempts` has them.
 */
export async function readLedger(
  opts: PageOptions & { kind?: 'domain' | 'audit' } = {},
): Promise<LedgerReadRow[]> {
  const { kind } = opts
  const { after, before, limit, ascending } = pageOf(opts, 'a ledger sequence (an integer)')
  if (kind != null && kind !== 'domain' && kind !== 'audit') throw malformedOption('kind', "'domain' or 'audit'", kind)
  const filter = { ...(kind != null ? { kind } : {}), ...(before != null ? { before } : {}) }
  const filtered = Object.keys(filter).length > 0
  const rows = await (filtered ? storageOf().ledgerRows(after, limit, ascending, filter) : storageOf().ledgerRows(after, limit, ascending))
  if (filtered && rows.some((r) => (kind != null && r.kind !== kind) || (before != null && r.seq >= before)))
    throw new Error('The registered storage engine ignores the ledgerRows filter (kind·before) — update the physical package; the rows it answered are not the ones asked for')
  return rows.map((row) => {
    const { meta: rawMeta, version: _, ...rest } = row
    const { payload, ...versions } = row.kind === 'domain' ? presentEventOf(row, parsePayload) : { payload: parsePayload(row.payload) }
    let meta: EventOperationMeta | undefined
    try {
      meta = rawMeta ? (JSON.parse(rawMeta) as EventOperationMeta) : undefined
    } catch {
      meta = undefined
    }
    return { ...rest, payload: maskSecrets(payload), ...versions, ...(meta ? { meta } : {}) }
  })
}

/** One domain event as the domain read path returns it — payload parsed, in the present shape of its type, and NOT masked:
 * this path feeds domain logic, exactly like eventPayloadBefore. */
export interface DomainEventReadRow {
  seq: number
  ts: string
  type: string
  aggregateType: string
  aggregateId: string
  payload: unknown
  /** The version of the shape `payload` has: the present one of the event type. The kernel always fills it in */
  eventVersion?: number
  /** The version the event was recorded in — only where that is another one and the payload was translated */
  recordedVersion?: number
  /** What was erased from the payload, where something was: it tells an erased value from one that was never there */
  contentErased?: ContentErasure[]
}

/** The domain ledger read path, shared by the three functions below — parses rows into the public
 * shape and keeps the two payload standards apart from readLedger: THIS lane serves command·undo
 * handlers (raw payloads, like eventPayloadBefore for projectors), while readLedger is the masked
 * display lane for surfaces. Filtering by references INSIDE the payload (a parent id and the like)
 * is deliberately not a kernel capability — fetch with these functions and filter app-side. */
export const toDomainReadRow = (row: LedgerRow): DomainEventReadRow => ({
  seq: row.seq,
  ts: row.ts,
  type: row.type,
  aggregateType: row.aggregate_type ?? '',
  aggregateId: row.aggregate_id ?? '',
  ...presentEventOf(row, parsePayload),
})

/**
 * The domain event at an exact sequence — `undefined` when no DOMAIN row sits there (audit rows are
 * never domain events). Pass `expectedType` to make the caller's assumption loud: a row of a
 * different type throws (a plain Error — a programming defect, not a business refusal), because a
 * handler misreading which event it selected would judge against the wrong facts.
 */
export async function readDomainEvent(seq: number, expectedType?: string): Promise<DomainEventReadRow | undefined> {
  const row = await storageOf().domainEventRowBySeq(seq)
  if (!row) return undefined
  if (expectedType !== undefined && row.type !== expectedType)
    throw new Error(`Ledger seq ${seq} holds '${row.type}', not the expected '${expectedType}' — the caller selected the wrong event`)
  return toDomainReadRow(row)
}

/** The latest domain event of one type on one aggregate — `undefined` when none exists. Sequence-
 * bounded variants (replay-safe projector reads) stay with eventPayloadBefore; this one is for
 * command·undo handlers judging the CURRENT latest fact. */
export async function readLatestDomainEvent(type: string, aggregateId: string): Promise<DomainEventReadRow | undefined> {
  const row = await storageOf().latestDomainEventRow(type, aggregateId)
  return row ? toDomainReadRow(row) : undefined
}

/** Every domain event strictly after a sequence, ascending — the undo contract's "related changes
 * after the original" read. `types` and `aggregateIds` filter by exact match (AND when both given;
 * an empty list means no filter on that dimension). There is NO default limit: a silently truncated
 * answer would understate later changes and corrupt the caller's judgment — pass `limit` to page
 * only when you consume incrementally, and finish the scan before deciding.
 *
 * `inEffect` leaves out what was undone since, and the compensations that undid it: together they changed nothing. A
 * change that was restored (its undo was undone) is there again. This is the read for "did anything happen since that an undo
 * would overwrite". It asks the engine once per operation, so narrow it with `types` and `aggregateIds`; `limit` counts the
 * events that are left. */
export async function readDomainEventsAfter(
  afterSeq: number,
  filter: { types?: readonly string[]; aggregateIds?: readonly string[]; limit?: number; inEffect?: boolean } = {},
): Promise<DomainEventReadRow[]> {
  const norm = {
    ...(filter.types && filter.types.length > 0 ? { types: filter.types } : {}),
    ...(filter.aggregateIds && filter.aggregateIds.length > 0 ? { aggregateIds: filter.aggregateIds } : {}),
    ...(filter.limit !== undefined && !filter.inEffect ? { limit: filter.limit } : {}),
  }
  const rows = await storageOf().domainEventRowsAfter(afterSeq, norm)
  if (!filter.inEffect) return rows.map(toDomainReadRow)
  const counts = countsAfter(afterSeq)
  const left: DomainEventReadRow[] = []
  for (const row of rows) {
    if (filter.limit !== undefined && left.length >= filter.limit) break
    if (await counts(row)) left.push(toDomainReadRow(row))
  }
  return left
}
