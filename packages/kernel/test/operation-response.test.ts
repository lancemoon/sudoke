/**
 * Operation pointer on write responses — the undo anchor a caller receives instead of searching the
 * ledger: presence·first-seq identity (single·multi-event commands), absence on event-free successes
 * and dry-runs, the undo preview resolving the answered pointer, idempotent replay (fresh resend·
 * concurrent settlement·pre-tracking rows), per-item batch pointers, the compensation pointer on
 * executeUndo (compensating the compensation without a ledger read).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  commandRevisionOf,
  executeBatch,
  executeCommand,
  executeUndo,
  previewUndo,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerUndoPolicies,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  sealRegistries,
} from '../src/index.js'
import type { ExecutionSuccess, Identity, UndoPreview } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { memoryStorage } from './memory-storage.js'
import { contractFor } from './review-helpers.js'
import { ensureUser, registerAccounts } from './accounts.js'

const run = (f: UndoFixture, name: string, input: Record<string, unknown>, identity: Identity = f.identity) =>
  executeCommand(name, { ...input, contract: contractFor(name) }, identity)

const opOf = (res: unknown) => (res as { operation?: { id: string; seq: number } }).operation

/** the ledger's own seqs for one operationId — what the pointer claims to point at */
const seqsOfOperation = (f: UndoFixture, operationId: string) =>
  (
    f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' AND json_extract(meta, '$.operationId') = ? ORDER BY seq").all(operationId) as {
      seq: number
    }[]
  ).map((r) => Number(r.seq))

async function makeRenamed(f: UndoFixture, name = 'A', to = 'B'): Promise<{ id: string }> {
  const created = await run(f, 'item.create', { name })
  assert.ok(created.ok)
  const id = (created as { result: { id: string } }).result.id
  const renamed = await run(f, 'item.rename', { id, toName: to })
  assert.ok(renamed.ok)
  return { id }
}

test('an event-writing success answers operation {id, seq} — id is the envelope, seq the FIRST ledger row of that operation', async () => {
  const f = await assembleUndoDomain()
  const res = await run(f, 'item.create', { name: 'A' })
  assert.ok(res.ok)
  const op = opOf(res)
  assert.ok(op, 'a command that wrote events answers an operation pointer')
  assert.ok(op!.id.startsWith('op_'), `the pointer id is the operation envelope id (got ${op!.id})`)
  const seqs = seqsOfOperation(f, op!.id)
  assert.equal(seqs.length, 1, 'one event — one ledger row in the operation')
  assert.equal(op!.seq, seqs[0], 'the answered seq is that row')
  f.storage.close()
})

test('a multi-event operation answers the FIRST event seq — the one anchor, not a list', async () => {
  const f = await assembleUndoDomain()
  const { id } = await makeRenamed(f)
  const res = await run(f, 'item.renameAndTag', { id, toName: 'C', tag: 't' })
  assert.ok(res.ok)
  const op = opOf(res)
  assert.ok(op)
  const seqs = seqsOfOperation(f, op!.id)
  assert.equal(seqs.length, 2, 'renameAndTag writes two events in one operation')
  assert.equal(op!.seq, seqs[0], 'the answered seq is the FIRST of the operation')
  assert.equal((res as { events: string[] }).events.length, 2)
  f.storage.close()
})

test('an event-free success and a dry-run answer NO operation — nothing is fabricated', async () => {
  const f = await assembleUndoDomain({ compensationNoop: true })
  const noop = await run(f, 'item.noop', {})
  assert.ok(noop.ok)
  assert.equal(opOf(noop), undefined, 'a success that wrote no events carries no pointer')
  const dry = await executeCommand('item.create', { name: 'D', dryRun: true, contract: contractFor('item.create') }, f.identity)
  assert.ok(dry.ok)
  assert.equal((dry as { dryRun?: boolean }).dryRun, true)
  assert.equal(opOf(dry), undefined, 'dry-run skips execution — no pointer')
  f.storage.close()
})

test('undo preview resolves the ANSWERED operation.seq — no ledger search needed', async () => {
  const f = await assembleUndoDomain()
  const { id } = await makeRenamed(f)
  const res = await run(f, 'item.rename', { id, toName: 'C' })
  const op = opOf(res)!
  const p = (await previewUndo({ sourceSeq: op.seq }, f.identity)) as UndoPreview
  assert.equal(p.status, 'available')
  assert.equal(p.operationId, op.id, 'the preview resolves the very operation the response pointed at')
  assert.equal((p.changes[0] as { after?: string }).after, 'B', 'the plan restores the pre-rename value')
  f.storage.close()
})

test('a requestKey resend answers the SAME operation — and the concurrent settlement does too', async () => {
  const f = await assembleUndoDomain()
  const input = { name: 'R', requestKey: 'same-key', contract: contractFor('item.create') }
  const first = await executeCommand('item.create', input, f.identity)
  assert.ok(first.ok)
  const op = opOf(first)!
  const again = await executeCommand('item.create', input, f.identity)
  assert.ok(again.ok)
  assert.equal((again as { replayed?: boolean }).replayed, true)
  assert.deepEqual(opOf(again), op, 'the resend answers the stored pointer, byte for byte')
  f.storage.close()

  // the settlement path — the loser of a same-key race (emulated PK conflict, the memory fixture has
  // no constraint of its own) receives the WINNER's stored pointer through settleConcurrentRetry
  resetKernelForTests()
  const storage = memoryStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({ 'x.done': z.strictObject({ id: z.string() }) })
  registerUndoPolicies({ 'x.done': { kind: 'unavailable', code: 'undo.unavailable', reason: 'not exercised here', mayRead: async () => {} } })
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => void on('x.done', async () => {}, { writes: [] }) })
  registerCommand({
    name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.object({ id: z.string() }),
    execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: { id: '1' } }], result: { id: '1' } }),
  })
  sealRegistries()
  const userId = await ensureUser('c@t.dev', 'C', 'clerk')
  const identity: Identity = { userId, name: 'C', role: 'clerk', scopes: ['*'] }
  const origInsert = storage.insertIdempotency.bind(storage)
  const keyOf = (r: { subjectId: string; act: string; command: string; requestKey: string }) => `${r.subjectId}|${r.act}|${r.command}|${r.requestKey}`
  storage.insertIdempotency = async (row) => {
    if (storage.idempotencyRows.has(keyOf(row))) throw new Error('UNIQUE constraint failed: idempotency.subject_id')
    return origInsert(row)
  }
  const payload = { requestKey: 'race', contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('x.go') ?? '', protocolVersion: PROTOCOL_VERSION } }
  const [a, b] = (await Promise.all([executeCommand('x.go', payload, identity), executeCommand('x.go', payload, identity)])) as ExecutionSuccess[]
  const [fresh, settled] = a.replayed === true ? [b, a] : [a, b]
  assert.equal(fresh.ok, true)
  assert.notEqual(fresh.replayed, true, 'the fresh execution carries no replayed marker')
  assert.equal(settled.replayed, true, 'the loser settles to the winner\'s stored result')
  assert.ok(opOf(fresh), 'the fresh execution answers a pointer')
  assert.deepEqual(opOf(settled), opOf(fresh), 'the settlement answers the SAME stored pointer')
})

test('a pre-tracking idempotency row replays WITHOUT a pointer — never re-derived from the ledger', async () => {
  const f = await assembleUndoDomain()
  const input = { name: 'OLD', requestKey: 'old-row', contract: contractFor('item.create') }
  const first = await executeCommand('item.create', input, f.identity)
  assert.ok(first.ok)
  assert.ok(opOf(first))
  // rewrite the stored row as a pre-tracking row: same result·events·producer, no operation key
  const stored = f.storage.raw.prepare('SELECT result_json FROM idempotency WHERE request_key = ?').get('old-row') as { result_json: string }
  const oldShape = JSON.parse(stored.result_json) as Record<string, unknown>
  delete oldShape.operation
  f.storage.raw.prepare('UPDATE idempotency SET result_json = ? WHERE request_key = ?').run(JSON.stringify(oldShape), 'old-row')
  const again = await executeCommand('item.create', input, f.identity)
  assert.ok(again.ok)
  assert.equal((again as { replayed?: boolean }).replayed, true)
  assert.equal(opOf(again), undefined, 'an old row answers without a pointer — the ledger is not consulted to fill it in')
  assert.deepEqual((again as { result: unknown }).result, (first as { result: unknown }).result, 'everything else answers as stored')
  f.storage.close()
})

test('a batch answers one pointer PER ITEM — each undo preview resolves exactly that item', async () => {
  const f = await assembleUndoDomain()
  const one = await run(f, 'item.create', { name: 'B1' })
  const two = await run(f, 'item.create', { name: 'B2' })
  const id1 = (one as { result: { id: string } }).result.id
  const id2 = (two as { result: { id: string } }).result.id
  const batch = await executeBatch(
    [
      { name: 'item.rename', input: { id: id1, toName: 'X', contract: contractFor('item.rename') } },
      { name: 'item.renameAndTag', input: { id: id2, toName: 'Y', tag: 't', contract: contractFor('item.renameAndTag') } },
    ],
    f.identity,
  )
  assert.ok(batch.ok)
  const items = (batch as { results: Array<{ name: string; ok: boolean; operation?: { id: string; seq: number } }> }).results
  const [op1, op2] = items.map((it) => it.operation)
  assert.ok(op1 && op2, 'every event-writing item carries its own pointer')
  assert.notEqual(op1!.id, op2!.id, 'batch items are separate operations')
  assert.equal(opOf(batch), undefined, 'no batch-level pointer exists — undo stays item-unit')
  // each item's seq previews to ITS OWN operation (the first item renamed once; the second renamed+tagged)
  const p1 = (await previewUndo({ sourceSeq: op1!.seq }, f.identity)) as UndoPreview
  assert.equal(p1.operationId, op1!.id)
  assert.equal(p1.status, 'available')
  const p2 = (await previewUndo({ sourceSeq: op2!.seq }, f.identity)) as UndoPreview
  assert.equal(p2.operationId, op2!.id)
  assert.equal(p2.status, 'warning', 'the renameAndTag item carries the tag-kept loss — its own plan, not the sibling\'s')
  assert.equal(seqsOfOperation(f, op2!.id).length, 2)
  f.storage.close()
})

test('executeUndo answers the compensation\'s OWN operation — its ledger row links back to the source', async () => {
  const f = await assembleUndoDomain()
  const { id } = await makeRenamed(f)
  const renamed = await run(f, 'item.rename', { id, toName: 'C' })
  const sourceOp = opOf(renamed)!
  const p = (await previewUndo({ sourceSeq: sourceOp.seq }, f.identity)) as UndoPreview
  const done = await executeUndo({ sourceSeq: sourceOp.seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.ok(done.ok)
  const compOp = opOf(done)!
  assert.ok(compOp.id.startsWith('op_'))
  // the compensation's own rows: one event, its envelope undo-links to the source operation
  const compSeqs = seqsOfOperation(f, compOp.id)
  assert.equal(compOp.seq, compSeqs[0])
  const envelope = JSON.parse(
    (f.storage.raw.prepare('SELECT meta FROM events WHERE seq = ?').get(compOp.seq) as { meta: string }).meta,
  )
  assert.equal(envelope.undoOfOperationId, sourceOp.id, 'the compensation row links back to the original operation')
  // compensating the compensation starts from the ANSWERED pointer alone — preview resolves it, the
  // undo-of-undo executes, and IT answers its own pointer (no ledger search anywhere in the loop)
  const again = (await previewUndo({ sourceSeq: compOp.seq }, f.identity)) as UndoPreview
  assert.equal(again.status, 'available', 'undoing the undo — a rename compensation is itself compensable')
  assert.equal(again.operationId, compOp.id)
  const back = await executeUndo({ sourceSeq: compOp.seq, expectedPlanHash: again.planHash! }, f.identity)
  assert.ok(back.ok)
  assert.ok(opOf(back)!.id.startsWith('op_'), 'the undo-of-undo answers its own pointer')
  assert.equal(f.item(id)!.name, 'C', 'the round trip lands on the value before the first undo')
  f.storage.close()
})
