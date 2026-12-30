/**
 * How this engine tells which tables changed: temporary triggers that exist only while somebody observes. The promise
 * itself is in the conformance suite; here is what is SQLite's own, the coming and going of the device and its limits.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteStorage } from '../src/sqlite.js'

async function open(ddl: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-watch-'))
  const { port, db } = openSqliteStorage({ dataDir, jwtSecret: 'table-watch-test-secret' })
  await port.sql.exec(ddl)
  const devices = () => (db.prepare('SELECT COUNT(*) AS n FROM temp.sqlite_master').get() as { n: number }).n
  const writtenBy = async (sql: string) => (await port.tableActivity.observe(() => port.sql.exec(sql))).written
  return { port, db, devices, writtenBy, close: () => (port.close(), rmSync(dataDir, { recursive: true, force: true })) }
}

test('the device is there for observed statements only, whatever becomes of the transactions around them', async () => {
  const f = await open('CREATE TABLE a (id TEXT)')
  const add = () => f.port.sql.exec("INSERT INTO a VALUES ('x')")
  await f.port.immediate(add)
  await f.port.rebuild(['a'], add)
  assert.equal(f.devices(), 0, 'never observed, never made')
  const during: number[] = []
  const watched = () => f.port.tableActivity.observe(async () => (await add(), void during.push(f.devices())))
  const fails = async () => Promise.reject(new Error('rolled back'))
  const scenes: Record<string, () => Promise<unknown>> = {
    'outside a transaction': watched,
    'inside one': () => f.port.immediate(watched),
    'inside one that is rolled back': () => f.port.immediate(async () => (await watched(), fails())).catch(() => {}),
    'around one that is rolled back': () => f.port.tableActivity.observe(() => f.port.immediate(async () => (await watched(), fails())).catch(() => {})),
    'one inside a transaction that another observation overlaps': () => Promise.all([watched(), f.port.immediate(async () => (await watched(), fails())).catch(() => {}), watched()]),
    'code that fails': () => f.port.tableActivity.observe(async () => (await add(), fails())).catch(() => {}),
  }
  for (const [scene, run] of Object.entries(scenes)) {
    await run()
    assert.equal(f.devices(), 0, scene)
  }
  assert.ok(during.length === 7 && during.every((n) => n > 0), JSON.stringify(during))
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM main.sqlite_master WHERE type = 'trigger'").get() as { n: number }).n, 0, 'nothing in the file')
  f.close()
})

test('what a statement answers does not change under observation', async () => {
  const f = await open('CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT); CREATE TABLE copy (t TEXT); CREATE TRIGGER copies AFTER INSERT ON a BEGIN INSERT INTO copy VALUES (new.t); END')
  const insert = f.port.sql.prepare('INSERT INTO a (t) VALUES (?)')
  const plain = (await insert.run('x')) as { changes: number; lastInsertRowid: number }
  const { result, written } = await f.port.tableActivity.observe(() => insert.run('y'))
  assert.deepEqual(result, { ...plain, lastInsertRowid: plain.lastInsertRowid + 1 })
  assert.deepEqual(written, ['a', 'copy'], 'a trigger of the app writes too')
  f.close()
})

test('tables of every make: odd names, no primary key, no row id, behind a view; replaced rows', async () => {
  const f = await open(`CREATE TABLE "it's ""odd""" (x); CREATE TABLE k (id TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE u (id INTEGER PRIMARY KEY, v TEXT UNIQUE);
    CREATE VIEW seen AS SELECT * FROM u; CREATE TRIGGER through INSTEAD OF INSERT ON seen BEGIN INSERT INTO u VALUES (new.id, new.v); END`)
  assert.deepEqual(await f.writtenBy(`INSERT INTO "it's ""odd""" VALUES (1)`), [`it's "odd"`])
  assert.deepEqual(await f.writtenBy("INSERT INTO k VALUES ('a')"), ['k'])
  assert.deepEqual(await f.writtenBy("INSERT INTO seen VALUES (1, 'a')"), ['u'])
  assert.deepEqual(await f.writtenBy("INSERT OR REPLACE INTO u VALUES (2, 'a')"), ['u'])
  assert.deepEqual(await f.writtenBy('CREATE TEMP TABLE scratch (x); INSERT INTO scratch VALUES (1); DROP TABLE scratch'), [], 'a temporary table is nobody\'s data')
  assert.deepEqual(await f.writtenBy('ALTER TABLE u RENAME TO w; DROP TABLE k'), [], 'a schema change is no row change')
  assert.deepEqual(await f.writtenBy("INSERT INTO w VALUES (3, 'c')"), ['w'])
  f.close()
})

test('the limits: a virtual table takes no trigger, an attached database and a table made in the same exec have none yet, and another connection is not this one', async () => {
  const f = await open('CREATE VIRTUAL TABLE words USING fts5(body); CREATE TABLE a (id TEXT)')
  assert.deepEqual(await f.writtenBy("INSERT INTO words VALUES ('hello')"), [], 'written, and not seen')
  await f.port.sql.exec("ATTACH DATABASE ':memory:' AS other; CREATE TABLE other.o (n INT)")
  assert.deepEqual(await f.writtenBy('INSERT INTO other.o VALUES (1)'), [], 'the same')
  assert.deepEqual(await f.writtenBy('CREATE TABLE fresh (n INT); INSERT INTO fresh VALUES (1)'), [], 'the same')
  assert.deepEqual(await f.writtenBy('INSERT INTO fresh VALUES (2)'), ['fresh'], 'from the next statement on it is watched')
  const path = (f.db.prepare('PRAGMA database_list').get() as { file: string }).file
  const { DatabaseSync } = await import('node:sqlite')
  const { written } = await f.port.tableActivity.observe(async () => {
    const other = new DatabaseSync(path)
    other.exec("INSERT INTO a VALUES ('from elsewhere')")
    other.close()
  })
  assert.deepEqual(written, [])
  f.close()
})
