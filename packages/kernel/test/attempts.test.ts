/**
 * Attempts that did not succeed (I4 · I8) — a refusal, a dry run and a redelivery each leave one record, in a table of
 * their own beside the ledger; a success leaves its record in the ledger, with what it wrote. `readAttempts` shows them,
 * and `pruneAttempts` lets the app take old ones away, inside a command whose success audit says how many went.
 *
 * What the engines promise about that table (it does not wait behind a long write on Postgres) is in
 * storage-conformance.ts; who is told about a refusal is in refusal-observer.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, executeBatch, executeCommand, executeQuery, executeUndo, GateError, outsideLedger, PROTOCOL_VERSION, pruneAttempts, readAttempts, readLedger } = kernel

const printed: Array<Record<string, unknown>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line))) // Node 22 prints a warning of its own there

const FAR = '2999-01-01T00:00:00Z'
const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name)!, protocolVersion: PROTOCOL_VERSION })

/** `house.keep` runs `work` in `execute`; `elsewhere` runs in the hook it names */
async function assemble({ check = false, engine = (port: ReturnType<typeof sqliteOperationStorage>): kernel.StoragePort => port } = {}) {
  kernel.resetKernelForTests()
  printed.length = 0
  if (check) kernel.enableTableCheck()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(engine(storage))
  registerAccounts()
  await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY); CREATE TABLE jobs (id TEXT PRIMARY KEY)')
  kernel.registerRoles(['clerk'])
  kernel.registerKernelOptions({ secretFields: ['pin'] })
  kernel.registerErrorCodes({ 'item.no': { description: 'No', recovery: 'stop' } })
  kernel.registerEventContracts({ 'item.created': z.strictObject({ id: z.string() }) })
  let elsewhere: { hook: string; deed: () => unknown } | undefined
  const at = async (hook: string) => void (elsewhere?.hook === hook && (await elsewhere.deed()))
  kernel.registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    outsideTables: [{ table: 'jobs', reason: 'a queue' }],
    rules: (on) => on('item.created', async (p) => (await at('rule'), void (await db.prepare('INSERT INTO items VALUES (?)').run(p.id))), { writes: ['items'] }),
  })
  kernel.registerCommand({
    name: 'item.create', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', errors: ['item.no'],
    input: z.strictObject({ id: z.string(), pin: z.string().optional() }), output: z.null(),
    precondition: async () => at('precondition'),
    invariants: async (i) => {
      await at('invariants')
      if (i.id === 'no') throw new GateError(6, 'invariant', 'No', { code: 'item.no' })
    },
    execute: async (i) => ({ events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id } }], result: null }),
  })
  let work: () => unknown = () => null
  kernel.registerCommand({
    name: 'house.keep', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', errors: ['item.no'],
    input: z.strictObject({}), output: z.number().nullable(),
    execute: async () => ({ events: [], result: (await work()) as number | null }),
  })
  kernel.registerQuery({ name: 'q', description: 'd', version: '1.0.0', clientScoped: false, params: {}, output: z.any(), handler: async () => at('query') })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const create = (id: string, more: Record<string, unknown> = {}) => executeCommand('item.create', { id, ...more, contract: contractOf('item.create') }, me)
  const keep = (doing: () => unknown) => ((work = doing), executeCommand('house.keep', { contract: contractOf('house.keep') }, me))
  const raw = (table: 'events' | 'attempts') => storage.raw.prepare(`SELECT * FROM ${table} ORDER BY seq`).all() as Array<{ seq: number; ts: string; kind?: string; payload: string }>
  return {
    storage, me, create, keep, raw,
    during: async <T>(hook: string, deed: () => unknown, run: () => Promise<T>) => {
      elsewhere = { hook, deed }
      return run().finally(() => (elsewhere = undefined))
    },
    /** What `run` left behind: the results recorded in the ledger, and those recorded as attempts */
    left: async (run: () => Promise<unknown>) => {
      const before = { events: raw('events').length, attempts: raw('attempts').length }
      await run()
      return {
        ledger: raw('events').slice(before.events).map((r) => (r.kind === 'audit' ? JSON.parse(r.payload).result : r.kind)),
        attempts: raw('attempts').slice(before.attempts).map((r) => JSON.parse(r.payload).result),
      }
    },
  }
}
type Refused = kernel.ExecutionRefusal

test('every attempt leaves one record: a success in the ledger, anything else in attempts', async () => {
  const f = await assemble()
  const item = (id: string) => ({ name: 'item.create', input: { id, contract: contractOf('item.create') } })
  assert.deepEqual(await f.left(() => f.create('a', { requestKey: 'k' })), { ledger: ['domain', 'ok'], attempts: [] })
  const head = f.raw('events').at(-1)!.seq
  assert.deepEqual(await f.left(() => f.create('no')), { ledger: [], attempts: ['refused'] })
  assert.deepEqual(await f.left(() => executeCommand('nope', {}, f.me)), { ledger: [], attempts: ['refused'] })
  assert.deepEqual(await f.left(() => f.create('b', { dryRun: true })), { ledger: [], attempts: ['dry-run'] })
  assert.deepEqual(await f.left(() => f.create('a', { requestKey: 'k' })), { ledger: [], attempts: ['replay'] })
  assert.deepEqual(await f.left(() => executeBatch([item('c'), item('no')], f.me)), { ledger: [], attempts: ['refused'] })
  assert.deepEqual(await f.left(() => executeUndo({ sourceSeq: 1, expectedPlanHash: 'x' }, f.me)), { ledger: [], attempts: ['refused'] })
  // two at once with one key: the one that comes second is settled with the stored result, or with the conflict
  assert.deepEqual(await f.left(() => Promise.all([f.create('d', { requestKey: 'k2' }), f.create('d', { requestKey: 'k2' })])), { ledger: ['domain', 'ok'], attempts: ['replay'] })
  assert.deepEqual(await f.left(() => Promise.all([f.create('e', { requestKey: 'k3' }), f.create('f', { requestKey: 'k3' })])), { ledger: ['domain', 'ok'], attempts: ['refused'] })
  assert.equal(f.raw('events').at(-1)!.seq, head + 4, 'the numbers of the ledger went to the two successes only')
  assert.deepEqual(f.raw('attempts').map((r) => r.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  f.storage.close()
})

test('the record is the one it always was — subject, command, result, masked input, and what the refusal said', async () => {
  const f = await assemble()
  await f.create('no', { pin: '1234' })
  const [row] = await readAttempts()
  assert.match(row.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  assert.deepEqual([row.seq, row.result, row.command], [1, 'refused', 'item.create'])
  const { laneMs, ...record } = row.payload as Record<string, unknown>
  assert.equal(typeof laneMs, 'number', 'it was refused inside the write transaction (lane-time.test.ts)')
  assert.deepEqual(record, {
    command: 'item.create',
    subject: { userId: f.me.userId, name: 'C', role: 'clerk', act: null, del: null },
    result: 'refused',
    input: { id: 'no', contract: contractOf('item.create') },
    stage: 6, stageName: 'invariant', reason: 'No', code: 'item.no', recovery: { action: 'stop' },
  })
  assert.ok(!f.raw('attempts')[0].payload.includes('1234'), 'not stored either')
  // a name no engine can store as it is does not cost the record
  await executeCommand('no\0such', {}, f.me)
  assert.equal((await readAttempts()).length, 2)
  assert.deepEqual(printed, [])
  f.storage.close()
})

test('readAttempts — bounds, direction, filters and secrets, with the discipline of readLedger', async () => {
  const f = await assemble()
  await f.create('no')
  await f.create('a', { dryRun: true })
  await executeCommand('nope', {}, f.me)
  await f.create('no')
  const seqs = async (opts: Parameters<typeof readAttempts>[0]) => (await readAttempts(opts)).map((r) => r.seq)
  assert.deepEqual(await seqs({}), [1, 2, 3, 4])
  assert.deepEqual(await seqs({ ascending: false, limit: 2 }), [4, 3])
  assert.deepEqual(await seqs({ ascending: false, before: 3 }), [2, 1])
  assert.deepEqual(await seqs({ after: 1, before: 4 }), [2, 3])
  assert.deepEqual(await seqs({ result: 'refused', limit: 2 }), [1, 3], 'a full page, not a filtered remainder')
  assert.deepEqual(await seqs({ result: 'refused', command: 'item.create' }), [1, 4])
  assert.deepEqual(await seqs({ result: 'replay' }), [])
  const missing = null as never
  assert.equal((await seqs({ after: missing, before: missing, limit: missing, ascending: missing, result: missing, command: missing })).length, 4)
  for (const opts of [{ limit: -1 }, { limit: '2' }, { after: 1.5 }, { before: Infinity }, { result: 'ok' }, { command: 7 }, { ascending: 'false' }])
    await assert.rejects(() => readAttempts(opts as never), { code: 'gate.schema_invalid' }, JSON.stringify(opts))
  // recorded before the app declared the name
  f.storage.raw.prepare("INSERT INTO attempts (ts, result, command, payload) VALUES ('2026-01-01T00:00:00.000Z', 'refused', 'old', ?)").run(JSON.stringify({ input: { pin: '1', at: { PIN: '2', id: 'x' } } }))
  assert.deepEqual((await readAttempts({ command: 'old' }))[0].payload, { input: { at: { id: 'x' } } })
  f.storage.close()
})

test('records an older version put into the ledger stay there, and readLedger goes on showing them', async () => {
  const f = await assemble()
  f.storage.raw.prepare("INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES ('2026-01-01T00:00:00.000Z', 'audit', 'audit.command', 'system', '-', ?)").run('{"command":"item.create","result":"refused"}')
  await f.create('no')
  assert.deepEqual((await readLedger({ kind: 'audit' })).map((r) => (r.payload as { result: string }).result), ['refused'])
  assert.deepEqual((await readAttempts()).map((r) => r.seq), [1])
  f.storage.close()
})

test('pruneAttempts — deletes in the command\'s transaction, and the success audit says up to when and how many', async () => {
  const f = await assemble()
  for (let i = 0; i < 3; i++) await f.create('no')
  f.storage.raw.exec("UPDATE attempts SET ts = '2026-01-01T00:00:00.000Z' WHERE seq = 1; UPDATE attempts SET ts = '2026-01-02T00:00:00.000Z' WHERE seq = 2")
  const kept = () => f.raw('attempts').map((r) => r.seq)
  await f.create('a')
  assert.deepEqual(kept(), [1, 2, 3], 'nothing goes by itself')
  const audit = async () => (await readLedger({ kind: 'audit', ascending: false, limit: 1 }))[0].payload as Record<string, unknown>

  const done = await f.keep(() => pruneAttempts({ before: '2026-01-02T09:00:00+09:00' }))
  assert.equal(done.ok && done.result, 1, 'the bound is a moment, in whatever zone it was written; a record of that moment stays')
  assert.deepEqual(kept(), [2, 3])
  assert.deepEqual((await audit()).kernelWork, [{ kind: 'attempts.pruned', before: '2026-01-02T00:00:00.000Z', count: 1 }])

  // twice in one command, the second one not waited for: both are done and told before the command ends
  assert.ok((await f.keep(async () => (await pruneAttempts({ before: '2020-01-01T00:00:00Z' }), void pruneAttempts({ before: FAR }), null))).ok)
  assert.deepEqual(((await audit()).kernelWork as Array<{ count: number }>).map((w) => w.count), [0, 2])
  assert.deepEqual(kept(), [])
  assert.ok((await f.keep(() => null)).ok)
  assert.equal('kernelWork' in (await audit()), false, 'a command that did nothing of the kind says nothing')
  f.storage.close()
})

test('pruneAttempts — a command that is refused after it has pruned nothing', async () => {
  const f = await assemble()
  await f.create('no')
  const ways: Record<string, () => unknown> = {
    'a refusal in execute': async () => (await pruneAttempts({ before: FAR }), Promise.reject(new GateError(8, 'execute', 'No', { code: 'item.no' }))),
    'a refusal beside a deletion nobody waits for': () => (void pruneAttempts({ before: FAR }), Promise.reject(new GateError(8, 'execute', 'No', { code: 'item.no' }))),
    'a result its contract refuses': async () => (await pruneAttempts({ before: FAR }), 'not a number'),
  }
  for (const [what, work] of Object.entries(ways)) {
    const { ledger, attempts } = await f.left(() => f.keep(work))
    assert.deepEqual([ledger, attempts], [[], ['refused']], `${what}: its own record, and all the older ones`)
  }
  assert.equal(f.raw('attempts')[0].seq, 1)
  // a bound that says no moment
  for (const before of [undefined, '', '2026-01-01', '2026-01-01T00:00:00', 'yesterday', 1767225600000, '2026-13-01T00:00:00Z']) {
    let said: unknown
    await f.keep(async () => (await pruneAttempts({ before: before as string }).catch((err) => (said = err)), null))
    assert.match(String(said), /`before` must be .*ISO/, String(before))
  }
  assert.equal(f.raw('attempts')[0].seq, 1)
  // the engine failed: the command does not go on as if nothing had happened, also when it caught the error
  f.storage.attemptLog!.deleteBefore = async () => Promise.reject(new Error('disk'))
  assert.equal(((await f.keep(async () => (await pruneAttempts({ before: FAR }).catch(() => {}), null))) as Refused).code, 'gate.execution_failed')
  f.storage.close()
})

test('pruneAttempts belongs in execute — everywhere else it throws and deletes nothing', async () => {
  const f = await assemble()
  await f.create('no')
  const prune = () => pruneAttempts({ before: FAR })
  const said: string[] = []
  const heard = async () => void (await prune().catch((err) => said.push(err.message)))
  await heard()
  await f.storage.immediate(heard)
  await f.during('precondition', heard, () => f.create('a'))
  await f.during('invariants', heard, () => f.create('b'))
  await f.during('rule', heard, () => f.create('c'))
  await f.during('query', heard, () => executeQuery('q', {}, f.me))
  // work that execute started and that outlives it
  let late!: Promise<void>
  await f.keep(() => ((late = new Promise((r) => setTimeout(r, 20)).then(heard)), null))
  await late
  assert.equal(said.length, 7)
  for (const message of said) assert.match(message, /pruneAttempts .* only inside a command's execute/)
  assert.equal(f.raw('attempts').length, 1)
  f.storage.close()
})

test('attempts is the kernel\'s own table — in none of the lists, and not outside the ledger either', async () => {
  const f = await assemble()
  for (const name of ['attempts', 'Attempts']) assert.throws(() => outsideLedger(name), /kernel-owned/, name)
  for (const list of ['initTables', 'preservedTables', 'outsideTables'] as const) {
    kernel.resetKernelForTests()
    const entry = list === 'initTables' ? 'attempts' : { table: 'attempts', reason: 'r' }
    assert.throws(() => kernel.registerAppProjector({ initTables: [], preservedTables: [], rules: () => {}, [list]: [entry] } as never), /kernel-owned/, list)
  }
  f.storage.close()
})

test('the table check never takes the kernel\'s own records for a write of the app', async () => {
  const f = await assemble({ check: true })
  await f.create('no')
  const pruned = await f.keep(() => pruneAttempts({ before: FAR }))
  assert.ok(pruned.ok, JSON.stringify(pruned))
  // a command that asks for another one: it cannot run in there, and the record of that belongs to nobody's hook
  const nested = await f.keep(async () => ((await executeCommand('nope', {}, f.me)).ok ? 1 : 0))
  assert.ok(nested.ok, JSON.stringify(nested))
  // … while a write of the app to that table is still one
  const hidden = (await f.keep(async () => (await db.prepare('DELETE FROM attempts RETURNING seq').all(), null))) as Refused
  assert.deepEqual([hidden.code, /attempts/.test(hidden.reason)], ['gate.undeclared_write', true])
  f.storage.close()
})

test('an engine that cannot keep attempts is refused at the seal, with the versions that can', async () => {
  const without = (attemptLog: unknown) => (port: kernel.StoragePort) => ({ ...port, attemptLog }) as kernel.StoragePort
  for (const engine of [without(undefined), without({ outsideWriteLane: false, append: async () => {} })])
    await assert.rejects(() => assemble({ engine }), /attemptLog.*@sudoke\/infra-sqlite or @sudoke\/infra-postgres 0\.12/)
})

test('SQL that deletes the records of a person finds them by the id in the text of the record, and no others (operations-guide.md)', async () => {
  const f = await assemble()
  const other: kernel.Identity = { ...f.me, userId: await ensureUser('d@t.dev', 'D', 'clerk'), name: 'D' }
  const asked = async (id: string, by: kernel.Identity) => void (await executeCommand('item.create', { id, dryRun: true, contract: contractOf('item.create') }, by))
  await asked('mine', f.me)
  await asked('by my agent', { ...f.me, act: 'bot', delegation: { id: 'd1', name: 'bot', scopes: ['*'] } })
  await asked(f.me.userId, other) // somebody else, about the person
  await asked('about c@t.dev', other) // the same, by a mail address
  await asked('unrelated', other)
  const columns = (f.storage.raw.prepare("SELECT name FROM pragma_table_info('attempts')").all() as Array<{ name: string }>).map((c) => c.name)
  assert.deepEqual(columns, ['seq', 'ts', 'result', 'command', 'payload'])
  const inputs = () => f.raw('attempts').map((r) => JSON.parse(r.payload).input.id)
  assert.equal(inputs().length, 5)
  f.storage.raw.prepare('DELETE FROM attempts WHERE instr(payload, ?) > 0').run(f.me.userId)
  assert.deepEqual(inputs(), ['about c@t.dev', 'unrelated'])
  f.storage.close()
})
