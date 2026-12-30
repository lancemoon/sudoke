/**
 * A database that is not prepared for this version (I6) — whichever way a request comes in, the caller gets one code and one
 * sentence, and the operator gets the engine's diagnosis once. Here the engine says STORAGE_NOT_PREPARED on command; how a
 * real one comes to say it is in infra-postgres/test/unprepared.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const CODE = 'gate.storage_not_prepared'
const DIAGNOSIS = 'the kernel tables in schema "backstage" are of generation 2, and this version needs generation 3'

const printed: Array<Record<string, any>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line)))

async function assemble() {
  kernel.resetKernelForTests()
  printed.length = 0
  const real = sqliteOperationStorage()
  const state = { ready: true, calls: 0 }
  /** Every method of the port fails like an adapter whose tables are missing */
  const gated = <T extends object>(target: T): T =>
    new Proxy(target, {
      get: (t, member) => {
        const value = Reflect.get(t, member) as unknown
        if (member === 'jwtSecret' || member === 'prepare' || typeof value === 'boolean') return member === 'prepare' ? (text: string) => gated((value as (s: string) => object).call(t, text)) : value
        if (typeof value === 'function')
          return (...args: unknown[]) => {
            state.calls++
            return state.ready ? (value as (...a: unknown[]) => unknown).apply(t, args) : Promise.reject(Object.assign(new Error(DIAGNOSIS), { code: 'STORAGE_NOT_PREPARED' }))
          }
        return value && typeof value === 'object' ? gated(value) : value
      },
    })
  kernel.registerStorage(gated({ ...real, tableActivity: undefined }) as kernel.StoragePort)
  registerAccounts()
  await kernel.db.exec('CREATE TABLE items (id TEXT PRIMARY KEY)')
  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts({ 'item.made': z.strictObject({ id: z.string() }) })
  kernel.registerAppProjector({ initTables: ['items'], preservedTables: [], rules: (on) => on('item.made', async (p) => void (await kernel.db.prepare('INSERT INTO items VALUES (?)').run(p.id)), { writes: ['items'] }) })
  kernel.registerCommand({
    name: 'item.make', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.strictObject({ id: z.string() }), output: z.null(),
    precondition: async () => void (await kernel.db.prepare('SELECT 1').get()),
    execute: async ({ id }) => ({ events: [{ type: 'item.made', aggregate_type: 'item', aggregate_id: id, payload: { id } }], result: null }),
  })
  kernel.registerQuery({ name: 'items', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.any(), handler: async () => kernel.db.prepare('SELECT id FROM items').all() })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'item.made': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const contract = { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('item.make')!, protocolVersion: kernel.PROTOCOL_VERSION }
  return { real, state, me, contract }
}
type Fixture = Awaited<ReturnType<typeof assemble>>
const diagnoses = () => printed.filter((l) => l.code === CODE)

const ENTRIES: Array<[string, (f: Fixture) => Promise<unknown>]> = [
  ['a command', ({ me, contract }) => kernel.executeCommand('item.make', { id: 'a', contract }, me)],
  ['a command with a requestKey', ({ me, contract }) => kernel.executeCommand('item.make', { id: 'a', requestKey: 'k', contract }, me)],
  ['a dry run', ({ me, contract }) => kernel.executeCommand('item.make', { id: 'a', dryRun: true, contract }, me)],
  ['a batch', ({ me, contract }) => kernel.executeBatch([{ name: 'item.make', input: { id: 'a', contract } }], me)],
  ['an undo', ({ me }) => kernel.executeUndo({ sourceSeq: 1, expectedPlanHash: 'u1:x' }, me)],
  ['an undo preview', ({ me }) => kernel.previewUndo({ sourceSeq: 1 }, me)],
  ['an undo status', ({ me }) => kernel.undoStatus({ sourceSeqs: [1] }, me)],
  ['a query', ({ me }) => kernel.executeQuery('items', {}, me)],
  ['an identity', ({ me }) => kernel.loadIdentity(me.userId).catch((err) => kernel.refusalShapeOf(err))],
  ['an agent\'s identity', ({ me }) => kernel.loadIdentity(me.userId, { delegationId: 'd' }).catch((err) => kernel.refusalShapeOf(err))],
]
for (const [entry, ask] of ENTRIES)
  test(`${entry} on an unprepared database is refused with ${CODE}`, async () => {
    const f = await assemble()
    f.state.ready = false
    const { reason, ...refusal } = (await ask(f)) as { reason: string }
    assert.deepEqual(refusal, { ok: false, stage: 8, stageName: 'execute', code: CODE, recovery: { action: 'stop' } })
    assert.match(reason, /The database is not prepared for this version of the app — nothing was run/)
    assert.ok(!reason.includes('backstage'))
    assert.deepEqual(diagnoses().map((l) => l.hint), [DIAGNOSIS])
    assert.ok(!printed.some((l) => l.code === 'error.unclassified'), 'nothing unexpected happened')
    assert.ok(f.state.calls < 25, 'and nothing goes round in circles')
    f.state.ready = true
    assert.ok((await kernel.executeCommand('item.make', { id: 'b', contract: f.contract }, f.me)).ok)
    assert.deepEqual(await kernel.readAttempts(), [], 'what could not be recorded is not recorded late')
    f.real.close()
  })

test('reads without a refusal shape throw the engine\'s own words, with its code', async () => {
  const f = await assemble()
  f.state.ready = false
  for (const read of [() => kernel.readLedger(), () => kernel.readAttempts(), () => kernel.readDomainEvent(1), () => kernel.rebuildProjections(), () => kernel.verifyEventTranslations()])
    await assert.rejects(read, { code: 'STORAGE_NOT_PREPARED', message: DIAGNOSIS })
  f.real.close()
})

test('a refusal that needs no storage keeps its answer, and its lost record is what tells the operator', async () => {
  const f = await assemble()
  f.state.ready = false
  const answer = await kernel.executeCommand('no.such', {}, f.me)
  assert.ok(!answer.ok && answer.code === 'gate.unknown_command')
  assert.deepEqual(printed.map((l) => [l.code, l.errorCode, l.hint]), [[CODE, undefined, DIAGNOSIS], ['audit.write_failed', 'STORAGE_NOT_PREPARED', undefined]])
  f.real.close()
})

test('the diagnosis comes back after a minute, and at once when it is another one', async (t) => {
  const f = await assemble()
  f.state.ready = false
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const ask = () => kernel.executeQuery('items', {}, f.me)
  await ask()
  now += 59_000
  await ask()
  assert.equal(diagnoses().length, 1)
  now += 2_000
  await ask()
  assert.equal(diagnoses().length, 2, 'an outage that lasts is not left far above the end of the log')
  assert.ok(!kernel.refusalShapeOf(kernel.toGateError(Object.assign(new Error('another one'), { code: 'STORAGE_NOT_PREPARED' }), 8, 'execute', 'x')).incident)
  assert.deepEqual(diagnoses().map((l) => l.hint), [DIAGNOSIS, DIAGNOSIS, 'another one'])
  f.real.close()
})
