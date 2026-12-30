import { AsyncLocalStorage } from 'node:async_hooks'
import * as kernel from '@sudoke/kernel'
import type { SqlStatement } from '@sudoke/kernel'
import { assertKernelFits } from './kernel-fit.js'
import { KERNEL_NEEDS } from './kernel-needs.js'
import { assertLimits, openedToLook, openPostgresStorage, waitOf, type PostgresStorage, type PostgresStorageOptions, type SharedByRequests } from './postgres.js'
import { kernelSchemaSql } from './schema-sql.js'
import { within } from './within.js'

/** How long the end of a request waits for what is still running on its connections */
const CLOSE_WAIT_MS = 5000
/** … and for the goodbye of connections on which nothing runs any more. One that was lost while a statement ran never says it: the driver goes on waiting for the answer */
const GOODBYE_MS = 200
/** One for a transaction, one for the record of a refusal beside it, one for a read. Cloudflare Workers allows a request six connections at a time, to
 * everything */
const MAX_CONNECTIONS = 3

/** Options of requestPostgresStorage: those of postgresStorage. `url` and `jwtSecret` may be left to the request, on platforms that hand out
 * their settings with it. `options.max` is the number of connections one request opens at most (default 3) */
export interface RequestPostgresStorageOptions extends Omit<PostgresStorageOptions, 'url'> {
  url?: string
  /** How long the end of a request waits for statements and transactions that are still running, in milliseconds (default 5000). Then their
   * connections are cut: a transaction is rolled back, and a single statement the server is just running may still end there */
  closeWaitMs?: number
}

/** What one request brings along */
export interface RequestConnection {
  /** Standard connection string. Required unless the storage was given one */
  url?: string
  /** The server's secret. Required unless the storage was given one */
  jwtSecret?: string
  /** Takes over the closing of the connections, so that the answer does not wait for it: `(closing) => ctx.waitUntil(closing)`. The promise never rejects */
  waitUntil?: (closing: Promise<void>) => void
}

/** What requestPostgresStorage answers — the storage port, which works only where a request has its connection */
export interface RequestPostgresStorage extends PostgresStorage {
  /** Runs `fn` with a connection of its own: every statement the kernel or the app issues in it, however deep, goes there. The connections are
   * opened when the first statement needs one and closed when `fn` has settled. Inside another scope that is still running `fn` joins that. */
  withRequestConnection<T>(connection: string | RequestConnection, fn: () => T | Promise<T>): Promise<T>
  /** The same for tools that know only the storage port (`db:status`, `check:ledger`): with `url`, else the one the storage was given. Without a `jwtSecret`
   * in the options everything works that needs none; what does is refused, because hashes made with a stand-in would be wrong for good */
  withConnection<T>(work: () => Promise<T>, url?: string): Promise<T>
}

/** One request with its storage */
interface Scope {
  readonly url: string
  readonly port: PostgresStorage
  /** Nobody gave it the server's secret */
  readonly secretless: boolean
  /** `fn` has not settled: more may join */
  running: boolean
  closed: boolean
  /** What was asked of the storage and is not answered yet */
  readonly pending: Set<Promise<unknown>>
}

/** `code` is there for the operator: the line about an unexpected error carries the code, not the text (kernel: src/incidents.ts) */
const noConnection = (message: string): Error => Object.assign(new Error(message), { code: 'NO_REQUEST_CONNECTION' })

/** For the operator, in the form of the kernel's lines: what kind of error it was, and not its text, which may name a user or a host */
const tellCloseFailed = (err: unknown): void => {
  const { code } = (err ?? {}) as { code?: unknown }
  console.error(JSON.stringify({ code: 'storage.close_failed', errorClass: err instanceof Error ? err.constructor.name : typeof err, ...(typeof code === 'string' ? { errorCode: code } : {}), ts: new Date().toISOString() }))
}

/**
 * Postgres for runtimes where a connection must not outlive the request it was opened in (Cloudflare Workers). The kernel has one registered
 * storage per process, so this is one: a port without a connection, which hands every call to the storage of the request that is running.
 *
 *   const storage = requestPostgresStorage({ schema: 'sudoke', ensureSchema: false })
 *   registerStorage(storage)          // at assembly, no connection is needed for that nor for the seal
 *   …
 *   fetch: (request, env, ctx) =>
 *     storage.withRequestConnection({ url: env.HYPERDRIVE.connectionString, jwtSecret: env.APP_JWT_SECRET, waitUntil: (p) => ctx.waitUntil(p) }, () => handle(request))
 *
 * Which request is running is known by the async context (node:async_hooks), as the adapter knows which transaction a statement belongs to. Outside a
 * request every call is refused. There is no connection to fall back to: one that was opened quietly would belong to nobody.
 *
 * The storage of a request is an ordinary postgresStorage, so everything that is said there holds here: the write lane is a lock of the
 * database and needs no shared process, and a refusal is recorded on a second connection of the request. What requests share
 * is the knowledge that the kernel's tables were found in order, for one database: the catalog is read by the first request that
 * needs it and not by each. That they are missing is not remembered.
 */
export function requestPostgresStorage(opts: RequestPostgresStorageOptions = {}): RequestPostgresStorage {
  // a kernel that does not fit and a wrong option are defects of the assembly: said there, not in the first request
  assertKernelFits(kernel, KERNEL_NEEDS)
  assertLimits(opts)
  const closeWaitMs = waitOf('requestPostgresStorage', 'closeWaitMs', opts.closeWaitMs, CLOSE_WAIT_MS)
  const schema = opts.schema ?? 'public'
  const scopes = new AsyncLocalStorage<Scope>()
  const shared: SharedByRequests = { prepared: new Set(), lookOnly: openedToLook() }

  const current = (): Scope => {
    const scope = scopes.getStore()
    if (!scope) throw noConnection('The storage was used outside a request — requestPostgresStorage has a connection only inside withRequestConnection, so run the code that needs the database in it')
    if (scope.closed) throw noConnection('The storage was used after its request had ended — the connection is closed. Await the work inside withRequestConnection, or give it a scope of its own')
    return scope
  }
  /** Hands one call to the storage of the running request, whose end waits for the answer */
  const ask = async <T>(call: (port: PostgresStorage) => Promise<T>): Promise<T> => {
    const { port, pending } = current()
    const answer = call(port)
    pending.add(answer)
    try {
      return await answer
    } finally {
      pending.delete(answer)
    }
  }

  const close = async (scope: Scope, end: (waitMs: number) => Promise<void>): Promise<void> => {
    const deadline = performance.now() + closeWaitMs
    const left = () => Math.max(0, deadline - performance.now())
    // what is running may ask for more before it is done, so its end is waited for and not only that of the statements under way
    while (scope.pending.size > 0 && left() > 0) await within(left(), Promise.allSettled(scope.pending))
    scope.closed = true
    await end(scope.pending.size > 0 ? left() : Math.min(left(), GOODBYE_MS))
  }

  const scoped = async <T>(connection: string | RequestConnection, fn: () => T | Promise<T>, mayLackSecret = false): Promise<T> => {
    const { waitUntil, ...given } = typeof connection === 'string' ? { url: connection } : connection
    const around = scopes.getStore()
    if (around?.running) {
      if (given.url !== undefined && given.url !== around.url) throw new Error('withRequestConnection inside another one names a different database — one storage serves one database at a time')
      return fn()
    }
    const url = given.url ?? opts.url
    if (!url) throw new Error('withRequestConnection needs the connection string of the database: pass `url` here or to requestPostgresStorage')
    const { closeWaitMs: _, ...storageOptions } = opts
    const jwtSecret = given.jwtSecret ?? opts.jwtSecret
    const secretless = !jwtSecret && mayLackSecret
    const { port, end } = openPostgresStorage(
      { ...storageOptions, url, jwtSecret: secretless ? 'never handed out' : jwtSecret, options: { max: MAX_CONNECTIONS, ...opts.options } },
      shared,
    )
    const scope: Scope = { url, port, secretless, running: true, closed: false, pending: new Set() }
    try {
      return await scopes.run(scope, async () => fn())
    } finally {
      scope.running = false
      // by now the request has its answer or its error, and nothing that goes wrong with the connections may take the place of it
      const closing = close(scope, end).catch(tellCloseFailed)
      try {
        if (waitUntil) waitUntil(closing)
        else await closing
      } catch (err) {
        tellCloseFailed(err)
        await closing
      }
    }
  }

  return {
    withRequestConnection: (connection, fn) => scoped(connection, fn),
    withConnection: (work, url) => scoped({ url }, work, true),
    kernelSchema: schema,
    schemaSql: () => kernelSchemaSql(schema),
    schemaStatus: () => ask((port) => port.schemaStatus()),
    jwtSecret: () => {
      const { port, secretless } = current()
      if (secretless) throw new Error('This connection was opened without the secret of the server (withConnection) — give requestPostgresStorage its jwtSecret, or use withRequestConnection')
      return port.jwtSecret()
    },
    /** Nothing is open beside the requests, and each closes its own */
    close: async () => {},

    sql: {
      // a statement may be prepared at module level and used by every request
      prepare: (text): SqlStatement => ({
        get: (...args) => ask((port) => port.sql.prepare(text).get(...args)),
        all: (...args) => ask((port) => port.sql.prepare(text).all(...args)),
        run: (...args) => ask((port) => port.sql.prepare(text).run(...args)),
      }),
      exec: (text) => ask((port) => port.sql.exec(text)),
    },

    appendDomainRow: (e, ts) => ask((port) => port.appendDomainRow(e, ts)),
    appendAuditRow: (payloadJson) => ask((port) => port.appendAuditRow(payloadJson)),
    domainRows: () => ask((port) => port.domainRows()),
    ledgerRows: (after, limit, ascending, filter) => ask((port) => port.ledgerRows(after, limit, ascending, filter)),
    domainEventRowBySeq: (seq) => ask((port) => port.domainEventRowBySeq(seq)),
    latestDomainEventRow: (type, aggregateId, before) => ask((port) => port.latestDomainEventRow(type, aggregateId, before)),
    domainEventRowsAfter: (afterSeq, filter) => ask((port) => port.domainEventRowsAfter(afterSeq, filter)),
    delegationById: (id) => ask((port) => port.delegationById(id)),
    findIdempotency: (subjectId, act, command, requestKey) => ask((port) => port.findIdempotency(subjectId, act, command, requestKey)),
    insertIdempotency: (row) => ask((port) => port.insertIdempotency(row)),
    immediate: (fn) => ask((port) => port.immediate(fn)),
    rebuild: (clearTables, fn) => ask((port) => port.rebuild(clearTables, fn)),
    changedByEmptying: (tables) => ask((port) => port.changedByEmptying(tables)),
    operationLedger: {
      appendDomainRowWithMeta: (e, ts, meta) => ask((port) => port.operationLedger.appendDomainRowWithMeta(e, ts, meta)),
      eventsOfOperation: (operationId) => ask((port) => port.operationLedger.eventsOfOperation(operationId)),
      compensationsOf: (sourceOperationId) => ask((port) => port.operationLedger.compensationsOf(sourceOperationId)),
      readSnapshot: (fn) => ask((port) => port.operationLedger.readSnapshot(fn)),
    },
    attemptLog: {
      outsideWriteLane: true,
      append: (row) => ask((port) => port.attemptLog.append(row)),
      rows: (after, limit, ascending, filter) => ask((port) => port.attemptLog.rows(after, limit, ascending, filter)),
      deleteBefore: (ts) => ask((port) => port.attemptLog.deleteBefore(ts)),
    },
    contentRewrite: {
      replaceEvents: (rows) => ask((port) => port.contentRewrite.replaceEvents(rows)),
      replaceAudits: (rows) => ask((port) => port.contentRewrite.replaceAudits(rows)),
      replaceAttempts: (rows) => ask((port) => port.contentRewrite.replaceAttempts(rows)),
      replaceStoredResults: (rows) => ask((port) => port.contentRewrite.replaceStoredResults(rows)),
      storedResultsOf: (operationIds) => ask((port) => port.contentRewrite.storedResultsOf(operationIds)),
    },
    tableActivity: {
      observe: (fn) => ask((port) => port.tableActivity.observe(fn)),
      unobserved: (fn) => ask((port) => port.tableActivity.unobserved(fn)),
    },
  }
}
