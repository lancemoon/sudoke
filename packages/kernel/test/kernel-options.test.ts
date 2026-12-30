/**
 * App-tunable limits and the two input rules shipped with them (0.12.0):
 *  - registerKernelOptions: defaults, range and name checks, one declaration, sealed afterwards
 *  - batchMaxItems reaches the gate and the preamble (the batch tool of an MCP server: packages/mcp)
 *  - lowering batchMaxItems never takes away the stored result of a batch that already succeeded
 *  - an over-long requestKey is refused, never shortened into another request's key
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BATCH_MAX_ITEMS_CEILING,
  PROTOCOL_LARGE_JOBS,
  REQUEST_KEY_MAX_LENGTH,
  catalogRevisionOf,
  executeBatch,
  executeCommand,
  executeUndo,
  previewUndo,
  protocolPreamble,
  registerKernelOptions,
  resetKernelForTests,
} from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { contractFor } from './review-helpers.js'

const create = (name: string) => ({ name: 'item.create', input: { name, contract: contractFor('item.create') } })
const creates = (n: number) => Array.from({ length: n }, (_, i) => create(`n${i}`))
const itemCount = (f: UndoFixture) => Number((f.storage.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n)

// --- options

test('registerKernelOptions refuses unknown names, out-of-range values, a second declaration and late registration', async () => {
  resetKernelForTests()
  assert.throws(() => registerKernelOptions({ batchMaxItem: 5 } as never), /Unknown kernel option: batchMaxItem/)
  for (const batchMaxItems of [0, -1, 1.5, NaN, BATCH_MAX_ITEMS_CEILING + 1, '20' as never]) assert.throws(() => registerKernelOptions({ batchMaxItems }), /batchMaxItems must be an integer/)
  // tokens are not the kernel's any more: the option moved to @sudoke/identity, and the old place says no instead of nothing
  assert.throws(() => registerKernelOptions({ userTokenTtlSeconds: 600 } as never), /Unknown kernel option: userTokenTtlSeconds/)
  registerKernelOptions({ batchMaxItems: 5 })
  assert.throws(() => registerKernelOptions({ refusalObserverTimeoutMs: 600 }), /called twice/)
  const f = await assembleUndoDomain()
  assert.throws(() => registerKernelOptions({ batchMaxItems: 5 }), /sealed/)
  f.storage.close()
})

test('batchMaxItems is the limit the gate applies and the preamble states', async () => {
  const f = await assembleUndoDomain({ kernelOptions: { batchMaxItems: 25 }, protocol: ['app line', PROTOCOL_LARGE_JOBS] })
  const over = await executeBatch(creates(26), f.identity)
  assert.equal(over.ok, false)
  assert.equal((over as { code?: string }).code, 'gate.schema_invalid')
  assert.match((over as { reason: string }).reason, /1 to 25 items/)
  assert.equal(itemCount(f), 0)
  assert.equal((await executeBatch(creates(25), f.identity)).ok, true)
  assert.equal(itemCount(f), 25)

  const preamble = protocolPreamble().join('\n')
  assert.match(preamble, /batches of 25 or fewer/)
  assert.doesNotMatch(preamble, /batches of 20/)
  f.storage.close()
})

test('the published text and the catalog revision move only when the batch limit does', async () => {
  const revisionWith = async (o: Parameters<typeof assembleUndoDomain>[0]) => {
    const f = await assembleUndoDomain(o)
    const out = { revision: catalogRevisionOf(), last: protocolPreamble().at(-1)! }
    f.storage.close()
    return out
  }
  const plain = await revisionWith({})
  assert.deepEqual(await revisionWith({ kernelOptions: { batchMaxItems: 20, refusalObserverTimeoutMs: 600 } }), plain)
  const changed = await revisionWith({ kernelOptions: { batchMaxItems: 5 } })
  assert.notEqual(changed.revision, plain.revision)
  assert.equal(changed.last, 'One batch carries at most 5 items.', 'stated even when the app does not use PROTOCOL_LARGE_JOBS')
  assert.match(PROTOCOL_LARGE_JOBS, /^Split large jobs into batches of 20 or fewer — only the refused batch/, 'the exported constant keeps its text')
})

test('lowering batchMaxItems still returns the stored result of a larger batch, and refuses a new one', async () => {
  const f = await assembleUndoDomain()
  const items = creates(3)
  assert.equal((await executeBatch(items, f.identity, 'big')).ok, true)
  const g = await assembleUndoDomain({ storage: f.storage, kernelOptions: { batchMaxItems: 2 } })
  const again = await executeBatch(items, f.identity, 'big')
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal((again as { replayed?: boolean }).replayed, true)
  const fresh = await executeBatch(items, f.identity, 'new')
  assert.equal((fresh as { code?: string }).code, 'gate.schema_invalid')
  g.storage.close()
})

// --- requestKey length

test('a requestKey over the limit is refused on every write lane — never shortened into another request', async () => {
  const f = await assembleUndoDomain()
  const atLimit = 'k'.repeat(REQUEST_KEY_MAX_LENGTH)
  const command = (requestKey: string) => executeCommand('item.create', { ...create('one').input, requestKey }, f.identity)
  const first = await command(atLimit)
  assert.equal(first.ok, true)
  assert.equal(((await command(atLimit)) as { replayed?: boolean }).replayed, true, 'a key at the limit works')

  const seq = (first as { operation: { seq: number } }).operation.seq
  const preview = await previewUndo({ sourceSeq: seq }, f.identity)
  const planHash = (preview as { planHash?: string }).planHash ?? 'x'
  const rows = itemCount(f)
  for (const refused of [
    await command(atLimit + 'A'),
    await executeBatch([create('two')], f.identity, atLimit + 'A'),
    await executeUndo({ sourceSeq: seq, expectedPlanHash: planHash, acceptLosses: true, requestKey: atLimit + 'A' }, f.identity),
  ]) {
    assert.equal(refused.ok, false)
    assert.equal((refused as { code?: string }).code, 'gate.schema_invalid')
    assert.equal((refused as { stage?: number }).stage, 4)
    assert.match((refused as { reason: string }).reason, /requestKey is 101 characters long — at most 100/)
  }
  assert.equal(itemCount(f), rows, 'nothing ran')
  f.storage.close()
})
