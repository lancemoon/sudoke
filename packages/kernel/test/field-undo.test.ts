/**
 * Declared field undo (registerFieldUndo·registerUndoTouches) — the kernel's generic planner for
 * ordinary state changes, plus the unavailable-policy category.
 *
 * The fixture's fieldUndo mode declares rename (compensated by item.rename) and create (fields '*',
 * compensated by item.delete) instead of writing handlers; the plans then travel the ordinary undo
 * path. What these tests pin:
 *  - field-scoped, SEQUENCE-based conflicts: a later change to the same field blocks (even when the
 *    value round-tripped), a later no-field event (note) does not, an UNDECLARED event fails safe
 *  - target gone → undo.target_missing; drift between preview and execute → undo.plan_changed
 *  - creation undo: existence change, later field change blocks, later notes become confirmed losses
 *  - undo of the undo, mixed operations, permission pass-through, registration and catalog rules
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  catalogConsistencyErrors,
  buildCatalogDocument,
  executeUndo,
  previewUndo,
  registerEventContracts,
  registerFieldUndo,
  registerUndoPolicies,
  registerUndoTouches,
  resetKernelForTests,
  undoStatus,
} from '../src/index.js'
import type { UndoPreview } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { lastDomainSeq, run } from './review-helpers.js'
import { z } from 'zod'

const fieldFixture = (extra: Parameters<typeof assembleUndoDomain>[0] = {}) => assembleUndoDomain({ fieldUndo: true, ...extra })

async function created(f: UndoFixture, name = 'A'): Promise<{ id: string; seq: number }> {
  const res = await run(f, 'item.create', { name })
  assert.ok(res.ok)
  return { id: (res as { result: { id: string } }).result.id, seq: lastDomainSeq(f) }
}

async function renamed(f: UndoFixture, id: string, toName: string): Promise<number> {
  const res = await run(f, 'item.rename', { id, toName })
  assert.ok(res.ok, JSON.stringify(res))
  return lastDomainSeq(f)
}

const preview = async (f: UndoFixture, seq: number) => (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview

// ——— rename (field change)

test('field undo: a rename previews field·before·after and executes through the declared command', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  const p = await preview(f, seq)
  assert.equal(p.status, 'available')
  assert.deepEqual(p.changes, [{ target: `item:${id}`, field: 'name', before: 'B', after: 'A' }])
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.ok(done.ok, JSON.stringify(done))
  assert.equal(f.item(id)?.name, 'A')
  assert.equal((await preview(f, seq)).status, 'already_undone', 'the one-compensation guard applies unchanged')
  f.storage.close()
})

test('field undo: a later change to the SAME field blocks — even when the value round-tripped', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  await renamed(f, id, 'C')
  await renamed(f, id, 'B') // value is back to what the undo would replace — sequence still decides
  const p = await preview(f, seq)
  assert.equal(p.status, 'blocked')
  assert.equal(p.blockers[0].code, 'undo.later_change')
  f.storage.close()
})

test('field undo: a later event touching NO field (a note) does not block the rename undo', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  assert.ok((await run(f, 'item.note', { id, note: 'n' })).ok)
  const p = await preview(f, seq)
  assert.equal(p.status, 'available', JSON.stringify(p.blockers))
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)).ok)
  assert.equal(f.item(id)?.name, 'A')
  assert.deepEqual(f.item(id)?.notes, ['n'], 'the note stays')
  f.storage.close()
})

test('field undo: an UNDECLARED later event fails safe — it counts as touching every field', async () => {
  const f = await fieldFixture({ fieldUndoTouches: { 'item.tagged': ['tags'], 'item.deleted': '*', 'item.restored': '*' } }) // item.noted left out
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  assert.ok((await run(f, 'item.note', { id, note: 'n' })).ok)
  const p = await preview(f, seq)
  assert.equal(p.status, 'blocked')
  assert.equal(p.blockers[0].code, 'undo.later_change')
  f.storage.close()
})

test('field undo: changes to ANOTHER target never block', async () => {
  const f = await fieldFixture()
  const { id } = await created(f, 'A')
  const other = await created(f, 'X')
  const seq = await renamed(f, id, 'B')
  await renamed(f, other.id, 'Y')
  assert.equal((await preview(f, seq)).status, 'available')
  f.storage.close()
})

test('field undo: a vanished target answers undo.target_missing', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  f.storage.raw.prepare('DELETE FROM items WHERE id = ?').run(id) // state moved, history did not
  const p = await preview(f, seq)
  assert.equal(p.status, 'blocked')
  assert.equal(p.blockers[0].code, 'undo.target_missing')
  f.storage.close()
})

test('field undo: the restored field\'s current value is a dependsOn token — drift after the preview refuses as undo.plan_changed', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  const p = await preview(f, seq)
  f.storage.raw.prepare('UPDATE items SET name = ? WHERE id = ?').run('Z', id) // read model moved without a ledger event
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(res.ok, false)
  assert.equal(res.ok === false && res.code, 'undo.plan_changed')
  assert.equal(f.item(id)?.name, 'Z', 'nothing executed')
  f.storage.close()
})

test('field undo: undoing the undo goes forward again (the compensation is an ordinary rename)', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  const p = await preview(f, seq)
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.ok(done.ok && done.operation)
  const back = await preview(f, done.operation!.seq)
  assert.equal(back.status, 'available')
  assert.deepEqual(back.changes, [{ target: `item:${id}`, field: 'name', before: 'A', after: 'B' }])
  assert.ok((await executeUndo({ sourceSeq: done.operation!.seq, expectedPlanHash: back.planHash! }, f.identity)).ok)
  assert.equal(f.item(id)?.name, 'B')
  f.storage.close()
})

test('field undo: an operation mixing a declared event with an unavailable one stays unavailable', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  assert.ok((await run(f, 'item.renameAndTag', { id, toName: 'B', tag: 't' })).ok)
  const p = await preview(f, lastDomainSeq(f))
  assert.equal(p.status, 'unavailable')
  assert.equal(p.blockers[0].code, 'item.tag_not_reversible')
  f.storage.close()
})

test('field undo: the declaration\'s mayRead passes through — an outsider learns nothing', async () => {
  const f = await fieldFixture()
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  assert.equal((await previewUndo({ sourceSeq: seq }, f.outsider) as UndoPreview).status, 'denied')
  const status = await undoStatus({ sourceSeqs: [seq] }, f.outsider)
  assert.equal((status as { results: Array<{ status: string }> }).results[0].status, 'denied')
  f.storage.close()
})

test('field undo: an operation renaming the same target twice restores the value from BEFORE the operation', async () => {
  const f = await fieldFixture()
  const { id } = await created(f, 'A')
  assert.ok((await run(f, 'item.renameTwice', { id, first: 'B', second: 'C' })).ok)
  const p = await preview(f, lastDomainSeq(f))
  assert.equal(p.status, 'available')
  assert.deepEqual(p.changes, [{ target: `item:${id}`, field: 'name', before: 'C', after: 'A' }], 'the earliest event carries the before-state')
  assert.ok((await executeUndo({ sourceSeq: lastDomainSeq(f), expectedPlanHash: p.planHash! }, f.identity)).ok)
  assert.equal(f.item(id)?.name, 'A', 'the compensation input follows the same earliest-event rule')
  f.storage.close()
})

test('field undo: an operation that changed TWO targets is refused as undo.plan_invalid — nothing executes', async () => {
  const f = await fieldFixture()
  const a = await created(f, 'A')
  const b = await created(f, 'X')
  assert.ok((await run(f, 'item.renamePair', { id: a.id, otherId: b.id, toName: 'Z' })).ok)
  const seq = lastDomainSeq(f)
  const p = await previewUndo({ sourceSeq: seq }, f.identity)
  assert.equal('ok' in p && p.ok === false && p.code, 'undo.plan_invalid', JSON.stringify(p))
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: 'x' }, f.identity)
  assert.equal(res.ok === false && res.code, 'undo.plan_invalid')
  assert.equal(f.item(a.id)?.name, 'Z')
  assert.equal(f.item(b.id)?.name, 'Z')
  f.storage.close()
})

test('field undo: a later \'*\' event blocks even when the target still exists', async () => {
  const f = await fieldFixture({ fieldUndoTouches: { 'item.tagged': ['tags'], 'item.deleted': '*', 'item.restored': '*', 'item.noted': '*' } })
  const { id } = await created(f)
  const seq = await renamed(f, id, 'B')
  assert.ok((await run(f, 'item.note', { id, note: 'n' })).ok)
  assert.ok(f.item(id), 'the target is still there')
  const p = await preview(f, seq)
  assert.equal(p.status, 'blocked')
  assert.equal(p.blockers[0].code, 'undo.later_change')
  assert.match(p.blockers[0].reason, /changed this target/)
  f.storage.close()
})

// ——— creation (fields '*', compensated by a delete)

test('creation undo: previews the target disappearing and deletes it through the declared command', async () => {
  const f = await fieldFixture()
  const { id, seq } = await created(f, 'Apple')
  const p = await preview(f, seq)
  assert.equal(p.status, 'available')
  assert.deepEqual(p.changes, [{ target: `item:${id}`, field: 'existence', before: 'Apple', after: null }])
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)).ok)
  assert.equal(f.item(id), undefined)
  f.storage.close()
})

test('creation undo: any later field change blocks', async () => {
  const f = await fieldFixture()
  const { id, seq } = await created(f)
  await renamed(f, id, 'B')
  const p = await preview(f, seq)
  assert.equal(p.status, 'blocked')
  assert.equal(p.blockers[0].code, 'undo.later_change')
  f.storage.close()
})

test('creation undo: later attached records (notes) are confirmed losses, not blockers', async () => {
  const f = await fieldFixture()
  const { id, seq } = await created(f)
  assert.ok((await run(f, 'item.note', { id, note: 'n1' })).ok)
  assert.ok((await run(f, 'item.note', { id, note: 'n2' })).ok)
  const p = await preview(f, seq)
  assert.equal(p.status, 'warning')
  assert.deepEqual(p.losses.map((l) => [l.code, l.count]), [['undo.attached_lost', 2]])
  const unconfirmed = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(unconfirmed.ok === false && unconfirmed.code, 'undo.confirmation_required')
  assert.ok(f.item(id), 'nothing executed without the confirmation')
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, acceptLosses: true }, f.identity)).ok)
  assert.equal(f.item(id), undefined)
  f.storage.close()
})

test('creation undo: a note added after the preview moves the plan — undo.plan_changed', async () => {
  const f = await fieldFixture()
  const { id, seq } = await created(f)
  const p = await preview(f, seq)
  assert.ok((await run(f, 'item.note', { id, note: 'late' })).ok)
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, acceptLosses: true }, f.identity)
  assert.equal(res.ok === false && res.code, 'undo.plan_changed')
  assert.ok(f.item(id))
  f.storage.close()
})

// ——— registration, consistency, catalog

test('registration: an event type\'s touches are declared once; a declaration needs events, current() and field functions', () => {
  resetKernelForTests()
  registerUndoTouches({ 'x.noted': [] })
  assert.throws(() => registerUndoTouches({ 'x.noted': '*' }), /declared twice/)
  const base = { id: 'h', version: '1.0.0', command: 'x.set', current: async () => ({}) }
  assert.throws(() => registerFieldUndo({ ...base, events: {} }), /declares no event types/)
  assert.throws(() => registerFieldUndo({ ...base, events: { 'x.set': { fields: {}, input: () => ({}) } } }), /at least one field/)
  assert.throws(() => registerFieldUndo({ ...base, events: { 'x.noted': { fields: '*', input: () => ({}) } } }), /declared twice/, 'a field-undo event cannot also be declared through registerUndoTouches')
  assert.throws(() => registerFieldUndo({ ...base, current: undefined as never, events: { 'x.set': { fields: '*', input: () => ({}) } } }), /needs current/)
})

test('consistency: a touch declaration for an unregistered event type fails the assembly', () => {
  resetKernelForTests()
  registerUndoTouches({ 'ghost.event': [] })
  assert.ok(catalogConsistencyErrors().some((e) => e.includes('unregistered event type: ghost.event')))
})

test('category: an unknown category is refused at registration; a declared one is published in the catalog', async () => {
  resetKernelForTests()
  registerEventContracts({ 'x.e': z.strictObject({}) })
  assert.throws(
    () => registerUndoPolicies({ 'x.e': { kind: 'unavailable', code: 'c', reason: 'r', category: 'nope' as never } }),
    /Unknown unavailable-undo category/,
  )
  const f = await fieldFixture()
  const doc = buildCatalogDocument(f.identity) as { undoPolicies: Record<string, { category?: string; kind: string; compensationCommand?: string }> }
  assert.equal(doc.undoPolicies['item.tagged'].category, 'irreversible')
  assert.equal(doc.undoPolicies['item.noted'].category, undefined, 'an unclassified entry keeps its earlier published shape')
  assert.equal(doc.undoPolicies['item.created'].compensationCommand, 'item.delete')
  f.storage.close()
})
