import type { DatabaseSync } from 'node:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as kernel from '@sudoke/kernel'
import type { AttemptRow, ForeignKeyEffect, LedgerRow, SqlDialect, SqlStatement, StoragePort, StorageSchemaStatus, StoredDelegation, StoredResultRow } from '@sudoke/kernel'
import { BUSY_TIMEOUT_MS, isBusy, openDatabase, openToLook, schemaGapsOf } from './boot.js'
import { assertKernelFits } from './kernel-fit.js'
import { KERNEL_NEEDS } from './kernel-needs.js'
import { loadOrCreateSecret } from './secret-file.js'
import { tableWatch } from './table-watch.js'

/** Kernel tables a replay may never clear (the kernel refuses them too — this is the engine-side guard) */
const REPLAY_PROTECTED: readonly string[] = ['events', 'idempotency', 'attempts']

/** The columns of one ledger row, in the order every ledger read selects them */
const ROW = 'seq, ts, version, kind, type, aggregate_type, aggregate_id, payload, meta'

/** The database file of a folder, and the default name before 0.10 */
const DEFAULT_FILE = 'sudoke.sqlite'
const FORMER_DEFAULT_FILE = 'pm.sqlite'

/** The file to open when the app names none. A folder that holds only a file of the former name keeps it: opening an
 * empty database beside it would look like lost data. With both there, only the app can know which one is its own */
const defaultFileIn = (dataDir: string): string => {
  if (!existsSync(join(dataDir, FORMER_DEFAULT_FILE))) return DEFAULT_FILE
  if (!existsSync(join(dataDir, DEFAULT_FILE))) return FORMER_DEFAULT_FILE
  throw new Error(
    `${dataDir} holds both ${DEFAULT_FILE} and ${FORMER_DEFAULT_FILE} (the default name before 0.10) — ` +
      'pass fileName to sqliteStorage to say which one this app uses, or move the other one away',
  )
}

/** How long a record outside a transaction waits: the answer it records is already decided, and its caller waits */
const AUDIT_WAIT_MS = 1000
/** How long a command may hold its turn without asking anything of the database */
const IDLE_LIMIT_MS = 30_000
/** The shortest limit an app may ask for, the same as on Postgres: a pause of the process must not end a write that does nothing wrong */
const SHORTEST_IDLE_LIMIT_MS = 1000
/** The longest setTimeout takes */
const LONGEST_WAIT_MS = 2 ** 31 - 1

const waitOf = (name: string, value: number | undefined, fallback: number, least = 1): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < least || value > LONGEST_WAIT_MS) throw new Error(`sqliteStorage: ${name} must be a whole number of milliseconds, ${least} or more — got ${String(value)}`)
  return value
}

/** The port's word for "your turn did not come" (kernel: src/storage.ts, capability 1) */
const busy = (waitMs: number): Error => Object.assign(new Error(`The line of writers did not get to this write within ${waitMs} ms — nothing was run`), { code: 'STORAGE_BUSY' })

/** The port's word for "it held its turn and did nothing with it" (capability 9) */
const idled = (limitMs: number): Error => Object.assign(new Error(`The write asked nothing of the database for more than ${limitMs} ms while it had its turn — it was rolled back`), { code: 'STORAGE_IDLE_LIMIT' })

/** One transaction, as the code that runs in it carries it along */
interface OpenTransaction {
  open: boolean
  /** It did nothing for longer than its limit: no statement runs in it any more, and it will not be kept */
  idled: boolean
  /** When it last did something, by the monotonic clock */
  lastUsed: number
  /** 0 for none */
  readonly idleLimitMs: number
}

/** What sqliteStorage answers — the kernel's storage port, with `close` always there (the port leaves it optional
 * for engines that hold nothing open) */
export interface SqliteStorage extends StoragePort {
  /** The attempts that did not succeed */
  readonly attemptLog: NonNullable<StoragePort['attemptLog']>
  /** Which tables changed while some code ran — for the kernel's table check (tests, staging) */
  readonly tableActivity: NonNullable<StoragePort['tableActivity']>
  /** Replacing the content of recorded rows — for the kernel's erasePersonalContent and dropRetiredContent */
  readonly contentRewrite: NonNullable<StoragePort['contentRewrite']>
  /** The foreign keys by which emptying tables changes others — the kernel asks before it rebuilds read tables */
  readonly changedByEmptying: NonNullable<StoragePort['changedByEmptying']>
  /** What the file is and what it lacks. The engine puts that there whenever it opens the file, so there is nothing to apply by hand */
  schemaStatus(): Promise<StorageSchemaStatus>
  /** Releases the database file. Call it when a script or a test ends. */
  close(): void
}

/** Options of the SQLite adapter */
export interface SqliteStorageOptions {
  /** The folder the database file (and, without jwtSecret, the server's secret) lives in (default `./data`) */
  dataDir?: string
  /** The database file name (default `sudoke.sqlite`; a folder that already holds a `pm.sqlite`, the default before
   * 0.10, keeps using it) */
  fileName?: string
  /** The server's secret: it keys what the kernel stores to recognize a resent request, and the hash of an undo plan. Without it one is
   * generated once and kept in `secret.key`. @sudoke/identity signs tokens with the secret the app gives it, which may be this one */
  jwtSecret?: string
  /** How long a command or a replay waits for its turn to write, in milliseconds (default 5000). Then the caller is
   * told to retry (`gate.busy`) and nothing was run. */
  writeWaitMs?: number
  /** How long the record of a refusal, a dry run or a resend waits for its turn (default 1000). Then it is
   * given up with one line on the standard error (`audit.write_failed`); the caller's answer stays the same. */
  auditWaitMs?: number
  /** How long a command may have its turn without asking anything of the database, in milliseconds (default 30000, 1000 at least, `0` for no
   * limit) — a hook that waits for another service, while every other write stands behind it. Counted from one statement to the next, not over
   * the whole command. Past it the command is rolled back when its code comes back, and the caller gets `gate.idle_limit`. Replays
   * have no such limit. */
  idleLimitMs?: number
}

/**
 * SQLite physical layer — the default implementation of the kernel storage port.
 *
 * The kernel defines the required capabilities; this package is one way to satisfy them:
 * - write-lock transactions (BEGIN IMMEDIATE + busy_timeout) — a deferred read→write upgrade fails
 *   under overlap with another process's commit (SQLITE_BUSY_SNAPSHOT), so the write path takes the lock up front
 * - durable, monotonically sequenced event rows appended inside the caller's transaction
 * - one stored idempotency result per (subject, act, command, requestKey) — enforced by the primary key
 *
 * The port is async; node:sqlite underneath is synchronous. The adapter bridges the two and keeps
 * the single connection consistent under async interleaving:
 * - every storage operation (statement, port method, transaction) passes through one in-process queue
 *   (a promise chain) — so overlapping async callers can never interleave on the connection;
 * - inside a transaction (immediate·rebuild) the caller's async context is marked via AsyncLocalStorage,
 *   and operations from that context bypass the queue — they already hold the slot, see their own
 *   uncommitted writes, and never deadlock against themselves;
 * - the mark ends WITH the transaction: a statement a command forgot to await runs through the queue like
 *   any outside caller, never inside whatever transaction happens to be open by then;
 * - an outside read that races an open transaction therefore waits, exactly as the synchronous
 *   single-threaded past behaved: no dirty reads, no nested BEGIN;
 * - a WRITER does not wait without end: a transaction has `writeWaitMs` to get its turn in the queue and the file's
 *   write lock, a record outside one (an attempt, an audit row) `auditWaitMs`; then it gives up with STORAGE_BUSY. Waiting for another
 *   process's lock blocks this thread (node:sqlite is synchronous), which is one more reason to keep it short;
 * - a writer that HAS its turn may leave the database idle for `idleLimitMs` (STORAGE_IDLE_LIMIT). Its code runs in this process and cannot
 *   be stopped, so the limit does not make the turn shorter: the transaction takes no more statements and is rolled back when the
 *   code has come back.
 * (Engines with real concurrency, e.g. Postgres, keep the same port contract with per-transaction
 * connections and database-level locking instead of this queue.)
 *
 * The assembly layer calls this factory first (before schema, policies or commands) and registers the
 * returned port itself — the factory is pure, it never touches kernel state on its own:
 *   registerStorage(sqliteStorage({ dataDir: process.env.XXX_DATA_DIR, jwtSecret: process.env.XXX_JWT_SECRET }))
 * Data location and secret provisioning are deployment premises owned by the app — never resolved here implicitly.
 */
export function sqliteStorage(opts: SqliteStorageOptions = {}): SqliteStorage {
  const idleLimitMs = waitOf('idleLimitMs', opts.idleLimitMs, IDLE_LIMIT_MS, 0)
  if (idleLimitMs > 0 && idleLimitMs < SHORTEST_IDLE_LIMIT_MS)
    throw new Error(`sqliteStorage: idleLimitMs must be ${SHORTEST_IDLE_LIMIT_MS} milliseconds or more, or 0 to set none — got ${idleLimitMs}. A shorter one would end writes that do nothing wrong`)
  return openSqliteStorage(opts).port
}

/** The adapter together with its connection — not exported by the package. The kernel's own tests build on it, and it takes a
 * shorter idle limit than an app may set
 * (they inspect rows and inject failures on the engine that ships, not on a look-alike). */
export function openSqliteStorage(opts: SqliteStorageOptions = {}): { port: SqliteStorage; db: DatabaseSync } {
  assertKernelFits(kernel, KERNEL_NEEDS)
  const dataDir = resolve(opts.dataDir ?? 'data')
  /** A tool that only asks how the database is (kernel: src/storage.ts, capability 8): no folder, no file and no secret is made */
  const lookOnly = (globalThis as Record<symbol, unknown>)[Symbol.for('sudoke.look-only')] === true
  if (!lookOnly) mkdirSync(dataDir, { recursive: true })
  const writeWaitMs = waitOf('writeWaitMs', opts.writeWaitMs, BUSY_TIMEOUT_MS)
  const auditWaitMs = waitOf('auditWaitMs', opts.auditWaitMs, AUDIT_WAIT_MS)
  const idleLimitMs = waitOf('idleLimitMs', opts.idleLimitMs, IDLE_LIMIT_MS, 0)
  const file = join(dataDir, opts.fileName ?? defaultFileIn(dataDir))
  const db = lookOnly ? openToLook(file) : openDatabase(file)

  /** The server's secret. Explicit provisioning (opts.jwtSecret from the app's environment)
   * wins over the key file, which is generated on first boot and stays the same across restarts. */
  const secret = new TextEncoder().encode(opts.jwtSecret || (lookOnly ? 'nothing is stored under this secret' : loadOrCreateSecret(join(dataDir, 'secret.key'))))

  // ===== async bridge: transaction context + one in-process queue (see the header note) =====

  /** Marks the async context of a running transaction — its operations bypass the queue (they hold the slot) */
  const txCtx = new AsyncLocalStorage<OpenTransaction>()
  const inTx = (): boolean => txCtx.getStore()?.open === true
  /** Asked where a transaction does something: before each statement and before the commit. Statements are synchronous, so all time between
   * two of these moments is time the database had nothing to do. No timer is needed: until its code comes back nothing can be done about it */
  const assertNotIdled = (tx: OpenTransaction | undefined): void => {
    if (!tx || tx.idleLimitMs === 0) return
    tx.idled ||= tx.open && performance.now() - tx.lastUsed > tx.idleLimitMs
    if (tx.idled) throw idled(tx.idleLimitMs)
  }
  /** Runs a statement in the turn its caller has */
  const inOwnTurn = <T>(op: () => T): T => {
    const tx = txCtx.getStore()
    assertNotIdled(tx)
    try {
      return op()
    } finally {
      if (tx) tx.lastUsed = performance.now()
    }
  }
  let queue: Promise<unknown> = Promise.resolve()
  /** Runs op under the single-storage queue — direct inside a transaction context, enqueued outside */
  const serialized = <T>(op: () => T | Promise<T>): Promise<T> => {
    if (inTx() || txCtx.getStore()?.idled) return Promise.resolve().then(() => inOwnTurn(op))
    const run = queue.then(op, op) // run regardless of the previous task's outcome
    queue = run.catch(() => {}) // a failed task never poisons the chain
    return run
  }

  /** Which tables a statement changes, while somebody observes it (table-watch.ts) */
  const watch = tableWatch(db)
  /** Runs one statement in its turn — every statement a caller of the port causes comes through here or `now` */
  const statement = <T>(run: () => T): Promise<T> => {
    const observer = watch.current()
    return serialized(() => watch.statement(run, observer))
  }
  /** The same for a caller who holds the turn */
  const now = <T>(run: () => T): T => inOwnTurn(() => watch.statement(run, watch.current()))

  /** A turn in the queue that is waited for only so long. A turn that comes after the caller gave up is passed on
   * unused. `take` gets the time that is left, for the lock of the file. */
  const inTurn = <T>(waitMs: number, take: (remainingMs: number) => T | Promise<T>): Promise<T> => {
    const deadline = Date.now() + waitMs
    return new Promise<T>((resolve, reject) => {
      let gaveUp = false
      const timer = setTimeout(() => {
        gaveUp = true
        reject(busy(waitMs))
      }, waitMs)
      const run = queue.then(() => {
        clearTimeout(timer)
        return gaveUp ? undefined : take(Math.max(0, deadline - Date.now()))
      })
      queue = run.catch(() => {})
      run.then((out) => resolve(out as T), reject)
    })
  }
  /** Runs the one statement that takes the file's write lock, with its own limit on waiting for another process */
  const takingLock = <T>(remainingMs: number, waitMs: number, statement: () => T): T => {
    db.exec(`PRAGMA busy_timeout = ${remainingMs}`)
    try {
      return statement()
    } catch (err) {
      throw isBusy(err) ? busy(waitMs) : err
    } finally {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    }
  }

  /** Shared transaction body — BEGIN up front, the closure inside the marked context, COMMIT/ROLLBACK on exit.
   * `enter` runs `body` when its turn has come; what it passes along opens the transaction. */
  async function inTransaction<T>(enter: (body: (begin: () => void) => Promise<T>) => Promise<T>, fn: () => Promise<T>, idleLimitMs = 0): Promise<T> {
    assertNotIdled(txCtx.getStore())
    if (inTx())
      throw new Error('Nested transaction — the storage queue is not reentrant; a command must not open a transaction inside another')
    return enter(async (begin) => {
      begin()
      const ctx: OpenTransaction = { open: true, idled: false, lastUsed: performance.now(), idleLimitMs }
      try {
        // whatever the code of an idle transaction answers or throws, that it idled is what its caller has to know
        const out = await txCtx.run(ctx, fn).finally(() => assertNotIdled(ctx))
        db.exec('COMMIT')
        return out
      } catch (err) {
        // SQLite ends the transaction by itself on some failures (disk full, I/O error); a ROLLBACK then fails
        // too, and its "no transaction is active" must not hide the reason the caller needs
        try {
          db.exec('ROLLBACK')
        } catch {
          // nothing is left to roll back
        }
        throw err
      } finally {
        ctx.open = false
        watch.transactionEnded()
      }
    })
  }
  /** The write lane: a limited wait for the turn and for the file's lock together */
  const writeTransaction = <T>(fn: () => Promise<T>, idleLimitMs: number): Promise<T> =>
    inTransaction((body) => inTurn(writeWaitMs, (remainingMs) => body(() => takingLock(remainingMs, writeWaitMs, () => db.exec('BEGIN IMMEDIATE')))), fn, idleLimitMs)
  /** A snapshot takes no write lock; it waits for its turn like any other read */
  const readTransaction = <T>(fn: () => Promise<T>): Promise<T> => inTransaction((body) => serialized(() => body(() => db.exec('BEGIN DEFERRED'))), fn)

  /** One record: part of the caller's transaction where there is one, else a turn of its own with the shorter limit */
  const record = async (insert: () => unknown): Promise<void> => {
    if (inTx()) now(insert)
    else await inTurn(auditWaitMs, (remainingMs) => takingLock(remainingMs, auditWaitMs, () => now(insert)))
  }

  /** Changes one row per entry, as a part of the caller's transaction and of nothing else */
  const replace = async (sql: string, entries: readonly unknown[][]): Promise<void> => {
    if (!inTx()) throw new Error('Recorded content is replaced only inside a write transaction of the caller')
    const change = db.prepare(sql)
    for (const args of entries)
      if (Number(now(() => change.run(...(args as never[]))).changes) !== 1) throw new Error('A row whose content was to be replaced is not there, or is of another kind')
  }

  const get = (sql: string, ...args: unknown[]): Promise<unknown> => statement(() => db.prepare(sql).get(...(args as never[])))
  const all = (sql: string, ...args: unknown[]): Promise<unknown[]> => statement(() => db.prepare(sql).all(...(args as never[])))
  const run = (sql: string, ...args: unknown[]) => statement(() => db.prepare(sql).run(...(args as never[])))
  const ledgerRow = async (sql: string, ...args: unknown[]): Promise<LedgerRow | undefined> => {
    const r = await get(sql, ...args)
    return r ? rowToLedger(r as Record<string, unknown>) : undefined
  }
  const ledgerRows = async (sql: string, ...args: unknown[]): Promise<LedgerRow[]> => (await all(sql, ...args)).map((r) => rowToLedger(r as Record<string, unknown>))

  /** Async dialect wrapper — the same DatabaseSync handle, statements resolving through the queue */
  const dialect: SqlDialect = {
    prepare(sql: string): SqlStatement {
      const stmt = db.prepare(sql)
      // the port contract types parameters as unknown[]; node:sqlite narrows to SQLInputValue — one cast at the seam
      return {
        get: (...args: unknown[]) => statement(() => stmt.get(...(args as never[]))),
        all: (...args: unknown[]) => statement(() => stmt.all(...(args as never[]))),
        run: (...args: unknown[]) => statement(() => stmt.run(...(args as never[]))),
      }
    },
    exec: (sql: string) => statement(() => db.exec(sql)),
  }

  const port: SqliteStorage = {
    sql: dialect,
    jwtSecret: () => secret,

    appendDomainRow: async (e, ts) =>
      Number(
        (await run(`INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES (?, 'domain', ?, ?, ?, ?)`, ts, e.type, e.aggregate_type, e.aggregate_id, JSON.stringify(e.payload)))
          .lastInsertRowid,
      ),
    appendAuditRow: (payloadJson) =>
      record(() => db.prepare(`INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES (?, 'audit', 'audit.command', 'system', '-', ?)`).run(new Date().toISOString(), payloadJson)),
    domainRows: () => ledgerRows(`SELECT ${ROW} FROM events WHERE kind='domain' ORDER BY seq`),
    ledgerRows: (after, limit, ascending, filter) => {
      const where = ['seq>?']
      const args: unknown[] = [after]
      if (filter?.before !== undefined) {
        where.push('seq<?')
        args.push(filter.before)
      }
      if (filter?.kind !== undefined) {
        where.push('kind=?')
        args.push(filter.kind)
      }
      // asc/desc interpolate a fixed string chosen from a boolean — never caller text
      return ledgerRows(`SELECT ${ROW} FROM events WHERE ${where.join(' AND ')} ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT ?`, ...args, limit)
    },
    domainEventRowBySeq: (seq) => ledgerRow(`SELECT ${ROW} FROM events WHERE seq=? AND kind='domain'`, seq),
    latestDomainEventRow: (type, aggregateId, before) =>
      ledgerRow(
        `SELECT ${ROW} FROM events WHERE kind='domain' AND type=? AND aggregate_id=?${before === undefined ? '' : ' AND seq<?'} ORDER BY seq DESC LIMIT 1`,
        type, aggregateId, ...(before === undefined ? [] : [before]),
      ),
    domainEventRowsAfter: (afterSeq, filter) => {
      // filter lists are non-empty when present (the kernel normalizes empty to no filter);
      // placeholders are built from list LENGTHS only — values stay bound parameters
      const where = [`kind='domain'`, 'seq>?']
      const args: unknown[] = [afterSeq]
      for (const [column, values] of [['type', filter.types], ['aggregate_id', filter.aggregateIds]] as const) {
        if (!values || values.length === 0) continue
        where.push(`${column} IN (${values.map(() => '?').join(',')})`)
        args.push(...values)
      }
      const limited = filter.limit !== undefined
      return ledgerRows(`SELECT ${ROW} FROM events WHERE ${where.join(' AND ')} ORDER BY seq${limited ? ' LIMIT ?' : ''}`, ...args, ...(limited ? [filter.limit] : []))
    },

    delegationById: (id) => get(`SELECT * FROM delegations WHERE id=?`, id) as Promise<StoredDelegation | undefined>,

    findIdempotency: async (subjectId, act, command, requestKey) => {
      const row = (await get(
        `SELECT input_hash, result_json FROM idempotency WHERE subject_id=? AND act=? AND command=? AND request_key=?`,
        subjectId, act, command, requestKey,
      )) as { input_hash: string; result_json: string } | undefined
      return row ? { inputHash: row.input_hash, resultJson: row.result_json } : undefined
    },
    insertIdempotency: async (row) => {
      await run(
        `INSERT INTO idempotency (subject_id, act, command, request_key, input_hash, result_json, created_at) VALUES (?,?,?,?,?,?,?)`,
        row.subjectId, row.act, row.command, row.requestKey, row.inputHash, row.resultJson, row.createdAt,
      )
    },

    /** Write-lock transaction — BEGIN IMMEDIATE up front (see the capability note at the top) */
    immediate: (fn) => writeTransaction(fn, idleLimitMs),
    /** Replay transaction — empties the derived read tables, runs the replay, commits atomically (the ledger is never touched). It may idle: it
     * is started by somebody who knows that writes stand still meanwhile */
    rebuild: async (clearTables, fn) => {
      // SQLite has no schemas: a `schema.table` name is refused, never silently read as an attached
      // database or stripped to its table part (the kernel already refuses it at the seal — this port
      // declares no kernelSchema — so reaching here means a direct port call)
      for (const t of clearTables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t))
          throw new Error(`Invalid replay-init table name for SQLite: ${t} — this engine has no schemas; list the bare table name`)
        if (REPLAY_PROTECTED.includes(t.toLowerCase()))
          throw new Error(`Table cannot be a replay-init target: ${t} — the ledger (events), the attempts and the idempotency records are kernel-owned`)
      }
      return writeTransaction(async () => {
        for (const t of clearTables) now(() => db.exec(`DELETE FROM ${t}`))
        return fn()
      }, 0)
    },
    /** SQLite acts on foreign keys only while the connection enforces them. It does by default; an app may have switched that off */
    changedByEmptying: (tables) =>
      serialized(() => {
        if ((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys !== 1) return []
        const emptied = new Map(tables.map((name) => [name.toLowerCase(), name]))
        const keys = db
          .prepare(
            `SELECT DISTINCT t.name AS "table", lower(k."table") AS "references", k.on_delete AS "onDelete" FROM pragma_table_list t, pragma_foreign_key_list(t.name, 'main') k
             WHERE t.schema = 'main' AND t.type = 'table' AND k.on_delete IN ('CASCADE', 'SET NULL', 'SET DEFAULT') ORDER BY 1, 2, 3`,
          )
          .all() as unknown as ForeignKeyEffect[]
        return keys.filter((k) => emptied.has(k.references) && !emptied.has(k.table.toLowerCase())).map((k) => ({ ...k, references: emptied.get(k.references)! }))
      }),

    /** Operation-ledger capability (the port's optional extension) — the undo contract's exact lookups.
     * The envelope is persisted beside the payload; write methods join the same serialized write lane
     * (inside a caller's transaction they run in it, exactly like appendDomainRow). Both lookups state
     * `meta IS NOT NULL`: the expression indexes are partial, and SQLite uses one only when the query
     * repeats its condition — without it every undo check read the whole ledger. */
    operationLedger: {
      appendDomainRowWithMeta: async (e, ts, meta) =>
        Number(
          (
            await run(
              `INSERT INTO events (ts, version, kind, type, aggregate_type, aggregate_id, payload, meta) VALUES (?, ?, 'domain', ?, ?, ?, ?, ?)`,
              ts, meta.eventVersion ?? 1, e.type, e.aggregate_type, e.aggregate_id, JSON.stringify(e.payload), JSON.stringify(meta),
            )
          ).lastInsertRowid,
        ),
      eventsOfOperation: (operationId) =>
        ledgerRows(`SELECT ${ROW} FROM events WHERE kind='domain' AND meta IS NOT NULL AND json_extract(meta, '$.operationId')=? ORDER BY seq`, operationId),
      compensationsOf: async (sourceOperationId) =>
        (
          (await all(`SELECT seq FROM events WHERE kind='domain' AND meta IS NOT NULL AND json_extract(meta, '$.undoOfOperationId')=? ORDER BY seq`, sourceOperationId)) as Array<{ seq: number }>
        ).map((r) => Number(r.seq)),
      // already inside a transaction — the caller's snapshot governs (preview composed within an execution)
      readSnapshot: (fn) => (inTx() ? fn() : readTransaction(fn)),
    },

    /** The attempts: one file has one writer, so a record waits for an open transaction like every write */
    attemptLog: {
      outsideWriteLane: false,
      append: ({ ts, result, command, payload }) => record(() => db.prepare('INSERT INTO attempts (ts, result, command, payload) VALUES (?, ?, ?, ?)').run(ts, result, command, payload)),
      rows: async (after, limit, ascending, filter = {}) => {
        const where = ['seq>?']
        const args: unknown[] = [after]
        for (const [condition, value] of [['seq<?', filter.before], ['result=?', filter.result], ['command=?', filter.command]] as const) {
          if (value === undefined) continue
          where.push(condition)
          args.push(value)
        }
        const rows = await all(`SELECT seq, ts, result, command, payload FROM attempts WHERE ${where.join(' AND ')} ORDER BY seq ${ascending ? 'ASC' : 'DESC'} LIMIT ?`, ...args, limit)
        return (rows as AttemptRow[]).map((r) => ({ ...r }))
      },
      deleteBefore: async (ts) => Number((await run('DELETE FROM attempts WHERE ts<?', ts)).changes),
    },

    /** The only UPDATEs of recorded rows. Each names the kind of row it is for */
    contentRewrite: {
      replaceEvents: (rows) => replace(`UPDATE events SET payload=?, version=?, meta=? WHERE seq=? AND kind='domain'`, rows.map((r) => [r.payload, r.version, r.meta, r.seq])),
      replaceAudits: (rows) => replace(`UPDATE events SET payload=? WHERE seq=? AND kind='audit'`, rows.map((r) => [r.payload, r.seq])),
      replaceAttempts: (rows) => replace('UPDATE attempts SET payload=? WHERE seq=?', rows.map((r) => [r.payload, r.seq])),
      replaceStoredResults: (rows) =>
        replace('UPDATE idempotency SET result_json=? WHERE subject_id=? AND act=? AND command=? AND request_key=?', rows.map((r) => [r.resultJson, r.subjectId, r.act, r.command, r.requestKey])),
      storedResultsOf: async (operationIds) => {
        const ids = operationIds.map(() => '?').join(',')
        const rows = await all(
          `SELECT subject_id AS subjectId, act, command, request_key AS requestKey, result_json AS resultJson FROM idempotency
           WHERE json_extract(result_json, '$.operation.id') IN (${ids})
              OR (command='batch' AND EXISTS (SELECT 1 FROM json_each(result_json, '$.result.results') item
                  WHERE CASE item.type WHEN 'object' THEN json_extract(item.value, '$.operation.id') END IN (${ids})))`,
          ...operationIds, ...operationIds,
        )
        return (rows as StoredResultRow[]).map((r) => ({ ...r }))
      },
    },

    tableActivity: {
      observe: (fn) => watch.observe(fn, async (step) => (inTx() ? undefined : serialized(step))),
      unobserved: async (fn) => (inTx() ? fn() : watch.unobserved(fn)),
    },

    schemaStatus: () =>
      serialized(() => ({ engine: 'SQLite', database: lookOnly && !existsSync(file) ? `${file} (not there yet)` : file, ...schemaGapsOf(db), preparesItself: true })),

    /** Release the DB connection — file removal (test cleanup) requires it on platforms that lock open files */
    close() {
      db.close()
    },
  }
  return { port, db }
}

/** Row shape bridge — version/meta are optional columns engines may not carry (legacy rows, legacy databases) */
const rowToLedger = (r: Record<string, unknown>): LedgerRow => ({
  seq: Number(r.seq),
  ts: String(r.ts),
  kind: String(r.kind),
  type: String(r.type),
  aggregate_type: (r.aggregate_type as string | null) ?? null,
  aggregate_id: (r.aggregate_id as string | null) ?? null,
  payload: String(r.payload),
  ...(r.version !== undefined && r.version !== null ? { version: Number(r.version) } : {}),
  ...(r.meta !== undefined && r.meta !== null ? { meta: String(r.meta) } : {}),
})
