/**
 * The refusal observer (I6 · I8) — the one place where an app reacts to a refusal: count wrong codes, raise an alarm. It
 * hears of every refusal of the gate once, after the record, and of nothing else; whatever it does, the caller's answer
 * is the one that was already decided.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, executeBatch, executeCommand, executeQuery, executeUndo, outsideLedger, PROTOCOL_VERSION, readAttempts, registerRefusalObserver } = kernel

const printed: Array<Record<string, unknown>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line)))

const contract = () => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf('code.enter')!, protocolVersion: PROTOCOL_VERSION })

async function assemble(observer?: kernel.RefusalObserver, options: kernel.KernelOptions = {}) {
  kernel.resetKernelForTests()
  printed.length = 0
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE misses (code TEXT)')
  kernel.registerRoles(['clerk'])
  kernel.registerKernelOptions({ secretFields: ['pin'], ...options })
  kernel.registerErrorCodes({ 'code.wrong': { description: 'Wrong code', recovery: 'fix_input' } })
  kernel.registerAppProjector({ initTables: [], preservedTables: [], outsideTables: [{ table: 'misses', reason: 'a counter' }], rules: () => {} })
  kernel.registerCommand({
    name: 'code.enter', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', errors: ['code.wrong'],
    input: z.strictObject({ code: z.string(), pin: z.string().optional() }), output: z.null(),
    execute: async ({ code }) => {
      if (code !== 'right') throw new kernel.GateError(8, 'execute', 'Wrong code', { code: 'code.wrong' })
      return { events: [], result: null }
    },
  })
  kernel.registerQuery({ name: 'q', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.any(), handler: async () => Promise.reject(new kernel.GateError(8, 'execute', 'No', { code: 'code.wrong' })) })
  if (observer) registerRefusalObserver(observer)
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const enter = (code: string, more: Record<string, unknown> = {}) => executeCommand('code.enter', { code, ...more, contract: contract() }, me)
  return { storage, me, enter }
}

test('it hears of each refusal once, after the record, with the masked input — and of nothing else', async () => {
  const heard: Array<kernel.ObservedRefusal & { recorded: number }> = []
  const f = await assemble(async (refusal) => void heard.push({ ...refusal, recorded: (await readAttempts()).length }))
  assert.ok((await f.enter('right', { requestKey: 'k' })).ok)
  assert.ok((await f.enter('right', { requestKey: 'k' })).ok)
  assert.ok((await f.enter('right', { dryRun: true })).ok)
  assert.equal((await executeQuery('q', {}, f.me)).ok, false)
  assert.equal(heard.length, 0, 'a success, a redelivery, a dry run, a query')

  const answer = await f.enter('wrong', { pin: '1234' })
  assert.equal(heard.length, 1)
  assert.deepEqual(heard[0], {
    command: 'code.enter',
    refusal: answer,
    input: { code: 'wrong', contract: contract() },
    identity: f.me,
    recorded: 3,
  })
  const [row] = await readAttempts({ result: 'refused' })
  assert.deepEqual(heard[0].input, (row.payload as { input: unknown }).input, 'what it gets is what the record holds')

  const batch = (await executeBatch([{ name: 'code.enter', input: { code: 'wrong', contract: contract() } }], f.me)) as kernel.ExecutionRefusal
  assert.deepEqual([heard[1].command, heard[1].refusal.reason, heard[1].refusal.index], ['batch', '#0 code.enter: Wrong code', 0])
  assert.equal(batch.reason, heard[1].refusal.reason)
  await executeUndo({ sourceSeq: 99, expectedPlanHash: 'x' }, f.me)
  await executeCommand('nope', {}, f.me)
  // two at once with one key and different inputs: the conflict the second one is settled with
  await Promise.all([f.enter('right', { requestKey: 'k2' }), f.enter('right', { requestKey: 'k2', pin: '1' })])
  assert.deepEqual(heard.slice(2).map((h) => [h.command, h.refusal.code]), [['undo', 'undo.source_not_found'], ['nope', 'gate.unknown_command'], ['code.enter', 'gate.idempotency_key_conflict']])
  assert.deepEqual(printed, [])
  f.storage.close()
})

test('it cannot change the answer: a throw and a slow observer cost one line, and at most the limit', async () => {
  const calm = await assemble()
  const expected = await calm.enter('wrong')
  calm.storage.close()
  const lines = () => printed.map(({ ts, ...line }) => (assert.equal(typeof ts, 'string'), line))

  const throwing: kernel.RefusalObserver[] = [async () => Promise.reject(new TypeError('the pin was 1234')), () => { throw new TypeError('the pin was 1234') }]
  for (const observer of throwing) {
    const f = await assemble(observer)
    assert.deepEqual(await f.enter('wrong'), expected)
    assert.deepEqual(lines(), [{ code: 'refusal_observer.failed', command: 'code.enter', errorClass: 'TypeError' }])
    f.storage.close()
  }

  let ended = false
  const slow = await assemble(() => new Promise<void>((_, reject) => setTimeout(() => ((ended = true), reject(new Error('late'))), 300)), { refusalObserverTimeoutMs: 40 })
  const from = performance.now()
  assert.deepEqual(await slow.enter('wrong'), expected)
  assert.ok(performance.now() - from < 250 && !ended, 'the answer does not wait for it')
  await new Promise((r) => setTimeout(r, 320))
  assert.ok(ended)
  assert.deepEqual(lines(), [{ code: 'refusal_observer.timed_out', command: 'code.enter', limitMs: 40 }], 'one line, also when it fails later')
  slow.storage.close()

  const meddling = await assemble((event) => {
    ;(event.refusal as { reason: string }).reason = 'changed'
  })
  assert.deepEqual(await meddling.enter('wrong'), expected, 'it gets a copy')
  meddling.storage.close()
})

test('it is told also when the record was lost — a counter must not depend on it', async () => {
  let told = 0
  const f = await assemble(() => void told++)
  f.storage.fail.attemptRow = new Error('disk full')
  assert.equal((await f.enter('wrong')).ok, false)
  assert.equal(told, 1)
  assert.deepEqual(printed.map((l) => l.code), ['audit.write_failed'])
  f.storage.close()
})

test('inside it db only reads, and outsideLedger writes', async () => {
  const write = "INSERT INTO misses VALUES ('x')"
  const direct = await assemble(async () => void (await db.prepare(write).run()))
  assert.equal(((await direct.enter('wrong')) as kernel.ExecutionRefusal).code, 'code.wrong')
  assert.deepEqual(printed.map((l) => [l.code, l.command]), [['gate.direct_write', 'code.enter'], ['refusal_observer.failed', 'code.enter']])
  assert.deepEqual(direct.storage.raw.prepare('SELECT * FROM misses').all(), [])
  direct.storage.close()

  const counting = await assemble(async () => void (await outsideLedger('misses').prepare(write).run()))
  await counting.enter('wrong')
  assert.equal(counting.storage.raw.prepare('SELECT * FROM misses').all().length, 1)
  assert.deepEqual(printed, [])
  counting.storage.close()
})

test('a refusal it causes itself is recorded and not told — it would never end', async () => {
  let told = 0
  const f = await assemble(async () => {
    told++
    await executeCommand('nope', {}, f.me)
  })
  await f.enter('wrong')
  assert.equal(told, 1)
  assert.deepEqual((await readAttempts()).map((r) => r.command), ['code.enter', 'nope'])
  f.storage.close()
})

test('there is one, registered before the seal, and its limit is an option with a range', async () => {
  const f = await assemble(() => {})
  assert.throws(() => registerRefusalObserver(() => {}), /sealed/)
  f.storage.close()
  kernel.resetKernelForTests()
  assert.throws(() => registerRefusalObserver('count' as never), /function/)
  registerRefusalObserver(() => {})
  assert.throws(() => registerRefusalObserver(() => {}), /called twice/)
  for (const refusalObserverTimeoutMs of [0, 1.5, 10_001, '5' as never]) assert.throws(() => kernel.registerKernelOptions({ refusalObserverTimeoutMs }), /refusalObserverTimeoutMs must be an integer/)
})
