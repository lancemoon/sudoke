import { assertMayWrite, assertNotTranslating } from './hook-mark.js'
import { undeclaredOutside } from './projection-tables.js'
import { assertOpenFor, assertUnset, defaultKernelState } from './state.js'
import { checkedHandle } from './table-check.js'
import { isKernelTable, splitTableName, TABLE_NAME_RE } from './table-names.js'
import type { DomainEvent, EventOperationMeta } from './types.js'

/**
 * Physical storage port — the kernel states the capabilities it requires; a separate physical
 * package (default: @sudoke/infra-sqlite) implements and registers them at assembly time.
 * The kernel itself imports no storage engine, no filesystem, no secret store.
 *
 * The port is asynchronous (Promise-returning). Node's client libraries for networked engines
 * (Postgres and the like) are async-only, while an async port can also wrap a synchronous engine
 * (SQLite calls resolve immediately) — the reverse is impossible, so async is the one contract
 * every engine fits. Which engine serves the port stays the physical layer's choice.
 *
 * Required capabilities (the contract behind this port — swapping the implementation must uphold all of them):
 * 1. Write-lock transactions — `immediate` takes the write lock up front, before the first read, by an
 *    engine-appropriate means (SQLite: BEGIN IMMEDIATE + busy wait; Postgres: a transaction-dedicated
 *    connection + an advisory transaction lock). A deferred read→write upgrade fails under overlap with
 *    another process's commit, which would break concurrent-retry settlement; lock waits are absorbed
 *    by the adapter. Overlapping `immediate` closures must never observe each other's uncommitted
 *    state — the adapter serializes them (in-process queue or DB-level lock, as the engine requires).
 *    The same lane covers EVERY writer of the ledger: replay (`rebuild`) and audit rows appended outside a transaction
 *    serialize with command writes too, so ledger sequences become visible in commit order — a consumer advancing
 *    a sequence cursor can never skip a record that commits later with a lower sequence. Locking and
 *    connection routing are the physical layer's internal concern; engine-specific means stay out of
 *    the kernel's execution code.
 *    Nobody waits for the lane without end: an adapter that does not get its turn within its limit rejects with
 *    an error whose `code` is 'STORAGE_BUSY', having run nothing, and never runs the closure later. The limit is
 *    the adapter's own option (a shorter one for records outside a transaction, an attempt or an audit row: their
 *    caller waits for an answer that is already decided). It covers the wait alone, not the work of a transaction that
 *    has its turn; for a transaction that does no work in its turn there is 9.
 * 2. Durable ordered append — event rows are monotonically sequenced and written inside the caller's
 *    transaction, so execution, projection and recording commit or vanish together.
 * 3. Idempotency uniqueness — one stored result per (subjectId, act, command, requestKey); a duplicate
 *    insert surfaces as a constraint error inside the caller's transaction (settled as a concurrent retry).
 * 4. A transaction's context ends with it — a statement issued later from the same async context (a forgotten
 *    await) is an outside statement, never part of whatever transaction is open by then.
 * 5. Attempts beside the ledger — what did not succeed (a refusal, a dry run, a redelivery) is recorded in a table with
 *    a sequence of its own (`attemptLog`). On an engine with concurrent writers such an append does not stand in the
 *    write lane: it neither waits for it nor joins a transaction of the caller, so a refusal is recorded while a long
 *    write is open. An engine with a single writer records behind the open write, within the shorter limit of 1.
 * 6. A store that is not ready is named — where the kernel's tables are missing, or not in the form this version needs, and the
 *    adapter does not or cannot put that right, everything that needs them rejects with an error whose `code` is
 *    'STORAGE_NOT_PREPARED', having run nothing. The message is the diagnosis for the operator, and the kernel prints it: what was found, what
 *    is needed, how to get there — and no connection string, no row. The next call asks again, so that the same
 *    process works once the tables are there. An engine that opens its store in the process throws the same error there instead.
 * 7. A row stays, its content may go (optional, `contentRewrite`) — the only change to a recorded row there is: the content of
 *    rows named one by one is replaced inside a write transaction of the caller, and with it no sequence, time, type, target
 *    or key.
 * 8. Looking without touching (optional, `schemaStatus`) — a tool asks how a database is before the new code is deployed to it. It
 *    sets `globalThis[Symbol.for('sudoke.look-only')] = true` before it assembles the app, and an adapter that is opened while the mark is
 *    there creates and upgrades nothing, takes no lock, and has every write refused by the database. Only code in the same process can
 *    set it.
 * 9. Nobody idles in the lane without end — a write transaction (`immediate`) that asks nothing of the database for longer than the adapter's
 *    limit, between two statements or after the last one, is not kept: everything is rolled back, and `immediate` rejects with an error whose
 *    `code` is 'STORAGE_IDLE_LIMIT', whatever the closure answers or throws. A statement the closure issues after that is rejected with the
 *    same code and runs nowhere. A server ends the transaction at the limit, and the next writer has its turn then. An engine within
 *    the process has no means to stop the closure: the lane is free when that has come back. What counts is the time
 *    between statements, never the length of the transaction. The limit is an option of the adapter: it sets none for `rebuild`, and with 0 none at
 *    all. A server may have one of its own. The adapter never loosens that: the smaller of the two holds, under the same code, and it also holds for a
 *    rebuild and a read snapshot, which then reject with an error that names it.
 *
 * 10. A tool gets a connection (optional, `withConnection`) — a port that has one only while a request runs says how to open such a scope, so that a
 *    tool which knows neither the engine nor the platform can do its work in it. A port that is connected by itself leaves the member out.
 *
 * The contract is executable: `test/storage-conformance.ts` in the kernel repository is one suite every
 * engine runs (infra-sqlite, infra-postgres, the kernel's own test adapter).
 *
 * The port also exposes the raw SQL dialect (`sql`) for the app's projections and queries — those are
 * app-owned content written in the dialect of the registered physical layer, which is why the handle
 * passes through here rather than the kernel speaking SQL itself. An engine writes no guard into it: what hooks may do
 * with it is decided where the kernel hands it out (storageOf, db, outsideLedger).
 */

/** Minimal statement surface the app's projections·queries rely on (prepare/exec dialect handle).
 * Statements resolve rather than return rows directly, so networked engines sit behind the same handle */
export interface SqlStatement {
  /** The first row — a nullish value when there is none (undefined on SQLite, null on Postgres: test `== null` or
   * truthiness, never one of the two) */
  get(...args: unknown[]): Promise<unknown>
  all(...args: unknown[]): Promise<unknown[]>
  run(...args: unknown[]): Promise<unknown>
}
export interface SqlDialect {
  prepare(sql: string): SqlStatement
  exec(sql: string): Promise<void>
}

export interface StoredDelegation {
  id: string
  subject_id: string
  name: string
  scopes: string /* JSON array: '*' | 'commandName' | 'read:queryName' | 'read:*', each optionally followed by ':target' */
  issued_at: string
  expires_at: string
  revoked_at: string | null
}
export interface LedgerRow {
  seq: number
  /** ISO-8601 UTC with the zone written out (`2026-12-17T01:23:45.678Z`) — domain and audit rows alike */
  ts: string
  /** 'domain' (event) | 'audit' */
  kind: string
  type: string
  aggregate_type: string | null
  aggregate_id: string | null
  payload: string
  /** Event format version (defaults to 1; legacy rows carry none) — engines with the operation-ledger capability persist it */
  version?: number
  /** Event envelope (EventOperationMeta as JSON) — present only on engines with the operation-ledger capability */
  meta?: string
}
/** What a display read of the ledger may be narrowed to (see StoragePort.ledgerRows) */
export interface LedgerRowFilter {
  kind?: 'domain' | 'audit'
  before?: number
}
/** One recorded attempt that did not succeed */
export interface AttemptRow {
  seq: number
  /** The time the kernel gave it, in the form of LedgerRow.ts */
  ts: string
  /** 'refused' | 'dry-run' | 'replay' */
  result: string
  /** The name the request came under: a command, registered or not, 'batch' or 'undo' */
  command: string
  /** The whole record as JSON, `result` and `command` included */
  payload: string
}
/** What a read of the attempts may be narrowed to (see AttemptLogCapability.rows) */
export interface AttemptRowFilter {
  before?: number
  result?: string
  command?: string
}
export interface IdempotencyHit {
  inputHash: string
  resultJson: string
}

export interface StoragePort {
  /** SQL dialect handle for app-owned projections and queries (business reads/writes against read tables) */
  sql: SqlDialect
  /** The server's secret — provisioned by the app (deployment premise), kept by the physical layer. The kernel keys two digests
   * with it: the one of the input stored under a requestKey, and the hash of an undo plan. With another value every resend of an
   * earlier request is refused as a conflict, and every preview has to be taken again. The kernel signs no token with it; the name is from
   * the time when it did. */
  jwtSecret(): Uint8Array

  /** Physical append of a domain event (format validation stays kernel-side in appendEvent) — returns the sequence */
  appendDomainRow(e: DomainEvent, ts: string): Promise<number>
  /** The audit row of a success, written inside the transaction of its command */
  appendAuditRow(payloadJson: string): Promise<void>
  /** Every domain event row in sequence order, all at once — for tests and small tools. The kernel's replay pages
   * through domainEventRowsAfter instead, so a long ledger is never held in memory */
  domainRows(): Promise<LedgerRow[]>
  /** Ledger page read — rows strictly after `after`, up to `limit`, in ascending (true) or descending (false)
   * sequence order, domain and audit rows alike. Feeds the kernel's sanctioned ledger read path (readLedger).
   * The filter narrows BEFORE the limit is counted: `kind` to one kind of row, `before` to sequences
   * strictly below it. An engine that does not implement the filter must not be handed one silently — the
   * kernel checks the rows it gets back. */
  ledgerRows(after: number, limit: number, ascending: boolean, filter?: LedgerRowFilter): Promise<LedgerRow[]>

  /** Domain-ledger read lane — the exact lookups behind the kernel's domain ledger read path
   * (readDomainEvent·readLatestDomainEvent·readDomainEventsAfter). Domain rows only, in sequence
   * order. Like every port read, these join the caller's context: inside a gate transaction or an
   * undo preview's read snapshot they observe that snapshot — never a different moment. Filter lists
   * passed by the kernel are non-empty when present (an empty list is normalized to no filter
   * kernel-side before the call). No payload masking happens at this layer. */
  domainEventRowBySeq(seq: number): Promise<LedgerRow | undefined>
  /** The latest domain row of one type on one aggregate — of all, or with `before` of those strictly below that sequence.
   * An engine that does not know the bound must not answer another row silently: the kernel checks the row it gets */
  latestDomainEventRow(type: string, aggregateId: string, before?: number): Promise<LedgerRow | undefined>
  /** Domain rows strictly after a sequence, optionally filtered by exact type list and aggregate id
   * list (AND when both present), ascending, up to an explicit limit (absent = unbounded — the
   * caller owns the judgment, so there is never a silent truncation) */
  domainEventRowsAfter(
    afterSeq: number,
    filter: { types?: readonly string[]; aggregateIds?: readonly string[]; limit?: number },
  ): Promise<LedgerRow[]>

  /** One row of the delegations table. (Accounts are not read through this port: they have one of their own, IdentitySource) */
  delegationById(id: string): Promise<StoredDelegation | undefined>

  findIdempotency(subjectId: string, act: string, command: string, requestKey: string): Promise<IdempotencyHit | undefined>
  insertIdempotency(row: {
    subjectId: string
    act: string
    command: string
    requestKey: string
    inputHash: string
    resultJson: string
    createdAt: string
  }): Promise<void>

  /** Write-lock transaction (capability 1) — the kernel's execution·record·idempotency atomicity unit. Rejects with
   * code 'STORAGE_BUSY' when its turn does not come within the adapter's limit, and with 'STORAGE_IDLE_LIMIT' when it had its turn and
   * idled in it for too long (capability 9) */
  immediate<T>(fn: () => Promise<T>): Promise<T>
  /** Replay transaction — clears the given derived tables, runs the replay, commits atomically.
   * Names arrive as the projector declared them: `table` or `schema.table`. An engine with schemas
   * takes a qualified name as written and resolves a bare one to its kernel schema; an engine without
   * schemas receives bare names only (the kernel refuses qualified ones at the seal when the port
   * declares no `kernelSchema`). The engine must never clear its own ledger, idempotency or attempts table. */
  rebuild<T>(clearTables: readonly string[], fn: () => Promise<T>): Promise<T>
  /** What `rebuild` would do beyond its tables (optional): the foreign keys with a deleting action by which emptying
   * `tables` changes rows of OTHER tables. The kernel asks before every rebuild and refuses one that reaches further, since
   * nothing would fill those tables again.
   *
   * - Names come in as for `rebuild` and are answered in the engine's spelling, a partition as its table. A key counts
   *   whether or not rows use it today.
   * - Not reported: a key between two of `tables`, a key without such an action (the database refuses the DELETE itself), and
   *   a key the database does not enforce.
   * - It reads the catalog and changes nothing.
   *
   * On an engine without it a rebuild runs unchecked. */
  changedByEmptying?(tables: readonly string[]): Promise<readonly ForeignKeyEffect[]>
  /** The schema the kernel tables live in — declared by engines that HAVE schemas (Postgres), absent on
   * engines that do not (SQLite). The kernel uses it to tell the kernel's own `events`·`idempotency`
   * apart from same-named app tables in other schemas, and to refuse schema-qualified projection
   * tables on an engine that could not resolve them. */
  readonly kernelSchema?: string
  /** How the store is (optional): what it is, and whether it is ready for this version of the engine. One look, whatever the state is,
   * and it changes nothing. An engine without it works; the confirmation tool of dev-checks cannot tell on it */
  schemaStatus?(): Promise<StorageSchemaStatus>
  /** The statements that make the kernel's tables what this version needs, for whoever applies them by hand (optional): one
   * script, safe to repeat. Absent on an engine that leaves nothing to do by hand */
  schemaSql?(): string
  /** Runs `work` where the port has a connection, and answers what it answers (optional, capability 10). For a port that has none by itself; without this
   * member whoever needs one just calls `work`. `url` is the connection string where the port does not know one; it wins over the one it knows.
   * Inside a scope that runs already `work` joins it. */
  withConnection?<T>(work: () => Promise<T>, url?: string): Promise<T>
  /** Release the physical connection (optional) — file removal, e.g. test cleanup, requires it on platforms that
   * lock open files. A networked engine answers a promise that settles when its connections are closed. */
  close?(): void | Promise<void>

  /** Operation-ledger extension — REQUIRED by the kernel's assembly check: an engine without it
   * fails the boot (undo is part of the kernel contract). Engines that implement it persist the
   * kernel's event envelope (EventOperationMeta) beside the payload and serve the exact lookups the
   * undo contract needs. The field stays optional on the PORT (registerStorage accepts engines in
   * earlier build stages; the seal is where completeness is demanded). Write methods here join the
   * same serialized write lane as every other writer.
   *
   * Implementation requirements for engine authors (SQLite shape; other engines equivalently):
   * - a nullable metadata column beside the payload (JSON of EventOperationMeta) — legacy rows stay NULL
   * - the event format version column set from meta.eventVersion (default 1)
   * - indexes serving eventsOfOperation and compensationsOf (SQLite: expression indexes on json_extract)
   * - a non-destructive migration adding the column to existing databases */
  operationLedger?: OperationLedgerCapability

  /** The attempts that did not succeed (capability 5) — REQUIRED by the kernel's assembly check, like the operation
   * ledger; optional in the type for the same reason. */
  attemptLog?: AttemptLogCapability

  /** Table observation (optional) — which tables changed while some code ran. The kernel asks for it only in the table
   * check (enableTableCheck, verifyProjectionTables), never on the path of a normal request; an engine without it works,
   * but the check refuses to run on it. An engine that implements it pays nothing while nobody observes. */
  tableActivity?: TableActivityCapability

  /** Replacing the content of recorded rows (optional, capability 7) — what erasePersonalContent and dropRetiredContent are made
   * of. An engine without it works, and the two refuse to run on it. The port `storageOf()` answers does not do it for an app:
   * the way is a command. */
  contentRewrite?: ContentRewriteCapability
}

/** What StoragePort.schemaStatus answers */
export interface StorageSchemaStatus {
  /** The engine's name, for people */
  readonly engine: string
  /** Which database this is, so that somebody can see whether it is the one they mean: a file, or a name and a host. Never a user or a password */
  readonly database: string
  /** The schema the kernel tables live in, on an engine that has schemas */
  readonly schema?: string
  /** The generation of the kernel's tables as found, 0 when nothing says one. Absent, like `needed`, on an engine that counts none */
  readonly generation?: number
  /** The generation this version needs. A higher one found is fine */
  readonly needed?: number
  /** Kernel tables that are not there. An engine may name other missing parts as well */
  readonly missing: readonly string[]
  /** The engine puts what is missing there whenever it opens the store, and there is no step for the operator */
  readonly preparesItself?: boolean
  /** What is wrong and how to put it right, in words. Absent when nothing has to be done */
  readonly problem?: string
}

/** What of a domain row can be replaced */
export interface EventContentRow {
  seq: number
  payload: string
  version: number
  /** The envelope as JSON */
  meta: string
}
/** One stored result with its key */
export interface StoredResultRow {
  subjectId: string
  act: string
  command: string
  requestKey: string
  resultJson: string
}

/** The content of recorded rows, replaced in place. Narrow on purpose: rows are named by sequence or key, and what is not a member
 * here cannot be changed.
 *
 * Every method belongs to the write transaction the caller is in, and rejects outside one. A row that is not there, or is of the
 * other kind, rejects the call. No row is named twice in one call, and an empty list does nothing. */
export interface ContentRewriteCapability {
  /** Payload, format version and envelope of domain rows */
  replaceEvents(rows: readonly EventContentRow[]): Promise<void>
  /** The records of audit rows in the ledger */
  replaceAudits(rows: ReadonlyArray<{ seq: number; payload: string }>): Promise<void>
  /** The records of attempts, by the sequence of their own table. Its `result` and `command` columns stay */
  replaceAttempts(rows: ReadonlyArray<{ seq: number; payload: string }>): Promise<void>
  /** What is stored for a resend. The hash of the input stays, so the key still answers */
  replaceStoredResults(rows: readonly StoredResultRow[]): Promise<void>
  /** The stored results of these operations: those with one of the ids at `operation.id`, and those of batches (command 'batch') with
   * one at `operation.id` of an element of `result.results`. The list is not empty. No index serves it: it reads the table once a call */
  storedResultsOf(operationIds: readonly string[]): Promise<StoredResultRow[]>
}

/** A foreign key that carries a DELETE over to the table that holds it */
export interface ForeignKeyEffect {
  /** The table whose rows are deleted or changed: the one that holds the key */
  table: string
  /** The table being emptied: the one the key points to */
  references: string
  onDelete: 'CASCADE' | 'SET NULL' | 'SET DEFAULT'
}

/** The attempts table — append-only for everybody but the pruning of old rows and the erasure of content, and never part of a replay */
export interface AttemptLogCapability {
  /** What the engine is. `true`: it has concurrent writers, and `append` neither waits for the write lane nor joins a
   * transaction of the caller. `false`: it has one writer, and `append` waits behind an open write for the adapter's
   * limit for records outside a transaction, then rejects with 'STORAGE_BUSY'; called inside a transaction of the
   * caller it is part of that, because there is no line to wait in from there. */
  readonly outsideWriteLane: boolean
  /** Records one attempt. The sequence is the table's own. With concurrent writers a lower sequence may become visible
   * after a higher one: unlike the ledger's, it is an order to show rows in, not a cursor that misses nothing */
  append(row: Omit<AttemptRow, 'seq'>): Promise<void>
  /** Rows strictly after `after`, up to `limit`, in ascending (true) or descending (false) sequence order. The filter
   * narrows BEFORE the limit is counted: `before` to sequences strictly below it, the others to an exact match */
  rows(after: number, limit: number, ascending: boolean, filter?: AttemptRowFilter): Promise<AttemptRow[]>
  /** Deletes the rows whose `ts` is strictly less than the given one and answers their number. The kernel calls it inside
   * the transaction of a command, and it is part of that. A deleted sequence is never given out again */
  deleteBefore(ts: string): Promise<number>
}

/** The table-observation capability — the engine's word on what app code really changed, because the kernel reads no SQL */
export interface TableActivityCapability {
  /** Runs `fn` and answers its result with the names of the tables that changed meanwhile through this adapter: by
   * statements `fn` issued, whatever handle of the port they went through, `get` and `all` included, and by what the database
   * did in consequence (cascades, triggers).
   *
   * - A row inserted, updated or deleted counts, an update to the same values too. A statement that matches no row does not.
   *   What was changed and taken back within the transaction may be reported.
   * - Names are in the engine's spelling: `table`, or `schema.table` on an engine with schemas. Kernel tables are reported
   *   like others. Temporary tables are not.
   * - Inside a transaction the observation belongs to it: one at a time, or one within another, which both report.
   *   Outside one, the statements of `fn` are observed one by one, and what other callers do is not reported.
   * - Reads are not part of it: no engine at hand can tell them reliably.
   * - What `fn` throws is thrown, without a report. */
  observe<T>(fn: () => Promise<T>): Promise<{ result: T; written: readonly string[] }>
  /** Runs `fn` outside the observations around it: what it changes is not reported to them, while an observation that starts within
   * it works as ever. What runs beside `fn` in the same observation is still reported. Inside a transaction there is nothing to
   * step out of — what `fn` changes is committed with the rest — so there it is just `fn()`. */
  unobserved<T>(fn: () => Promise<T>): Promise<T>
}

/** The operation-ledger capability — exact operation lookups for the undo contract
 * (sequence-keyed row reads live on the base port's domain-ledger read lane) */
export interface OperationLedgerCapability {
  /** Physical append carrying the envelope (format validation stays kernel-side in the gate) — returns the sequence */
  appendDomainRowWithMeta(e: DomainEvent, ts: string, meta: EventOperationMeta): Promise<number>
  /** Every domain row of one operation, in sequence order (the atomic grouping the gate wrote) */
  eventsOfOperation(operationId: string): Promise<LedgerRow[]>
  /** Sequences of committed compensation events linked to a source operation — the duplicate-compensation guard */
  compensationsOf(sourceOperationId: string): Promise<number[]>
  /** Consistent read snapshot — one point-in-time view for the whole closure (preview composition);
   * joins the read lane so it never observes a half-written operation */
  readSnapshot<T>(fn: () => Promise<T>): Promise<T>
}

/** Register the physical layer — the assembly layer (or a physical package factory like sqliteStorage) calls it before anything else */
export function registerStorage(p: StoragePort): void {
  assertOpenFor(defaultKernelState, 'registerStorage')
  assertUnset(defaultKernelState.storage, 'registerStorage')
  defaultKernelState.storage = p
}

/** The port as it was registered. Only this module needs it, for a handle that may write in hooks; everything else in the
 * kernel calls methods of the port, and storageOf passes those through */
function registeredStorage(): StoragePort {
  const s = defaultKernelState.storage
  if (!s)
    throw new Error(
      'No physical storage registered — call the physical package factory (e.g. sqliteStorage) in the assembly layer before anything else',
    )
  return s
}

/** The registered port. Its `sql` is the handle `db` is: read-only while hooks run. Every other member is the engine's
 * own, and one port always gets the same stand-in — except for `contentRewrite`, which is there and refuses. An event
 * translation does not get the port at all */
export function storageOf(): StoragePort {
  assertNotTranslating(storageOf)
  const port = registeredStorage()
  let view = views.get(port)
  if (!view) {
    let from: SqlDialect | undefined
    let sql: SqlDialect | undefined
    view = standInFor(port, (member) => {
      if (member === 'contentRewrite') return port.contentRewrite && notForApps
      if (member !== 'sql') return undefined
      if (!sql || from !== port.sql) sql = readOnlyInHooks((from = port.sql))
      return sql
    })
    views.set(port, view)
  }
  return view
}
const views = new WeakMap<StoragePort, StoragePort>()

const refuseRewrite = async (): Promise<never> => {
  throw new Error('Recorded content is replaced only by erasePersonalContent and dropRetiredContent, inside the execute of a command — register one, so that the ledger tells what was erased')
}
const notForApps: ContentRewriteCapability = { replaceEvents: refuseRewrite, replaceAudits: refuseRewrite, replaceAttempts: refuseRewrite, replaceStoredResults: refuseRewrite, storedResultsOf: refuseRewrite }

/** The real one, for content-erasure.ts alone. Not exported by the package */
export function contentRewriteOf(): ContentRewriteCapability {
  const { contentRewrite } = registeredStorage()
  if (!contentRewrite) throw new Error('The registered storage engine cannot erase content (StoragePort.contentRewrite) — install @sudoke/infra-sqlite or @sudoke/infra-postgres 0.12 or later. Nothing was changed')
  return contentRewrite
}

/** An object that is `real` in everything but the members `instead` answers. Reading, writing, listing and copying go to
 * `real`, and so does the `this` of its methods: an engine may be a class with private fields. The proxy's target is an
 * empty object because a proxy may not answer differently for a member its target has frozen. */
function standInFor<T extends object>(real: T, instead: (member: string | symbol) => unknown): T {
  const methods = new WeakMap<object, unknown>()
  const read = (member: string | symbol): unknown => {
    const replaced = instead(member)
    if (replaced !== undefined) return replaced
    const value: unknown = Reflect.get(real, member)
    if (typeof value !== 'function') return value
    let method = methods.get(value)
    if (!method) methods.set(value, (method = new Proxy(value, { apply: (fn, self, args) => Reflect.apply(fn, self === standIn ? real : self, args) })))
    return method
  }
  const standIn: T = new Proxy({} as T, {
    get: (_target, member) => read(member),
    set: (_target, member, value) => Reflect.set(real, member, value),
    has: (_target, member) => Reflect.has(real, member),
    deleteProperty: (_target, member) => Reflect.deleteProperty(real, member),
    defineProperty: (_target, member, how) => Reflect.defineProperty(real, member, how),
    ownKeys: () => Reflect.ownKeys(real),
    getPrototypeOf: () => Reflect.getPrototypeOf(real),
    getOwnPropertyDescriptor: (_target, member) => {
      const own = Reflect.getOwnPropertyDescriptor(real, member)
      return own && { value: read(member), writable: true, enumerable: own.enumerable, configurable: true }
    },
  })
  return standIn
}

/** A dialect handle whose `run` and `exec` are refused while hooks run (gate.direct_write, see hook-mark.ts), and every use
 * inside an event translation. Asked at the call, not when the statement is prepared: a statement may be prepared at boot
 * and used in a hook. */
function readOnlyInHooks(sql: SqlDialect): SqlDialect {
  const exec = (text: string): Promise<void> => {
    assertNotTranslating(exec)
    assertMayWrite(exec)
    return sql.exec(text)
  }
  const prepare = (text: string): SqlStatement => {
    assertNotTranslating(prepare)
    const { get, all, run: unguarded } = notInTranslations(sql.prepare(text))
    const run = (...args: unknown[]): Promise<unknown> => {
      assertMayWrite(run)
      return unguarded(...args)
    }
    return { get, all, run }
  }
  return standInFor(sql, (member) => (member === 'exec' ? exec : member === 'prepare' ? prepare : undefined))
}

/** A statement that is refused inside an event translation, which may have been given one that was prepared before */
function notInTranslations(statement: SqlStatement): SqlStatement {
  const guarded = <T>(use: (...args: unknown[]) => Promise<T>) => {
    const asked = (...args: unknown[]): Promise<T> => {
      assertNotTranslating(asked)
      return use(...args)
    }
    return asked
  }
  return {
    get: guarded((...args) => statement.get(...args)),
    all: guarded((...args) => statement.all(...args)),
    run: guarded((...args) => statement.run(...args)),
  }
}

/** App-facing SQL handle — the dialect of the registered physical layer, the same one as `storageOf().sql`.
 * Lazy by design: imports stay side-effect-free, resolution happens at first use (assembly registers first).
 *
 * Hooks read through it and do not write: while the kernel judges or executes a request, `run` and `exec` are refused.
 * Projection rules and code outside a kernel call write as they like. */
export const db: SqlDialect = new Proxy({} as SqlDialect, {
  get: (_target, member) => {
    const { sql } = storageOf()
    const value: unknown = Reflect.get(sql, member)
    return typeof value === 'function' ? value.bind(sql) : value
  },
})

/** SQL handle for one table outside the ledger — a table no event explains and no replay brings back (a job queue, a
 * counter, a cache). It may write everywhere, in hooks too, and joins the caller's transaction like `db` does: inside
 * `execute` the row is committed with the command or rolled back with it.
 *
 * `table` (`table` or `schema.table`) says which one: a table the projector lists in `outsideTables`, and no other. The
 * kernel does not read SQL, so it sees only in the table check (enableTableCheck) whether the statements stay with that
 * table. May be called at module level, before anything is registered: the seal judges the name. */
export function outsideLedger(table: string): SqlDialect {
  assertOutsideLedger(table)
  const sql = (): SqlDialect => {
    assertNotTranslating(sql)
    assertOutsideLedger(table) // the engine is known by now
    return checkedHandle(table, registeredStorage().sql)
  }
  return { prepare: (text) => notInTranslations(sql().prepare(text)), exec: (text) => sql().exec(text) }
}

/** The one place that says which tables `outsideLedger` serves. Judged with what is known: before the storage is
 * registered nobody can tell which schema is the kernel's, and before the seal the declarations are not complete, so the
 * name is remembered for it */
function assertOutsideLedger(name: string): void {
  if (typeof name !== 'string' || !TABLE_NAME_RE.test(name)) throw new Error(`Invalid table name: ${name} — expected 'table' or 'schema.table'`)
  const storage = defaultKernelState.storage
  if (storage && storage.kernelSchema === undefined && splitTableName(name).schema !== undefined)
    throw new Error(`The table name '${name}' is schema-qualified, but the registered storage engine has no schemas — give the bare table name`)
  if (isKernelTable(name, storage?.kernelSchema))
    throw new Error(`Not a table outside the ledger: ${name} — the ledger (events), the attempts and the idempotency records are kernel-owned`)
  if (!defaultKernelState.sealed) {
    defaultKernelState.outsideNames.add(name)
    return
  }
  const undeclared = undeclaredOutside(name)
  if (undeclared) throw new Error(undeclared)
}

/**
 * Gate-execution context and ledger appends: the kernel publishes NO ledger-append API. Domain events and
 * audit rows reach the physical ledger only through the gate's execution path (gate.ts internal functions)
 * — a direct write anywhere else would bypass the 9-stage gate. A hook cannot write the kernel's tables through `db`
 * or `storageOf().sql`, as it cannot write any other. Outside a kernel call (a script, a migration)
 * the structure does not prevent it: the SQL dialect handle is app-owned surface there, and `check:domain` looks for it.
 */
