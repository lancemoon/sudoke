/**
 * Undo atomicity tests — injected failures at each physical write inside the undo transaction roll the
 * WHOLE compensation back (event·linkage·idempotency·audit·projection), on a real SQLite engine. The
 * memory fixture cannot prove this (no rollback); these tests are the kernel's own proof, independent
 * of the infra packages (whose adoption of the capability is a follow-up for their authors).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PROTOCOL_VERSION, commandRevisionOf, executeBatch, executeCommand, executeUndo, previewUndo } from '../src/index.js'
import type { UndoPreview } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'

const lastDomainSeq = (f: UndoFixture) =>
  Number((f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' ORDER BY seq DESC LIMIT 1").get() as { seq: number }).seq)

/** Strict-mode writes carry the current contract — the test domain's own calls are no exception */
const contractOf = (name: string) => ({
  commandVersion: '1.0.0',
  commandRevision: commandRevisionOf(name) ?? '',
  protocolVersion: PROTOCOL_VERSION,
})
const run = async (f: UndoFixture, name: string, input: Record<string, unknown>) =>
  executeCommand(name, { ...input, contract: contractOf(name) }, f.identity)

const preview = async (f: UndoFixture, seq: number) => (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview

async function makeRenamed(f: UndoFixture, name = 'A', to = 'B'): Promise<{ id: string; seq: number }> {
  const created = await run(f, 'item.create', { name })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.rename', { id, toName: to })
  return { id, seq: lastDomainSeq(f) }
}

const domainCount = async (f: UndoFixture) => (await f.storage.domainRows()).length
const attempts = (f: UndoFixture) =>
  (f.storage.raw.prepare('SELECT payload FROM attempts ORDER BY seq').all() as { payload: string }[]).map((r) => JSON.parse(r.payload))

/** The shared shape of every rollback proof: a failing write refuses the undo and leaves NOTHING behind */
async function assertFullRollback(f: UndoFixture, id: string, res: { ok: boolean; code?: string; stage?: number }, expectedCode: string) {
  assert.equal(res.ok, false, `the undo must refuse (${expectedCode})`)
  assert.equal(res.code, expectedCode)
  // no compensation event, no linkage, no idempotency row, no state change — the transaction rolled back entirely
  const rows = await f.storage.domainRows()
  const withUndoLink = rows.filter((r) => r.meta && JSON.parse(r.meta).undoOfOperationId)
  assert.equal(withUndoLink.length, 0, 'no event carries undo linkage after the rollback')
  assert.equal(f.item(id)!.name, 'B', 'the read model is untouched')
  assert.deepEqual(attempts(f).map((a) => a.result), ['refused'], 'the attempt left exactly its refusal record')
  const [{ payload }] = f.storage.raw.prepare("SELECT payload FROM events WHERE kind = 'audit' ORDER BY seq DESC LIMIT 1").all() as { payload: string }[]
  assert.equal(JSON.parse(payload).command, 'item.rename', 'and the ledger no audit of a success')
}

test('a failed envelope append rolls the whole compensation back — event, projection, idempotency, audit', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  const before = await domainCount(f)
  f.storage.fail.meta = new Error('meta insert failed')
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'atomic-meta' }, f.identity)
  await assertFullRollback(f, id, res as { ok: boolean; code?: string }, 'gate.execution_failed')
  assert.equal(await domainCount(f), before, 'not even the compensation event exists')
  assert.equal((await f.storage.operationLedger!.compensationsOf(p.operationId!)).length, 0)
  // clean rollback, not poisoned state — clearing the injection lets the same undo succeed
  f.storage.fail.meta = undefined
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'atomic-meta-2' }, f.identity)
  assert.equal(done.ok, true)
  f.storage.close()
})

test('a failed success-audit insert rolls the whole compensation back', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  const before = await domainCount(f)
  f.storage.fail.auditRow = new Error('audit insert failed')
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 8)
  assert.equal(await domainCount(f), before)
  assert.equal(f.item(id)!.name, 'B')
  assert.equal((await f.storage.operationLedger!.compensationsOf(p.operationId!)).length, 0)
  f.storage.close()
})

test('a failed idempotency insert rolls the whole compensation back', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  const before = await domainCount(f)
  f.storage.fail.idempotency = new Error('idempotency insert failed')
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'atomic-idem' }, f.identity)
  assert.equal(res.ok, false)
  assert.equal(await domainCount(f), before)
  assert.equal(f.item(id)!.name, 'B')
  const stored = await f.storage.findIdempotency(f.identity.userId, '', 'undo', 'atomic-idem')
  assert.equal(stored, undefined, 'no half-written idempotency row survives')
  f.storage.close()
})

test('a failed projection rolls the whole compensation back — the read model never sees the ghost', async () => {
  const f = await assembleUndoDomain()
  const created = await run(f, 'item.create', { name: 'BOOM_PROJECTION' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.delete', { id })
  const seq = lastDomainSeq(f)
  const p = await preview(f, seq)
  assert.equal(p.status, 'available')
  const before = await domainCount(f)
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(res.ok, false)
  assert.equal(await domainCount(f), before, 'the compensation event vanished with the projection failure')
  assert.equal(!!f.item(id), false, 'the item stays deleted — no ghost restore')
  assert.equal((await f.storage.operationLedger!.compensationsOf(p.operationId!)).length, 0)
  f.storage.close()
})

test('envelope facts: eventVersion rides the envelope, batch items are separate operations under one batchId', async () => {
  const f = await assembleUndoDomain()
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.note', { id, note: 'v2 event' })
  const noted = (await f.storage.domainRows()).at(-1)!
  const notedMeta = JSON.parse(noted.meta!)
  assert.equal(notedMeta.eventVersion, 2, 'registerEventVersions reaches the envelope')
  assert.equal(noted.version, 2, 'the physical version column carries it too')
  const renamed = await run(f, 'item.rename', { id, toName: 'B' })
  assert.ok(renamed.ok)
  const renameRow = (await f.storage.domainRows()).at(-1)!
  assert.equal(JSON.parse(renameRow.meta!).eventVersion, undefined, 'undeclared versions stay implicit (1)')

  const other = await run(f, 'item.create', { name: 'X' })
  const otherId = (other as { result: { id: string } }).result.id
  const batch = await executeBatch(
    [
      { name: 'item.rename', input: { id: otherId, toName: 'Y', contract: contractOf('item.rename') } },
      { name: 'item.note', input: { id: otherId, note: 'batched', contract: contractOf('item.note') } },
    ],
    f.identity,
  )
  assert.ok(batch.ok)
  const lastRows = (await f.storage.domainRows()).slice(-2)
  const metas = lastRows.map((r) => JSON.parse(r.meta!))
  assert.equal(metas[0].batchId, metas[1].batchId, 'batch items share the batchId')
  assert.notEqual(metas[0].operationId, metas[1].operationId, 'each item is its own operation — undo compensates items, not batches')
  f.storage.close()
})
