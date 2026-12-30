/**
 * Undo-contract regressions — preview/status permissions, plan validation, masking, legacy-row
 * reading, and what a successful compensation must record. Migrated from
 * review-regressions.test.ts (review rounds P1–REX1); titles keep their review IDs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  catalogRevisionOf,
  commandRevisionOf,
  executeUndo,
  previewUndo,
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
import type { UndoPreview, Identity } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { lastDomainSeq, run, makeRenamed, registerEmptyProjector } from './review-helpers.js'
import { registerAccounts } from './accounts.js'

test('P1-3 preview: the app policy judges the planner\'s ACTUAL target — a denied target is a permission refusal and leaks nothing', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  f.deny.add(id)
  const p = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.equal(p.status, 'denied')
  assert.equal(p.blockers[0].code, 'item.target_denied')
  assert.ok(!JSON.stringify(p).includes('PRIVATE-VALUE'), 'the denied target\'s before-value never leaves the system')
  f.storage.close()
})

test('P1-3 preview: status is judged against the CURRENT state — a vanished target answers blocked, not available', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const before = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.equal(before.status, 'available')
  // the target disappears with no later events (direct row removal — state moved, history did not)
  f.storage.raw.prepare('DELETE FROM items').run()
  const after = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.equal(after.status, 'blocked')
  assert.equal(after.blockers[0].code, 'item.missing')
  f.storage.close()
})

test('P1-3 status: a history-denied identity learns nothing — not even the processing state', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const preview = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  await executeUndo({ sourceSeq: seq, expectedPlanHash: preview.planHash! }, f.identity)
  const denied = await undoStatus({ sourceSeqs: [seq] }, f.noHistory)
  assert.ok(denied.ok)
  assert.equal((denied as { results: Array<{ status?: string }> }).results[0].status, 'denied')
  assert.ok(!('operationId' in (denied as { results: object[] }).results[0]), 'the denied entry carries no operation facts')
  const allowed = await undoStatus({ sourceSeqs: [seq] }, f.identity)
  assert.equal((allowed as { results: Array<{ status?: string }> }).results[0].status, 'already_undone', 'the entitled identity still sees the processing state')
  f.storage.close()
})

test('P1-3 boot: an undo handler whose declared compensation command is not registered fails the assembly', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const assemble = async (compensationCommand: string) => {
    resetKernelForTests()
    registerStorage(sqliteOperationStorage())
    registerAccounts()
    const k = await import('../src/index.js')
    registerRoles(['clerk'])
    registerEventContracts({ 'x.done': z.strictObject({}) })
    registerEmptyProjector()
    k.registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
    registerCommand({
      name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.object({}).strict(), output: z.null(),
      execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
    })
    registerUndoPolicies({ 'x.done': { kind: 'supported', handlerId: 'the-handler', mayRead: async () => {} } })
    registerUndoHandler({ id: 'the-handler', version: '1.0.0', compensationCommand, plan: async () => ({ command: 'x.go', input: {}, changes: [] }) })
    return sealRegistries()
  }
  // the declaration must resolve — the kernel judges plan-entry rights against it
  await assert.rejects(async () => await assemble('x.gone'), /compensationCommand must be a registered command/)
  // registered command → the assembly seals (and mayPreview is NOT demanded — it is an optional hook)
  await assemble('x.go')
})

test('P1-3 handler registration: a missing compensationCommand is refused at registration time', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  resetKernelForTests()
  registerStorage(sqliteOperationStorage())
  registerAccounts()
  registerRoles(['clerk'])
  const k = await import('../src/index.js')
  registerEventContracts({ 'x.done': z.strictObject({}) })
  registerEmptyProjector()
  k.registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerCommand({
    name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.null(),
    execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
  })
  assert.throws(
    () => registerUndoHandler({ id: 'no-command', version: '1.0.0', plan: async () => ({ command: 'x.go', input: {}, changes: [] }) } as never),
    /needs compensationCommand/,
  )
})

test('P2-5: an undo handler version bump moves the catalog revision (and the published policy)', async () => {
  const f1 = await assembleUndoDomain()
  const catalog1 = catalogRevisionOf()
  const cmd1 = commandRevisionOf('item.rename')
  const doc1 = (await import('../src/index.js')).buildCatalogDocument(f1.identity)
  f1.storage.close()
  // the SAME assembly with ONLY the handler version bumped — no command·query·policy moved
  const f2 = await assembleUndoDomain({ handlerVersion: '2.0.0' })
  assert.notEqual(catalogRevisionOf(), catalog1, 'the handler version is catalog content')
  assert.equal(commandRevisionOf('item.rename'), cmd1, 'per-command revisions stay stable — compensation mapping is plan-time (documented boundary)')
  const doc2 = (await import('../src/index.js')).buildCatalogDocument(f2.identity)
  assert.equal((doc2.undoPolicies['item.renamed'] as { handlerVersion?: string }).handlerVersion, '2.0.0', 'the published policy carries the handler version')
  assert.equal((doc1.undoPolicies['item.renamed'] as { handlerVersion?: string }).handlerVersion, '1.0.0')
  // the DECLARED compensation command is published beside the handler — agents learn what would run
  assert.equal((doc1.undoPolicies['item.renamed'] as { compensationCommand?: string }).compensationCommand, 'item.rename')
  assert.equal((doc1.undoPolicies['item.deleted'] as { compensationCommand?: string }).compensationCommand, 'item.restore')
  f2.storage.close()
})

test('P2-5b: a plan naming any command other than the handler\'s declaration is undo.plan_invalid', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  // the rename planner is declared for item.rename — the tweaked plan dodges to a different registered command
  const f = await assembleUndoDomain({ storage, tweakPlan: (p) => ({ ...p, command: 'item.note' }) })
  const { seq } = await makeRenamed(f)
  const res = await previewUndo({ sourceSeq: seq }, f.identity)
  assert.equal((res as { code?: string }).code, 'undo.plan_invalid', 'the declaration is the plan-entry contract — a plan cannot dodge it')
  storage.close()
})

test('C-R5 undoStatus refuses an oversized sourceSeqs bundle as an input error — never a silent truncation', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const { UNDO_STATUS_MAX_SEQS } = await import('../src/index.js')
  const atCap = await undoStatus({ sourceSeqs: Array<number>(UNDO_STATUS_MAX_SEQS).fill(seq) }, f.identity)
  assert.ok(atCap.ok, `exactly ${UNDO_STATUS_MAX_SEQS} entries is a legal call`)
  const over = (await undoStatus({ sourceSeqs: Array<number>(UNDO_STATUS_MAX_SEQS + 1).fill(seq) }, f.identity)) as {
    ok: boolean
    stage?: number
    code?: string
  }
  assert.equal(over.ok, false)
  assert.equal(over.stage, 4, 'an oversized bundle is an input refusal (schema), not an execute error')
  assert.equal(over.code, 'gate.schema_invalid')
  f.storage.close()
})

test('C-F05 a zero-event compensation is refused whole — no unprovable success, no repeatable undo', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage, compensationNoop: true })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.delete', { id })
  const seq = lastDomainSeq(f)
  const preview = await previewUndo({ sourceSeq: seq }, f.identity)
  assert.equal((preview as { status?: string }).status, 'available', 'the plan itself is well-formed — the defect is at execution')
  const first = await executeUndo({ sourceSeq: seq, expectedPlanHash: (preview as { planHash?: string }).planHash!, requestKey: 'n1' }, f.identity)
  assert.equal(first.ok, false)
  assert.equal((first as { code?: string }).code, 'undo.plan_invalid')
  assert.match((first as { reason?: string }).reason ?? '', /wrote no events/)
  // a fresh key hits the same refusal — nothing committed, the source is still compensable
  const second = await executeUndo({ sourceSeq: seq, expectedPlanHash: (preview as { planHash?: string }).planHash!, requestKey: 'n2' }, f.identity)
  assert.equal((second as { code?: string }).code, 'undo.plan_invalid')
  const status = await undoStatus({ sourceSeqs: [seq] }, f.identity)
  assert.equal((status as { results: Array<{ status: string }> }).results[0].status, 'supported', 'no compensation linkage exists — the source was never compensated')
  storage.close()
})

test('C-F06 malformed plans are refused as undo.plan_invalid and never leak their payload', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const malformed: Array<[string, (p: import('../src/types.js').UndoPlan) => import('../src/types.js').UndoPlan]> = [
    ['changes omitted', (p) => ({ ...p, changes: undefined } as unknown as import('../src/types.js').UndoPlan)],
    ['preserved carries an object', (p) => ({ ...p, preserved: [{ password: 'PRESERVED-TEST-SECRET' }] as unknown as string[] })],
    ['before is a function', (p) => ({ ...p, changes: [{ target: 'item:x', field: 'name', before: () => 1, after: 'y' }] as never })],
    ['before is a plain object (a whole-row snapshot)', (p) => ({ ...p, changes: [{ target: 'item:x', field: 'row', before: { id: 'x', parent_id: 'p', sort_key: 1 }, after: null }] as never })],
    ['after carries an object nested in an array', (p) => ({ ...p, changes: [{ target: 'item:x', field: 'name', before: null, after: ['ok', { no: 'objects here' }] }] as never })],
    ['loss count is not an integer', (p) => ({ ...p, losses: [{ code: 'item.tags_lost', reason: 'r', count: 'many' }] as never })],
  ]
  for (const [label, tweak] of malformed) {
    const storage = sqliteOperationStorage()
    const f = await assembleUndoDomain({ storage, tweakPlan: (p) => tweak(p) })
    const { id, seq } = await makeRenamed(f)
    void id
    const res = await previewUndo({ sourceSeq: seq }, f.identity)
    assert.equal((res as { code?: string }).code, 'undo.plan_invalid', `${label} must refuse before any hash or preview`)
    const text = JSON.stringify(res)
    assert.ok(!text.includes('PRESERVED-TEST-SECRET'), `${label}: malformed material never reaches the response`)
    storage.close()
  }
})

test('C-S01 a change entry on a password-named field masks its before/after in the preview', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({
    storage,
    tweakPlan: (p) => ({
      ...p,
      changes: [
        ...(p.changes ?? []),
        { target: 'item:secret-holder', field: 'password', before: 'GENERATED-TEST-SECRET', after: 'NEW-TEST-SECRET' },
      ],
    }),
  })
  const { seq } = await makeRenamed(f)
  const preview = await previewUndo({ sourceSeq: seq }, f.identity)
  assert.equal((preview as { status?: string }).status, 'available')
  const entry = (preview as { changes: Array<{ field?: string; before?: unknown; after?: unknown }> }).changes.find((c) => c.field === 'password')!
  assert.equal(entry.before, '[masked]')
  assert.equal(entry.after, '[masked]')
  assert.ok(!JSON.stringify(preview).includes('GENERATED-TEST-SECRET'))
  storage.close()
})

test('C-F08 the source of an undo goes by the same version precedence as replay — envelope, then the version column', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  let observed: number | undefined
  const f = await assembleUndoDomain({
    storage,
    tweakPlan: (p, source) => {
      observed = source.events[0]?.eventVersion
      return p
    },
  })
  const { seq } = await makeRenamed(f)
  assert.equal(((await previewUndo({ sourceSeq: seq }, f.identity)) as { status?: string }).status, 'available')
  assert.equal(observed, 1)
  // envelope without eventVersion, version column set to 2 — the row's format version lives in the column, and this app
  // knows the event in version 1 only
  observed = undefined
  storage.raw.prepare('UPDATE events SET version = 2 WHERE seq = ?').run(seq)
  const { error } = console
  const lines: string[] = []
  console.error = (line: string) => void lines.push(line)
  try {
    assert.equal(((await previewUndo({ sourceSeq: seq }, f.identity)) as { code?: string }).code, 'gate.execution_failed')
  } finally {
    console.error = error
  }
  assert.equal(JSON.parse(lines[0]).errorCode, 'EVENT_FROM_LATER_VERSION')
  assert.equal(observed, undefined, 'the planner is not asked about a shape it cannot know')
  storage.close()
})

// ——— Round 5 — Group 2: origin-read rights on EVERY branch ——

test('C-F04 an identity the mayRead hook refuses learns NOTHING — not even an unavailable policy, not the operation id', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const created = await run(f, 'item.create', { name: 'A' }) // item.created: UNAVAILABLE policy — read rights still apply
  void created
  const seq = lastDomainSeq(f)
  const preview = (await previewUndo({ sourceSeq: seq }, f.outsider)) as { status?: string; operationId?: string; blockers?: Array<{ code?: string }> }
  assert.equal(preview.status, 'denied')
  assert.equal(preview.operationId, undefined, 'a permission refusal carries no operation facts')
  assert.equal(preview.blockers?.[0]?.code, 'item.history_denied')
  const status = (await undoStatus({ sourceSeqs: [seq] }, f.outsider)) as { results: Array<{ status: string; operationId?: string; legacy?: boolean; code?: string; reason?: string }> }
  const row = status.results[0]
  assert.equal(row.status, 'denied')
  assert.equal(row.operationId, undefined)
  assert.equal(row.legacy, undefined)
  assert.equal(row.reason, undefined, 'the unavailable policy code/reason is an operation fact — not for refused readers')
  // the clerk still reads the same operation normally — the gate refuses exactly the outsiders
  const clerkStatus = (await undoStatus({ sourceSeqs: [seq] }, f.identity)) as { results: Array<{ status: string; operationId?: string }> }
  assert.equal(clerkStatus.results[0].status, 'unavailable')
  assert.ok(clerkStatus.results[0].operationId)
  storage.close()
})

test('C-F04 undo policy catalog exposure follows the declared roles — an unscoped entry shows, a scoped one filters', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const { buildCatalogDocument } = await import('../src/index.js')
  const clerkDoc = buildCatalogDocument(f.identity) as { undoPolicies: Record<string, unknown> }
  const outsiderDoc = buildCatalogDocument(f.outsider) as { undoPolicies: Record<string, unknown> }
  assert.ok(clerkDoc.undoPolicies['item.created'], 'the roles-scoped creation policy is exposed to clerks')
  assert.ok(clerkDoc.undoPolicies['item.noted'], 'an unscoped entry shows to every authenticated identity')
  assert.equal(outsiderDoc.undoPolicies['item.created'], undefined, 'the scoped entry is hidden from other roles')
  assert.ok(outsiderDoc.undoPolicies['item.noted'], 'an unscoped entry still shows — exposure never mirrors the mayRead verdict')
  storage.close()
})

test('C-F04 strict: a policy without the mayRead hook fails the assembly UNLESS the app-wide default gate is registered', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const assemble = async (withDefaultGate: boolean) => {
    resetKernelForTests()
    registerStorage(sqliteOperationStorage())
    registerAccounts()
    const k = await import('../src/index.js')
    registerRoles(['clerk'])
    registerEventContracts({ 'x.done': z.strictObject({}) })
    registerEmptyProjector()
    k.registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
    registerCommand({
      name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.object({}).strict(), output: z.null(),
      execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
    })
    registerUndoPolicies({ 'x.done': { kind: 'unavailable', code: 'x.no', reason: 'never' } })
    k.registerErrorCodes({ 'x.no': { description: 'never', recovery: 'stop' } })
    if (withDefaultGate) k.registerUndoReadGate(async () => {})
    return sealRegistries()
  }
  // neither a policy-level hook nor a default gate — origin-read rights are never a default allow
  await assert.rejects(async () => await assemble(false), /needs a mayRead hook \(or the app-wide default gate/)
  // the ONE default-gate registration covers every policy that declares no mayRead of its own
  await assemble(true)
})

test('C-F04 default gate: one registerUndoReadGate answers every policy without its own mayRead — same verdicts as per-policy hooks', async () => {
  const f = await assembleUndoDomain({ useDefaultReadGate: true })
  const { seq } = await makeRenamed(f)
  // the same refusals the per-policy fixture produces: outsider read denial, status denial rows
  const preview = (await previewUndo({ sourceSeq: seq }, f.outsider)) as { status?: string; blockers?: Array<{ code?: string }> }
  assert.equal(preview.status, 'denied')
  assert.equal(preview.blockers?.[0]?.code, 'item.history_denied')
  const status = (await undoStatus({ sourceSeqs: [seq] }, f.outsider)) as { results: Array<{ status: string; operationId?: string }> }
  assert.equal(status.results[0].status, 'denied')
  assert.equal(status.results[0].operationId, undefined)
  // entitled identities answer normally through the same default gate
  const ok = (await previewUndo({ sourceSeq: seq }, f.identity)) as { status?: string }
  assert.equal(ok.status, 'available')
  f.storage.close()
})

// ——— Round 5 — Group 4: published contracts, registration lifecycle ——

test('C-R4 undoStatus answers per OPERATION — any event row of one operation gives the same conclusion', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage, withMixedCommand: true })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.mixed', { id, toName: 'B', note: 'n' })
  const seqs = storage.raw
    .prepare("SELECT seq FROM events WHERE kind = 'domain' AND aggregate_id = ? AND type IN ('item.renamed', 'item.noted') ORDER BY seq")
    .all(id) as Array<{ seq: number }>
  assert.equal(seqs.length, 2, 'one atomic operation, two event types: supported + unavailable')
  const [sA, sB] = seqs.map((r) => Number(r.seq))
  // a reader who may read the operation: BOTH rows answer the operation consensus — unavailable
  const status = (await undoStatus({ sourceSeqs: [sA, sB] }, f.identity)) as { results: Array<{ sourceSeq: number; status: string; operationId?: string; handlerId?: string; code?: string; reason?: string }> }
  assert.equal(status.results[0].sourceSeq, sA, 'the response keeps the requested seq')
  for (const row of status.results) {
    assert.equal(row.status, 'unavailable', 'the unavailable event makes the whole operation unavailable — preview agrees')
    assert.equal(row.code, 'item.note_not_reversible')
    assert.ok(row.operationId)
    assert.equal(row.handlerId, undefined, 'no handler is promised for an unavailable operation')
  }
  assert.equal(status.results[0].operationId, status.results[1].operationId, 'both rows name the same operation')
  const preview = (await previewUndo({ sourceSeq: sA }, f.identity)) as { status?: string; code?: string }
  assert.equal(preview.status, 'unavailable')
  // a refused reader learns NOTHING from either row
  const denied = (await undoStatus({ sourceSeqs: [sA, sB] }, f.outsider)) as { results: Array<{ status: string; operationId?: string; handlerId?: string; reason?: string }> }
  for (const row of denied.results) {
    assert.equal(row.status, 'denied')
    assert.equal(row.operationId, undefined)
    assert.equal(row.reason, undefined)
  }
  storage.close()
})

test('C-F6 plan change values must be PLAIN JSON — a Date before is refused, never half-masked', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({
    storage,
    tweakPlan: (p) => ({ ...p, changes: [...(p.changes ?? []), { target: 'item:x', field: 'when', before: new Date(0), after: '2026-01-01' }] as never }),
  })
  const { seq } = await makeRenamed(f)
  const res = await previewUndo({ sourceSeq: seq }, f.identity)
  assert.equal((res as { code?: string }).code, 'undo.plan_invalid', 'a Date is not a plain JSON value — serialize it in the planner')
  storage.close()
})

// ——— 0.6.1 follow-up — the compensation-command verdict is SHARED by status and preview ———

test('C-R6 a role that cannot run the compensation gets the SAME verdict everywhere — status and preview both answer denied', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const { seq } = await makeRenamed(f1)
  // re-assemble the SAME storage with the compensation command narrowed away from clerks
  const f2 = await assembleUndoDomain({ storage, renameAllowedRoles: ['auditor'] })
  void f2
  const status = (await undoStatus({ sourceSeqs: [seq] }, f1.identity)) as { results: Array<{ status: string; code?: string; operationId?: string; handlerId?: string }> }
  const row = status.results[0]
  assert.equal(row.status, 'denied', 'status no longer promises a handler to an identity that cannot run the compensation')
  assert.equal(row.code, 'gate.role_denied')
  assert.equal(row.operationId, undefined, 'a permission refusal carries no operation facts')
  assert.equal(row.handlerId, undefined)
  const preview = (await previewUndo({ sourceSeq: seq }, f1.identity)) as UndoPreview
  assert.equal(preview.status, 'denied')
  assert.equal(preview.blockers[0].code, 'gate.role_denied')
  // the verdict is identity-judged, not assembly-wide: the entitled role still reads the same operation
  const entitled = (await undoStatus({ sourceSeqs: [seq] }, f2.auditor)) as { results: Array<{ status: string; operationId?: string }> }
  assert.equal(entitled.results[0].status, 'supported')
  assert.ok(entitled.results[0].operationId)
  storage.close()
})

test('C-R6 a delegation outside the compensation command answers denied·gate.delegation_denied on BOTH paths', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const { seq } = await makeRenamed(f)
  storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-cr6', f.identity.userId, 'Agent', JSON.stringify(['item.note']), new Date(Date.now() - 1000).toISOString(), new Date(Date.now() + 60_000).toISOString())
  const agent: Identity = { ...f.identity, act: 'Agent', delegation: { id: 'del-cr6', name: 'Agent', scopes: ['item.note'] } }
  const status = (await undoStatus({ sourceSeqs: [seq] }, agent)) as { results: Array<{ status: string; code?: string }> }
  assert.equal(status.results[0].status, 'denied')
  assert.equal(status.results[0].code, 'gate.delegation_denied', 'a delegation denial is named as one — not folded into gate.role_denied')
  const preview = (await previewUndo({ sourceSeq: seq }, agent)) as UndoPreview
  assert.equal(preview.status, 'denied')
  assert.equal(preview.blockers[0].code, 'gate.delegation_denied')
  storage.close()
})

test('C-R6 order is fixed: an identity refused by BOTH mayPreview and the compensation command answers with the command denial', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const { seq } = await makeRenamed(f1)
  // an identity the handler's mayPreview refuses while mayRead still passes (revokePreview) — with
  // command access intact the HOOK answers (item.history_denied)…
  f1.revokePreview.add(f1.identity.userId)
  const hookOnly = (await previewUndo({ sourceSeq: seq }, f1.identity)) as UndoPreview
  assert.equal(hookOnly.status, 'denied')
  assert.equal(hookOnly.blockers[0].code, 'item.history_denied')
  // …but under a narrowed role grant BOTH gates would refuse — the kernel's compensation-command
  // check runs FIRST, so the answer names the command denial, never the hook's
  const f2 = await assembleUndoDomain({ storage, renameAllowedRoles: ['auditor'] })
  f2.revokePreview.add(f1.identity.userId)
  const both = (await previewUndo({ sourceSeq: seq }, f1.identity)) as UndoPreview
  assert.equal(both.status, 'denied')
  assert.equal(both.blockers[0].code, 'gate.role_denied', 'the compensation-command check precedes mayPreview — the order is the contract')
  const status = (await undoStatus({ sourceSeqs: [seq] }, f1.identity)) as { results: Array<{ status: string; code?: string }> }
  assert.equal(status.results[0].status, 'denied')
  assert.equal(status.results[0].code, 'gate.role_denied')
  storage.close()
})

// ——— Round 7 (2026-11-13 re-review of 81934c1) — N1/N2/N3 ——
