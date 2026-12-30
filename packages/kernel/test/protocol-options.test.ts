/**
 * Protocol options (requestKey·dryRun·contract) — what happens when one arrives malformed, or where it
 * does not belong. The options ride beside the business input and are stripped before the schema, so no
 * business schema can catch them: an option the gate cannot read must be REFUSED. Ignoring it changes
 * what the caller asked for — "validate only" became a real write, and a retry lost its protection.
 *
 * Every refusal here is asserted together with what did NOT happen (rows written), through the direct
 * lane, the batch and the undo. The MCP tools hand options on as sent: packages/mcp.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  executeBatch,
  executeCommand,
  executeUndo,
  previewUndo,
  registerCommand,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  undoStatus,
  type UndoPreview,
} from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { contractFor, makeRenamed } from './review-helpers.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'

type Refusal = { ok: boolean; stage?: number; code?: string; reason?: string; recovery?: { action?: string }; replayed?: boolean; dryRun?: boolean; index?: number }

const create = (extra: Record<string, unknown>) => ({ name: 'A', contract: contractFor('item.create'), ...extra })
const itemCount = (f: UndoFixture) => Number((f.storage.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n)
const recordedRefusals = (f: UndoFixture) =>
  (f.storage.raw.prepare('SELECT payload FROM attempts').all() as { payload: string }[]).map((r) => JSON.parse(r.payload)).filter((a) => a.result === 'refused')

test('a dryRun that is not a boolean is refused — a "validate only" request never becomes a write', async () => {
  const f = await assembleUndoDomain()
  for (const dryRun of ['true', 'false', 1, 0, {}, []]) {
    const res = (await executeCommand('item.create', create({ dryRun }), f.identity)) as Refusal
    assert.equal(res.ok, false, `dryRun ${JSON.stringify(dryRun)} must be refused`)
    assert.equal(res.stage, 4)
    assert.equal(res.code, 'gate.schema_invalid')
    assert.equal(res.recovery?.action, 'fix_input', 'the caller is told to correct the input')
    assert.match(res.reason ?? '', /dryRun/)
  }
  assert.equal(itemCount(f), 0, 'nothing was written')
  assert.equal(recordedRefusals(f).length, 6, 'every attempt is recorded')
  // the well-formed values keep their meaning — null is how some clients spell "not set"
  assert.equal(((await executeCommand('item.create', create({ dryRun: true }), f.identity)) as Refusal).dryRun, true)
  assert.equal(itemCount(f), 0)
  for (const dryRun of [false, null, undefined]) assert.equal(((await executeCommand('item.create', create({ dryRun }), f.identity)) as Refusal).ok, true)
  assert.equal(itemCount(f), 3)
  f.storage.close()
})

test('a requestKey that is not a string is refused — retry protection is never dropped silently', async () => {
  const f = await assembleUndoDomain()
  for (const requestKey of [12345, true, { id: 1 }, ['k']]) {
    const res = (await executeCommand('item.create', create({ requestKey }), f.identity)) as Refusal
    assert.equal(res.code, 'gate.schema_invalid', JSON.stringify(requestKey))
    assert.match(res.reason ?? '', /requestKey/)
    const batch = (await executeBatch([{ name: 'item.create', input: create({}) }], f.identity, requestKey as never)) as Refusal
    assert.equal(batch.code, 'gate.schema_invalid', `batch ${JSON.stringify(requestKey)}`)
  }
  assert.equal(itemCount(f), 0, 'nothing ran unprotected')
  // not sent at all — null and the empty string are the spellings clients use for that
  for (const requestKey of [null, undefined, '']) assert.equal(((await executeCommand('item.create', create({ requestKey }), f.identity)) as Refusal).ok, true)
  f.storage.close()
})

test('the refusal applies to a removed command too — an unreadable option never turns into "unknown command"', async () => {
  const f = await assembleUndoDomain()
  const res = (await executeCommand('item.gone', { requestKey: 7 }, f.identity)) as Refusal
  assert.equal(res.code, 'gate.schema_invalid')
  f.storage.close()
})

test('a batch item carrying an option in ANY spelling is refused — the item never runs for real', async () => {
  const f = await assembleUndoDomain()
  for (const option of [{ dryRun: 'true' }, { dryRun: 1 }, { requestKey: 9 }, { dryRun: true }, { requestKey: 'k' }]) {
    const res = (await executeBatch([{ name: 'item.create', input: create({}) }, { name: 'item.create', input: create(option) }], f.identity)) as Refusal
    assert.equal(res.ok, false, JSON.stringify(option))
    assert.equal(res.code, 'gate.option_not_supported', JSON.stringify(option))
    assert.equal(res.index, 1)
  }
  assert.equal(itemCount(f), 0)
  // an explicit "not requested" is not an option
  assert.equal(((await executeBatch([{ name: 'item.create', input: create({ dryRun: false, requestKey: null }) }], f.identity)) as Refusal).ok, true)
  f.storage.close()
})

test('undo has no dry run — asking for one is refused and the undo does not happen', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const { planHash } = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  for (const dryRun of [true, 'true', 1]) {
    const res = (await executeUndo({ sourceSeq: seq, expectedPlanHash: planHash!, dryRun } as never, f.identity)) as Refusal
    assert.equal(res.code, 'gate.option_not_supported', JSON.stringify(dryRun))
    assert.match(res.reason ?? '', /preview/i, 'the refusal names what to use instead')
  }
  const badKey = (await executeUndo({ sourceSeq: seq, expectedPlanHash: planHash!, requestKey: 5 } as never, f.identity)) as Refusal
  assert.equal(badKey.code, 'gate.schema_invalid')
  assert.equal(f.item(id)?.name, 'B', 'the rename still stands')
  assert.equal(((await executeUndo({ sourceSeq: seq, expectedPlanHash: planHash! }, f.identity)) as Refusal).ok, true)
  f.storage.close()
})

test('malformed undo input is an input refusal (stage 4, fix_input) — not an execution failure, not a missing event', async () => {
  const f = await assembleUndoDomain()
  for (const sourceSeq of ['abc', '12', undefined, null, 1.5, NaN, {}]) {
    const preview = (await previewUndo({ sourceSeq } as never, f.identity)) as unknown as Refusal
    assert.equal(preview.code, 'gate.schema_invalid', `preview ${String(sourceSeq)}`)
    assert.equal(preview.recovery?.action, 'fix_input')
    const done = (await executeUndo({ sourceSeq, expectedPlanHash: 'u1:x' } as never, f.identity)) as Refusal
    assert.equal(done.code, 'gate.schema_invalid', `execute ${String(sourceSeq)}`)
  }
  // a whole number is a question the ledger can answer: no event has this sequence
  for (const sourceSeq of [0, -3, 999, Number.MAX_SAFE_INTEGER]) {
    assert.equal(((await previewUndo({ sourceSeq }, f.identity)) as unknown as Refusal).code, 'undo.source_not_found', String(sourceSeq))
    assert.deepEqual(await undoStatus({ sourceSeqs: [sourceSeq] }, f.identity), { ok: true, results: [{ sourceSeq, status: 'not_found' }] })
  }
  for (const body of [undefined, null, 'x', []]) assert.equal(((await executeUndo(body as never, f.identity)) as Refusal).code, 'gate.schema_invalid', `body ${String(body)}`)
  assert.equal(((await executeUndo({ sourceSeq: 1 } as never, f.identity)) as Refusal).code, 'gate.schema_invalid', 'a missing plan hash')
  assert.equal(((await executeUndo({ sourceSeq: 1, expectedPlanHash: 'u1:x', acceptLosses: 'true' } as never, f.identity)) as Refusal).code, 'gate.schema_invalid', 'acceptLosses as text')
  f.storage.close()
})

test('a command input that declares a protocol option fails the registration — the value could never arrive', () => {
  const define = (input: z.ZodType) => () => {
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerRoles(['clerk'])
    registerCommand({
      name: 'deal.sign', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input, output: z.null(), execute: async () => ({ events: [], result: null }),
    })
  }
  for (const field of ['contract', 'requestKey', 'dryRun']) {
    const shape = { title: z.string(), [field]: z.string().optional() }
    assert.throws(define(z.object(shape).strict()), new RegExp(`deal\\.sign.*'${field}'`), field)
    assert.throws(define(z.object(shape).refine(() => true)), /reserved/, `${field} behind a refine`)
    assert.throws(define(z.union([z.object({ kind: z.literal('a') }), z.object(shape)])), /reserved/, `${field} inside a union option`)
    assert.throws(define(z.intersection(z.object({ kind: z.string() }), z.object(shape))), /reserved/, `${field} inside an intersection`)
  }
  // nested fields are the app's own — only the top level is shared with the protocol
  define(z.object({ title: z.string(), terms: z.object({ contract: z.string(), dryRun: z.boolean() }) }))()
})
