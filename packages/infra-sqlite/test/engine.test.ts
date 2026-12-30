/**
 * How the SQLite engine keeps the port's promises — the parts the shared conformance suite cannot see from
 * outside: which index a lookup uses, what is on disk, and which error survives a failed rollback.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { lookingOnly } from '../../kernel/test/storage-conformance.js'
import { sqliteStorage } from '../src/index.js'
import { loadOrCreateSecret } from '../src/secret-file.js'

const inTempDir = async (fn: (dir: string) => Promise<void> | void) => {
  const dir = mkdtempSync(join(tmpdir(), 'sudoke-engine-'))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('every ledger lookup is answered by an index made for it — the statements the adapter really runs, explained', async () => {
  await inTempDir(async (dataDir) => {
    const port = sqliteStorage({ dataDir })
    const { prepare } = DatabaseSync.prototype
    const issued: string[] = []
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
      issued.push(sql)
      return prepare.call(this, sql)
    } as typeof prepare
    const sqlOf = async (call: () => Promise<unknown>) => {
      issued.length = 0
      await call()
      return issued[0]
    }
    let cases: Array<[string, string, string]>
    try {
      const op = port.operationLedger!
      cases = [
        ['the events of one operation', 'idx_events_op', await sqlOf(() => op.eventsOfOperation('op-1'))],
        ['the compensation of an operation', 'idx_events_undo', await sqlOf(() => op.compensationsOf('op-1'))],
        ['the latest event of an aggregate', 'idx_events_aggregate', await sqlOf(() => port.latestDomainEventRow('a', 'b'))],
        ['the latest event before a sequence', 'idx_events_aggregate', await sqlOf(() => port.latestDomainEventRow('a', 'b', 9))],
        ['later events of an aggregate', 'idx_events_aggregate', await sqlOf(() => port.domainEventRowsAfter(1, { aggregateIds: ['b'] }))],
        ['one kind of row, newest first', 'idx_events_kind', await sqlOf(() => port.ledgerRows(0, 50, false, { kind: 'domain' }))],
        ['a replay page', 'idx_events_kind', await sqlOf(() => port.domainEventRowsAfter(0, { limit: 1000 }))],
      ]
    } finally {
      DatabaseSync.prototype.prepare = prepare
    }
    const raw = new DatabaseSync(join(dataDir, 'sudoke.sqlite'))
    for (const [label, index, sql] of cases) {
      const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 1)
      const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
      assert.match(plan, new RegExp(`USING (COVERING )?INDEX ${index}\\b`), `${label}: ${plan}`)
      assert.doesNotMatch(plan, /\bSCAN\b/, `${label} must not read the whole ledger: ${plan}`)
    }
    raw.close()
    port.close()
  })
})

test('an older file gains the new lookup index when it is opened', async () => {
  await inTempDir(async (dataDir) => {
    sqliteStorage({ dataDir }).close()
    const raw = new DatabaseSync(join(dataDir, 'sudoke.sqlite'))
    raw.exec('DROP INDEX idx_events_aggregate')
    raw.close()
    sqliteStorage({ dataDir }).close()
    const again = new DatabaseSync(join(dataDir, 'sudoke.sqlite'))
    assert.ok(again.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_events_aggregate'").get())
    again.close()
  })
})

test('a file from before 0.12 gains the attempts table when it is opened, and keeps every row', async () => {
  await inTempDir(async (dataDir) => {
    const before = sqliteStorage({ dataDir })
    const ts = '2026-01-01T00:00:00.000Z'
    await before.appendDomainRow({ type: 'item.created', aggregate_type: 'item', aggregate_id: 'a', payload: { id: 'a' } }, ts)
    await before.appendAuditRow('{"result":"refused"}') // where refusals were recorded until then
    before.close()
    const raw = new DatabaseSync(join(dataDir, 'sudoke.sqlite'))
    const ledger = () => raw.prepare('SELECT * FROM events ORDER BY seq').all()
    const rows = ledger()
    raw.exec('DROP TABLE attempts')
    const port = sqliteStorage({ dataDir })
    assert.deepEqual(ledger(), rows)
    assert.deepEqual(await port.attemptLog.rows(0, 10, true), [], 'old refusals stay where they are')
    await port.attemptLog.append({ ts, result: 'refused', command: 'c', payload: '{}' })
    assert.equal((await port.attemptLog.rows(0, 10, true)).length, 1)
    assert.equal(port.attemptLog.outsideWriteLane, false, 'one file, one writer')
    port.close()
    raw.close()
  })
})

test('a table of the app that is called attempts stops the boot — by name, and nothing is changed', async () => {
  await inTempDir((dataDir) => {
    const file = join(dataDir, 'sudoke.sqlite')
    const raw = new DatabaseSync(file)
    raw.exec("CREATE TABLE attempts (id TEXT PRIMARY KEY, score INTEGER); INSERT INTO attempts VALUES ('quiz', 7)")
    assert.throws(() => sqliteStorage({ dataDir }), /table named attempts that is not the kernel's.*[Rr]ename/)
    assert.deepEqual(raw.prepare('SELECT name FROM sqlite_master WHERE type = ?').all('table').map((r) => r.name), ['attempts'])
    raw.close()
  })
})

test('the database file has a neutral name — and a folder from before 0.10 keeps the file it has', async () => {
  const filesIn = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.sqlite'))
  const rowIn = async (dir: string, fileName?: string) => {
    const port = sqliteStorage({ dataDir: dir, fileName })
    try {
      return (await port.findIdempotency('u1', '', 'c', 'k'))?.resultJson
    } finally {
      port.close()
    }
  }
  const fill = async (dir: string, fileName?: string) => {
    const port = sqliteStorage({ dataDir: dir, fileName })
    await port.insertIdempotency({ subjectId: 'u1', act: '', command: 'c', requestKey: 'k', inputHash: 'h', resultJson: fileName ?? 'default', createdAt: '2026-01-01T00:00:00.000Z' })
    port.close()
  }
  await inTempDir(async (dir) => {
    await fill(dir)
    assert.deepEqual(filesIn(dir), ['sudoke.sqlite'])
    assert.equal(await rowIn(dir), 'default', 'the next boot finds it again')
  })
  await inTempDir(async (dir) => {
    await fill(dir, 'pm.sqlite') // what an app on 0.9 or older left behind
    assert.equal(await rowIn(dir), 'pm.sqlite', 'the data of an older version is opened, not replaced by an empty file')
    assert.deepEqual(filesIn(dir), ['pm.sqlite'], 'nothing is renamed or created beside it')

    await fill(dir, 'sudoke.sqlite')
    assert.throws(() => sqliteStorage({ dataDir: dir }), /both sudoke\.sqlite and pm\.sqlite.*fileName/s, 'which one holds the data is not guessed')
    assert.equal(await rowIn(dir, 'pm.sqlite'), 'pm.sqlite', 'a name that is given always decides')
  })
})

test('a failed rollback never hides why the transaction failed', async () => {
  await inTempDir(async (dataDir) => {
    const port = sqliteStorage({ dataDir })
    // SQLite ends a transaction by itself when the disk fills up or fails — modelled by ending it early
    await assert.rejects(
      () =>
        port.immediate(async () => {
          await port.sql.exec('ROLLBACK')
          throw new Error('database or disk is full')
        }),
      /database or disk is full/,
    )
    assert.equal(await port.immediate(async () => 'still works'), 'still works')
    port.close()
  })
})

test('the signing secret is created for its owner only, once, and never replaced behind the operator\'s back', async (t) => {
  await inTempDir((dir) => {
    const file = join(dir, 'secret.key')
    const first = loadOrCreateSecret(file)
    assert.match(first, /^[0-9a-f]{64}$/)
    assert.equal(loadOrCreateSecret(file), first)
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600, 'whoever reads this file can sign in as anyone')

    writeFileSync(file, '  provisioned-by-hand \n')
    assert.equal(loadOrCreateSecret(file), 'provisioned-by-hand')

    writeFileSync(file, '\n')
    assert.throws(() => loadOrCreateSecret(file), /empty/, 'an empty key would accept any token signed with nothing')
    assert.equal(readFileSync(file, 'utf8'), '\n', 'the file is left for the operator to judge')
  })
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.diagnostic('unreadable-file case skipped: permissions do not bind this user')
  await inTempDir((dir) => {
    const file = join(dir, 'secret.key')
    writeFileSync(file, 'the-real-secret')
    chmodSync(file, 0o000)
    assert.throws(() => loadOrCreateSecret(file), /EACCES/, 'an unreadable secret is not a missing one')
    chmodSync(file, 0o600)
    assert.equal(readFileSync(file, 'utf8'), 'the-real-secret')
  })
})

test('the limits are whole milliseconds, checked before a file is created', () => {
  const dataDir = join(mkdtempSync(join(tmpdir(), 'sudoke-waits-')), 'data')
  for (const waits of [{ writeWaitMs: 0 }, { auditWaitMs: -1 }, { writeWaitMs: 1.5 }, { idleLimitMs: -1 }, { idleLimitMs: 0.5 }, { idleLimitMs: Number.NaN }, { auditWaitMs: Number.POSITIVE_INFINITY }])
    assert.throws(() => sqliteStorage({ dataDir, ...waits }), /whole number of milliseconds/, JSON.stringify(waits))
  for (const idleLimitMs of [1, 999]) assert.throws(() => sqliteStorage({ dataDir, idleLimitMs }), /idleLimitMs must be 1000 milliseconds or more, or 0 to set none/)
  assert.equal(existsSync(join(dataDir, 'sudoke.sqlite')), false)
})

test('an app that provisions its secret leaves no key file behind', async () => {
  await inTempDir((dataDir) => {
    sqliteStorage({ dataDir, jwtSecret: 'from-the-environment' }).close()
    assert.ok(!existsSync(join(dataDir, 'secret.key')), readdirSync(dataDir).join(', '))
  })
})

test('connections that open one folder at the same instant take turns — and sign with one secret', async () => {
  const workers = 3
  const gate = new SharedArrayBuffer(4)
  const pool = Array.from({ length: workers }, () => new Worker(new URL('./boot-worker.ts', import.meta.url), { workerData: { gate, workers }, execArgv: ['--conditions=@sudoke/source', '--import', import.meta.resolve('tsx')] }))
  try {
    for (let round = 0; round < 12; round++) {
      await inTempDir(async (dir) => {
        if (round % 2) void sqliteStorage({ dataDir: dir }).close?.() // every other round finds an existing file
        Atomics.store(new Int32Array(gate), 0, 0)
        const answers = await Promise.all(
          pool.map((w) => new Promise<string>((resolve) => {
            w.once('message', resolve)
            w.postMessage(dir)
          })),
        )
        assert.match(answers[0], /^secret /)
        assert.equal(new Set(answers).size, 1, `round ${round}: ${answers.join(' | ')}`)
      })
    }
  } finally {
    await Promise.all(pool.map((w) => w.terminate()))
  }
})

test('a secret file that is being written this moment is waited for — one that stays empty stops the boot', async () => {
  await inTempDir(async (dir) => {
    const file = join(dir, 'secret.key')
    writeFileSync(file, '')
    // the other process: it created the file and writes its content a moment later
    const writer = new Worker("const { workerData } = require('node:worker_threads'); setTimeout(() => require('node:fs').writeFileSync(workerData, 'theirs'), 100)", { eval: true, workerData: file })
    await new Promise((resolve) => writer.once('online', resolve))
    assert.equal(loadOrCreateSecret(file), 'theirs')
    writeFileSync(file, '')
    assert.throws(() => loadOrCreateSecret(file), /server's secret is empty/)
  })
})

test('opening an up-to-date file does not wait for a running command', async () => {
  await inTempDir((dir) => {
    void sqliteStorage({ dataDir: dir }).close?.()
    const writer = new DatabaseSync(join(dir, 'sudoke.sqlite'))
    writer.exec('BEGIN IMMEDIATE') // another process in the middle of a command
    try {
      const started = Date.now()
      void sqliteStorage({ dataDir: dir }).close?.()
      assert.ok(Date.now() - started < 2000, 'the write lock is only needed when something is missing')
    } finally {
      writer.exec('ROLLBACK')
      writer.close()
    }
  })
})

test('a new file holds what the kernel needs and no more, and the accounts of an older one are left as they are', async () => {
  const tables = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
  await inTempDir(async (dir) => {
    sqliteStorage({ dataDir: dir }).close()
    const db = new DatabaseSync(join(dir, 'sudoke.sqlite'))
    assert.deepEqual(tables(db), ['attempts', 'delegations', 'events', 'idempotency'])
    // as an engine up to 0.11 made it
    db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
      INSERT INTO users (id, email, name, role, password) VALUES ('u1', 'a@t.dev', 'A', 'clerk', 'x'); DROP TABLE attempts`)
    const sql = () => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get()
    const before = [sql(), db.prepare('SELECT * FROM users').all()]
    sqliteStorage({ dataDir: dir }).close()
    assert.deepEqual(tables(db), ['attempts', 'delegations', 'events', 'idempotency', 'users'])
    assert.deepEqual([sql(), db.prepare('SELECT * FROM users').all()], before)
    db.close()
  })
})

test('opened to look only: no folder and no file is made, an older file is not upgraded, and the answer says what the next opening does', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'sqlite-look-'))
  const dir = join(parent, 'data')
  await lookingOnly(async () => {
    const port = sqliteStorage({ dataDir: dir })
    const { engine, database, missing, problem, preparesItself } = await port.schemaStatus()
    assert.deepEqual([engine, database, problem, preparesItself], ['SQLite', `${join(dir, 'sudoke.sqlite')} (not there yet)`, undefined, true])
    assert.deepEqual(missing.slice(0, 4), ['events', 'delegations', 'idempotency', 'attempts'])
    assert.ok(port.jwtSecret().length > 0)
    await assert.rejects(port.sql.exec('CREATE TABLE t (id TEXT)'))
    port.close()
  })
  assert.equal(existsSync(dir), false)

  sqliteStorage({ dataDir: dir, jwtSecret: 's' }).close()
  const file = join(dir, 'sudoke.sqlite')
  const old = new DatabaseSync(file)
  old.exec('DROP TABLE attempts; DROP INDEX idx_events_aggregate')
  old.close()
  const bytes = readFileSync(file)
  await lookingOnly(async () => {
    const port = sqliteStorage({ dataDir: dir })
    const { missing, problem } = await port.schemaStatus()
    assert.deepEqual([missing, problem], [['attempts', 'idx_events_aggregate'], undefined])
    port.close()
  })
  assert.deepEqual(readFileSync(file), bytes)
  assert.equal(existsSync(join(dir, 'secret.key')), false)

  const port = sqliteStorage({ dataDir: dir, jwtSecret: 's' })
  assert.deepEqual(await port.schemaStatus(), { engine: 'SQLite', database: file, missing: [], preparesItself: true })
  port.close()
  rmSync(parent, { recursive: true, force: true })
})
