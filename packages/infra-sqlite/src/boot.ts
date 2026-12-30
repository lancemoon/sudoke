import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/** How long one connection waits for another process before it gives up */
export const BUSY_TIMEOUT_MS = 5000

/** Blocks this thread — only while opening the file, where the caller has nothing else to do yet */
export const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** SQLITE_BUSY, extended codes included */
export const isBusy = (err: unknown): boolean => ((err as { errcode?: number } | null)?.errcode ?? 0) % 256 === 5

/** Repeats a step another process is in the way of. The busy timeout covers most waits by itself, but where
 * waiting could deadlock SQLite answers "database is locked" at once — switching a new file to WAL is such a step */
function untilFree<T>(step: () => T): T {
  for (const deadline = Date.now() + BUSY_TIMEOUT_MS; ; ) {
    try {
      return step()
    } catch (err) {
      if (!isBusy(err) || Date.now() > deadline) throw err
      pause(5 + Math.random() * 20)
    }
  }
}

/** Opens the kernel's database file — created, or upgraded in place, when needed. Several processes may do this
 * at the same moment (a cluster starting on one file): they take turns. */
export function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  try {
    // the very first statement: from here on a lock held by another process is waited for, not reported
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    untilFree(() => db.exec('PRAGMA journal_mode = WAL'))
    untilFree(() => ensureKernelSchema(db))
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

/** Opens it for a tool that only looks (kernel: src/storage.ts, capability 8): nothing is created or upgraded, and SQLite itself refuses
 * every write. Where there is no file yet, an empty database in memory stands for it */
export function openToLook(file: string): DatabaseSync {
  const there = existsSync(file)
  const db = new DatabaseSync(there ? file : ':memory:', { readOnly: there })
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA query_only = ON`)
  return db
}

const TABLES = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  version INTEGER NOT NULL DEFAULT 1,  -- event format version (for interpreting past events)
  kind TEXT NOT NULL,            -- 'domain' | 'audit'
  type TEXT NOT NULL,
  aggregate_type TEXT,
  aggregate_id TEXT,
  payload TEXT NOT NULL,
  meta TEXT                     -- event envelope (EventOperationMeta as JSON); legacy rows stay NULL
);
CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,            -- JSON array: '*' | 'commandName' | 'read:queryName' | 'read:*', each optionally followed by ':target'
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS idempotency (
  subject_id TEXT NOT NULL,
  act TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL,
  request_key TEXT NOT NULL,
  input_hash TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, act, command, request_key)
);
CREATE TABLE IF NOT EXISTS attempts (  -- refusals, dry runs and redeliveries: not part of the ledger, and it may be pruned
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  result TEXT NOT NULL,          -- 'refused' | 'dry-run' | 'replay'
  command TEXT NOT NULL,
  payload TEXT NOT NULL
);
`
const KERNEL_TABLES = ['events', 'delegations', 'idempotency', 'attempts']
const ATTEMPT_COLUMNS = ['seq', 'ts', 'result', 'command', 'payload']

/** Columns that files of earlier versions lack */
const ADDED_COLUMNS = [
  ['events', 'version', 'INTEGER NOT NULL DEFAULT 1'],
  ['events', 'meta', 'TEXT'],
  ['idempotency', 'input_hash', "TEXT NOT NULL DEFAULT ''"],
] as const

/** Lookup indexes. The partial ones skip rows the lookup can never answer (NULL-meta legacy rows; audit rows). */
const INDEXES = {
  idx_events_kind: 'ON events(kind, seq)',
  idx_events_op: "ON events(json_extract(meta, '$.operationId')) WHERE meta IS NOT NULL",
  idx_events_undo: "ON events(json_extract(meta, '$.undoOfOperationId')) WHERE meta IS NOT NULL",
  idx_events_aggregate: "ON events(aggregate_id, seq) WHERE kind='domain'",
}

/** What a file lacks of what the kernel needs: tables, columns of earlier versions (`events.meta`) and indexes. And the one thing opening it
 * does not put right */
export function schemaGapsOf(db: DatabaseSync): { missing: string[]; problem?: string } {
  const names = (sql: string) => (db.prepare(sql).all() as Array<{ name: string }>).map((r) => r.name)
  const present = new Set(names('SELECT name FROM sqlite_master'))
  const columnsOf = (table: string) => names(`PRAGMA table_info(${table})`)
  const missing = [
    ...[...KERNEL_TABLES, ...Object.keys(INDEXES)].filter((name) => !present.has(name)),
    ...ADDED_COLUMNS.filter(([table, column]) => present.has(table) && !columnsOf(table).includes(column)).map(([table, column]) => `${table}.${column}`),
  ]
  // the name is an ordinary one, and CREATE TABLE IF NOT EXISTS would take a table of the app for the kernel's
  const attempts = columnsOf('attempts')
  if (attempts.length === 0 || ATTEMPT_COLUMNS.every((column) => attempts.includes(column))) return { missing }
  return {
    missing,
    problem: "The database holds a table named attempts that is not the kernel's. Since 0.12 the kernel records refusals, dry runs and redeliveries under that name — rename the app's table, then start again (nothing was changed)",
  }
}

/** Creates the kernel tables, or upgrades an older file in place. Only what the kernel itself needs lives
 * here — business tables are created by the app's schema step, and the accounts by whoever owns them (@sudoke/identity). The write lock is taken only when something is
 * missing, so opening an up-to-date file never waits for a running command. */
function ensureKernelSchema(db: DatabaseSync): void {
  const { missing, problem } = schemaGapsOf(db)
  if (problem) throw Object.assign(new Error(problem), { code: 'STORAGE_NOT_PREPARED' }) // the port's word (kernel: src/storage.ts, capability 6); here it stops the start
  if (missing.length === 0) return

  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(TABLES)
    // asked again under the lock. An empty catch around ADD COLUMN would swallow more than 'column exists' (locks, disk errors)
    const { missing: still } = schemaGapsOf(db)
    for (const [table, column, type] of ADDED_COLUMNS) if (still.includes(`${table}.${column}`)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
    for (const [name, definition] of Object.entries(INDEXES)) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ${definition}`) // after the columns they read
    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // SQLite ended the transaction itself — the first error is the one that says why
    }
    throw err
  }
}
