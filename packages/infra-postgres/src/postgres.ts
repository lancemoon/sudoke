import postgres from 'postgres'
import { AsyncLocalStorage } from 'node:async_hooks'
import * as kernel from '@sudoke/kernel'
import type { AttemptRow, LedgerRow, SqlDialect, SqlStatement, StoragePort, StoredDelegation } from '@sudoke/kernel'
import { keysReachingBeyond } from './foreign-keys.js'
import { assertKernelFits } from './kernel-fit.js'
import { KERNEL_NEEDS } from './kernel-needs.js'
import { inTransaction, poolClient, type Client, type IdleLimit, type OpenTransaction } from './open-transaction.js'
import { toDollarPlaceholders } from './placeholders.js'
import { changedBetween, tableCounts, type Watch } from './table-activity.js'
import { generationOf, KERNEL_SCHEMA_GENERATION, KERNEL_TABLES, kernelObjects, kernelSchemaSql, kernelSchemaStatements, quoteIdent, schemaStatusOf, type KernelSchemaStatus } from './schema-sql.js'

/** Default advisory-lock key ('SUDK') — one writer lane per database; tests inspect pg_locks with it */
export const DEFAULT_POSTGRES_LOCK_KEY = 0x5355444b

/** Kernel tables a replay may never clear (the kernel refuses them too — this is the engine-side guard,
 * the one place that knows which schema the kernel tables actually live in) */
const REPLAY_PROTECTED: readonly string[] = ['events', 'idempotency', 'attempts']

/** The columns of one ledger row, in the order every ledger read selects them. (Sequences are compared as bigint, also on
 * tables an older version made with a 4-byte column: a larger number in a request would be an engine error there instead
 * of "no such row". The driver hands a BIGINT over as text; every sequence leaves this module through Number().) */
const ROW = 'seq, ts, version, kind, type, aggregate_type, aggregate_id, payload, meta'

/** Databases whose kernel tables this process has already seen (ensureSchema: false) — an app that opens a
 * storage again and again verifies once, not every time */
const verified = new Set<string>()

/** How long a write waits for its turn. Five seconds is what the SQLite engine always waited for another process, and
 * it leaves an answer time to reach the caller where a platform ends requests after ten */
const WRITE_WAIT_MS = 5000
/** How long a record outside a transaction waits: the answer it records is already decided, and its caller waits */
const AUDIT_WAIT_MS = 1000
/** How long a command may hold its turn without asking anything of the database */
const IDLE_LIMIT_MS = 30_000
/** The shortest limit an app may ask for. Between two statements lies the way to the database and back, and a pause of the process: a limit in that range
 * would end writes that do nothing wrong */
const SHORTEST_IDLE_LIMIT_MS = 1000
/** What setTimeout, lock_timeout and idle_in_transaction_session_timeout all take */
const LONGEST_WAIT_MS = 2 ** 31 - 1

export const waitOf = (factory: string, name: string, value: number | undefined, fallback: number, least = 1): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < least || value > LONGEST_WAIT_MS) throw new Error(`${factory}: ${name} must be a whole number of milliseconds, ${least} or more — got ${String(value)}`)
  return value
}

type Limits = Pick<PostgresStorageOptions, 'writeWaitMs' | 'auditWaitMs' | 'idleLimitMs'>
/** The three limits of an adapter */
const limitsOf = (opts: Limits) => ({
  writeWaitMs: waitOf('postgresStorage', 'writeWaitMs', opts.writeWaitMs, WRITE_WAIT_MS),
  auditWaitMs: waitOf('postgresStorage', 'auditWaitMs', opts.auditWaitMs, AUDIT_WAIT_MS),
  idleLimitMs: waitOf('postgresStorage', 'idleLimitMs', opts.idleLimitMs, IDLE_LIMIT_MS, 0),
})

/** Refuses limits nobody can mean — asked by the factories an app calls. What they open takes a shorter one, for the tests of this package */
export const assertLimits = (opts: Limits): void => {
  const { idleLimitMs } = limitsOf(opts)
  if (idleLimitMs > 0 && idleLimitMs < SHORTEST_IDLE_LIMIT_MS)
    throw new Error(`postgresStorage: idleLimitMs must be ${SHORTEST_IDLE_LIMIT_MS} milliseconds or more, or 0 to set none — got ${idleLimitMs}. A shorter one would end writes that only wait for the network between two statements`)
}

/** The setting of a session the limit on idling is made of, and its value in milliseconds. (The server writes it with a unit, 30s or 5min, which an interval reads) */
const IDLE_SETTING = 'idle_in_transaction_session_timeout'
const IDLE_IN_FORCE = `(extract(epoch FROM current_setting('${IDLE_SETTING}')::interval) * 1000)::bigint AS idle_ms`
const WHERE_IT_IS_SET = `It is ${IDLE_SETTING}, set for the server, the database, the role or the connection`
/** The port's word for "it had its turn and did nothing with it" (kernel: src/storage.ts, capability 9). Of two limits the smaller one ends a write */
const writeLimit = (ownMs: number, inForceMs: number): IdleLimit => {
  const servers = inForceMs > 0 && (ownMs === 0 || inForceMs < ownMs)
  const ms = servers ? inForceMs : ownMs
  return {
    ms,
    error: (cause) =>
      Object.assign(new Error(`The write asked nothing of the database for more than ${ms} ms while it had its turn — the server ended it and rolled it back${servers ? `. This limit is not idleLimitMs. ${WHERE_IT_IS_SET}` : ''}`, { cause }), { code: 'STORAGE_IDLE_LIMIT' }),
  }
}
/** A rebuild and a read have no limit of the adapter. Where the server has one it holds for them too, and only the operator can change that. It is a code of its own: the
 * kernel's sentence about a command that held up the others would be wrong */
const serverLimit = (what: string, ms: number): IdleLimit => ({
  ms,
  error: (cause) =>
    Object.assign(new Error(`${what} asked nothing of the database for more than ${ms} ms, and the idle limit of the server ended it — nothing of it was kept. The adapter sets no limit here. ${WHERE_IT_IS_SET}: raise it there (ALTER ROLE … SET ${IDLE_SETTING} = '10min')`, { cause }), {
      code: 'STORAGE_SESSION_IDLE_LIMIT',
    }),
})
const idleMsOf = (rows: unknown): number => Number((rows as Array<{ idle_ms: string }>)[0].idle_ms)

/** The port's word for "your turn did not come" (kernel: src/storage.ts, capability 1) */
const busy = (waitMs: number): Error => Object.assign(new Error(`The line of writers did not get to this write within ${waitMs} ms — nothing was run`), { code: 'STORAGE_BUSY' })
/** lock_not_available — what lock_timeout answers */
const LOCK_TIMED_OUT = '55P03'

/** The port's word for "the kernel's tables are not ready" (capability 6). The kernel prints the message for the operator */
const notPrepared = (message: string, cause?: unknown): Error => Object.assign(new Error(message, { cause }), { code: 'STORAGE_NOT_PREPARED' })
/** Classes of SQLSTATE that say no to a statement of the DDL whenever it is tried: no right to it (42), an object in its way
 * (42, P0 — the statements ask for that themselves), a view on the column (0A, 2B), an invalid schema name (3F). Everything
 * else — no connection, a lock, a full disk — may be over by the next attempt */
const REFUSED_DDL = /^(42|P0|0A|2B|3F)/

/** What postgresStorage answers — the kernel's storage port, with the parts the port leaves optional and this
 * engine always has */
export interface PostgresStorage extends StoragePort {
  /** The schema the kernel tables live in */
  readonly kernelSchema: string
  /** Whether the kernel's tables are there in the form this version needs — for an app that wants to know before its first
   * request, and for a check before a deployment. One read of the catalog, whatever `ensureSchema` says; `problem` is what the
   * operator has to know, and absent when all is well */
  schemaStatus(): Promise<KernelSchemaStatus>
  /** kernelSchemaSql for this adapter's schema */
  schemaSql(): string
  /** Closes the connection pool. Await it when a script or a test ends. */
  close(): Promise<void>
  /** The attempts that did not succeed */
  readonly attemptLog: NonNullable<StoragePort['attemptLog']>
  /** Which tables changed while some code ran — for the kernel's table check (tests, staging) */
  readonly tableActivity: NonNullable<StoragePort['tableActivity']>
  /** The events of one operation, its compensations, and a read of one moment — for the kernel's undo */
  readonly operationLedger: NonNullable<StoragePort['operationLedger']>
  /** Replacing the content of recorded rows — for the kernel's erasePersonalContent and dropRetiredContent */
  readonly contentRewrite: NonNullable<StoragePort['contentRewrite']>
  /** The foreign keys by which emptying tables changes others — the kernel asks before it rebuilds read tables */
  readonly changedByEmptying: NonNullable<StoragePort['changedByEmptying']>
}

/** Options of the Postgres adapter */
export interface PostgresStorageOptions {
  /** Standard connection string */
  url: string
  /** The schema the KERNEL tables live in (default `public`). Projection tables may live elsewhere —
   * list them schema-qualified in the projector (`initTables: ['public.items']`). */
  schema?: string
  /** The server's secret — required (a networked engine has no secret file). It keys what the kernel stores to recognize a resent
   * request, and the hash of an undo plan. @sudoke/identity signs tokens with the secret the app gives it, which may be this one */
  jwtSecret?: string
  /** Advisory-lock key of the write lane (default 'SUDK') — one lane per database */
  lockKey?: number
  /** Create/upgrade the kernel tables on first use (default true). `false` runs NO DDL: the tables
   * must already exist (apply `sql/kernel-schema.sql` in a migration) — the first use verifies them. When they are missing or
   * of an older generation the process runs and every request is refused (`gate.storage_not_prepared`) until they are
   * there; `schemaStatus()` tells at boot. */
  ensureSchema?: boolean
  /** How long a command or a replay waits for its turn to write, in milliseconds (default 5000). Then the caller is
   * told to retry (`gate.busy`) and nothing was run. Keep it below the time limit your platform sets for a request. */
  writeWaitMs?: number
  /** How long the record of a refusal, a dry run or a resend waits for a free connection (default 1000; it does not wait
   * for other writes). Then it is given up with one line on the standard error (`audit.write_failed`); the caller's answer stays the same. */
  auditWaitMs?: number
  /** How long a command may have its turn without asking anything of the database, in milliseconds (default 30000, 1000 at least) — a hook that
   * waits for another service, while every other write stands behind it. Counted from one statement to the next, not over the whole command.
   * Past it the server ends the transaction (`idle_in_transaction_session_timeout`, set for that transaction alone), the next writer has
   * its turn, and the caller gets `gate.idle_limit`. Where the server, the database or the role has a shorter limit, that one holds: the adapter never loosens it. `0`: the
   * adapter sets none, and theirs holds as it is. So it does for rebuilds, for which the adapter never sets one. */
  idleLimitMs?: number
  /** postgres.js connection options, merged over the adapter's defaults (`prepare: false`, `max: 10`,
   * `idle_timeout: 20`, `connect_timeout: 10`, server notices dropped) — pool size for serverless, `ssl`, a
   * unix socket `host`, `debug`, `onnotice`, … Keep `prepare: false` behind a transaction pooler. */
  options?: postgres.Options<Record<string, postgres.PostgresType>>
}

/**
 * Postgres physical layer — a networked-engine implementation of the kernel storage port.
 *
 * The kernel defines the required capabilities; this package satisfies them for any Postgres
 * (Supabase · Neon · RDS · self-hosted — the adapter depends on the engine's protocol, not on a
 * platform: no supabase-js, no RLS, no platform services. The database is reached by a standard
 * connection string and the gate stays the single authorization point):
 * - write-lock transactions — every `immediate` runs on its own transaction connection and takes
 *   `pg_advisory_xact_lock` up front, so overlapping writers serialize at the database (across
 *   processes too), and a deferred read→write upgrade can never race another commit
 * - durable, monotonically sequenced event rows appended inside the caller's transaction
 *   (the events table uses an identity column; INSERT ... RETURNING surfaces the sequence)
 * - one stored idempotency result per (subject, act, command, requestKey) — the primary key
 *   surfaces a duplicate insert as a constraint error inside the caller's transaction, which the
 *   gate settles as a concurrent retry
 *
 * Concurrency model vs the SQLite adapter: Postgres connections are real, so there is no
 * in-process queue. Every WRITER passes one shared lane (`writeTransaction`: a transaction-dedicated
 * connection + the advisory lock up front) — commands (`immediate`), replay (`rebuild`) and
 * ledger rows appended outside a transaction alike — so writers serialize across processes and adapter
 * instances, and ledger sequences become visible in commit order (a cursor consumer can never
 * skip a later-committing lower sequence). Reads outside a transaction read the latest committed
 * snapshot (MVCC — an open transaction's uncommitted rows are never visible), and app-owned
 * statements issued inside a transaction are routed to that transaction's connection via
 * AsyncLocalStorage — they see their own uncommitted writes, exactly as the port contract
 * requires. The routing ends WITH the transaction: a statement a command forgot to await goes to the
 * pool, never onto a connection that serves somebody else's transaction by then. A nested `immediate`
 * is a loud defect (it would deadlock on the advisory lock), refused immediately.
 *
 * The record of an attempt that did not succeed (`attemptLog`) is not one of those writers. It goes to a table of its own
 * on a connection of its own, so it is there while a long command still runs, and it stays when a transaction around
 * the caller is rolled back.
 *
 * A writer waits for its turn — a free connection, then the lock — for `writeWaitMs` (`auditWaitMs` for a record
 * outside a transaction) and gives up with STORAGE_BUSY. Without a limit one long command would hold every
 * writer behind it, and each of them a connection the reads need as well.
 *
 * A writer that HAS its turn may leave the database idle for `idleLimitMs`, or for less where the server is stricter. The server ends it then, with its session: the lock is free at
 * once, the pool opens another connection for the next request, the caller is told STORAGE_IDLE_LIMIT, and what the code of the
 * transaction still asks for runs nowhere (open-transaction.ts). A connection lost for another reason is treated the same, under its own error.
 *
 * The port speaks `?` placeholders (port style, same as the SQLite dialect); this adapter
 * translates them to `$n` (placeholders.ts). App-owned SQL is responsible for its own schema
 * qualification: kernel tables live in `opts.schema` (default public), and statements outside
 * transactions do not get a transaction-local search_path — qualify names or use the default schema.
 *
 * Kernel tables and projection tables may live in DIFFERENT schemas: give the kernel its own
 * (`schema: 'sudoke'`) and list the app's read tables schema-qualified in the projector
 * (`initTables: ['public.items']`). A bare table name in the projector still means "in the kernel
 * schema" (the historical behavior). Keeping the kernel tables out of an app schema matters where
 * that schema is served by an auto-generated data API (Supabase `public`): the ledger, the
 * delegations and the stored idempotency results must not be reachable around the gate.
 *
 * Boot. The assembly layer calls this factory first and registers the returned port itself — the
 * factory is pure with respect to kernel state. It starts connecting right away, and every operation
 * awaits that one attempt: a catalog read finds out whether the kernel tables (events ·
 * delegations · idempotency · attempts) and their indexes are there, and which generation of the DDL prepared them.
 * Only when one is missing or the generation is older does the DDL run, in one transaction under the write
 * lane's lock, so several processes booting on an empty database take turns instead of failing on each
 * other's CREATE. A failed attempt is reported to the operations waiting
 * for it and then forgotten: the next operation tries again, so a process started before its database is
 * up recovers by itself.
 *
 * `ensureSchema: false` turns the runtime DDL OFF for apps that own their schema through
 * migrations (or connect with a role that has no DDL rights): apply `sql/kernel-schema.sql` (the
 * same statements — see schema-sql.ts) in a migration instead. The first use then only VERIFIES
 * the tables exist, at the generation this version needs, and rejects with STORAGE_NOT_PREPARED and the whole diagnosis when they do not; nothing is
 * created or altered. The process keeps running, and works as soon as the script was applied. `schemaStatus()` asks the same at any time. So the database is migrated first and the code follows; a newer generation is fine.
 *   registerStorage(postgresStorage({ url: process.env.XXX_DATABASE_URL, jwtSecret: process.env.XXX_JWT_SECRET }))
 * Connection options follow hosted-pooler premises: prepared statements are disabled
 * (transaction poolers such as Supavisor/pgbouncer break named statements).
 */
export function postgresStorage(opts: PostgresStorageOptions): PostgresStorage {
  assertKernelFits(kernel, KERNEL_NEEDS)
  assertLimits(opts)
  return openPostgresStorage(opts).port
}

/** A tool that only asks how the database is (kernel: src/storage.ts, capability 8) */
export const openedToLook = (): boolean => (globalThis as Record<symbol, unknown>)[Symbol.for('sudoke.look-only')] === true

/** What the storages of single requests have in common (request-storage.ts) */
export interface SharedByRequests {
  /** The databases whose tables were found in order before, whatever `ensureSchema` says */
  readonly prepared: Set<string>
  /** Whether the app was assembled to look only */
  readonly lookOnly: boolean
}

/** The adapter together with a close that says how long it may take — not exported by the package, and without the checks of its factories. With `shared` nothing connects before a
 * statement needs to. */
export function openPostgresStorage(opts: PostgresStorageOptions, shared?: SharedByRequests): { port: PostgresStorage; end: (waitMs: number) => Promise<void> } {
  const schema = opts.schema ?? 'public'
  const lockKey = opts.lockKey ?? DEFAULT_POSTGRES_LOCK_KEY
  if (!opts.jwtSecret)
    throw new Error('postgresStorage requires jwtSecret — a networked engine has no secret file; provision it from the app environment')
  const secret = new TextEncoder().encode(opts.jwtSecret)
  const { writeWaitMs, auditWaitMs, idleLimitMs } = limitsOf(opts)
  /** Quoted names — schema·table names are ours or the projector's, never caller text with parameters */
  const S = quoteIdent(schema)

  const sql = postgres(opts.url, {
    prepare: false, // transaction poolers reuse server connections across clients — named statements would break
    max: 10,
    idle_timeout: 20,
    connect_timeout: 10,
    // the driver prints server notices to stdout by default — that channel belongs to the app (an MCP stdio
    // server speaks its protocol there)
    onnotice: () => {},
    ...opts.options,
  })

  // ===== looking only =====

  /** Every statement then runs in a transaction the database itself keeps from writing, and nothing below creates a table or takes a lock */
  const lookOnly = shared ? shared.lookOnly : openedToLook()
  const begin = <T>(isolation: string, fn: (tx: OpenTransaction) => Promise<T>): Promise<T> => inTransaction(sql, [isolation, lookOnly ? 'read only' : ''].filter(Boolean).join(' '), fn)
  const pool = poolClient(sql)

  // ===== boot =====

  const lockLane = `SELECT pg_advisory_xact_lock(${lockKey})`
  /** The same, giving up after a time (lock_timeout covers advisory locks). ONE statement, as it always was: a pooler in
   * between sees nothing new, and it costs no extra round trip. Read it from the inside out: remember the setting,
   * shorten it, wait, and put the setting back for the statements that follow. Each step is a subquery of its own
   * because Postgres promises no order inside one select list; OFFSET 0 keeps the planner from merging the steps, so a
   * step has its row only after the one below it is done. The limit for idling is set along with it, unless the session has a shorter one, and like every setting here
   * for this transaction only: whoever has the connection next does not meet it. The answer is the limit the session had. */
  const lockLaneWithin = (ms: number, idleMs: number) =>
    `SELECT set_config('lock_timeout', waited.setting, true), waited.idle_ms${idleMs > 0 ? `, set_config('${IDLE_SETTING}', least(nullif(waited.idle_ms, 0), ${idleMs}) || 'ms', true)` : ''} FROM (` +
    `SELECT shortened.setting, shortened.idle_ms, pg_advisory_xact_lock(${lockKey}) FROM (` +
    `SELECT remembered.setting, remembered.idle_ms, set_config('lock_timeout', '${ms}ms', true) FROM (` +
    `SELECT current_setting('lock_timeout') AS setting, ${IDLE_IN_FORCE} OFFSET 0) remembered OFFSET 0) shortened OFFSET 0) waited`

  /** Which of these relations exist in the kernel schema, with their comments — names are inlined (they are ours),
   * so the read needs no array parameter and works with `fetch_types: false` too */
  const existing = async (names: readonly string[]): Promise<Map<string, string | null>> => {
    const list = names.map((n) => `'${n.replaceAll("'", "''")}'`).join(', ')
    const rows = await pool.unsafe(
      `SELECT c.relname AS name, pg_catalog.obj_description(c.oid, 'pg_class') AS comment FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'i', 'I') AND c.relname IN (${list})`,
      [schema],
    )
    return new Map((rows as unknown as Array<{ name: string; comment: string | null }>).map((r) => [r.name, r.comment]))
  }

  /** What the driver will really connect to — the options may name another database than the URL */
  const target = `${sql.options.database} at ${sql.options.path || [sql.options.host].flat().map((host, i) => `${host}:${[sql.options.port].flat()[i]}`).join(', ')}`
  const schemaStatus = async (): Promise<KernelSchemaStatus> => schemaStatusOf(target, schema, await existing(KERNEL_TABLES))

  const boot = async (): Promise<void> => {
    if (lookOnly) return // tables that are missing fail the statement that needs them, and schemaStatus says why
    // what the driver will really connect to — the options may name another database than the URL
    const { host, port, database: name, user } = sql.options
    const database = JSON.stringify([host, port, name, user, schema])
    if (shared?.prepared.has(database)) return
    await prepare(database)
    shared?.prepared.add(database)
  }
  const prepare = async (database: string): Promise<void> => {
    if (opts.ensureSchema === false) {
      if (verified.has(database)) return
      // a missing migration is named here, instead of ending as a relation-does-not-exist error deep inside a command
      const { problem } = await schemaStatus()
      if (problem) throw notPrepared(`postgresStorage({ ensureSchema: false }): ${problem}`)
      verified.add(database)
      return
    }
    const objects = kernelObjects(schema)
    const present = await existing(objects)
    if (objects.every((name) => present.has(name)) && generationOf(present.get('events')) >= KERNEL_SCHEMA_GENERATION) return // up to date — one read, no DDL, no lock
    await begin('', async ({ client }) => {
      await client.unsafe(lockLane)
      for (const statement of kernelSchemaStatements(schema)) await client.unsafe(statement) // one source with sql/kernel-schema.sql
    }).catch((err: unknown) => {
      const state = (err as { code?: unknown } | null)?.code
      if (typeof state !== 'string' || state.length !== 5 || !REFUSED_DDL.test(state)) throw err
      const found = present.has('events') ? `found generation ${generationOf(present.get('events'))}` : 'found none'
      throw notPrepared(
        `postgresStorage could not prepare the kernel tables in schema "${schema}" (${found}, this version needs generation ${KERNEL_SCHEMA_GENERATION}) — Postgres refused: ${(err as Error).message}. ` +
          `Where the app's role may not change the schema, apply the kernel DDL with one that may (kernelSchemaSql('${schema}') from @sudoke/infra-postgres prints it).`,
        err,
      )
    })
  }

  let attempt: Promise<void> | undefined
  const ready = (): Promise<void> =>
    (attempt ??= boot().catch((err) => {
      attempt = undefined // the next operation tries again
      throw err
    }))
  // started now so the first request does not wait for it. Its failure surfaces at the first use; without this
  // an instance that is created but never used would turn it into a process-level unhandled rejection
  if (!shared) ready().catch(() => {})

  // ===== routing =====

  /** Transaction routing — statements issued inside `immediate`·`rebuild`·`readSnapshot` land on that
   * transaction's connection, for as long as it is open */
  const txCtx = new AsyncLocalStorage<OpenTransaction>()
  /** Throws in the code of a transaction that was lost: its statements belong nowhere any more */
  const inTx = (): boolean => {
    const current = txCtx.getStore()
    current?.assertNotLost()
    return current?.open === true
  }
  const clientOf = (): Client => (inTx() ? txCtx.getStore()!.client : pool)
  /** One transaction on a connection of its own, with the statements of `fn` routed to it. `enter` comes first, and may refuse to go on */
  const transaction = <T>(isolation: string, enter: (tx: OpenTransaction) => Promise<void>, fn: () => Promise<T>, watch: Watch | undefined): Promise<T> =>
    begin(isolation, async (tx) => {
      await enter(tx)
      return txCtx.run(tx, () => (watch ? observedOn(tx.client, watch, fn) : fn()))
    })
  /** Learns which limit on idling the server has for a transaction the adapter sets none for. Sent ahead of the first statement and not waited for, so it
   * costs no round trip. Where it fails the transaction has failed, and its next statement says so */
  const learnIdleLimit = (tx: OpenTransaction, what: string): void =>
    void tx.client.unsafe(`SELECT ${IDLE_IN_FORCE}`).then((rows) => (tx.idleLimit = serverLimit(what, idleMsOf(rows))), () => {})

  // ===== table observation (the kernel's table check; nothing below runs for anybody else) =====

  /** The observation the current code belongs to, where it started outside a transaction */
  const watching = new AsyncLocalStorage<Watch | undefined>()
  /** What `fn` changes on this transaction's connection, credited to an observation and to those around it */
  const observedOn = async <T>(tx: Client, watch: Watch, fn: () => Promise<T>): Promise<T> => {
    const before = await tableCounts(tx)
    const out = await fn()
    const changed = await changedBetween(tx, before, await tableCounts(tx))
    for (let w: Watch | undefined = watch; w; w = w.outer) for (const name of changed) w.written.add(name)
    return out
  }
  /** Runs one statement where it belongs: on the caller's transaction, else on the pool. The counts exist only inside a
   * transaction, so an observed statement outside one gets a transaction of its own — for a single statement the same thing */
  const execute = <T>(run: (client: Client) => PromiseLike<T>): PromiseLike<T> => {
    const watch = watching.getStore()
    if (inTx() || !(watch || lookOnly)) return run(clientOf())
    return begin('', async ({ client }) => (watch ? observedOn(client, watch, async () => run(client)) : run(client)))
  }

  /** Every port method goes through here — the gate calls them INSIDE its transaction (reauthorize reads, event
   * append, success audit, idempotency store), so there they must land on that transaction's connection or they
   * would commit outside it and survive the rollback. Outside a transaction this is simply the pool. */
  const query = async (text: string, args: readonly unknown[] = []): Promise<Array<Record<string, unknown>>> => {
    await ready()
    return (await execute((client) => client.unsafe(text, args))) as unknown as Array<Record<string, unknown>>
  }
  const one = async <T>(text: string, args: readonly unknown[]): Promise<T | undefined> => (await query(text, args))[0] as T | undefined
  const ledgerRows = async (text: string, args: readonly unknown[] = []): Promise<LedgerRow[]> => (await query(text, args)).map(rowToLedger)
  const ledgerRow = async (text: string, args: readonly unknown[]): Promise<LedgerRow | undefined> => (await ledgerRows(text, args))[0]

  /** A transaction on a connection of its own, which is waited for only so long. The driver's queue cannot be left, so
   * only a timer can stop waiting, and a connection that comes too late is handed back unused: `transact` calls `arrived` first thing in its
   * transaction, which throws then, and answers the time that is left. */
  const onFreeConnection = <T>(waitMs: number, transact: (arrived: () => number) => Promise<T>): Promise<T> => {
    const deadline = Date.now() + waitMs
    return new Promise<T>((resolve, reject) => {
      let gaveUp = false
      const timer = setTimeout(() => {
        gaveUp = true
        reject(busy(waitMs))
      }, waitMs)
      transact(() => {
        if (gaveUp) throw busy(waitMs)
        clearTimeout(timer)
        return Math.max(1, deadline - Date.now())
      })
        .then(resolve, reject)
        .finally(() => clearTimeout(timer))
    })
  }

  /** Shared write lane — BEGIN on a dedicated connection, the advisory lock up front, the closure inside
   * the marked context. Commands, replay and ledger rows appended outside a transaction all pass through here (see the
   * header note) — one serialization lane per database, spanning processes and adapter instances.
   * The wait has two halves and one deadline: for a free connection, and for the lock, where the database keeps the
   * time (lockLaneWithin). `idleMs` is the adapter's limit on idling, undefined for a rebuild. */
  const writeTransaction = async <T>(waitMs: number, idleMs: number | undefined, fn: () => Promise<T>): Promise<T> => {
    if (inTx())
      throw new Error('Nested transaction — a command must not open a transaction inside another; route statements through the outer one instead')
    const watch = watching.getStore()
    await ready()
    return onFreeConnection(waitMs, (arrived) => {
      const takeLane = async (tx: OpenTransaction): Promise<void> => {
        const remainingMs = arrived()
        if (lookOnly) return learnIdleLimit(tx, 'A transaction that only looks')
        try {
          const inForceMs = idleMsOf(await tx.client.unsafe(lockLaneWithin(remainingMs, idleMs ?? 0)))
          tx.idleLimit = idleMs === undefined ? serverLimit('The rebuild', inForceMs) : writeLimit(idleMs, inForceMs)
        } catch (err) {
          throw (err as { code?: unknown }).code === LOCK_TIMED_OUT ? busy(waitMs) : err
        }
      }
      // read committed, whatever the server, the database or the role defaults to: every statement then reads what is committed when it runs. Anything stricter
      // fixes what the transaction reads at its first statement — the one that waits here — and the writer would decide on the time before its turn
      return transaction('isolation level read committed', takeLane, fn, watch)
    })
  }

  const dialect: SqlDialect = {
    prepare(text: string): SqlStatement {
      const statement = toDollarPlaceholders(text)
      return {
        get: async (...args: unknown[]) => (await query(statement, args))[0] ?? null,
        all: (...args: unknown[]) => query(statement, args),
        run: async (...args: unknown[]) => ({ changes: ((await query(statement, args)) as { count?: number }).count ?? -1 }),
      }
    },
    exec: async (text: string) => {
      await ready() // the dialect serves app code too — nothing may run before the kernel tables exist
      await execute((client) => client.unsafe(text)) // no parameters → simple protocol → multi-statement DDL is allowed
    },
  }

  /** Where a table of the projector lives: `schema.table` is taken as written; a bare name means "in the kernel schema" */
  const locate = (name: string): { schema: string; table: string } => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(name)) throw new Error(`Invalid replay-init table name: ${name} — expected 'table' or 'schema.table'`)
    const dot = name.indexOf('.')
    return dot < 0 ? { schema, table: name } : { schema: name.slice(0, dot), table: name.slice(dot + 1) }
  }

  /** Changes one row per entry in one statement, as a part of the caller's transaction and of nothing else. `types` are those of an
   * entry's values, which the statement knows as v.c1, v.c2, … */
  const replace = async (target: string, set: string, where: string, types: readonly string[], entries: readonly unknown[][]): Promise<void> => {
    if (!inTx()) throw new Error('Recorded content is replaced only inside a write transaction of the caller')
    if (entries.length === 0) return
    const args: unknown[] = []
    const values = entries.map((entry) => `(${entry.map((value, i) => `$${args.push(value)}::${types[i]}`).join(', ')})`)
    const names = types.map((_, i) => `c${i + 1}`)
    const changed = (await query(`UPDATE ${S}.${target} t SET ${set} FROM (VALUES ${values.join(', ')}) AS v(${names.join(', ')}) WHERE ${where}`, args)) as { count?: number }
    if (changed.count !== entries.length) throw new Error('A row whose content was to be replaced is not there, or is of another kind')
  }

  const insertAudit = (payloadJson: string) =>
    query(`INSERT INTO ${S}.events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES ($1, 'audit', 'audit.command', 'system', '-', $2)`, [new Date().toISOString(), payloadJson])

  const end = (waitMs: number): Promise<void> => sql.end({ timeout: waitMs / 1000 })
  const port: PostgresStorage = {
    sql: dialect,
    jwtSecret: () => secret,
    kernelSchema: schema,
    schemaStatus,
    schemaSql: () => kernelSchemaSql(schema),

    appendDomainRow: async (e, ts) => {
      const [row] = await query(`INSERT INTO ${S}.events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES ($1, 'domain', $2, $3, $4, $5) RETURNING seq`, [
        ts, e.type, e.aggregate_type, e.aggregate_id, JSON.stringify(e.payload),
      ])
      return Number(row.seq)
    },
    appendAuditRow: async (payloadJson) => {
      // inside a transaction (the success audit) — atomic with the command, on its connection. Outside one the row
      // joins the write lane so it becomes visible in commit order: a cursor consumer must never see this higher
      // sequence while a command transaction still holds a lower one uncommitted.
      if (inTx()) await insertAudit(payloadJson)
      else await writeTransaction(auditWaitMs, idleLimitMs, () => insertAudit(payloadJson))
    },
    domainRows: () => ledgerRows(`SELECT ${ROW} FROM ${S}.events WHERE kind='domain' ORDER BY seq`),
    ledgerRows: (after, limit, ascending, filter) => {
      const where = ['seq > $1::bigint']
      const args: unknown[] = [after, limit]
      if (filter?.before !== undefined) where.push(`seq < $${args.push(filter.before)}::bigint`)
      if (filter?.kind !== undefined) where.push(`kind = $${args.push(filter.kind)}`)
      // asc/desc interpolate a fixed string chosen from a boolean — never caller text
      return ledgerRows(`SELECT ${ROW} FROM ${S}.events WHERE ${where.join(' AND ')} ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT $2`, args)
    },
    domainEventRowBySeq: (seq) => ledgerRow(`SELECT ${ROW} FROM ${S}.events WHERE seq = $1::bigint AND kind='domain'`, [seq]),
    latestDomainEventRow: (type, aggregateId, before) =>
      ledgerRow(
        `SELECT ${ROW} FROM ${S}.events WHERE kind='domain' AND type=$1 AND aggregate_id=$2${before === undefined ? '' : ' AND seq < $3::bigint'} ORDER BY seq DESC LIMIT 1`,
        [type, aggregateId, ...(before === undefined ? [] : [before])],
      ),
    domainEventRowsAfter: (afterSeq, filter) => {
      // filter lists are non-empty when present (the kernel normalizes empty to no filter);
      // $n indexes are built from list LENGTHS only — values stay bound parameters
      const where = [`kind='domain'`, 'seq > $1::bigint']
      const args: unknown[] = [afterSeq]
      for (const [column, values] of [['type', filter.types], ['aggregate_id', filter.aggregateIds]] as const)
        if (values && values.length > 0) where.push(`${column} IN (${values.map((v) => `$${args.push(v)}`).join(',')})`)
      const limit = filter.limit !== undefined ? ` LIMIT $${args.push(filter.limit)}` : ''
      return ledgerRows(`SELECT ${ROW} FROM ${S}.events WHERE ${where.join(' AND ')} ORDER BY seq${limit}`, args)
    },

    delegationById: (id) => one<StoredDelegation>(`SELECT * FROM ${S}.delegations WHERE id=$1`, [id]),

    findIdempotency: async (subjectId, act, command, requestKey) => {
      const [row] = await query(`SELECT input_hash, result_json FROM ${S}.idempotency WHERE subject_id=$1 AND act=$2 AND command=$3 AND request_key=$4`, [subjectId, act, command, requestKey])
      return row ? { inputHash: String(row.input_hash), resultJson: String(row.result_json) } : undefined
    },
    insertIdempotency: async (row) => {
      await query(`INSERT INTO ${S}.idempotency (subject_id, act, command, request_key, input_hash, result_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [
        row.subjectId, row.act, row.command, row.requestKey, row.inputHash, row.resultJson, row.createdAt,
      ])
    },

    /** Write-lock transaction (the command lane) — see writeTransaction. The advisory lock is released automatically at commit·rollback. */
    immediate: (fn) => writeTransaction(writeWaitMs, idleLimitMs, fn),
    /** Replay transaction — the SAME write lane as commands, then empties the derived read tables, runs the
     * replay, commits atomically (the ledger is never touched). A replay racing a command serializes with it.
     * Table names: see `locate`. The ledger and the idempotency records of THIS adapter's schema are never
     * cleared, however they are spelled — a same-named table in another schema is the app's own. The adapter does not limit how long it idles: it is
     * started by somebody who knows that writes stand still meanwhile. A limit of the server holds as it is. */
    rebuild: async (clearTables, fn) => {
      const targets = clearTables.map((name) => {
        const target = locate(name)
        if (target.schema.toLowerCase() === schema.toLowerCase() && REPLAY_PROTECTED.includes(target.table.toLowerCase()))
          throw new Error(`Table cannot be a replay-init target: ${name} — the ledger (events), the attempts and the idempotency records in the kernel schema "${schema}" are kernel-owned`)
        return target
      })
      return writeTransaction(writeWaitMs, undefined, async () => {
        for (const t of targets) await query(`DELETE FROM ${quoteIdent(t.schema)}.${quoteIdent(t.table)}`)
        return fn()
      })
    },
    changedByEmptying: async (tables) => {
      const targets = tables.map(locate)
      await ready()
      return keysReachingBeyond(clientOf(), targets)
    },

    /** Operation-ledger capability (the port's optional extension) — the undo contract's exact lookups.
     * The envelope persists beside the payload as JSONB; write methods run on the caller's transaction
     * connection inside a command (atomic with it) or the pool outside one. */
    operationLedger: {
      appendDomainRowWithMeta: async (e, ts, meta) => {
        // The envelope travels as TEXT and is cast in SQL ($7). Without the explicit
        // text cast the driver infers a jsonb parameter and serializes the already-serialized string
        // again — the column would hold a JSONB *string scalar*, and every meta->>'…' lookup below
        // (eventsOfOperation·compensationsOf, both partial indexes) would silently match nothing.
        const [row] = await query(
          `INSERT INTO ${S}.events (ts, version, kind, type, aggregate_type, aggregate_id, payload, meta) VALUES ($1, $2, 'domain', $3, $4, $5, $6, $7::text::jsonb) RETURNING seq`,
          [ts, meta.eventVersion ?? 1, e.type, e.aggregate_type, e.aggregate_id, JSON.stringify(e.payload), JSON.stringify(meta)],
        )
        return Number(row.seq)
      },
      eventsOfOperation: (operationId) => ledgerRows(`SELECT ${ROW} FROM ${S}.events WHERE kind='domain' AND meta->>'operationId' = $1 ORDER BY seq`, [operationId]),
      compensationsOf: async (sourceOperationId) =>
        (await query(`SELECT seq FROM ${S}.events WHERE kind='domain' AND meta->>'undoOfOperationId' = $1 ORDER BY seq`, [sourceOperationId])).map((r) => Number(r.seq)),
      readSnapshot: async <T>(fn: () => Promise<T>): Promise<T> => {
        if (inTx()) return fn() // inside the caller's transaction — its snapshot governs
        const watch = watching.getStore()
        await ready()
        // one point-in-time view for the whole closure — the snapshot excludes uncommitted writers
        // (MVCC atomic commit) without taking the write lane's advisory lock. The closure's own
        // statements run on THIS transaction (marked context), or they would read other connections'
        // snapshots and the isolation level would be moot.
        return transaction('isolation level repeatable read', async (tx) => learnIdleLimit(tx, 'The read snapshot'), fn, watch)
      },
    },

    /** The attempts, beside the lane: an append takes a connection of its own, also when the caller is in a transaction —
     * which is why it needs the limit: that transaction may hold the pool's only connection */
    attemptLog: {
      outsideWriteLane: true,
      append: async ({ ts, result, command, payload }) => {
        await ready()
        await onFreeConnection(auditWaitMs, (arrived) =>
          begin('', async ({ client }) => {
            arrived()
            await client.unsafe(`INSERT INTO ${S}.attempts (ts, result, command, payload) VALUES ($1, $2, $3, $4)`, [ts, result, command, payload])
          }),
        )
      },
      rows: async (after, limit, ascending, filter = {}) => {
        const where = ['seq > $1::bigint']
        const args: unknown[] = [after, limit]
        if (filter.before !== undefined) where.push(`seq < $${args.push(filter.before)}::bigint`)
        if (filter.result !== undefined) where.push(`result = $${args.push(filter.result)}`)
        if (filter.command !== undefined) where.push(`command = $${args.push(filter.command)}`)
        const rows = await query(`SELECT seq, ts, result, command, payload FROM ${S}.attempts WHERE ${where.join(' AND ')} ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT $2`, args)
        return rows.map((r) => ({ ...(r as unknown as AttemptRow), seq: Number(r.seq) }))
      },
      deleteBefore: async (ts) => ((await query(`DELETE FROM ${S}.attempts WHERE ts < $1`, [ts])) as { count?: number }).count ?? 0,
    },

    /** The only UPDATEs of recorded rows. Each names the kind of row it is for */
    contentRewrite: {
      // the envelope travels as text, like in appendDomainRowWithMeta
      replaceEvents: (rows) =>
        replace('events', 'payload = v.c2, version = v.c3, meta = v.c4::jsonb', `t.seq = v.c1 AND t.kind = 'domain'`, ['bigint', 'text', 'int', 'text'], rows.map((r) => [r.seq, r.payload, r.version, r.meta])),
      replaceAudits: (rows) => replace('events', 'payload = v.c2', `t.seq = v.c1 AND t.kind = 'audit'`, ['bigint', 'text'], rows.map((r) => [r.seq, r.payload])),
      replaceAttempts: (rows) => replace('attempts', 'payload = v.c2', 't.seq = v.c1', ['bigint', 'text'], rows.map((r) => [r.seq, r.payload])),
      replaceStoredResults: (rows) =>
        replace(
          'idempotency', 'result_json = v.c5', 't.subject_id = v.c1 AND t.act = v.c2 AND t.command = v.c3 AND t.request_key = v.c4',
          ['text', 'text', 'text', 'text', 'text'],
          rows.map((r) => [r.subjectId, r.act, r.command, r.requestKey, r.resultJson]),
        ),
      storedResultsOf: async (operationIds) => {
        const ids = operationIds.map((_, i) => `$${i + 1}`).join(', ')
        // Postgres refuses a whole text over one escape that stands for no character (NUL, half a surrogate pair), and results
        // may hold them. An id has no escape in it, so for the search every \u is made two plain characters, after whatever stands before it
        const rows = await query(
          `SELECT subject_id, act, command, request_key, result_json FROM
             (SELECT *, replace(result_json, '\\u', '/u')::json AS stored FROM ${S}.idempotency OFFSET 0) i
           WHERE stored->'operation'->>'id' IN (${ids})
              OR (command = 'batch' AND EXISTS (SELECT 1 FROM json_array_elements(
                    CASE json_typeof(stored->'result'->'results') WHEN 'array' THEN stored->'result'->'results' ELSE '[]'::json END
                  ) item WHERE item->'operation'->>'id' IN (${ids})))`,
          operationIds,
        )
        return rows.map((r) => ({ subjectId: String(r.subject_id), act: String(r.act), command: String(r.command), requestKey: String(r.request_key), resultJson: String(r.result_json) }))
      },
    },

    /** Table observation: inside a transaction its connection is asked before and after `fn`; outside one, each
     * statement and each transaction of `fn` is observed by itself (table-activity.ts) */
    tableActivity: {
      observe: async (fn) => {
        const watch: Watch = { written: new Set(), outer: inTx() ? undefined : watching.getStore() }
        const result = inTx() ? await observedOn(txCtx.getStore()!.client, watch, fn) : await watching.run(watch, fn)
        return { result, written: [...watch.written].sort() }
      },
      unobserved: async (fn) => (inTx() ? fn() : watching.run(undefined, fn)),
    },

    /** Release the connection pool — await it where the process must not outlive its connections (tests, jobs) */
    close: () => end(5000),
  }
  return { port, end }
}

/** Audit rows written by adapters up to 0.8 carry the database's own text form of a UTC time, without a zone
 * ("2026-12-17 14:36:51.333052") — every consumer would read it as local time. The stored row stays as it is (the
 * ledger is never rewritten); what leaves the port has one format. */
const isoTime = (ts: string): string => {
  const legacy = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/.exec(ts)
  return legacy ? `${legacy[1]}T${legacy[2]}.${(legacy[3] ?? '').padEnd(3, '0').slice(0, 3)}Z` : ts
}

/** Row shape bridge — postgres.js parses JSONB into objects (the port's LedgerRow speaks a meta STRING),
 * and version/meta are optional columns legacy rows never carry */
const rowToLedger = (r: Record<string, unknown>): LedgerRow => ({
  seq: Number(r.seq),
  ts: isoTime(String(r.ts)),
  kind: String(r.kind),
  type: String(r.type),
  aggregate_type: (r.aggregate_type as string | null) ?? null,
  aggregate_id: (r.aggregate_id as string | null) ?? null,
  payload: typeof r.payload === 'string' ? r.payload : JSON.stringify(r.payload),
  ...(r.version !== undefined && r.version !== null ? { version: Number(r.version) } : {}),
  ...(r.meta !== undefined && r.meta !== null ? { meta: typeof r.meta === 'string' ? r.meta : JSON.stringify(r.meta) } : {}),
})
