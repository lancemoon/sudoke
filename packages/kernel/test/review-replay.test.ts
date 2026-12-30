/**
 * Redelivery-rights regressions — a stored success replays only when the CURRENT identity re-proves
 * what the RECORDED material granted: role, allowedRoles, delegation scope, assignment scopes and
 * policy targets — across single, batch and undo paths. Migrated from review-regressions.test.ts
 * (review rounds P1–REX1); titles keep their review IDs.
 */
import test from 'node:test'
import { z } from 'zod'
import assert from 'node:assert/strict'
import {
  registerCommand,
  registerEventContracts,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  sealRegistries,
  registerUndoPolicies,
  PROTOCOL_VERSION,
  commandRevisionOf,
  executeBatch,
  executeCommand,
  executeUndo,
  previewUndo,
} from '../src/index.js'
import type { Identity, UndoPreview } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { lastDomainSeq, contractFor, run, makeRenamed } from './review-helpers.js'
import { ensureUser, registerAccounts } from './accounts.js'

test('P1-4 undo redelivery: a role-downgraded caller never receives the stored result', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const p = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  const done = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'rights-1' }, f.identity)
  assert.ok(done.ok)
  f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('auditor', f.identity.userId)
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'rights-1' }, f.identity)
  assert.equal(resend.ok, false, 'a redelivery is a fresh READ — the stored result is not returned to a downgraded role')
  assert.equal(resend.code, 'gate.role_denied')
  f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('clerk', f.identity.userId)
  // restored rights → the redelivery returns the stored result as before
  const again = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'rights-1' }, f.identity)
  assert.ok(again.ok && again.replayed)
  f.storage.close()
})

test('P1-4 undo redelivery: a deactivated account receives nothing', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const p = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'rights-2' }, f.identity)).ok)
  f.storage.raw.prepare('UPDATE users SET status = ? WHERE id = ?').run('deprecated', f.identity.userId)
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'rights-2' }, f.identity)
  assert.equal(resend.ok, false)
  assert.equal(resend.code, 'auth.relogin_required')
  f.storage.close()
})

test('P1-4 removed-command redelivery: an inactive account is refused before the stored result', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const sent = { name: 'gone', requestKey: 'gone-2', contract: contractFor('item.create') }
  assert.ok((await executeCommand('item.create', sent, f1.identity)).ok)
  const f2 = await assembleUndoDomain({ storage, omit: ['item.create'] })
  // active account → the stored result still returns (unchanged behavior)
  const ok = await executeCommand('item.create', sent, f2.identity)
  assert.ok(ok.ok && ok.replayed)
  // deactivated → refused; the provenance is never handed to a dead account
  storage.raw.prepare('UPDATE users SET status = ? WHERE id = ?').run('deprecated', f2.identity.userId)
  const refused = await executeCommand('item.create', sent, f2.identity)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'auth.relogin_required')
  storage.close()
})

// ——— P2-5 / P2-6 / P2-7 ———

test('P2-7: a replayed result states WHICH contract produced it — and pre-tracking rows say unknown', async () => {
  const f = await assembleUndoDomain()
  const sent = { name: 'origin', requestKey: 'origin-1', contract: contractFor('item.create') }
  const first = await executeCommand('item.create', sent, f.identity)
  assert.ok(first.ok)
  const storedRevision = commandRevisionOf('item.create')
  const replay = await executeCommand('item.create', sent, f.identity)
  assert.ok(replay.ok && replay.replayed)
  assert.equal(replay.meta!.commandRevision, storedRevision)
  assert.equal((replay.producedBy as { commandName?: string }).commandName, 'item.create')
  assert.equal((replay.producedBy as { commandRevision?: string }).commandRevision, storedRevision, 'the producer contract travels with the stored result')
  assert.equal((replay.producedBy as { protocolVersion?: string }).protocolVersion, PROTOCOL_VERSION)

  // a row older than producer tracking carries no rights material — the replay verdict is UNPROVABLE
  // and refuses (the single regime re-proves recorded rights on every redelivery; {unknown:true} was
  // a compat-era answer that could not re-prove anything)
  const result = await f.storage.findIdempotency(f.identity.userId, '', 'item.create', 'origin-1')
  const stripped = JSON.stringify({ result: (JSON.parse(result!.resultJson) as { result: unknown }).result, events: ['item.created'] })
  f.storage.raw.prepare('UPDATE idempotency SET result_json = ? WHERE subject_id = ? AND command = ? AND request_key = ?').run(
    stripped, f.identity.userId, 'item.create', 'origin-1',
  )
  const old = await executeCommand('item.create', sent, f.identity)
  assert.equal(old.ok, false, 'a row without producer material never re-proves — refused, never read as unrestricted')
  assert.equal((old as { code?: string }).code, 'gate.role_denied')
  f.storage.close()
})

// ——— Round 2 (2026-11-13 second review) ———

test('R2-1 redelivery: a mayPreview refusal under an ARBITRARY code (access.revoked) withholds the stored result', async () => {
  const f = await assembleUndoDomain()
  const { seq } = await makeRenamed(f)
  const p = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-1' }, f.identity)).ok)
  // revoke history reading with a code that carries NO permission-looking suffix
  f.revokeHistory.add(f.identity.userId)
  const blocked = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.equal(blocked.status, 'denied')
  assert.equal(blocked.blockers[0].code, 'access.revoked')
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-1' }, f.identity)
  assert.equal(resend.ok, false, 'the verdict is structural (the refusal came from the permission step), not code spelling')
  assert.equal(resend.code, 'access.revoked')
  f.revokeHistory.delete(f.identity.userId)
  const restored = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-1' }, f.identity)
  assert.ok(restored.ok && restored.replayed, 'revocation lifted — the redelivery returns again')
  f.storage.close()
})

test('R2-1 redelivery: a policy refusal on the compensation target (stage 3, business code) withholds the stored result', async () => {
  const f = await assembleUndoDomain()
  const { id, seq } = await makeRenamed(f)
  const p = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-1b' }, f.identity)).ok)
  f.deny.add(id) // the compensation target is now policy-denied — already_undone path judges by the envelope
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-1b' }, f.identity)
  assert.equal(resend.ok, false)
  assert.equal(resend.code, 'item.target_denied')
  f.storage.close()
})

test('R2-2 removed command: a role that moved (still an active account) never receives the stored result', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const sent = { name: 'gone', requestKey: 'r2-2', contract: contractFor('item.create') }
  assert.ok((await executeCommand('item.create', sent, f1.identity)).ok)
  const f2 = await assembleUndoDomain({ storage, omit: ['item.create'] })
  // active account, SAME role → the recorded rights still match → returns
  assert.ok(((await executeCommand('item.create', sent, f2.identity)) as { replayed?: boolean }).replayed)
  // active account, DIFFERENT role → no material can re-prove the rights for a removed command
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('outsider', f2.identity.userId)
  const refused = await executeCommand('item.create', sent, f2.identity)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'gate.role_denied')
  // a row older than role tracking (no recorded role) is equally unprovable
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('clerk', f2.identity.userId)
  const row = await storage.findIdempotency(f2.identity.userId, '', 'item.create', 'r2-2')
  const noRole = JSON.stringify({ ...(JSON.parse(row!.resultJson) as Record<string, unknown>), producer: { commandName: 'item.create' } })
  storage.raw.prepare('UPDATE idempotency SET result_json = ? WHERE subject_id = ? AND command = ? AND request_key = ?').run(
    noRole, f2.identity.userId, 'item.create', 'r2-2',
  )
  const old = await executeCommand('item.create', sent, f2.identity)
  assert.equal(old.ok, false)
  assert.equal(old.code, 'gate.role_denied')
  storage.close()
})

test('R2-2 undo redelivery: a narrowed grant on the compensation command refuses the stored result (no material that still holds)', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f1, 'item.rename', { id, toName: 'B' })
  const seq = Number((storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' ORDER BY seq DESC LIMIT 1").get() as { seq: number }).seq)
  const p = (await previewUndo({ sourceSeq: seq }, f1.identity)) as UndoPreview
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-2b' }, f1.identity)).ok)
  // 0.6.0: REMOVING the compensation command is an unbootable assembly (the handler's declaration
  // dangles — see the P1-3 boot test); the legal equivalent of "the material no longer holds" is a
  // narrowed role grant on the still-registered command. The stored compensation's envelope is
  // re-judged against the CURRENT definition and the result is refused, never handed out.
  const f2 = await assembleUndoDomain({ storage, renameAllowedRoles: ['outsider'] })
  void f2
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r2-2b' }, f1.identity)
  assert.equal(resend.ok, false, 'no rights material that still holds → the stored result is refused, never handed out')
  assert.equal(resend.code, 'gate.role_denied')
  storage.close()
})

// ——— 0.6.1 follow-up — a stored compensation re-proves on its envelope, whatever the policy became ———

test('R5-1 undo redelivery after the policy went unavailable: the stored compensation is re-proven — the repro no longer replays', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f1, 'item.rename', { id, toName: 'B' })
  const seq = lastDomainSeq(f1)
  const p = (await previewUndo({ sourceSeq: seq }, f1.identity)) as UndoPreview
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r5-1' }, f1.identity)).ok)
  // re-assemble WITHOUT the compensation command: the handler retires, the renamed policy flips
  // unavailable — the stored compensation's envelope names a command that no longer exists
  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  void f2
  // rights material gone → unprovable for EVERY caller, the current role included (restores the
  // removed-compensation-command redelivery refusal R2-2 used to carry)
  const asIs = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r5-1' }, f1.identity)
  assert.equal(asIs.ok, false)
  assert.equal(asIs.code, 'gate.unknown_command')
  // the repro: the SAME assembly with the role moved — previously answered ok:true replayed because
  // the unavailable consensus answered before the envelope re-proof could run
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('auditor', f1.identity.userId)
  const moved = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r5-1' }, f1.identity)
  assert.equal(moved.ok, false, 'a moved role never receives the stored result — whatever the policy became')
  assert.equal(moved.code, 'gate.unknown_command')
  // material intact again (policy supported, role restored): the re-proof passes and the stored
  // result is returned — the redelivery is a fresh read, not a re-run
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('clerk', f1.identity.userId)
  const f3 = await assembleUndoDomain({ storage })
  void f3
  const back = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r5-1' }, f1.identity)
  assert.ok(back.ok && (back as { replayed?: boolean }).replayed, 'rights still provable — the stored result returns')
  storage.close()
})

test('R5-2 undo redelivery, removed compensation command + a target the policy now denies: refused', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f1, 'item.rename', { id, toName: 'B' })
  const seq = lastDomainSeq(f1)
  const p = (await previewUndo({ sourceSeq: seq }, f1.identity)) as UndoPreview
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r5-2' }, f1.identity)).ok)
  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  f2.deny.add(id) // the compensation target is now policy-denied too
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'r5-2' }, f1.identity)
  assert.equal(resend.ok, false, 'the envelope names a removed command — unprovable, whatever the target says')
  assert.equal(resend.code, 'gate.unknown_command')
  storage.close()
})

test('R3-1 removed command, SAME role: a target the policy now denies withholds the stored result', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const sent = { id, toName: 'B', requestKey: 'r3-1', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', sent, f1.identity)).ok)
  // the recorded envelope target is the normalized targetOf result — not a guess from the aggregate
  const rows = await storage.domainRows()
  const stamped = JSON.parse(rows.find((r) => r.type === 'item.renamed')!.meta!)
  assert.equal(stamped.policyTarget, id, 'the envelope carries the authorized target')

  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  f2.deny.add(id) // same role (clerk), the target alone is now policy-denied
  const resend = await executeCommand('item.rename', sent, f1.identity)
  assert.equal(resend.ok, false, 'role equality does not prove target rights — the recorded rights material decides')
  assert.equal(resend.code, 'item.target_denied')
  f2.deny.delete(id)
  const allowed = await executeCommand('item.rename', sent, f1.identity)
  assert.ok(allowed.ok && allowed.replayed, 'rights intact again — the stored result returns')
  storage.close()
})

test('R3-1 removed command, delegated execution: revoking the delegation refuses the redelivery', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-1', f1.identity.userId, 'Agent', JSON.stringify(['item.rename']), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString())
  const agent: typeof f1.identity = { ...f1.identity, act: 'agent', delegation: { id: 'del-1', name: 'Agent', scopes: ['item.rename'] } }
  const sent = { id, toName: 'B', requestKey: 'r3-1b', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', sent, agent)).ok, 'the delegation covers item.rename — executes')
  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  void f2
  storage.raw.prepare('UPDATE delegations SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), 'del-1')
  const resend = await executeCommand('item.rename', sent, agent)
  assert.equal(resend.ok, false, 'a revoked delegation invalidates the identity itself — nothing is returned')
  assert.equal(resend.code, 'auth.relogin_required')
  storage.close()
})

test('R4-1 removed command under a NARROWED delegation (still valid): the redelivery is refused', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-r4', f1.identity.userId, 'Agent', JSON.stringify(['item.rename']), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString())
  const agent: typeof f1.identity = { ...f1.identity, act: 'agent', delegation: { id: 'del-r4', name: 'Agent', scopes: ['item.rename'] } }
  const sent = { id, toName: 'B', requestKey: 'r4-1', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', sent, agent)).ok)
  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  void f2
  // the delegation STAYS VALID — only its command range narrows
  storage.raw.prepare('UPDATE delegations SET scopes = ? WHERE id = ?').run(JSON.stringify(['item.noted']), 'del-r4')
  const narrowed: typeof agent = { ...agent, delegation: { ...agent.delegation!, scopes: ['item.noted'] } }
  const resend = await executeCommand('item.rename', sent, narrowed)
  assert.equal(resend.ok, false, 'a valid-but-narrowed delegation no longer covers the command×target')
  assert.equal(resend.code, 'gate.delegation_denied')
  storage.close()
})

test('R4-1 a row with a role but NO rights material is unprovable — refused, never read as unrestricted', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const sent = { id, toName: 'B', requestKey: 'r4-1b', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', sent, f1.identity)).ok)
  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  f2.deny.add(id) // the current policy refuses this target — a scoped command whose rights went unrecorded
  const row = await storage.findIdempotency(f1.identity.userId, '', 'item.rename', 'r4-1b')
  const parsed = JSON.parse(row!.resultJson) as { result: unknown; events: string[]; producer: Record<string, unknown> }
  parsed.producer = (({ commandName, commandVersion, commandRevision, protocolVersion, role }) => ({ commandName, commandVersion, commandRevision, protocolVersion, role }))(parsed.producer as never)
  storage.raw.prepare('UPDATE idempotency SET result_json = ? WHERE subject_id = ? AND command = ? AND request_key = ?').run(
    JSON.stringify(parsed), f1.identity.userId, 'item.rename', 'r4-1b',
  )
  const resend = await executeCommand('item.rename', sent, f1.identity)
  assert.equal(resend.ok, false, 'absence of rights material is unprovable — not "no restriction"')
  assert.equal(resend.code, 'policy.denied')
  storage.close()
})

test('C-F03 a STILL-REGISTERED command redelivery re-proves the recorded target — a revoked target is refused', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const sent = { id, toName: 'B', requestKey: 'c3', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', sent, f.identity)).ok)
  f.deny.add(id)
  const fresh = await executeCommand('item.rename', { ...sent, requestKey: 'c3b' }, f.identity)
  assert.equal(fresh.ok, false)
  assert.equal((fresh as { code?: string }).code, 'item.target_denied')
  const resend = await executeCommand('item.rename', sent, f.identity)
  assert.equal(resend.ok, false, 'a redelivery is a fresh READ — the recorded target is re-proved')
  assert.equal((resend as { code?: string }).code, 'item.target_denied')
  storage.close()
})

test('C-F03 a batch redelivery re-proves EVERY item — a revoked target refuses the whole replay, and a stored batch with per-item material replays cleanly', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const items = [{ name: 'item.rename', input: { id, toName: 'B', contract: contractFor('item.rename') } }]
  assert.ok((await executeBatch(items, f.identity, 'b1')).ok)
  // a clean redelivery replays — per-item material was preserved
  const clean = await executeBatch(items, f.identity, 'b1')
  assert.equal(clean.ok, true)
  assert.equal((clean as { replayed?: boolean }).replayed, true)
  // the target is revoked afterwards — the redelivery is refused with the item-indexed refusal
  f.deny.add(id)
  const refused = await executeBatch(items, f.identity, 'b1')
  assert.equal(refused.ok, false)
  assert.equal((refused as { code?: string }).code, 'item.target_denied')
  storage.close()
})

test('C-F03 a batch whose command was REMOVED and whose author was demoted is refused — never the previous result', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const items = [{ name: 'item.rename', input: { id, toName: 'B', contract: contractFor('item.rename') } }]
  assert.ok((await executeBatch(items, f1.identity, 'b2')).ok)
  const f2 = await assembleUndoDomain({ storage, omit: ['item.rename'] })
  void f2
  // the AUTHOR (same user) is demoted to outsider — the recorded per-item role no longer matches
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('outsider', f1.identity.userId)
  const demoted: typeof f1.identity = { ...f1.identity, role: 'outsider' }
  const resend = await executeBatch(items, demoted, 'b2')
  assert.equal(resend.ok, false, 'a removed command and a demoted author are unprovable — the stored batch is refused')
  assert.equal((resend as { code?: string }).code, 'gate.role_denied')
  storage.close()
})

test('C-F03 a stored batch predating per-item rights tracking is unprovable — refused as a whole', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const items = [{ name: 'item.rename', input: { id, toName: 'B', contract: contractFor('item.rename') } }]
  assert.ok((await executeBatch(items, f.identity, 'b3')).ok)
  // strip the per-item material — the row looks like one written before per-item tracking existed
  const row = await storage.findIdempotency(f.identity.userId, '', 'batch', 'b3')
  const parsed = JSON.parse(row!.resultJson) as { producer: Record<string, unknown> }
  const { items: _stripped, ...legacy } = parsed.producer as { items?: unknown }
  void _stripped
  parsed.producer = legacy
  storage.raw.prepare('UPDATE idempotency SET result_json = ? WHERE subject_id = ? AND command = ? AND request_key = ?').run(
    JSON.stringify(parsed), f.identity.userId, 'batch', 'b3',
  )
  const resend = await executeBatch(items, f.identity, 'b3')
  assert.equal(resend.ok, false)
  assert.equal((resend as { code?: string }).code, 'policy.denied')
  assert.match((resend as { reason?: string }).reason ?? '', /predates per-item rights tracking/)
  storage.close()
})

test('C-F07 an undo redelivery under a delegation whose target field differs from the aggregate id REPLAYS (recorded policyTarget decides)', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage, restoreInputUses: 'nodeId' })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.delete', { id })
  // a delegation scoped to exactly this restore target — the compensation input field is nodeId
  storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-c7', f.identity.userId, 'Agent', JSON.stringify([`item.restore:${id}`]), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString())
  const agent: typeof f.identity = { ...f.identity, act: 'Agent', delegation: { id: 'del-c7', name: 'Agent', scopes: [`item.restore:${id}`] } }
  const seq = lastDomainSeq(f) // the SOURCE operation's anchor — fixed for preview·execute·redelivery alike
  const preview = await previewUndo({ sourceSeq: seq }, agent)
  assert.equal((preview as { status?: string }).status, 'available')
  const undone = await executeUndo({ sourceSeq: seq, expectedPlanHash: (preview as { planHash?: string }).planHash!, requestKey: 'u-c7' }, agent)
  assert.equal(undone.ok, true)
  // the redelivery re-proves the RECORDED target — a synthetic {id: aggregate_id} input would extract
  // nothing from targetOf(nodeId) and falsely deny the delegation
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: (preview as { planHash?: string }).planHash!, requestKey: 'u-c7' }, agent)
  assert.equal(resend.ok, true, 'a legitimate redelivery under an intact delegation replays')
  assert.equal((resend as { replayed?: boolean }).replayed, true)
  storage.close()
})

// ——— Round 5 — Group 3: what a successful undo must record ——

test('C-R1 a redelivery re-proves the CURRENT assignment scopes — a mid-flight scope revocation refuses the replay', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const sent = { id, toName: 'B', requestKey: 'r1-k', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', sent, f.identity)).ok)
  // the assignment is revoked AFTER the success — scopesFor now answers []
  f.liveScopes.splice(0, f.liveScopes.length)
  const fresh = await executeCommand('item.rename', { ...sent, requestKey: 'r1-k2' }, f.identity)
  assert.equal(fresh.ok, false, 'a new request is refused by the refreshed scopes')
  assert.equal((fresh as { code?: string }).code, 'policy.denied')
  const resend = await executeCommand('item.rename', sent, f.identity)
  assert.equal(resend.ok, false, 'the replay is a fresh READ — the request-start scopes never carry it')
  assert.equal((resend as { code?: string }).code, 'policy.denied')
  storage.close()
})

test('C-R3 a stored-success redelivery whose target FIELD moved replays — recorded rights decide, never today\'s targetOf on the resent raw input', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage, restoreInputUses: 'nodeId' })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f1, 'item.delete', { id })
  storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-r3', f1.identity.userId, 'Agent', JSON.stringify([`item.restore:${id}`]), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString())
  const agent: typeof f1.identity = { ...f1.identity, act: 'Agent', delegation: { id: 'del-r3', name: 'Agent', scopes: [`item.restore:${id}`] } }
  // the caller's contract view while the nodeId field is still current — resent verbatim below
  const sent = { nodeId: id, name: 'A', requestKey: 'r3-k', contract: contractFor('item.restore') }
  assert.ok((await executeCommand('item.restore', sent, agent)).ok)
  // the contract moves: the target field is now `id` — today's targetOf would extract NOTHING from the resent raw input
  const f2 = await assembleUndoDomain({ storage, restoreInputUses: 'id' })
  void f2
  const resend = await executeCommand('item.restore', sent, agent)
  assert.equal(resend.ok, true, 'the stored rights material decides the redelivery — the delegation still covers command×target')
  assert.equal((resend as { replayed?: boolean }).replayed, true)
  // a NEW request under the current definition works through the new field
  const createdB = await run(f2, 'item.create', { name: 'B' })
  const idB = (createdB as { result: { id: string } }).result.id
  await run(f2, 'item.delete', { id: idB })
  storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('del-r3b', f2.identity.userId, 'Agent', JSON.stringify([`item.restore:${idB}`]), new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString())
  const agentB: typeof f2.identity = { ...f2.identity, act: 'Agent', delegation: { id: 'del-r3b', name: 'Agent', scopes: [`item.restore:${idB}`] } }
  const fresh = await executeCommand('item.restore', { id: idB, name: 'B', requestKey: 'r3-k2', contract: contractFor('item.restore') }, agentB)
  assert.equal(fresh.ok, true)
  storage.close()
})

test('C-N1 a role grant revoked on the DEFINITION refuses the redelivery too — single and batch, no stored result', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const created = await run(f1, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  const single = { id, toName: 'B', requestKey: 'n1-s', contract: contractFor('item.rename') }
  assert.ok((await executeCommand('item.rename', single, f1.identity)).ok)
  const batchItems = [{ name: 'item.rename', input: { id, toName: 'C', contract: contractFor('item.rename') } }]
  assert.ok((await executeBatch(batchItems, f1.identity, 'n1-b')).ok)
  // the ACCOUNT role stays 'clerk' — only the DEFINITION narrows its allowedRoles
  const f2 = await assembleUndoDomain({ storage, renameAllowedRoles: ['other'] })
  void f2
  const fresh = await executeCommand('item.rename', { id, toName: 'D', requestKey: 'n1-s2', contract: contractFor('item.rename') }, f1.identity)
  assert.equal(fresh.ok, false)
  assert.equal((fresh as { code?: string }).code, 'gate.role_denied')
  const single2 = await executeCommand('item.rename', single, f1.identity)
  assert.equal(single2.ok, false, 'a redelivery respects the CURRENT permission set — the live definition grants the role or not')
  assert.equal((single2 as { code?: string }).code, 'gate.role_denied')
  assert.equal((single2 as { result?: unknown }).result, undefined, 'the refusal carries no stored result')
  const batch2 = await executeBatch(batchItems, f1.identity, 'n1-b')
  assert.equal(batch2.ok, false)
  assert.equal((batch2 as { code?: string }).code, 'gate.role_denied')
  assert.equal((batch2 as { results?: unknown }).results, undefined)
  storage.close()
})

test('C-N2 an undo redelivery re-proves the CURRENT assignment scopes — a mid-flight revocation refuses the replay', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.delete', { id })
  const seq = lastDomainSeq(f)
  const preview = (await previewUndo({ sourceSeq: seq }, f.identity)) as { planHash?: string }
  const undone = await executeUndo({ sourceSeq: seq, expectedPlanHash: preview.planHash!, requestKey: 'n2-k' }, f.identity)
  assert.equal(undone.ok, true)
  // the assignment is revoked AFTER the undo success — the redelivery must refuse like a new read
  f.liveScopes.splice(0, f.liveScopes.length)
  const resend = await executeUndo({ sourceSeq: seq, expectedPlanHash: preview.planHash!, requestKey: 'n2-k' }, f.identity)
  assert.equal(resend.ok, false, 'the undo redelivery judges with live assignments, not the request-start copy')
  assert.equal((resend as { code?: string }).code, 'policy.denied')
  storage.close()
})

// ——— Refactor review F1 — path-distinct recovery on policy refusals ———

test('C-F1 a redelivery keeps the ERROR-CODE recovery guidance, a fresh execution carries the POLICY\'s — single·batch·undo, string·object', async () => {
  // the policy denies the target with a recovery hint attached — the two eras of this path must
  // stay distinct: replay verdicts never adopt the policy's momentary hint (the error-code
  // definition's default stands), fresh executions propagate it
  const f = await assembleUndoDomain({ denyRefusal: { code: 'policy.denied', recovery: 'refresh' } })
  const { id, seq } = await makeRenamed(f)
  const p = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
  const rename = (toName: string, requestKey?: string) =>
    ({ id, toName, ...(requestKey ? { requestKey } : {}), contract: contractFor('item.rename') })
  const recoveryOf = (r: unknown) => ((r as { recovery?: { action?: string } }).recovery?.action)

  // the three successes are stored BEFORE the denial — every resend below is a REPLAY verdict
  // (the undo comes FIRST: a later same-field rename would hard-block its plan)
  assert.ok((await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'f1-undo' }, f.identity)).ok)
  assert.ok((await executeCommand('item.rename', rename('C', 'f1-single'), f.identity)).ok)
  assert.ok((await executeBatch([{ name: 'item.rename', input: rename('E') }], f.identity, 'f1-batch')).ok)

  // the denial — every path must now re-prove the target and refuse
  f.deny.add(id)
  const single = await executeCommand('item.rename', rename('C', 'f1-single'), f.identity)
  assert.equal(single.ok, false)
  assert.equal(single.code, 'policy.denied')
  assert.equal(recoveryOf(single), 'stop', 'single redelivery: the error-code default guidance, never the policy hint')

  const batch = await executeBatch([{ name: 'item.rename', input: rename('E') }], f.identity, 'f1-batch')
  assert.equal(batch.ok, false)
  assert.equal(batch.code, 'policy.denied')
  assert.equal(recoveryOf(batch), 'stop', 'batch redelivery: the same verdict per item')

  const undo = await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash!, requestKey: 'f1-undo' }, f.identity)
  assert.equal(undo.ok, false)
  assert.equal(undo.code, 'policy.denied')
  assert.equal(recoveryOf(undo), 'stop', 'undo redelivery (already_undone branch): the same rule')

  // the contrast: a FRESH execution under the same policy propagates the hint (the fresh-path
  // mapper always did — this is what the replay paths must NOT copy)
  const fresh = await executeCommand('item.rename', rename('D', 'f1-fresh'), f.identity)
  assert.equal(fresh.ok, false)
  assert.equal(fresh.code, 'policy.denied')
  assert.equal(recoveryOf(fresh), 'refresh', 'a fresh execution carries the policy\'s own guidance')

  // a STRING policy refusal — identical on both paths (policy.denied; the hint is never attached at the throw site)
  const fStr = await assembleUndoDomain({ storage: f.storage, denyRefusal: { asString: true } })
  fStr.deny.add(id)
  const stringRefused = await executeCommand('item.rename', rename('C', 'f1-single'), fStr.identity)
  assert.equal(stringRefused.ok, false)
  assert.equal(stringRefused.code, 'policy.denied')
  assert.equal(recoveryOf(stringRefused), 'stop')
  f.storage.close()
})

// ——— Single-regime review F1 — the SECOND idempotency lookup re-proves rights too ———

/** Parks the FIRST authorize call — request A waits inside the static checks while a concurrent
 * same-key request B commits and stores the idempotency row A will find on its second lookup */
function parkingPolicy() {
  let releaseA!: () => void
  const parkedA = new Promise<void>((r) => (releaseA = r))
  let aEntered = false
  let parkNext = true
  const policy = {
    scopesFor: async () => ['*'],
    authorize: async () => {
      if (parkNext) {
        parkNext = false
        aEntered = true
        await parkedA
      }
      return null
    },
    delegationCovers: async () => false,
  }
  return { policy, releaseA, entered: () => aEntered }
}

async function assembleRaceDomain(storage: import('./sqlite-operation-storage.js').SqliteOperationStorage) {
  const { registerAppPolicy, registerAppProjector } = await import('../src/index.js')
  resetKernelForTests()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk', 'outsider'])
  registerEventContracts({ 'x.done': z.strictObject({ id: z.string() }) })
  const { policy, releaseA, entered } = parkingPolicy()
  registerAppPolicy(policy)
  registerUndoPolicies({ 'x.done': { kind: 'unavailable', code: 'undo.unavailable', reason: 'not exercised', mayRead: async () => {} } })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => { on('x.done', async () => {}, { writes: [] }) } })
  registerCommand({
    name: 'x.act', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'item', version: '1.0.0',
    input: z.object({ id: z.string() }).strict(), output: z.object({ id: z.string() }), targetOf: (i) => i.id,
    execute: async (i) => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: i.id, payload: { id: i.id } }], result: { id: i.id } }),
  })
  sealRegistries()
  return { releaseA, entered }
}

test('C-SR1 single: a stored hit found by the SECOND lookup still re-proves rights — a mid-flight role revocation withholds the result', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const { releaseA, entered } = await assembleRaceDomain(storage)
  const userId = await ensureUser('sr1@t.dev', 'S', 'clerk')
  const who: Identity = { userId, name: 'S', role: 'clerk', scopes: ['*'] }
  const sent = { id: 'x1', requestKey: 'sr1-1', contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('x.act') ?? '', protocolVersion: PROTOCOL_VERSION } }
  const a = executeCommand('x.act', sent, who) // parks inside the static policy check — nothing stored yet
  while (!entered()) await new Promise((r) => setTimeout(r, 5))
  const b = await executeCommand('x.act', sent, who) // the concurrent same-key request commits and stores
  assert.ok(b.ok, 'B executed once and stored the result')
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('outsider', userId) // the account loses the role mid-flight
  releaseA()
  const ar = await a
  console.log('DEBUG-AR:', JSON.stringify(ar))
  assert.equal(ar.ok, false, 'the hit A finds on its SECOND lookup is a redelivery too — the current rights decide')
  assert.equal((ar as { code?: string }).code, 'gate.role_denied')
  const rows = storage.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain'").get() as { n: number }
  assert.equal(rows.n, 1, 'exactly one execution — the withheld replay never re-ran')
  storage.close()
})

test('C-SR1 batch: a stored batch hit found by the SECOND lookup re-proves every item — the same race, batch-shaped', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const { releaseA, entered } = await assembleRaceDomain(storage)
  const userId = await ensureUser('sr1b@t.dev', 'S', 'clerk')
  const who: Identity = { userId, name: 'S', role: 'clerk', scopes: ['*'] }
  const items = [{ name: 'x.act', input: { id: 'x1', contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('x.act') ?? '', protocolVersion: PROTOCOL_VERSION } } }]
  const a = executeBatch(items, who, 'sr1-b') // parks inside per-item validation — nothing stored yet
  while (!entered()) await new Promise((r) => setTimeout(r, 5))
  const b = await executeBatch(items, who, 'sr1-b') // the concurrent same-key batch commits and stores
  assert.ok(b.ok)
  storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('outsider', userId)
  releaseA()
  const ar = await a
  assert.equal(ar.ok, false, 'the batch hit on the SECOND lookup re-proves every item — the current role decides')
  assert.equal((ar as { code?: string }).code, 'gate.role_denied')
  const rows = storage.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain'").get() as { n: number }
  assert.equal(rows.n, 1, 'exactly one execution')
  storage.close()
})
