/**
 * Undo contract tests — registration strictness, basic compensation, conflict semantics (sequence-based,
 * never value-based), losses confirmation, permissions, legacy rows, compensation linkage and preview
 * hygiene, against the SQLite operation-storage adapter (real envelope persistence, real snapshots).
 * Atomicity·race refusals live in undo-atomicity/undo-race; contract checking in contract-check.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  commandRevisionOf,
  executeCommand,
  previewUndo,
  executeUndo,
  readDomainEventsAfter,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerUndoHandler,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
  undoStatus,
} from '../src/index.js'
import type { Identity, UndoPreview } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { registerAccounts } from './accounts.js'

/** Strict-mode writes carry the current contract — the test domain's own calls are no exception */
const run = async (f: UndoFixture, name: string, input: Record<string, unknown>, identity: Identity = f.identity) =>
  executeCommand(
    name,
    { ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION } },
    identity,
  )

const lastDomainSeq = (f: UndoFixture) =>
  Number((f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' ORDER BY seq DESC LIMIT 1").get() as { seq: number }).seq)

const domainSeqsOf = (f: UndoFixture, type: string) =>
  (f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' AND type = ? ORDER BY seq").all(type) as { seq: number }[]).map((r) => Number(r.seq))

async function makeRenamed(f: UndoFixture, name = 'A', to = 'B'): Promise<{ id: string; seq: number }> {
  const created = await run(f, 'item.create', { name })
  assert.ok(created.ok)
  const id = (created as { result: { id: string } }).result.id
  const renamed = await run(f, 'item.rename', { id, toName: to })
  assert.ok(renamed.ok)
  return { id, seq: lastDomainSeq(f) }
}

const preview = async (f: UndoFixture, seq: number, identity: Identity = f.identity) => (await previewUndo({ sourceSeq: seq }, identity)) as UndoPreview

test('registration: dangling handler reference fails the seal', async () => {
  resetKernelForTests()
  const storage = (await import('./sqlite-operation-storage.js')).sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({ 'x.done': z.strictObject({}) })
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerCommand({
    name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.null(),
    execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
  })
  registerUndoPolicies({ 'x.done': { kind: 'supported', handlerId: 'no-such-handler' } })
  // a handler no policy references is a dead registration — also a defect; both surface together
  registerUndoHandler({ id: 'dead', version: '1.0.0', compensationCommand: 'x.go', plan: async () => ({ command: 'x.go', input: {}, changes: [] }) })
  await assert.rejects(async () => sealRegistries(), /references an unregistered handler/)
  // fixing the dangling reference leaves the dead-handler defect as the blocker
  registerUndoHandler({ id: 'no-such-handler', version: '1.0.0', compensationCommand: 'x.go', plan: async () => ({ command: 'x.go', input: {}, changes: [] }) })
  await assert.rejects(async () => sealRegistries(), /referenced by no policy/)
  storage.close()
})

test('registration: the kernel demands policy coverage, versions and the storage capability', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  // missing policy coverage (an event type with no policy)
  {
    resetKernelForTests()
    const storage = sqliteOperationStorage()
    registerStorage(storage)
    registerAccounts()
      registerRoles(['clerk'])
    registerEventContracts({ 'x.done': z.strictObject({}) })
    registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
    registerCommand({
      name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.object({}).strict(), output: z.null(),
      execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
    })
    await assert.rejects(async () => sealRegistries(), /an undo policy is required for every registered event type/)
    storage.close()
  }
  // missing command version
  {
    resetKernelForTests()
    const storage = sqliteOperationStorage()
    registerStorage(storage)
    registerAccounts()
      registerRoles(['clerk'])
    registerEventContracts({ 'x.done': z.strictObject({}) })
    registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
    registerCommand({
      name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none',
      input: z.object({}).strict(), output: z.null(),
      execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
    })
    registerUndoPolicies({ 'x.done': { kind: 'unavailable', code: 'gate.execution_failed', reason: 'not reversible' } })
    await assert.rejects(async () => sealRegistries(), /a declared version is required on every command/)
    storage.close()
  }
  // missing storage capability — the memory fixture HAS operationLedger, so strip it for this proof
  {
    resetKernelForTests()
    const bare = memoryStorage()
    delete bare.operationLedger
    registerStorage(bare)
    registerAccounts()
    registerRoles(['clerk'])
    registerEventContracts({ 'x.done': z.strictObject({}) })
    registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
    registerCommand({
      name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.object({}).strict(), output: z.null(),
      execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
    })
    registerUndoPolicies({ 'x.done': { kind: 'unavailable', code: 'gate.execution_failed', reason: 'not reversible', mayRead: async () => {} } })
    await assert.rejects(async () => sealRegistries(), /operation-ledger capability/)
  }
})

test('basic undo: rename compensates forward, original rows untouched, linkage on the envelope, second attempt already_undone', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f, 'Alpha', 'Beta')
  assert.equal(f.item(id)!.name, 'Beta')

  const p = await preview(f, seq)
  assert.equal(p.status, 'available')
  assert.ok(p.planHash!.startsWith('u1:'))
  assert.equal(p.command!.name, 'item.rename')
  assert.equal(p.command!.version, '1.0.0')
  assert.deepEqual(p.changes, [{ target: `item:${id}`, field: 'name', before: 'Beta', after: 'Alpha' }])
  // the preview never carries the compensation input
  assert.ok(!('input' in p))

  const rowsBefore = await f.storage.domainRows()
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(res.ok, true)
  assert.equal(f.item(id)!.name, 'Alpha')

  // forward-only: the original rename row is byte-identical, the ledger only grew
  const rowsAfter = await f.storage.domainRows()
  assert.equal(rowsAfter.length, rowsBefore.length + 1)
  const original = rowsAfter.find((r) => r.seq === seq)!
  assert.equal(JSON.parse(original.payload).toName, 'Beta')

  // the compensation event carries the undo linkage on its envelope
  const compensation = rowsAfter.at(-1)!
  const meta = JSON.parse(compensation.meta!)
  assert.equal(meta.commandName, 'item.rename')
  assert.equal(meta.undoSourceSeq, seq)
  assert.equal(meta.undoHandlerVersion, '1.0.0')
  const sourceMeta = JSON.parse(original.meta!)
  assert.equal(meta.undoOfOperationId, sourceMeta.operationId)

  // one successful compensation per source — the second attempt is already_undone, never a re-run
  const again = await preview(f, seq)
  assert.equal(again.status, 'already_undone')
  const execAgain = await executeUndo({ sourceSeq: seq, expectedPlanHash: 'whatever' }, f.identity)
  assert.equal(execAgain.ok, false)
  assert.equal(execAgain.code, 'undo.already_undone')
  assert.equal(rowsAfter.length, (await f.storage.domainRows()).length)
  f.storage.close()
})

test('multi-event operation: one compensation command, tag kept as a declared loss, confirmation required', async () => {
  const f = await assembleUndoDomain()
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const op = await run(f, 'item.renameAndTag', { id, toName: 'B', tag: 't1' })
  assert.ok(op.ok)
  assert.equal(f.item(id)!.name, 'B')
  assert.deepEqual(f.item(id)!.tags, ['t1'])

  const seq = lastDomainSeq(f)
  const p = await preview(f, seq)
  assert.equal(p.status, 'warning')
  assert.equal(p.command!.name, 'item.rename')
  assert.deepEqual(p.losses.map((l) => l.code), ['item.tag_kept'])

  // unconfirmed losses never execute
  const denied = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'undo.confirmation_required')
  assert.equal(f.item(id)!.name, 'B')

  // confirmed on the SAME plan — executes; the tag stays (the loss that was accepted)
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, acceptLosses: true }, f.identity)
  assert.equal(done.ok, true)
  assert.equal(f.item(id)!.name, 'A')
  assert.deepEqual(f.item(id)!.tags, ['t1'])
  f.storage.close()
})

test('exact source: delete→restore→delete — undoing the FIRST delete is blocked by the later lifecycle, the SECOND works', async () => {
  const f = await assembleUndoDomain()
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.delete', { id })
  const firstDeleteSeq = domainSeqsOf(f, 'item.deleted')[0]
  await run(f, 'item.restore', { id, name: 'A' })
  await run(f, 'item.delete', { id })
  const secondDeleteSeq = domainSeqsOf(f, 'item.deleted')[1]

  // the first delete cannot be undone in place — a later restore and delete followed it
  const p1 = await preview(f, firstDeleteSeq)
  assert.equal(p1.status, 'blocked')
  assert.equal(p1.blockers[0].code, 'item.later_lifecycle')

  // the second delete is the current state's origin — undoable
  const p2 = await preview(f, secondDeleteSeq)
  assert.equal(p2.status, 'available')
  const done = await executeUndo({ sourceSeq: secondDeleteSeq, expectedPlanHash: p2.planHash! }, f.identity)
  assert.equal(done.ok, true)
  assert.equal(f.item(id)!.name, 'A')
  f.storage.close()
})

test('conflicts are sequence-based, never value-based: A→B→C and A→B→C→B both block the FIRST rename', async () => {
  const f = await assembleUndoDomain()
  {
    const { id, seq } = await makeRenamed(f, 'A', 'B')
    await run(f, 'item.rename', { id, toName: 'C' })
    const p = await preview(f, seq)
    assert.equal(p.status, 'blocked')
    assert.equal(p.blockers[0].code, 'item.later_rename')
  }
  {
    const { id, seq } = await makeRenamed(f, 'A', 'B')
    await run(f, 'item.rename', { id, toName: 'C' })
    await run(f, 'item.rename', { id, toName: 'B' }) // the value is back — the history is not
    assert.equal(f.item(id)!.name, 'B')
    const p = await preview(f, seq)
    assert.equal(p.status, 'blocked')
    assert.equal(p.blockers[0].code, 'item.later_rename')
    // hard conflict is never forceable — there is no force path on undo at all
    const forced = await executeUndo({ sourceSeq: seq, expectedPlanHash: 'x', acceptLosses: true }, f.identity)
    assert.equal(forced.ok, false)
    assert.equal(forced.canForce, undefined)
  }
  f.storage.close()
})

test('a hand-written planner follows the net effect too: a later rename that was undone does not block, a restored one does', async () => {
  const f = await assembleUndoDomain()
  const undo = async (seq: number) => {
    const p = await preview(f, seq)
    const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash ?? '' }, f.identity)
    assert.ok(done.ok, JSON.stringify([p, done]))
    return done.operation!.seq
  }
  const { id, seq: first } = await makeRenamed(f, 'A', 'B')
  await run(f, 'item.rename', { id, toName: 'C' })
  const secondUndone = await undo(lastDomainSeq(f))
  assert.equal((await preview(f, first)).status, 'available')
  const restored = await undo(secondUndone)
  assert.equal(f.item(id)!.name, 'C')
  assert.equal((await preview(f, first)).blockers[0]?.code, 'item.later_rename')
  await undo(restored)
  await undo(first)
  assert.equal(f.item(id)!.name, 'A')
  f.storage.close()
})

test('a later change without an envelope counts, and stops counting once it was undone', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f, 'A', 'B')
  f.storage.insertLegacyDomainRow('item.deleted', 'item', id, JSON.stringify({ id, name: 'B', tags: [] }))
  f.storage.raw.prepare('DELETE FROM items WHERE id = ?').run(id)
  const deleted = lastDomainSeq(f)
  const types = ['item.deleted', 'item.restored']
  assert.deepEqual((await readDomainEventsAfter(seq, { types, inEffect: true })).map((e) => e.seq), [deleted])
  const p = await preview(f, deleted)
  assert.ok((await executeUndo({ sourceSeq: deleted, expectedPlanHash: p.planHash! }, f.identity)).ok)
  assert.deepEqual(await readDomainEventsAfter(seq, { types, inEffect: true }), [])
  assert.equal((await undoStatus({ sourceSeqs: [deleted] }, f.identity) as { results: Array<{ undoneBy?: { seq: number } }> }).results[0].undoneBy?.seq, lastDomainSeq(f))
  f.storage.close()
})

test('unrelated changes are preserved: another item renaming and a note do not block, and survive the undo', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f, 'A', 'B')
  const other = await run(f, 'item.create', { name: 'X' })
  const otherId = (other as { result: { id: string } }).result.id
  await run(f, 'item.rename', { id: otherId, toName: 'Y' }) // unrelated field on another aggregate
  await run(f, 'item.note', { id, note: 'keep me' }) // unrelated field on the SAME aggregate

  const p = await preview(f, seq)
  assert.equal(p.status, 'available')
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(done.ok, true)
  assert.equal(f.item(id)!.name, 'A')
  assert.deepEqual(f.item(id)!.notes, ['keep me']) // the note survived
  assert.equal(f.item(otherId)!.name, 'Y') // the other item's rename survived
  f.storage.close()
})

test('permissions: compensation-command role gates the preview BEFORE the planner runs; the history-read hook refuses its own way', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  // a later rename exists — a planner run would answer blocked(item.later_rename); the role denial
  // must answer INSTEAD, proving plan() never executed for the unauthorized identity
  await run(f, 'item.rename', { id, toName: 'C' })
  const auditorView = await preview(f, seq, f.auditor) // reads history, runs no commands — the compensation role gate fires
  assert.equal(auditorView.status, 'denied')
  assert.equal(auditorView.blockers[0].code, 'gate.role_denied')
  assert.equal(auditorView.operationId, undefined, 'a permission refusal carries no operation facts')
  const denied = await preview(f, seq, f.noHistory)
  assert.equal(denied.status, 'denied')
  assert.equal(denied.blockers[0].code, 'item.history_denied')
  f.storage.close()
})

// ——— Permission refusals keep their own stage on EXECUTION (never re-wrapped as stage 8) ———

test('execution denial — role: the refusal answers stage 3 · gate.role_denied; the preview says denied', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const view = await preview(f, seq, f.auditor)
  assert.equal(view.status, 'denied')
  assert.equal(view.blockers[0].code, 'gate.role_denied')
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: 'whatever' }, f.auditor)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 3, 'a permission refusal keeps its stage — not an execute-stage error')
  assert.equal(res.stageName, 'policy')
  assert.equal(res.code, 'gate.role_denied')
  f.storage.close()
})

test('execution denial — delegation out of scope: the refusal answers stage 2 · gate.delegation_denied', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  f.storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-out', f.identity.userId, 'Agent', JSON.stringify(['item.note']), new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 60_000).toISOString())
  const agent: Identity = { ...f.identity, act: 'Agent', delegation: { id: 'del-out', name: 'Agent', scopes: ['item.note'] } }
  const view = await preview(f, seq, agent)
  assert.equal(view.status, 'denied')
  assert.equal(view.blockers[0].code, 'gate.delegation_denied', 'a delegation denial is named as one — not folded into gate.role_denied')
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: 'whatever' }, agent)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 2)
  assert.equal(res.stageName, 'delegation')
  assert.equal(res.code, 'gate.delegation_denied')
  f.storage.close()
})

test('execution denial — origin-read: the read-gate refusal answers stage 3 with its own code', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const view = await preview(f, seq, f.outsider)
  assert.equal(view.status, 'denied')
  assert.equal(view.blockers[0].code, 'item.history_denied')
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: 'whatever' }, f.outsider)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 3)
  assert.equal(res.code, 'item.history_denied')
  f.storage.close()
})

test('legacy rows: the exact seq is consulted; unprovable grouping and missing snapshots answer the legacy codes', async () => {
  const f = await assembleUndoDomain()
  // two legacy renames for one aggregate, no envelope
  f.storage.insertLegacyDomainRow('item.renamed', 'item', 'legacy-1', JSON.stringify({ id: 'legacy-1', fromName: 'A', toName: 'B' }))
  const legacyRenameSeq = lastDomainSeq(f)
  f.storage.insertLegacyDomainRow('item.renamed', 'item', 'legacy-1', JSON.stringify({ id: 'legacy-1', fromName: 'B', toName: 'C' }))

  const status = await undoStatus({ sourceSeqs: [legacyRenameSeq] }, f.identity)
  assert.ok(status.ok)
  assert.equal(status.results[0].legacy, true)
  assert.equal(status.results[0].status, 'supported')

  // the planner cannot prove the operation grouping of a legacy rename — the kernel answer carries the handler's blocker
  const p = await preview(f, legacyRenameSeq)
  assert.equal(p.status, 'blocked')
  assert.equal(p.blockers[0].code, 'undo.legacy_operation_unknown')

  // a legacy delete WITH a name snapshot is provable and executes
  f.storage.insertLegacyDomainRow('item.created', 'item', 'legacy-2', JSON.stringify({ id: 'legacy-2', name: 'L' }))
  f.storage.insertLegacyDomainRow('item.deleted', 'item', 'legacy-2', JSON.stringify({ id: 'legacy-2', name: 'L', tags: [] }))
  const legacyDeleteSeq = lastDomainSeq(f)
  const pd = await preview(f, legacyDeleteSeq)
  assert.equal(pd.status, 'available')
  const done = await executeUndo({ sourceSeq: legacyDeleteSeq, expectedPlanHash: pd.planHash! }, f.identity)
  assert.equal(done.ok, true)
  assert.equal(f.item('legacy-2')!.name, 'L')

  // a legacy delete WITHOUT the snapshot answers snapshot_missing
  f.storage.insertLegacyDomainRow('item.deleted', 'item', 'legacy-3', JSON.stringify({ id: 'legacy-3' }))
  const noSnapshot = await preview(f, lastDomainSeq(f))
  assert.equal(noSnapshot.status, 'blocked')
  assert.equal(noSnapshot.blockers[0].code, 'undo.snapshot_missing')
  f.storage.close()
})

test('undo status: not_found for unknown seqs and audit rows; already_undone after a compensation', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const empty = await undoStatus({ sourceSeqs: [999999] }, f.identity)
  assert.ok(empty.ok)
  assert.equal(empty.results[0].status, 'not_found')
  const p = await preview(f, seq)
  await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  const after = await undoStatus({ sourceSeqs: [seq] }, f.identity)
  assert.equal((after as { results: Array<{ status?: string }> }).results[0].status, 'already_undone')
  f.storage.close()
})

test('undoing the undo: the compensation operation itself is a normal source — its policy decides', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.ok(done.ok)
  const compensationSeq = lastDomainSeq(f)
  // the compensation (an item.rename again) resolves as its own operation and is undoable in turn
  const p2 = await preview(f, compensationSeq)
  assert.equal(p2.status, 'available')
  const back = await executeUndo({ sourceSeq: compensationSeq, expectedPlanHash: p2.planHash! }, f.identity)
  assert.ok(back.ok)
  // restoring again is item.restored (an executeUndo of a delete) — its policy is unavailable
  f.storage.close()
})

test('an off-shape plan is a loud defect, never a best-effort interpretation', async () => {
  const f = await assembleUndoDomain()
  // swap the handler for one returning garbage (changes missing) — registration is sealed, so rebuild
  resetKernelForTests()
  const storage = f.storage
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({ 'item.renamed': z.strictObject({ id: z.string(), fromName: z.string(), toName: z.string() }) })
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerCommand({
    name: 'item.rename', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({ id: z.string(), toName: z.string() }).strict(), output: z.object({ id: z.string() }),
    execute: async (i) => ({
      events: [{ type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName: 'A', toName: i.toName } }],
      result: { id: i.id },
    }),
  })
  registerUndoPolicies({ 'item.renamed': { kind: 'supported', handlerId: 'broken', mayRead: async () => {} } })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => { on('item.renamed', async () => {}, { writes: [] }) } })
  registerUndoHandler({
    id: 'broken',
    version: '1.0.0',
    compensationCommand: 'item.rename',
    mayPreview: async () => {},
    plan: async () => ({ command: 'item.rename', input: {}, changes: [], losses: [{ reason: 'an entry without a code' }] }) as never, // a loss without a stable code — invalid
  })
  sealRegistries()
  const ran = await run(f, 'item.rename', { id: 'x1', toName: 'Z' })
  assert.ok(ran.ok, 'the renamed row for the broken planner to see')
  const seq = lastDomainSeq(f)
  const res = await previewUndo({ sourceSeq: seq }, f.identity)
  assert.equal((res as { ok: false; code?: string }).ok, false)
  assert.equal((res as { code?: string }).code, 'undo.plan_invalid')
  storage.close()
})
