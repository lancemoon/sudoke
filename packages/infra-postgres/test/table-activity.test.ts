/**
 * What Postgres' statistics of the running transaction can tell about a piece of code, measured — the ground the table
 * check stands on here. Writes: reliably, as a difference between two reads. Reads: not, in both directions; the last
 * test of the matrix keeps the evidence, so that nobody builds a check on them.
 *
 * Then the check itself on this engine, with the tables in a schema of their own: rules live and in a replay, a hidden
 * write in a command and in a query, and a rebuild of one group.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { z } from 'zod'
import * as kernel from '@sudoke/kernel'
import { postgresStorage, type PostgresStorage } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'

const LOCK_KEY = 0x53555441 // 'SUTA' — this file's own write lane
const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
const schemas: string[] = []
test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  for (const s of schemas) await admin!.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await admin?.end({ timeout: 5 })
})

async function open(ddl: (S: string) => string, options: Record<string, unknown> = {}) {
  const S = `${BASE_SCHEMA}_act_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(S)
  const statements: string[] = []
  const port = postgresStorage({ url: PG_URL!, schema: S, jwtSecret: 'pg-activity-secret', lockKey: LOCK_KEY, options: { debug: (_c: number, q: string) => void statements.push(q), ...options } })
  await port.sql.exec(ddl(S))
  /** The names without the schema; a table of any other schema keeps its own */
  const local = (names: readonly string[]) => names.map((n) => n.replace(`${S}.`, ''))
  const writtenBy = async (sql: string) => local((await port.tableActivity.observe(() => port.sql.exec(sql))).written)
  return { S, port, statements, local, writtenBy }
}
const undone = async (port: PostgresStorage, fn: () => Promise<unknown>) => {
  const undo = new Error('undo')
  await port.immediate(async () => (await fn(), Promise.reject(undo))).catch((err) => {
    if (err !== undo) throw err
  })
}

maybe('writes: what the counts tell beyond the common cases — truncation, partitions, views, triggers, savepoints, MERGE', async () => {
  const f = await open((S) => `CREATE TABLE ${S}.p (id INT PRIMARY KEY, v TEXT); CREATE TABLE ${S}.c (id INT PRIMARY KEY, p INT REFERENCES ${S}.p ON DELETE CASCADE); CREATE TABLE ${S}.e (id INT);
    CREATE TABLE ${S}.part (id INT) PARTITION BY RANGE (id); CREATE TABLE ${S}.part_a PARTITION OF ${S}.part FOR VALUES FROM (0) TO (10); CREATE TABLE ${S}.part_b PARTITION OF ${S}.part FOR VALUES FROM (10) TO (20);
    CREATE MATERIALIZED VIEW ${S}.mv AS SELECT count(*) AS n FROM ${S}.p; CREATE VIEW ${S}.easy AS SELECT * FROM ${S}.e; CREATE TABLE ${S}.trail (id INT); CREATE TABLE ${S}."Odd.Name" (id INT);
    CREATE FUNCTION ${S}.trails() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${S}.trail VALUES (1); RETURN NEW; END $$; CREATE TRIGGER t AFTER INSERT ON ${S}.c FOR EACH ROW EXECUTE FUNCTION ${S}.trails();
    INSERT INTO ${S}.p SELECT g, 'x' FROM generate_series(1, 50) g; INSERT INTO ${S}.c VALUES (1, 1); INSERT INTO ${S}.e VALUES (1); INSERT INTO ${S}.part VALUES (1)`)
  const { S } = f
  const matrix: Array<[string, string, string[]]> = [
    ['truncate (it counts no rows; the new file gives it away)', `TRUNCATE ${S}.e`, ['e']],
    ['insert and truncate', `INSERT INTO ${S}.e VALUES (2); TRUNCATE ${S}.e`, ['e']],
    ['truncate … cascade', `TRUNCATE ${S}.p CASCADE`, ['c', 'p']],
    ['insert and delete of the same row', `INSERT INTO ${S}.e VALUES (7); DELETE FROM ${S}.e WHERE id = 7`, ['e']],
    ['a partition is told as the table it belongs to', `INSERT INTO ${S}.part VALUES (3), (12)`, ['part']],
    ['a row that moves between partitions', `UPDATE ${S}.part SET id = 11`, ['part']],
    ['through a view', `INSERT INTO ${S}.easy VALUES (3)`, ['e']],
    ['a trigger writes too', `INSERT INTO ${S}.c VALUES (2, 2)`, ['c', 'trail']],
    ['refresh of a materialized view', `REFRESH MATERIALIZED VIEW ${S}.mv`, ['mv']],
    ['a write in WITH', `WITH x AS (INSERT INTO ${S}.e VALUES (9) RETURNING id) SELECT * FROM x`, ['e']],
    ['MERGE', `MERGE INTO ${S}.e USING ${S}.p ON e.id = p.id WHEN NOT MATCHED AND p.id < 3 THEN INSERT VALUES (p.id)`, ['e']],
    ['MERGE that matches nothing', `MERGE INTO ${S}.e USING ${S}.p ON e.id = p.id WHEN MATCHED AND p.id < 0 THEN DELETE`, []],
    ['a name that needs quotes', `INSERT INTO ${S}."Odd.Name" VALUES (1)`, ['Odd.Name']],
    ['a temporary table is nobody\'s data', 'CREATE TEMP TABLE scratch (id INT) ON COMMIT DROP; INSERT INTO scratch VALUES (1)', []],
    ['SELECT … FOR UPDATE', `SELECT * FROM ${S}.p FOR UPDATE`, []],
    ['a table made and filled', `CREATE TABLE ${S}.made AS SELECT 1 AS id`, ['made']],
    ['a table made', `CREATE TABLE ${S}.bare (id INT)`, []],
    ['a table dropped', `DROP TABLE ${S}.trail CASCADE`, ['trail']],
  ]
  for (const [what, sql, tables] of matrix) await undone(f.port, async () => assert.deepEqual(await f.writtenBy(sql), tables, what))
  for (const [what, sql, tables] of matrix.slice(5, 14)) assert.deepEqual(await f.writtenBy(sql), tables, `${what}, outside a transaction`)
  await undone(f.port, async () => assert.deepEqual(await f.writtenBy(`SAVEPOINT s; INSERT INTO ${S}.e VALUES (5); ROLLBACK TO SAVEPOINT s`), ['e'], 'taken back at a savepoint: still counted'))
  await f.port.close()
})

maybe('writes: only a difference counts — the counts of a new transaction still hold those of the last ones on the connection', async () => {
  const f = await open((S) => `CREATE TABLE ${S}.e (id INT)`, { max: 1 })
  const { S, port } = f
  const counted = async () => Number(((await port.sql.prepare(`SELECT pg_stat_get_xact_tuples_inserted('${S}.e'::regclass) AS n`).get()) as { n: string }).n)
  let leftOver = 0
  for (let i = 0; i < 5; i++) {
    await port.immediate(async () => void (await port.sql.exec(`INSERT INTO ${S}.e VALUES (1)`)))
    await port.immediate(async () => {
      leftOver = Math.max(leftOver, await counted())
      assert.deepEqual(await f.writtenBy('SELECT 1'), [], 'nothing was written in here')
    })
  }
  assert.ok(leftOver > 0, 'a transaction that wrote nothing begins with counts above zero')
  await port.close()
})

maybe('writes: a statement on another connection is not seen, and a server that does not count is an error, not an all-clear', async () => {
  const f = await open((S) => `CREATE TABLE ${S}.e (id INT)`)
  const elsewhere = await f.port.immediate(() => f.port.tableActivity.observe(async () => void (await admin!.unsafe(`INSERT INTO ${f.S}.e VALUES (1)`))))
  assert.deepEqual(elsewhere.written, [], 'a client the app opened itself')
  // the catalog, unlike the counts, shows what other sessions have committed
  await admin!.unsafe(`CREATE TABLE ${f.S}.goes (id INT)`)
  const ddl = await f.port.immediate(() =>
    f.port.tableActivity.observe(async () => {
      await admin!.unsafe(`TRUNCATE ${f.S}.e`)
      await admin!.unsafe(`DROP TABLE ${f.S}.goes; CREATE TABLE ${f.S}.comes AS SELECT 1 AS id`)
    }),
  )
  assert.deepEqual(ddl.written, [], 'a table another session truncated, dropped or made')
  await f.port.close()
  const blind = await open((S) => `CREATE TABLE ${S}.e (id INT)`, { connection: { track_counts: 'off' } })
  await assert.rejects(() => blind.writtenBy(`INSERT INTO ${blind.S}.e VALUES (1)`), /track_counts is off/)
  await blind.port.close()
})

maybe('reads cannot be told from the scan counts: some reads count nothing, and some scans are no read of the code', async () => {
  const f = await open((S) => `CREATE TABLE ${S}.p (id INT PRIMARY KEY, v TEXT); CREATE TABLE ${S}.c (id INT, p INT REFERENCES ${S}.p); CREATE TABLE ${S}.e (id INT); INSERT INTO ${S}.p SELECT g, 'x' FROM generate_series(1, 5000) g`)
  const { S, port } = f
  await port.sql.exec(`ANALYZE ${S}.p`)
  const scans = async (): Promise<Record<string, number>> =>
    Object.fromEntries(
      ((await port.sql.prepare("SELECT relname, coalesce(seq_scan, 0) + coalesce(idx_scan, 0) AS n FROM pg_stat_xact_all_tables WHERE schemaname = ? AND relname IN ('p', 'c', 'e')").all(S)) as Array<{ relname: string; n: string }>).map((r) => [r.relname, Number(r.n)]),
    )
  const scanned = async (sql: string) => {
    let out: string[] = []
    await undone(port, async () => {
      const before = await scans()
      await port.sql.exec(sql)
      const after = await scans()
      out = Object.keys(after).filter((t) => after[t] !== before[t]).sort()
    })
    return out
  }
  assert.deepEqual(await scanned(`SELECT * FROM ${S}.p WHERE id = 5`), ['p'], 'the plain case works')
  // read by the statement, told by no count
  assert.deepEqual(await scanned(`SELECT * FROM ${S}.p LIMIT 0`), [])
  assert.deepEqual(await scanned(`SELECT id, CASE WHEN id > 0 THEN 1 ELSE (SELECT count(*) FROM ${S}.p) END FROM ${S}.e`), ['e'], 'the branch depends on the rows')
  // told by the counts, read by no statement of the code
  assert.deepEqual(await scanned(`INSERT INTO ${S}.c VALUES (1, 5)`), ['p'], 'the foreign key looks its row up')
  assert.deepEqual(await scanned(`EXPLAIN SELECT * FROM ${S}.p WHERE id < 4`), ['p'], 'nothing is executed: the planner looks into the index to estimate the range')
  assert.deepEqual(await scanned(`UPDATE ${S}.e SET id = 1 WHERE id = 1`), ['e'], 'a write scans its own table')
  await port.close()
})

// ——— the table check on this engine

const printed: string[] = []
const CODE = 'gate.undeclared_write'

async function assemble(check: boolean) {
  kernel.resetKernelForTests()
  const { error } = console
  console.error = (line: string) => void printed.push(line)
  if (check) kernel.enableTableCheck()
  const f = await open((S) => `CREATE TABLE ${S}.items (id TEXT PRIMARY KEY); CREATE TABLE ${S}.log (id TEXT); CREATE TABLE ${S}.notes (id TEXT PRIMARY KEY); CREATE TABLE ${S}.jobs (id TEXT)`)
  const { S, port } = f
  kernel.registerStorage(port)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  const payload = z.strictObject({ id: z.string() })
  kernel.registerEventContracts({ 'item.made': payload, 'note.left': payload })
  let hidden: string | undefined
  const hook = async () => void (hidden && (await kernel.db.prepare(`INSERT INTO ${S}.${hidden} VALUES ('hidden') RETURNING id`).get()))
  kernel.registerAppProjector({
    initTables: ['items', `${S}.notes`, 'log'],
    preservedTables: [],
    outsideTables: [{ table: `${S}.jobs`, reason: 'a queue' }],
    rules: (on) => {
      on('item.made', async (p) => {
        await kernel.db.prepare(`INSERT INTO ${S}.items VALUES (?)`).run(p.id)
        if (p.id === 'loud') await kernel.db.prepare(`INSERT INTO ${S}.log VALUES (?)`).run(p.id)
      }, { writes: [`${S}.items`] })
      on('note.left', async (p) => void (await kernel.db.prepare(`INSERT INTO ${S}.notes VALUES (?)`).run(p.id)), { writes: ['notes', 'log'] })
    },
  })
  for (const [name, type] of [['item.make', 'item.made'], ['note.leave', 'note.left']])
    kernel.registerCommand({
      name, description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: payload, output: z.null(),
      execute: async (i: { id: string }) => (await hook(), { events: [{ type, aggregate_type: 'x', aggregate_id: i.id, payload: { id: i.id } }], result: null }),
    })
  kernel.registerQuery({ name: 'items', description: 'd', version: '1.0.0', clientScoped: false, public: true, output: z.any(), handler: async () => (await hook(), kernel.db.prepare(`SELECT id FROM ${S}.items ORDER BY id`).all()) })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(['item.made', 'note.left'].map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  kernel.sealRegistries()
  console.error = error
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const run = (name: string, id: string) => kernel.executeCommand(name, { id, contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf(name)!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)
  /** Every row with its place on disk — a row that was written again has another one */
  const dump = async (...tables: string[]) => JSON.stringify(await Promise.all(tables.map((t) => admin!.unsafe(`SELECT ctid::text, * FROM ${S}.${t} ORDER BY 1`))))
  const ids = async (table: string) => ((await admin!.unsafe(`SELECT id FROM ${S}.${table} ORDER BY id`)) as unknown as Array<{ id: string }>).map((r) => r.id)
  return { ...f, run, dump, ids, hide: (table?: string) => (hidden = table) }
}

maybe('the table check: a rule that strays is refused live and in a replay, and listed by the verification', async () => {
  const off = await assemble(false)
  assert.ok((await off.run('item.make', 'quiet')).ok)
  assert.ok((await off.run('item.make', 'loud')).ok)
  const before = await off.dump('items', 'log', 'notes', 'events')
  const [mismatch, ...more] = await kernel.verifyProjectionTables()
  assert.deepEqual([more, mismatch.event, mismatch.undeclared, mismatch.times], [[], 'item.made', [`${off.S}.log`], 1])
  assert.equal(await off.dump('items', 'log', 'notes', 'events'), before, 'rolled back')
  await off.port.close()

  const on = await assemble(true)
  assert.ok((await on.run('item.make', 'quiet')).ok, 'bare and qualified names are one table')
  assert.ok((await on.run('note.leave', 'n')).ok)
  const refused = await on.run('item.make', 'loud')
  assert.deepEqual([refused.ok, !refused.ok && refused.code, !refused.ok && refused.stage], [false, CODE, 8])
  assert.match(refused.ok ? '' : refused.reason, new RegExp(`'item\\.made' changed tables it does not declare: ${on.S}\\.log`))
  assert.deepEqual([await on.ids('items'), await on.ids('log')], [['quiet'], []], 'gone with its command')
  await on.port.appendDomainRow({ type: 'item.made', aggregate_type: 'x', aggregate_id: 'loud', payload: { id: 'loud' } }, new Date().toISOString())
  await assert.rejects(() => kernel.rebuildProjections(), { code: CODE })
  assert.deepEqual(await on.ids('items'), ['quiet'])
  await on.port.close()
})

maybe('the table check: a write hidden in a get is found in a command and in a query — the query has no transaction to take it back', async () => {
  const f = await assemble(true)
  assert.ok((await kernel.executeQuery('items', {}, null)).ok)
  f.hide('items')
  const command = await f.run('item.make', 'a')
  assert.match(command.ok ? '' : `${command.code} ${command.reason}`, /^gate\.undeclared_write A hook of 'item\.make' changed tables .*\.items/)
  assert.deepEqual(await f.ids('items'), [])
  const query = await kernel.executeQuery('items', {}, null)
  assert.match(query.ok ? '' : `${query.code} ${query.reason}`, /^gate\.undeclared_write A hook of 'items' changed tables .*\.items/)
  assert.deepEqual(await f.ids('items'), ['hidden'], 'found, and already there')
  f.hide('jobs')
  assert.ok((await f.run('item.make', 'b')).ok, 'a table declared outside the ledger')
  await f.port.close()
})

maybe('off means off: no statement asks for counts', async () => {
  const f = await assemble(false)
  const from = f.statements.length
  assert.ok((await f.run('item.make', 'loud')).ok)
  assert.ok((await kernel.executeQuery('items', {}, null)).ok)
  await kernel.rebuildProjections()
  const ran = f.statements.slice(from)
  assert.ok(ran.length > 10)
  assert.deepEqual(ran.filter((q) => /pg_stat|track_counts/.test(q)), [])
  await kernel.verifyProjectionTables()
  assert.ok(f.statements.some((q) => /pg_stat_get_xact/.test(q)), 'the test would see them')
  await f.port.close()
})

maybe('rebuilding one group equals rebuilding everything, and leaves the rows of the other tables where they are', async () => {
  const f = await assemble(false)
  for (const [name, id] of [['item.make', 'a'], ['note.leave', 'n1'], ['item.make', 'b'], ['note.leave', 'n2']]) assert.ok((await f.run(name, id)).ok)
  const { S } = f
  assert.deepEqual(kernel.projectionTableGroups(), [
    { tables: ['items'], preservedTables: [], events: ['item.made'] },
    { tables: [`${S}.notes`, 'log'], preservedTables: [], events: ['note.left'] },
  ])
  await admin!.unsafe(`DELETE FROM ${S}.items WHERE id = 'a'; UPDATE ${S}.notes SET id = 'corrupt' WHERE id = 'n1'`)
  const others = await f.dump('notes', 'log', 'events', 'users', 'idempotency')
  await kernel.rebuildProjections({ table: `${S}.items` })
  assert.deepEqual(await f.ids('items'), ['a', 'b'], 'repaired')
  assert.equal(await f.dump('notes', 'log', 'events', 'users', 'idempotency'), others, 'the corrupt row of the other group included')
  await kernel.rebuildProjections({ table: 'log' })
  const parts = [await f.ids('items'), await f.ids('notes')]
  await kernel.rebuildProjections()
  assert.deepEqual([await f.ids('items'), await f.ids('notes')], parts)
  assert.deepEqual(parts, [['a', 'b'], ['n1', 'n2']])
  await f.port.close()
})
