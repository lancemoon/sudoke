/**
 * The table check (I3) — do the declarations say what the code does? Only the engine knows which tables changed, so the
 * check runs app code under its observation: a rule that changes a table it does not declare is refused live and in a
 * replay, and `verifyProjectionTables` lists all of them at once. Off, which is the default, it leaves no trace.
 *
 * The hooks' side of it is in hook-writes.test.ts, where every kind of hook is at hand.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, executeCommand, PROTOCOL_VERSION, rebuildProjections, verifyProjectionTables } = kernel
const CODE = 'gate.undeclared_write'

const printed: Array<Record<string, unknown>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line))) // Node 22 prints a warning of its own there

/** `log` is written by the rule for item.made when the text says so, and declared only with `honest` */
async function assemble({ check = false, honest = false, engine = (port: ReturnType<typeof sqliteOperationStorage>): kernel.StoragePort => port } = {}) {
  kernel.resetKernelForTests()
  printed.length = 0
  if (check) kernel.enableTableCheck()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(engine(storage))
  registerAccounts()
  await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, text TEXT); CREATE TABLE log (id TEXT); CREATE TABLE tags (id TEXT)')
  kernel.registerRoles(['clerk'])
  const payload = z.strictObject({ id: z.string(), text: z.string() })
  kernel.registerEventContracts({ 'item.made': payload, 'item.seen': payload })
  kernel.registerAppProjector({
    initTables: ['items', 'tags', ...(honest ? ['log'] : [])],
    preservedTables: [],
    rules: (on) => {
      on('item.made', async (p) => {
        await db.prepare('INSERT INTO items VALUES (?, ?)').run(p.id, p.text)
        if (p.text === 'loud') await db.prepare('INSERT INTO log VALUES (?) RETURNING id').get(p.id)
      }, { writes: honest ? ['items', 'log', 'tags'] : ['items', 'tags'] }) // tags is never written: a rule may write conditionally
      on('item.seen', async (p) => void (await db.prepare('UPDATE items SET text = text WHERE id = ?').run(p.id)), { writes: [] })
    },
  })
  kernel.registerCommand({
    name: 'item.write', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({ type: z.string(), id: z.string(), text: z.string() }), output: z.null(),
    execute: async ({ type, id, text }) => ({ events: [{ type, aggregate_type: 'item', aggregate_id: id, payload: { id, text } }], result: null }),
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(['item.made', 'item.seen'].map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  const seal = () => kernel.sealRegistries()
  const me = async (): Promise<kernel.Identity> => ({ userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] })
  const write = async (type: string, id: string, text = '') =>
    executeCommand('item.write', { type, id, text, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.write')!, protocolVersion: PROTOCOL_VERSION } }, await me())
  const dump = () => JSON.stringify(['items', 'log', 'tags', 'events'].map((t) => storage.raw.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()))
  return { storage, seal, write, dump }
}

test('live: a rule that changes a table it does not declare fails its command, named with the event type, and nothing stays', async () => {
  const f = await assemble({ check: true })
  f.seal()
  assert.ok((await f.write('item.made', 'a')).ok, 'the same rule, where it keeps to its tables')
  const domain = () => f.storage.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain'").get()
  const before = domain()
  const refused = await f.write('item.made', 'b', 'loud')
  assert.ok(!refused.ok)
  assert.deepEqual([refused.stage, refused.code, refused.recovery, refused.incident], [8, CODE, { action: 'stop' }, undefined])
  assert.match(refused.reason, /The projection rule for 'item\.made' changed tables it does not declare: log — add them to its `writes` \(declared: items, tags\)/)
  assert.deepEqual([domain(), f.storage.raw.prepare('SELECT id FROM log').all()], [before, []])
  const seen = await f.write('item.seen', 'a')
  assert.match(seen.ok ? '' : seen.reason, /'item\.seen' changed tables it does not declare: items .*\(declared: none\)/, 'an update to the same value is a write')
  assert.ok((await f.write('item.seen', 'nobody')).ok, 'a statement that matches no row is none')
  f.storage.close()
})

test('in a replay: the rebuild throws and puts the tables back', async () => {
  const f = await assemble({ check: true })
  f.seal()
  // recorded while nobody checked
  f.storage.insertLegacyDomainRow('item.made', 'item', 'a', JSON.stringify({ id: 'a', text: 'loud' }))
  f.storage.raw.exec("INSERT INTO items VALUES ('kept', '')")
  const before = f.dump()
  await assert.rejects(() => rebuildProjections(), (err: any) => err.code === CODE && /'item\.made'.*: log/.test(err.message))
  await assert.rejects(() => rebuildProjections({ table: 'items' }), { code: CODE })
  assert.equal(f.dump(), before)
  f.storage.close()
})

test('verifyProjectionTables lists every rule that strays, with the switch off, and leaves the database as it was', async () => {
  const f = await assemble()
  f.seal()
  for (const [type, id, text] of [['item.made', 'a', ''], ['item.made', 'b', 'loud'], ['item.seen', 'a', ''], ['item.made', 'c', 'loud'], ['item.seen', 'x', '']] as const) assert.ok((await f.write(type, id, text)).ok)
  f.storage.raw.exec("UPDATE items SET text = 'corrupt' WHERE id = 'a'")
  const before = f.dump()
  const seqs = (f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' ORDER BY seq").all() as Array<{ seq: number }>).map((r) => r.seq)
  assert.deepEqual(await verifyProjectionTables(), [
    { event: 'item.made', declared: ['items', 'tags'], undeclared: ['log'], times: 2, firstSeq: seqs[1] },
    { event: 'item.seen', declared: [], undeclared: ['items'], times: 1, firstSeq: seqs[2] },
  ])
  assert.equal(f.dump(), before, 'rolled back: the corrupt row is still there')
  assert.ok((await f.write('item.made', 'd', 'loud')).ok, 'and the next command runs unchecked')
  f.storage.close()
})

test('a clean app passes: live, replayed and verified', async () => {
  const f = await assemble({ check: true, honest: true })
  f.seal()
  assert.ok((await f.write('item.made', 'a', 'loud')).ok)
  assert.ok((await f.write('item.made', 'b')).ok)
  const before = f.dump()
  await rebuildProjections()
  assert.equal(f.dump(), before)
  assert.deepEqual(await verifyProjectionTables(), [])
  f.storage.close()
})

test('an engine that cannot observe is refused at the seal, and by the verification — never passed over', async () => {
  const blind = (port: kernel.StoragePort): kernel.StoragePort => ({ ...port, tableActivity: undefined })
  const checked = await assemble({ check: true, engine: blind })
  assert.throws(checked.seal, /table check is on .* cannot observe which tables change/)
  checked.storage.close()
  const f = await assemble({ engine: blind })
  f.seal()
  assert.ok((await f.write('item.made', 'a', 'loud')).ok, 'without the check it is an engine like any other')
  await assert.rejects(() => verifyProjectionTables(), /cannot observe which tables change/)
  f.storage.close()
})

test('off means off: the engine is never asked, no trigger is made, and the boot is silent; on, the boot says so', async () => {
  let asked = 0
  const counting = (port: kernel.StoragePort): kernel.StoragePort => ({ ...port, tableActivity: { observe: (fn) => (asked++, port.tableActivity!.observe(fn)), unobserved: (fn) => (asked++, port.tableActivity!.unobserved(fn)) } })
  const f = await assemble({ engine: counting, honest: true })
  const devices = () => (f.storage.raw.prepare('SELECT COUNT(*) AS n FROM temp.sqlite_master').get() as { n: number }).n
  f.seal()
  assert.ok((await f.write('item.made', 'a', 'loud')).ok)
  assert.equal(devices(), 0)
  await rebuildProjections()
  await rebuildProjections({ table: 'items' })
  assert.deepEqual([asked, devices()], [0, 0])
  assert.deepEqual([printed, kernel.assemblyDiagnostics()], [[], []])
  assert.throws(() => kernel.enableTableCheck(), /sealed/, 'nothing switches it on in a running app')
  f.storage.close()

  const on = await assemble({ check: true, honest: true })
  on.seal()
  assert.deepEqual(printed.map((line) => line.code), ['assembly.table_check_on'])
  assert.deepEqual(kernel.assemblyDiagnostics().map((d) => [d.code, d.severity]), [['assembly.table_check_on', 'warning']])
  assert.ok((await on.write('item.made', 'a', 'loud')).ok)
  assert.equal((on.storage.raw.prepare('SELECT COUNT(*) AS n FROM temp.sqlite_master').get() as { n: number }).n, 0, 'and even then the device is gone after each request')
  on.storage.close()
  kernel.resetKernelForTests()
  assert.deepEqual(kernel.assemblyDiagnostics(), [], 'a reset switches it off')
})
