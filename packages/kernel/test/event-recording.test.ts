/**
 * What an event records (I9) — the ledger holds the RESULT of the event contract, never the object the command
 * happened to build. A field the contract does not declare cannot be taken out of an append-only ledger later, and a
 * default or a transform the contract declares is worth nothing if the record does not show it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeCommand,
  PROTOCOL_VERSION,
  readDomainEvent,
  rebuildProjections,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type ExecutionSuccess,
  type Identity,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

/** One command writing one event under the contract the test asks about; the rule keeps the payload it was given */
async function assemble(contracts: Record<string, z.ZodType>, payload: () => Record<string, unknown> = () => ({})) {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE seen (seq INTEGER PRIMARY KEY, payload TEXT)')
  registerRoles(['clerk'])
  registerEventContracts(contracts)
  const types = Object.keys(contracts)
  registerAppProjector({
    initTables: ['seen'],
    preservedTables: [],
    rules: (on) => types.forEach((type) => on(type, async (p, ctx) => void (await db.prepare('INSERT INTO seen VALUES (?, ?)').run(ctx.seq, JSON.stringify(p))), { writes: ['seen'] })),
  })
  registerCommand({
    name: 'item.create', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.null(),
    execute: async () => ({ events: [{ type: types[0], aggregate_type: 'item', aggregate_id: 'i1', payload: payload() }], result: null }),
  })
  registerUndoReadGate(async () => {})
  registerUndoPolicies(Object.fromEntries(types.map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const write = () =>
    executeCommand('item.create', { contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.create')!, protocolVersion: PROTOCOL_VERSION } }, me)
  const seen = async () => ((await db.prepare('SELECT payload FROM seen ORDER BY seq').all()) as Array<{ payload: string }>).map((r) => JSON.parse(r.payload))
  /** Writes once and answers the payload as the ledger recorded it, after checking that the projection saw the same */
  const recorded = async () => {
    const res = (await write()) as ExecutionSuccess
    assert.equal(res.ok, true, JSON.stringify(res))
    const { payload: inLedger } = (await readDomainEvent(res.operation!.seq))!
    assert.deepEqual(await seen(), [inLedger], 'the projection received what was recorded')
    await rebuildProjections()
    assert.deepEqual(await seen(), [inLedger], 'and a replay hands it the same')
    return inLedger
  }
  return { storage, write, recorded }
}

test('a field the event contract does not declare never reaches the ledger, at any depth: the event is refused whole', async () => {
  const contract = z.strictObject({ id: z.string(), owner: z.strictObject({ id: z.string() }), lines: z.array(z.strictObject({ sku: z.string() })) })
  const good = { id: 'i1', owner: { id: 'o' }, lines: [{ sku: 's' }] }
  for (const stray of [{ apiToken: 'tok' }, { owner: { id: 'o', apiToken: 'tok' } }, { lines: [{ sku: 's', apiToken: 'tok' }] }]) {
    const f = await assemble({ 'item.created': contract }, () => ({ ...good, ...stray }))
    const refused = (await f.write()) as { ok: boolean; code?: string; reason?: string }
    assert.deepEqual([refused.ok, refused.code], [false, 'gate.event_contract_violation'])
    assert.match(refused.reason!, /apiToken/, 'the author is told which field')
    assert.deepEqual(f.storage.raw.prepare('SELECT * FROM events').all(), [])
    const attempts = f.storage.raw.prepare('SELECT payload FROM attempts').all() as Array<{ payload: string }>
    assert.ok(attempts.length === 1 && !attempts[0].payload.includes('tok"'), 'nor does the record of the refusal hold it')
    f.storage.close()
  }
})

test('defaults and transforms of the contract are in the record, as plain JSON', async () => {
  const f = await assemble(
    { 'item.created': z.object({ name: z.string().trim(), kind: z.string().default('plain'), at: z.coerce.date(), left: z.string().optional() }).strict() },
    () => ({ name: '  n ', at: 0, left: undefined }),
  )
  assert.deepEqual(await f.recorded(), { name: 'n', kind: 'plain', at: '1970-01-01T00:00:00.000Z' })
  f.storage.close()
})

test('a contract that says so keeps what it accepts: strict refuses, loose and catchall record', async () => {
  const payload = () => ({ id: 'i1', extra: 'x' })
  const strict = await assemble({ 'item.created': z.object({ id: z.string() }).strict() }, payload)
  const refused = (await strict.write()) as { ok: boolean; code?: string }
  assert.deepEqual([refused.ok, refused.code], [false, 'gate.event_contract_violation'])
  strict.storage.close()
  for (const open of [z.looseObject({ id: z.string() }), z.object({ id: z.string() }).catchall(z.string())]) {
    const f = await assemble({ 'item.created': open }, payload)
    assert.deepEqual(await f.recorded(), payload())
    f.storage.close()
  }
})

/** Why an assembly with these event contracts does not boot — '' when it does. Neither way prints anything */
async function refusalOfBoot(contracts: Record<string, z.ZodType>): Promise<string> {
  const { error, log } = console
  console.error = console.log = (line: string) => assert.fail(`the boot wrote: ${line}`)
  try {
    ;(await assemble(contracts)).storage.close()
    return ''
  } catch (err) {
    return (err as Error).message
  } finally {
    Object.assign(console, { error, log })
  }
}
const DROPS = /Event contracts drop undeclared fields without a word: \[(.*?)\] — (.*)/

test('the seal refuses every event contract that drops undeclared fields in silence, and says where', async () => {
  const contracts = {
    'a.top': z.object({ id: z.string() }),
    'a.nested': z.object({ owner: z.object({ id: z.string() }).optional(), lines: z.array(z.object({ sku: z.string() })) }).strict(),
    'a.union': z.union([z.strictObject({ x: z.string() }), z.object({ y: z.string() })]),
    'a.record': z.strictObject({ byId: z.record(z.string(), z.object({ n: z.number() })) }),
    'a.wide': z.strictObject(Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [k, z.object({})]))),
    'a.strict': z.object({ id: z.string() }).strict(),
    'a.loose': z.looseObject({ id: z.string() }),
    'a.catchall': z.object({ id: z.string() }).catchall(z.number()),
    'a.both': z.strictObject({ a: z.string() }).and(z.strictObject({ b: z.string() })),
    'a.any': z.any(),
  }
  const [, found, fix] = DROPS.exec(await refusalOfBoot(contracts)) ?? []
  assert.equal(found, 'a.nested: owner, lines[]; a.record: byId.*; a.top: (root); a.union: (root); a.wide: a, b, c, d, e, …')
  assert.match(fix, /\.strict\(\).*z\.strictObject.*z\.looseObject/, 'the sentence says how to repair it')
  assert.equal(DROPS.exec(await refusalOfBoot(Object.fromEntries(Object.entries(contracts).reverse())))?.[1], found, 'registration order says nothing')
})

test('an assembly whose event contracts say what happens to undeclared fields boots in silence', async () => {
  assert.equal(await refusalOfBoot({ 'a.strict': z.object({ id: z.string() }).strict(), 'a.loose': z.looseObject({}), 'a.catchall': z.object({}).catchall(z.string()) }), '')
})
