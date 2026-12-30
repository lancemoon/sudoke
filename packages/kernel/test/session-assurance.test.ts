/**
 * Externally authenticated identities — the session slot and the declared session-assurance
 * requirement. The same through the tools of an MCP server: packages/mcp.
 *
 * A surface that authenticates callers itself (an external identity provider) hands the kernel an
 * Identity carrying `session.assurance`; a definition may declare `allowedAssurances`. What is pinned:
 *  - the gate refuses a session below the requirement at stage 3 with the stable code
 *    gate.assurance_required (recovery reauthenticate), audited, nothing written — and an identity
 *    with NO session assurance (a login that says nothing about it) never satisfies a declared requirement
 *  - the same declaration hides the command/query from such a session (catalog, visibility) and is
 *    part of the published contract (revision moves when it changes)
 *  - a redelivery is a fresh read: a stored result is not replayed to a weaker session — for a
 *    still-registered command (live declaration) and for a removed one (recorded requirement)
 *  - the session keeps its request-time value through the execution-time identity recheck
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  assuranceAllows,
  buildCatalogDocument,
  commandAccessOf,
  commandContractShape,
  commandRevisionOf,
  currentIdentityOf,
  executeBatch,
  executeCommand,
  executeQuery,
  lookupCommand,
  registerCommand,
  registerQuery,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  viewRevisionOf,
  visibleQueriesFor,
  type Identity,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { registerAccounts } from './accounts.js'
import { assembleVault as assemble, at, contractOf, domainEvents, lastAttempt, lastAudit, run } from './session-fixture.js'

test('SA the gate refuses a session below the declared assurance — stage 3, stable code, reauthenticate, audited, nothing written', async () => {
  const f = await assemble()
  for (const [label, identity] of [['aal1 session', at(f.admin, 'aal1')], ['no session assurance (kernel-issued token)', f.admin]] as const) {
    const res = await run('vault.open', { id: 'v1' }, identity)
    assert.equal(res.ok, false, label)
    if (res.ok) return
    assert.equal(res.stage, 3, label)
    assert.equal(res.stageName, 'policy')
    assert.equal(res.code, 'gate.assurance_required', label)
    assert.deepEqual(res.recovery, { action: 'reauthenticate' }, 'the recovery comes from the registered code')
    assert.match(res.reason, /requires a session assurance of \[aal2\]/)
    assert.equal(lastAttempt(f).result, 'refused')
  }
  assert.equal(lastAttempt(f).subject.assurance, undefined, 'no assurance is invented for a session that carried none')
  assert.equal(domainEvents(f), 0)
  // dry-run is judged the same — never "validated" on a weak session
  const dry = await executeCommand('vault.open', { id: 'v1', dryRun: true, contract: contractOf('vault.open') }, at(f.admin, 'aal1'))
  assert.equal(dry.ok === false && dry.code, 'gate.assurance_required')
  // the role check still speaks first: a non-admin is role-denied whatever their session
  const wrongRole = await run('vault.open', { id: 'v1' }, at(f.user, 'aal2'))
  assert.equal(wrongRole.ok === false && wrongRole.code, 'gate.role_denied')
  f.storage.close()
})

test('SA a session meeting the requirement executes; the audit records the assurance it was judged under; unrelated commands ignore the session', async () => {
  const f = await assemble()
  const ok = await run('vault.open', { id: 'v1' }, at(f.admin, 'aal2'))
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(domainEvents(f), 1)
  assert.equal(lastAudit(f).subject.assurance, 'aal2')
  for (const identity of [f.user, at(f.user, 'aal1'), at(f.admin, 'aal2')]) assert.equal((await run('note.add', { id: `n-${Math.random()}` }, identity)).ok, true)
  // membership only — the kernel knows no ordering: a level the declaration does not list is refused
  const stronger = await run('vault.open', { id: 'v2' }, at(f.admin, 'aal3'))
  assert.equal(stronger.ok === false && stronger.code, 'gate.assurance_required', '"aal3 implies aal2" is the app\'s statement to make — list both')
  // a batch judges every item the same way and rolls back as a whole
  const batch = await executeBatch(
    [
      { name: 'note.add', input: { id: 'in-batch', contract: contractOf('note.add') } },
      { name: 'vault.open', input: { id: 'v3', contract: contractOf('vault.open') } },
    ],
    at(f.admin, 'aal1'),
  )
  assert.equal(batch.ok === false && batch.code, 'gate.assurance_required')
  assert.equal(domainEvents(f), 4, 'the batch wrote nothing')
  f.storage.close()
})

test('SA the session keeps its request-time value through the execution-time identity recheck', async () => {
  const f = await assemble()
  const current = await currentIdentityOf(at(f.admin, 'aal2'))
  assert.deepEqual(current?.session, { assurance: 'aal2' })
  assert.equal((await currentIdentityOf(f.admin))?.session, undefined)
  f.storage.close()
})

test('SA the declaration hides the command and the query from a session below it, and is part of the published contract', async () => {
  const f = await assemble()
  const def = lookupCommand('vault.open')!
  assert.equal(assuranceAllows(def, at(f.admin, 'aal2')), true)
  assert.equal(assuranceAllows(def, at(f.admin, 'aal1')), false)
  assert.equal(assuranceAllows(def, f.admin), false)
  assert.equal(assuranceAllows(lookupCommand('note.add')!, f.user), true)
  assert.deepEqual(commandAccessOf(def, at(f.admin, 'aal2')), { visible: true })
  assert.deepEqual(commandAccessOf(def, at(f.admin, 'aal1')), { visible: false })
  const names = (identity: Identity) => (buildCatalogDocument(identity).commands as Array<{ name: string }>).map((c) => c.name)
  assert.deepEqual(names(at(f.admin, 'aal2')), ['vault.open', 'note.add'])
  assert.deepEqual(names(at(f.admin, 'aal1')), ['note.add'], 'the catalog never promises what the gate will refuse')
  const entry = (buildCatalogDocument(at(f.admin, 'aal2')).commands as Array<{ name: string; allowedAssurances?: string[] }>).find((c) => c.name === 'vault.open')!
  assert.deepEqual(entry.allowedAssurances, ['aal2'], 'published like allowedRoles')
  assert.equal('allowedAssurances' in (buildCatalogDocument(f.user).commands as Array<Record<string, unknown>>)[0], false, 'absent where not declared')
  assert.deepEqual(visibleQueriesFor(at(f.admin, 'aal2')).map((q) => q.name), ['vault.contents', 'notes'])
  assert.deepEqual(visibleQueriesFor(at(f.admin, 'aal1')).map((q) => q.name), ['notes'])
  assert.notEqual(viewRevisionOf(at(f.admin, 'aal1')), viewRevisionOf(at(f.admin, 'aal2')), 'a step-up changes the personal view')
  assert.deepEqual(buildCatalogDocument(at(f.admin, 'aal2')).identity?.session, { assurance: 'aal2' })
  // the contract: declared → in the wrapper; a changed requirement moves the command revision
  assert.deepEqual((commandContractShape(def) as { allowedAssurances?: string[] }).allowedAssurances, ['aal2'])
  assert.equal('allowedAssurances' in (commandContractShape(lookupCommand('note.add')!) as object), false)
  const strict = commandRevisionOf('vault.open')
  const noteRevision = commandRevisionOf('note.add')
  f.storage.close()
  const relaxed = await assemble({ vault: ['aal1', 'aal2'] })
  assert.notEqual(commandRevisionOf('vault.open'), strict, 'callers re-learn the contract when the requirement changes')
  assert.equal(commandRevisionOf('note.add'), noteRevision, 'other commands do not move')
  relaxed.storage.close()
  const none = await assemble({ vault: 'none' })
  assert.notEqual(commandRevisionOf('vault.open'), strict)
  assert.equal((await run('vault.open', { id: 'v1' }, none.admin)).ok, true, 'no declaration — no requirement')
  none.storage.close()
})

test('SA queries enforce the same declaration — query.assurance_required, reauthenticate', async () => {
  const f = await assemble()
  const weak = await executeQuery('vault.contents', {}, at(f.admin, 'aal1'))
  assert.equal(weak.ok, false)
  if (!weak.ok) {
    assert.equal(weak.code, 'query.assurance_required')
    assert.equal(weak.stage, 3)
    assert.deepEqual(weak.recovery, { action: 'reauthenticate' })
  }
  const none = await executeQuery('vault.contents', {}, f.admin)
  assert.equal(none.ok === false && none.code, 'query.assurance_required')
  assert.deepEqual(await executeQuery('vault.contents', {}, at(f.admin, 'aal2')), { ok: true, result: ['gold'] })
  const wrongRole = await executeQuery('vault.contents', {}, at(f.user, 'aal2'))
  assert.equal(wrongRole.ok === false && wrongRole.code, 'query.role_denied', 'role speaks first')
  assert.equal((await executeQuery('notes', {}, f.user)).ok, true)
  f.storage.close()
})

test('SA a redelivery is a fresh read — a stored result is not replayed to a weaker session (live declaration, recorded requirement, tightened since)', async () => {
  const f = await assemble()
  const sent = { id: 'v1', requestKey: 'k1', contract: contractOf('vault.open') }
  const first = await executeCommand('vault.open', { ...sent }, at(f.admin, 'aal2'))
  assert.equal(first.ok, true, JSON.stringify(first))
  // still registered: the same request from an aal1 session is refused, never replayed
  const weak = await executeCommand('vault.open', { ...sent }, at(f.admin, 'aal1'))
  assert.equal(weak.ok === false && weak.code, 'gate.assurance_required', JSON.stringify(weak))
  assert.equal(JSON.stringify(weak).includes('the-combination'), false, 'the stored secret never reaches the weaker session')
  const strong = await executeCommand('vault.open', { ...sent }, at(f.admin, 'aal2'))
  assert.equal(strong.ok && strong.replayed, true, JSON.stringify(strong))
  assert.equal(domainEvents(f), 1)

  // the command REMOVED: only the recorded requirement remains — it still decides
  await assemble({ storage: f.storage, vault: 'removed' })
  const goneWeak = await executeCommand('vault.open', { ...sent }, at(f.admin, 'aal1'))
  assert.equal(goneWeak.ok === false && goneWeak.code, 'gate.assurance_required', JSON.stringify(goneWeak))
  const goneStrong = await executeCommand('vault.open', { ...sent }, at(f.admin, 'aal2'))
  assert.equal(goneStrong.ok && goneStrong.replayed, true, JSON.stringify(goneStrong))

  // produced under NO requirement, the requirement declared afterwards: the live declaration decides
  const g = await assemble({ vault: 'none' })
  const loose = { id: 'v9', requestKey: 'k9', contract: contractOf('vault.open') }
  assert.equal((await executeCommand('vault.open', { ...loose }, g.admin)).ok, true)
  await assemble({ storage: g.storage, vault: ['aal2'] })
  const afterTightening = await executeCommand('vault.open', { ...loose }, at(g.admin, 'aal1'))
  assert.equal(afterTightening.ok === false && afterTightening.code, 'gate.assurance_required')
  f.storage.close()
  g.storage.close()
})

test('SA registration — the declaration is a non-empty list of names and contradicts a public query', async () => {
  resetKernelForTests()
  registerStorage(sqliteOperationStorage())
  registerAccounts()
  registerRoles(['admin'])
  const command = (allowedAssurances: unknown) => () =>
    registerCommand({
      name: 'x.go', description: 'x', example: 'x', allowedRoles: ['admin'], scope: 'none', version: '1.0.0',
      allowedAssurances: allowedAssurances as string[],
      input: z.object({}), output: z.null(), execute: async () => ({ events: [], result: null }),
    })
  for (const bad of [[], [''], ['  '], 'aal2', [1]]) assert.throws(command(bad), /allowedAssurances must be a non-empty list/, JSON.stringify(bad))
  assert.doesNotThrow(command(['aal2']))
  assert.throws(
    () => registerQuery({ name: 'q', description: 'x', callerScoped: false, version: '1.0.0', public: true, allowedAssurances: ['aal2'], output: z.null(), handler: async () => null }),
    /public and allowedAssurances contradict/,
  )
  assert.throws(
    () => registerQuery({ name: 'q2', description: 'x', callerScoped: false, version: '1.0.0', allowedAssurances: [], output: z.null(), handler: async () => null }),
    /allowedAssurances must be a non-empty list/,
  )
})
