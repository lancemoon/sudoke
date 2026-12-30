/**
 * Two kernel invariants proven inside the kernel repository (they used to be proven only by an app's
 * policy-test, which pins an old kernel):
 *
 *  I5 — permissions are judged at EXECUTION time, case by case. The identity a request arrives with
 *  is a request-start snapshot; between token verification and execution any of four things can
 *  change, and each must refuse a FRESH execution (not only a redelivery): the delegation is revoked
 *  (or narrowed), the assignment scope is revoked, the role is demoted, the account is deactivated.
 *  One case passing never stands for the others — the scoring rule that motivated this list.
 *  Each refusal must come from the execution-time recheck (the static checks saw the stale snapshot
 *  and passed), write nothing, and leave exactly one record.
 *
 *  I4 — the ledger is never a replay-init target: registering a projector that would wipe the
 *  ledger (events) or the idempotency records fails the assembly, whatever the spelling case.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { executeBatch, executeCommand, registerAppProjector, resetKernelForTests } from '../src/index.js'
import type { Identity } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { contractFor, run } from './review-helpers.js'

const HOUR = 3_600_000

const count = (f: UndoFixture, table: 'events' | 'attempts') => Number((f.storage.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)

/** an item to rename + the ledger counters right after it was created */
async function setup() {
  const f = await assembleUndoDomain()
  const created = await run(f, 'item.create', { name: 'A' })
  const id = (created as { result: { id: string } }).result.id
  return { f, id, ledger0: count(f, 'events'), attempts0: count(f, 'attempts') }
}

/** The common shape of every I5 refusal: the named stage·code, an execution-time reason, no write, one record */
function assertRecheckRefusal(
  ctx: Awaited<ReturnType<typeof setup>>,
  res: Awaited<ReturnType<typeof executeCommand>>,
  expected: { stage: number; code: string },
) {
  assert.equal(res.ok, false)
  if (res.ok) return
  assert.equal(res.stage, expected.stage, res.reason)
  assert.equal(res.code, expected.code, res.reason)
  assert.match(res.reason, /execution time/, 'the refusal comes from the execution-time recheck, not the static checks')
  assert.equal(ctx.f.item(ctx.id)?.name, 'A', 'nothing executed')
  assert.equal(count(ctx.f, 'events'), ctx.ledger0, 'nothing in the ledger, neither an event nor an audit row')
  assert.equal(count(ctx.f, 'attempts'), ctx.attempts0 + 1, 'exactly one record of the refused attempt')
}

const rename = (id: string, toName: string) => ({ id, toName, contract: contractFor('item.rename') })

const withDelegation = (f: UndoFixture, delId: string, scopes: string[]): Identity => {
  f.storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run(delId, f.identity.userId, 'Agent', JSON.stringify(scopes), new Date().toISOString(), new Date(Date.now() + HOUR).toISOString())
  return { ...f.identity, act: 'Agent', delegation: { id: delId, name: 'Agent', scopes } }
}

// ——— I5: the four cases (plus the delegation's two shapes), each on a fresh execution

test('I5 control — the unchanged snapshot executes (the cases below differ ONLY by the mid-flight change)', async () => {
  const ctx = await setup()
  const agent = withDelegation(ctx.f, 'del-ctl', ['item.rename'])
  assert.ok((await executeCommand('item.rename', rename(ctx.id, 'B'), agent)).ok)
  assert.equal(ctx.f.item(ctx.id)?.name, 'B')
  ctx.f.storage.close()
})

test('I5 case 1a — delegation REVOKED after the token was verified: stage 2, nothing written', async () => {
  const ctx = await setup()
  const agent = withDelegation(ctx.f, 'del-rev', ['item.rename'])
  ctx.f.storage.raw.prepare('UPDATE delegations SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), 'del-rev')
  assertRecheckRefusal(ctx, await executeCommand('item.rename', rename(ctx.id, 'B'), agent), { stage: 2, code: 'gate.delegation_denied' })
  ctx.f.storage.close()
})

test('I5 case 1b — delegation NARROWED (still valid, no longer covers the command): stage 2, nothing written', async () => {
  const ctx = await setup()
  const agent = withDelegation(ctx.f, 'del-narrow', ['item.rename'])
  ctx.f.storage.raw.prepare('UPDATE delegations SET scopes = ? WHERE id = ?').run(JSON.stringify(['item.create']), 'del-narrow')
  assertRecheckRefusal(ctx, await executeCommand('item.rename', rename(ctx.id, 'B'), agent), { stage: 2, code: 'gate.delegation_denied' })
  ctx.f.storage.close()
})

test('I5 case 2 — assignment scope REVOKED (role unchanged): stage 3 with the policy code, nothing written', async () => {
  const ctx = await setup()
  // the snapshot still says scopes ['*']; the live policy now assigns a different target only
  ctx.f.liveScopes.splice(0, ctx.f.liveScopes.length, 'some-other-item')
  assertRecheckRefusal(ctx, await executeCommand('item.rename', rename(ctx.id, 'B'), ctx.f.identity), { stage: 3, code: 'policy.denied' })
  ctx.f.storage.close()
})

test('I5 case 3 — role DEMOTED: stage 3 gate.role_denied, nothing written', async () => {
  const ctx = await setup()
  ctx.f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('outsider', ctx.f.identity.userId)
  assertRecheckRefusal(ctx, await executeCommand('item.rename', rename(ctx.id, 'B'), ctx.f.identity), { stage: 3, code: 'gate.role_denied' })
  ctx.f.storage.close()
})

test('I5 case 4 — account DEACTIVATED: stage 3 auth.relogin_required, nothing written', async () => {
  const ctx = await setup()
  ctx.f.storage.raw.prepare('UPDATE users SET status = ? WHERE id = ?').run('deprecated', ctx.f.identity.userId)
  assertRecheckRefusal(ctx, await executeCommand('item.rename', rename(ctx.id, 'B'), ctx.f.identity), { stage: 3, code: 'auth.relogin_required' })
  ctx.f.storage.close()
})

test('I5 — dry-run runs the same recheck: a demoted role is refused, never "validated"', async () => {
  const ctx = await setup()
  ctx.f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('outsider', ctx.f.identity.userId)
  const res = await executeCommand('item.rename', { ...rename(ctx.id, 'B'), dryRun: true }, ctx.f.identity)
  assert.equal(res.ok, false)
  assert.equal(res.ok === false && res.code, 'gate.role_denied')
  ctx.f.storage.close()
})

test('I5 — a batch rechecks every item at execution time: a mid-flight deactivation refuses the whole batch', async () => {
  const ctx = await setup()
  ctx.f.storage.raw.prepare('UPDATE users SET status = ? WHERE id = ?').run('deprecated', ctx.f.identity.userId)
  const res = await executeBatch(
    [
      { name: 'item.create', input: { name: 'C', contract: contractFor('item.create') } },
      { name: 'item.rename', input: rename(ctx.id, 'B') },
    ],
    ctx.f.identity,
  )
  assert.equal(res.ok, false)
  assert.equal(res.ok === false && res.code, 'auth.relogin_required')
  assert.equal(count(ctx.f, 'events'), ctx.ledger0, 'no item of the batch landed')
  assert.equal(ctx.f.item(ctx.id)?.name, 'A')
  ctx.f.storage.close()
})

// ——— I4: the ledger is never a replay-init target

const projectorWith = (initTables: string[], preservedTables: Array<{ table: string; reason: string }> = []) => () =>
  registerAppProjector({ initTables, preservedTables, rules: () => {} })

test('I4 — events and idempotency can never be replay-init targets, in any spelling case', () => {
  for (const t of ['events', 'EVENTS', 'Events', 'idempotency', 'Idempotency', 'IDEMPOTENCY']) {
    resetKernelForTests()
    assert.throws(projectorWith(['items', t]), /cannot be a replay-init target/, t)
  }
})

test('I4 — init targets are plain table names, unique case-insensitively, and never also preserved', () => {
  resetKernelForTests()
  assert.throws(projectorWith(['items; DROP TABLE events']), /Invalid init table name/)
  resetKernelForTests()
  assert.throws(projectorWith(['items', 'ITEMS']), /collide case-insensitively/)
  resetKernelForTests()
  assert.throws(projectorWith(['items'], [{ table: 'Items', reason: 'x' }]), /both init and preserved/)
  resetKernelForTests()
  assert.doesNotThrow(projectorWith(['items'], [{ table: 'settings', reason: 'operator-managed' }]), 'the valid control registers')
})

// ——— I4 with schemas: qualified projection tables (kernel tables in their own schema)

/** Seals a minimal assembly whose storage declares (or not) a kernel schema — the table-name contract
 * needs both the projector and the engine, so its second half is judged at the seal */
async function sealWithProjector(kernelSchema: string | undefined, initTables: string[], preservedTables: Array<{ table: string; reason: string }> = []) {
  const { memoryStorage } = await import('./memory-storage.js')
  const { registerStorage, catalogConsistencyErrors } = await import('../src/index.js')
  resetKernelForTests()
  registerStorage({ ...memoryStorage(), ...(kernelSchema !== undefined ? { kernelSchema } : {}) })
  registerAppProjector({ initTables, preservedTables, rules: () => {} })
  return catalogConsistencyErrors()
}

test('I4 — schema.table is a valid init/preserved name; each part is a plain identifier', () => {
  resetKernelForTests()
  assert.doesNotThrow(projectorWith(['public.items', 'reporting.daily_totals'], [{ table: 'public.settings', reason: 'operator-managed' }]))
  for (const bad of ['a.b.c', '.items', 'public.', 'public.items; DROP TABLE x', '"public".items', 'public. items']) {
    resetKernelForTests()
    assert.throws(projectorWith([bad]), /Invalid init table name/, bad)
    resetKernelForTests()
    assert.throws(projectorWith([], [{ table: bad, reason: 'x' }]), /Invalid preserved table name/, bad)
  }
  resetKernelForTests()
  assert.throws(projectorWith(['public.items', 'PUBLIC.Items']), /collide case-insensitively/)
  resetKernelForTests()
  assert.throws(projectorWith(['public.items'], [{ table: 'Public.Items', reason: 'x' }]), /both init and preserved/)
})

test('I4 — the kernel tables stay protected under a qualified spelling; same-named tables in OTHER schemas are the app\'s', async () => {
  // the kernel's own ledger / idempotency, spelled with the kernel schema — refused at the seal, any case
  for (const t of ['sudoke.events', 'SUDOKE.Events', 'sudoke.idempotency']) {
    const errors = await sealWithProjector('sudoke', ['public.items', t])
    assert.ok(errors.some((e) => /cannot be a replay-init target/.test(e)), `${t}: ${JSON.stringify(errors)}`)
  }
  // an app table that merely shares the name, in the app's schema — allowed
  const fine = await sealWithProjector('sudoke', ['public.items', 'public.events'])
  assert.deepEqual(fine.filter((e) => /replay-init|schema-qualified|same table/.test(e)), [])
  // a bare name and its kernel-schema twin are one table
  const twice = await sealWithProjector('sudoke', ['items', 'sudoke.items'])
  assert.ok(twice.some((e) => /name the same table twice/.test(e)), JSON.stringify(twice))
  const both = await sealWithProjector('sudoke', ['items'], [{ table: 'sudoke.items', reason: 'x' }])
  assert.ok(both.some((e) => /both init and preserved/.test(e)), JSON.stringify(both))
})

test('I4 — an engine without schemas refuses schema-qualified projection tables at the seal, and again at replay', async () => {
  const errors = await sealWithProjector(undefined, ['public.items'])
  assert.ok(errors.some((e) => /schema-qualified, but the registered storage engine declares no kernel schema/.test(e)), JSON.stringify(errors))
  const { rebuildProjections } = await import('../src/index.js')
  await assert.rejects(() => rebuildProjections(), /Replay refused — the projector's table declarations are inconsistent/)
  // bare names on the same engine are untouched by any of this
  const bare = await sealWithProjector(undefined, ['items'])
  assert.deepEqual(bare.filter((e) => /schema-qualified|replay-init/.test(e)), [])
})
