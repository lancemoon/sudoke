import type { IdentityAccount } from '../src/identity.js'
import type { AttemptRow, StoragePort, StoredDelegation, LedgerRow } from '../src/storage.js'
import type { DomainEvent, EventOperationMeta } from '../src/types.js'

/**
 * Minimal in-memory StoragePort for kernel contract tests — call order and failure injection only.
 * Atomicity·durability·serialization are proven by the real SQLite integration tests (infra-sqlite/test),
 * not here: the memory fixture has no rollback and no lock (a single-threaded test process needs neither),
 * so transaction-scoped and interleaving assertions live there.
 */
/** The memory fixture's extras beyond the port — row visibility, idempotency rewriting, failure injection */
export interface MemoryStorageFixture extends StoragePort {
  /** Domain (event) rows, in sequence order */
  readonly eventRows: { seq: number; ts: string; type: string; aggregate_type: string | null; aggregate_id: string | null; payload: string }[]
  /** Audit rows (raw payload JSON), in sequence order */
  readonly auditRows: string[]
  /** Attempts that did not succeed (raw payload JSON), in sequence order */
  readonly attemptRows: string[]
  /** Stored idempotency rows by `${subjectId}|${act}|${command}|${requestKey}` — tests rewrite inputHash to simulate past generations */
  idempotencyRows: Map<string, { inputHash: string; resultJson: string }>
  /** The accounts of a test on this fixture (accounts.ts) */
  readonly accounts: Map<string, IdentityAccount>
  /** Set an Error to make the next append of that kind throw (failure injection) */
  fail: { domainRow?: Error; auditRow?: Error; attemptRow?: Error }
}

export function memoryStorage(): MemoryStorageFixture {
  let seq = 0
  // one ledger — domain and audit rows share the sequence (as in the physical events table)
  const rows: { seq: number; ts: string; kind: string; type: string; aggregate_type: string | null; aggregate_id: string | null; payload: string }[] = []
  const delegations = new Map<string, StoredDelegation>()
  const idempotency = new Map<string, { inputHash: string; resultJson: string }>()
  const fail: MemoryStorageFixture['fail'] = {}
  let attempts: AttemptRow[] = []
  let attemptSeq = 0
  const secret = new TextEncoder().encode('kernel-test-secret')
  // operation envelopes keyed by row seq (the capability the kernel requires from every engine)
  const metas = new Map<number, EventOperationMeta>()
  const appendDomain = async (e: DomainEvent, ts: string) => {
    if (fail.domainRow) throw fail.domainRow
    rows.push({ seq: ++seq, ts, kind: 'domain', type: e.type, aggregate_type: e.aggregate_type, aggregate_id: e.aggregate_id, payload: JSON.stringify(e.payload) })
    return seq
  }
  const recorded = (kind: string, seq: number) => rows.find((r) => r.kind === kind && r.seq === seq)!
  const domainRowsOf = async () => rows.filter((r) => r.kind === 'domain') as LedgerRow[]
  const port: MemoryStorageFixture = {
    get eventRows() {
      return rows.filter((r) => r.kind === 'domain')
    },
    get auditRows() {
      return rows.filter((r) => r.kind === 'audit').map((r) => r.payload)
    },
    get attemptRows() {
      return attempts.map((r) => r.payload)
    },
    accounts: new Map(),
    idempotencyRows: idempotency,
    fail,
    sql: {
      // The memory fixture carries no SQL dialect — projections·queries in these tests keep their own state
      prepare: () => {
        throw new Error('sql is not available in the memory storage fixture')
      },
      exec: async () => {},
    },
    jwtSecret: () => secret,
    appendDomainRow: appendDomain,
    appendAuditRow: async (payloadJson) => {
      if (fail.auditRow) throw fail.auditRow
      rows.push({ seq: ++seq, ts: new Date().toISOString(), kind: 'audit', type: 'audit.command', aggregate_type: null, aggregate_id: null, payload: payloadJson })
    },
    domainRows: domainRowsOf,
    operationLedger: {
      // the kernel requires the capability from every engine — the memory fixture keeps the
      // envelopes beside the rows in a parallel map (no locking semantics needed single-threaded)
      appendDomainRowWithMeta: async (e, ts, meta) => {
        const rowSeq = await appendDomain(e, ts)
        metas.set(rowSeq, meta)
        return rowSeq
      },
      eventsOfOperation: async (operationId) => (await domainRowsOf()).filter((r) => metas.get(r.seq)?.operationId === operationId),
      compensationsOf: async (sourceOperationId) =>
        (await domainRowsOf()).filter((r) => metas.get(r.seq)?.undoOfOperationId === sourceOperationId).map((r) => r.seq),
      readSnapshot: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    },
    attemptLog: {
      outsideWriteLane: true, // nothing waits here
      append: async (row) => {
        if (fail.attemptRow) throw fail.attemptRow
        attempts.push({ seq: ++attemptSeq, ...row })
      },
      rows: async (after, limit, ascending, filter = {}) => {
        const page = attempts.filter(
          (r) => r.seq > after && (filter.before === undefined || r.seq < filter.before) && (filter.result === undefined || r.result === filter.result) && (filter.command === undefined || r.command === filter.command),
        )
        return (ascending ? page : page.reverse()).slice(0, limit).map((r) => ({ ...r }))
      },
      deleteBefore: async (ts) => {
        const before = attempts.length
        attempts = attempts.filter((r) => r.ts >= ts)
        return before - attempts.length
      },
    },
    contentRewrite: {
      replaceEvents: async (changed) =>
        changed.forEach(({ seq, payload, meta }) => {
          recorded('domain', seq).payload = payload
          metas.set(seq, JSON.parse(meta))
        }),
      replaceAudits: async (changed) => changed.forEach(({ seq, payload }) => void (recorded('audit', seq).payload = payload)),
      replaceAttempts: async (changed) => changed.forEach(({ seq, payload }) => void (attempts.find((r) => r.seq === seq)!.payload = payload)),
      replaceStoredResults: async (changed) => changed.forEach((r) => void (idempotency.get(`${r.subjectId}|${r.act}|${r.command}|${r.requestKey}`)!.resultJson = r.resultJson)),
      storedResultsOf: async (operationIds) =>
        [...idempotency].flatMap(([key, { resultJson }]) => {
          const [subjectId, act, command, requestKey] = key.split('|')
          const stored = JSON.parse(resultJson)
          const items = command === 'batch' ? stored.result?.results ?? [] : []
          return [stored, ...items].some((r) => operationIds.includes(r?.operation?.id)) ? [{ subjectId, act, command, requestKey, resultJson }] : []
        }),
    },
    domainEventRowBySeq: async (seq) => (await domainRowsOf()).find((r) => r.seq === seq),
    latestDomainEventRow: async (type, aggregateId, before = Infinity) =>
      [...(await domainRowsOf())].reverse().find((r) => r.type === type && r.aggregate_id === aggregateId && r.seq < before),
    domainEventRowsAfter: async (afterSeq, filter) => {
      const page = (await domainRowsOf()).filter(
        (r) =>
          r.seq > afterSeq &&
          (!filter.types || filter.types.includes(r.type)) &&
          (!filter.aggregateIds || filter.aggregateIds.includes(r.aggregate_id ?? '')),
      )
      return filter.limit !== undefined ? page.slice(0, filter.limit) : page
    },
    ledgerRows: async (after, limit, ascending, filter) => {
      const page = rows.filter((r) => r.seq > after && (filter?.before === undefined || r.seq < filter.before) && (filter?.kind === undefined || r.kind === filter.kind))
      page.sort((a, b) => (ascending ? a.seq - b.seq : b.seq - a.seq))
      return page.slice(0, limit).map((r) => ({ ...r })) as LedgerRow[]
    },
    delegationById: async (id) => delegations.get(id),
    findIdempotency: async (subjectId, act, command, requestKey) => idempotency.get(`${subjectId}|${act}|${command}|${requestKey}`),
    insertIdempotency: async (row) => {
      idempotency.set(`${row.subjectId}|${row.act}|${row.command}|${row.requestKey}`, { inputHash: row.inputHash, resultJson: row.resultJson })
    },
    immediate: async (fn) => fn(),
    rebuild: async (_clearTables, fn) => fn(),
  }
  return port
}
