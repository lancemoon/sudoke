import type { DatabaseSync } from 'node:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { openSqliteStorage } from '../../infra-sqlite/src/sqlite.js'
import type { StoragePort } from '../src/storage.js'

/**
 * Kernel-test SQLite storage — the SHIPPED engine (infra-sqlite) on a temp file, plus failure injection and
 * a direct handle. What the kernel suites prove about atomicity, races, undo and redelivery is therefore
 * proven on the adapter apps run, not on a look-alike kept beside it.
 *
 * What only a real engine can prove (the memory fixture cannot): rollback on injected write failures,
 * real write-lock serialization, cross-connection locking (two instances on one file — the two-process
 * premise behind the duplicate-compensation guard), and consistent read snapshots.
 */
export interface SqliteOperationStorage extends StoragePort {
  readonly path: string
  /** Set an Error to make the next write of that kind throw (failure injection — rollback proofs) */
  fail: { domainRow?: Error; meta?: Error; auditRow?: Error; attemptRow?: Error; idempotency?: Error }
  /** The engine's own connection, for test-only inspection (asserting stored rows, editing users) */
  readonly raw: DatabaseSync
  /** Test helper — inserts a domain row WITHOUT operation metadata (simulating pre-envelope legacy ledgers) */
  insertLegacyDomainRow(type: string, aggregateType: string, aggregateId: string, payloadJson: string): number
  close(): void
}

export function sqliteOperationStorage(opts: { path?: string; writeWaitMs?: number; auditWaitMs?: number; idleLimitMs?: number } = {}): SqliteOperationStorage {
  const path = opts.path ?? join(mkdtempSync(join(tmpdir(), 'kernel-op-')), 'ledger.db')
  const { path: _, ...waits } = opts
  const { port, db } = openSqliteStorage({ dataDir: dirname(path), fileName: basename(path), jwtSecret: 'kernel-sqlite-test-secret', ...waits })
  const fail: SqliteOperationStorage['fail'] = {}
  /** The engine's method, failing first when the test asked for it */
  const failing = <A extends unknown[], R>(kinds: Array<keyof typeof fail>, method: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    for (const kind of kinds) if (fail[kind]) throw fail[kind]
    return method(...args)
  }
  return {
    ...port,
    path,
    fail,
    raw: db,
    appendDomainRow: failing(['domainRow'], port.appendDomainRow),
    appendAuditRow: failing(['auditRow'], port.appendAuditRow),
    insertIdempotency: failing(['idempotency'], port.insertIdempotency),
    operationLedger: { ...port.operationLedger!, appendDomainRowWithMeta: failing(['meta', 'domainRow'], port.operationLedger!.appendDomainRowWithMeta) },
    attemptLog: { ...port.attemptLog, append: failing(['attemptRow'], port.attemptLog.append) },
    insertLegacyDomainRow: (type, aggregateType, aggregateId, payloadJson) =>
      Number(
        db
          .prepare("INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES (?, 'domain', ?, ?, ?, ?)")
          .run(new Date().toISOString(), type, aggregateType, aggregateId, payloadJson).lastInsertRowid,
      ),
    close: () => db.close(),
  }
}
