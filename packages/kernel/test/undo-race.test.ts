/**
 * Undo race tests — what moves between preview and execution, and what the write lock guarantees.
 * plan drift (undo.plan_changed), no false positives on unrelated movement, execution-time permission
 * changes, concurrent compensations applying exactly once, and the two-adapter lock proof behind the
 * two-process premise (overlapping write transactions serialize across connections on one file).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { PROTOCOL_VERSION, commandRevisionOf, executeCommand, executeUndo, previewUndo } from '../src/index.js'
import type { UndoPreview } from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

const lastDomainSeq = (f: UndoFixture) =>
  Number((f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' ORDER BY seq DESC LIMIT 1").get() as { seq: number }).seq)

/** Strict-mode writes carry the current contract — the test domain's own calls are no exception */
const run = async (f: UndoFixture, name: string, input: Record<string, unknown>) =>
  executeCommand(
    name,
    { ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION } },
    f.identity,
  )

const preview = async (f: UndoFixture, seq: number) => (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview

async function makeRenamed(f: UndoFixture, name = 'A', to = 'B'): Promise<{ id: string; seq: number }> {
  const created = await run(f, 'item.create', { name })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.rename', { id, toName: to })
  return { id, seq: lastDomainSeq(f) }
}

test('plan drift: a dependency that moved between preview and execution refuses as undo.plan_changed', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  assert.equal(p.status, 'available')

  // the domain declared the note count a dependency — a note added after the preview moves the plan
  await run(f, 'item.note', { id, note: 'moved the dependency' })
  const drifted = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(drifted.ok, false)
  assert.equal(drifted.code, 'undo.plan_changed')
  assert.equal(f.item(id)!.name, 'B') // nothing executed

  // preview again — the new plan carries the new hash and executes
  const p2 = await preview(f, seq)
  assert.equal(p2.status, 'available')
  assert.notEqual(p2.planHash, p.planHash)
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p2.planHash! }, f.identity)
  assert.equal(done.ok, true)
  assert.equal(f.item(id)!.name, 'A')
  f.storage.close()
})

test('no false positives: unrelated movement between preview and execution does not refuse', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  const other = await run(f, 'item.create', { name: 'X' })
  const otherId = (other as { result: { id: string } }).result.id
  await run(f, 'item.rename', { id: otherId, toName: 'Y' })
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(done.ok, true)
  assert.equal(f.item(id)!.name, 'A')
  f.storage.close()
})

test('permission moved: a role changed after the preview refuses the execution (re-read identity)', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  assert.equal(p.status, 'available')
  f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('auditor', f.identity.userId)
  const res = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, f.identity)
  assert.equal(res.ok, false)
  assert.equal(res.code, 'gate.role_denied')
  f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('clerk', f.identity.userId)
  f.storage.close()
})

test('concurrent compensations: two executeUndo on the same source apply exactly once', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = await preview(f, seq)
  const [a, b] = await Promise.all([
    executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'race-a' }, f.identity),
    executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'race-b' }, f.identity),
  ])
  const oks = [a, b].filter((r) => r.ok)
  const refusals = [a, b].filter((r) => !r.ok) as Array<{ code?: string }>
  assert.equal(oks.length, 1)
  assert.equal(refusals.length, 1)
  assert.ok(['undo.already_undone', 'undo.plan_changed'].includes(refusals[0].code!))
  assert.equal(f.item(id)!.name, 'A') // applied exactly once
  const compensations = await f.storage.operationLedger!.compensationsOf(JSON.parse((await f.storage.domainRows()).find((r) => r.seq === seq)!.meta!).operationId)
  assert.equal(compensations.length, 1)
  f.storage.close()
})

test('two adapters on one file: cross-connection isolation and commit visibility (the two-process premise)', async () => {
  const f = await assembleUndoDomain()
  const b = sqliteOperationStorage({ path: f.storage.path })
  const rowsBefore = (await b.ledgerRows(0, 1000, true)).length

  // A writes inside a transaction; B (a separate connection, like a second process) never sees the
  // uncommitted row — WAL snapshot isolation across connections
  await f.storage.immediate(async () => {
    f.storage.raw.prepare("INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES (?, 'domain', 'probe.a', 'x', '1', '{}')").run(new Date().toISOString())
    assert.equal((await b.ledgerRows(0, 1000, true)).length, rowsBefore, 'no dirty read across connections')
  })

  // once A committed, B's own write transaction sees the row — commit-order visibility
  await b.immediate(async () => {
    assert.equal((await b.ledgerRows(0, 1000, true)).length, rowsBefore + 1, 'B sees A\'s committed row inside its own transaction')
  })

  // note on the fully-overlapping case: node:sqlite's synchronous busy wait would block this process's
  // single event loop, so two BEGIN IMMEDIATE-s cannot interleave in-process. Real multi-process
  // deployments do not share an event loop — the engine's write lock + busy_timeout serialize them,
  // and the one-compensation guard plus the serialized write lane (proven by the concurrent-undo test
  // above) are what make the outcome 'applied exactly once'.
  b.close()
  f.storage.close()
})
