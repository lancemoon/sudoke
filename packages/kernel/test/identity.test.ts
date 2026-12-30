/**
 * The identity port — stage 1 (identify) as far as the kernel goes: an id comes in, and what it stands for now goes out. The accounts
 * are somebody else's (registerIdentitySource); the kernel decides what counts as an account in force, whether a delegation is, and that an account
 * that cannot be read is an outage and no verdict. The cases of a stale delegation are taken one by one.
 * How an id is proved (a password, a token) is @sudoke/identity's, and tested there.
 * How a caller that is missing or no longer valid is refused on MCP is @sudoke/mcp's.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { currentIdentityOf, executeCommand, executeQuery, GateError, loadIdentity, refusalShapeOf, type IdentityAccount } from '../src/index.js'
import { accountSource, registerAccounts } from './accounts.js'
import { memoryStorage } from './memory-storage.js'
import { contractFor } from './review-helpers.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'

const HOUR = 3_600_000

const insertDelegation = (f: UndoFixture, d: { id: string; subjectId: string; scopes: string[]; expiresAt?: Date; revokedAt?: Date }) =>
  f.storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(d.id, d.subjectId, 'Agent', JSON.stringify(d.scopes), new Date().toISOString(), (d.expiresAt ?? new Date(Date.now() + HOUR)).toISOString(), d.revokedAt ? d.revokedAt.toISOString() : null)

/** The JSON lines on the standard error while `run` ran */
async function printedBy(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const lines: Array<Record<string, unknown>> = []
  const { error } = console
  console.error = (line: string) => void lines.push(JSON.parse(line))
  try {
    await run()
  } finally {
    console.error = error
  }
  return lines
}

// ——— the port

test('there is one source, it is a function that answers accounts, and it is registered before the seal', async () => {
  kernel.resetKernelForTests()
  for (const wrong of [undefined, null, async () => undefined, {}, { userById: async () => undefined }]) assert.throws(() => kernel.registerIdentitySource(wrong as never), /accountById/)
  await assert.rejects(() => loadIdentity('u'), /No identity source registered/, 'and not "try again": it is a defect of the assembly')
  registerAccounts()
  assert.throws(registerAccounts, /called twice/)
  const f = await assembleUndoDomain()
  assert.throws(registerAccounts, /sealed/)
  f.storage.close()
})

test('the seal asks for a source where somebody has to be identified, and only there', () => {
  const query = (over: object) => ({ name: 'open.hours', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.any(), handler: async () => 'ten to six', ...over })
  const seal = (register: () => void) => {
    kernel.resetKernelForTests()
    kernel.registerStorage(memoryStorage())
    kernel.registerRoles(['clerk'])
    register()
    kernel.sealRegistries()
  }
  assert.throws(() => seal(() => kernel.registerQuery(query({}))), /no identity source \(registerIdentitySource\).*@sudoke\/identity/)
  assert.throws(
    () => seal(() => kernel.registerCommand({ name: 'a.b', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.strictObject({}), output: z.null(), execute: async () => ({ events: [], result: null }) })),
    /no identity source/,
  )
  seal(() => kernel.registerQuery(query({ public: true })))
  assert.ok(kernel.registriesSealed(), 'an assembly of public queries identifies nobody')
})

/** An app whose people sign in somewhere else: the provider's accounts, and a database that knows nothing of them */
async function externalProvider() {
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  const accounts = new Map<string, IdentityAccount>([['google|7', { id: 'google|7', name: 'Mina', role: 'clerk', active: true }]])
  kernel.registerStorage(storage)
  kernel.registerIdentitySource({ accountById: async (id) => accounts.get(id) })
  kernel.registerRoles(['clerk', 'guest'])
  await kernel.db.exec('CREATE TABLE items (id TEXT PRIMARY KEY)')
  kernel.registerEventContracts({ 'item.made': z.strictObject({ id: z.string() }) })
  kernel.registerAppProjector({ initTables: ['items'], preservedTables: [], rules: (on) => on('item.made', async (p) => void (await kernel.db.prepare('INSERT INTO items VALUES (?)').run(p.id)), { writes: ['items'] }) })
  kernel.registerCommand({
    name: 'item.make', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.strictObject({ id: z.string() }), output: z.null(),
    execute: async ({ id }) => ({ events: [{ type: 'item.made', aggregate_type: 'item', aggregate_id: id, payload: { id } }], result: null }),
  })
  kernel.registerQuery({ name: 'items', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.array(z.strictObject({ id: z.string() })), handler: async () => kernel.db.prepare('SELECT id FROM items').all() })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'item.made': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.sealRegistries()
  const make = (id: string, me: kernel.Identity) => executeCommand('item.make', { id, contract: contractFor('item.make') }, me)
  return { storage, accounts, make }
}

test('accounts of an external provider are enough: commands and queries run, and the database has no table of users', async () => {
  const { storage, accounts, make } = await externalProvider()
  const me = (await loadIdentity('google|7'))!
  assert.deepEqual(me, { userId: 'google|7', name: 'Mina', role: 'clerk', scopes: [] })
  assert.ok((await make('i1', me)).ok)
  assert.deepEqual(((await executeQuery('items', {}, me)) as { result: Array<{ id: string }> }).result.map((r) => r.id), ['i1'])
  assert.deepEqual(storage.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'users'").all(), [])
  // the check at the moment of execution goes through the same port
  accounts.set('google|7', { ...accounts.get('google|7')!, role: 'guest' })
  const demoted = await make('i2', me)
  assert.deepEqual([demoted.ok, (demoted as { code?: string }).code], [false, 'gate.role_denied'])
  accounts.delete('google|7')
  assert.equal(((await make('i2', me)) as { code?: string }).code, 'auth.relogin_required')
  assert.equal(await loadIdentity('google|7'), null)
  storage.close()
})

test('a role that is not registered is nobody, and the operator is told once for each such role', async () => {
  const { storage, accounts, make } = await externalProvider()
  const me = (await loadIdentity('google|7'))!
  // the query names no roles, so to an identity with any role at all it would be open
  accounts.set('google|7', { ...accounts.get('google|7')!, role: 'intern' })
  accounts.set('google|8', { id: 'google|8', name: 'Joon', role: 'temp', active: true })
  accounts.set('google|9', { id: 'google|9', name: 'Nara', role: 'gone', active: false })
  const lines = await printedBy(async () => {
    for (let i = 0; i < 3; i++) for (const id of ['google|7', 'google|8', 'google|9']) assert.equal(await loadIdentity(id), null, id)
    assert.equal(((await make('i1', me)) as { code?: string }).code, 'auth.relogin_required', 'and at the moment of execution as well')
  })
  assert.deepEqual(lines.map(({ code, role }) => [code, role]), [['identity.role_not_registered', 'intern'], ['identity.role_not_registered', 'temp']], 'an inactive account is nobody anyway')
  assert.doesNotMatch(JSON.stringify(lines), /google|Mina|Joon/)
  storage.close()
})

test('the source is asked like a hook: it reads and does not write', async () => {
  const f = await assembleUndoDomain()
  const { accountById } = accountSource
  accountSource.accountById = async (id) => {
    await kernel.db.prepare('UPDATE items SET name = name').run()
    return accountById(id)
  }
  try {
    const lines = await printedBy(async () => {
      const refused = await executeCommand('item.create', { name: 'x', contract: contractFor('item.create') }, f.identity)
      assert.deepEqual([refused.ok, (refused as { code?: string }).code, (refused as { stage?: number }).stage], [false, 'gate.direct_write', 1])
    })
    assert.equal(lines[0].code, 'gate.direct_write')
  } finally {
    accountSource.accountById = accountById
    f.storage.close()
  }
})

// ——— accounts and delegations

test('loadIdentity answers the CURRENT account (role re-read, scopes from the policy)', async () => {
  const f = await assembleUndoDomain()
  const id = (await loadIdentity(f.identity.userId))!
  assert.deepEqual([id.userId, id.role, id.scopes, id.delegation, id.act], [f.identity.userId, 'clerk', ['*'], undefined, undefined])
  f.storage.raw.prepare('UPDATE users SET role = ? WHERE id = ?').run('auditor', f.identity.userId)
  assert.equal((await loadIdentity(f.identity.userId))?.role, 'auditor')
  f.storage.raw.prepare('UPDATE users SET status = ? WHERE id = ?').run('deprecated', f.identity.userId)
  assert.equal(await loadIdentity(f.identity.userId), null, 'deactivated')
  assert.equal(await loadIdentity('no-such-user'), null)
  f.storage.close()
})

test('with a delegation it is the agent: the rights of the owner, the scopes of the stored row', async () => {
  const f = await assembleUndoDomain()
  insertDelegation(f, { id: 'del-ok', subjectId: f.identity.userId, scopes: ['item.rename'] })
  const id = (await loadIdentity(f.identity.userId, { delegationId: 'del-ok' }))!
  assert.equal(id.userId, f.identity.userId, 'permissions are worn as the delegator')
  assert.equal(id.act, 'Agent')
  assert.deepEqual(id.delegation, { id: 'del-ok', name: 'Agent', scopes: ['item.rename'] })
  assert.deepEqual(await currentIdentityOf(id), id, 'the recheck puts the same identity together')
  f.storage.close()
})

test('every stale delegation is refused: wrong owner, revoked, expired, unknown, damaged, of an inactive owner', async () => {
  const f = await assembleUndoDomain()
  const mine = { subjectId: f.identity.userId, scopes: ['*'] }
  insertDelegation(f, { id: 'del-ok', ...mine })
  const agent = (await loadIdentity(f.identity.userId, { delegationId: 'del-ok' }))!
  /** Both ways to an identity: at the door, and at the moment of execution */
  const refused = async (delegationId: string, why: string) => {
    assert.equal(await loadIdentity(f.identity.userId, { delegationId }), null, why)
    assert.equal(await currentIdentityOf({ ...agent, delegation: { ...agent.delegation!, id: delegationId } }), null, `${why}, at execution`)
  }
  insertDelegation(f, { id: 'del-foreign', subjectId: f.outsider.userId, scopes: ['*'] })
  await refused('del-foreign', 'wrong owner')
  insertDelegation(f, { id: 'del-revoked', ...mine, revokedAt: new Date() })
  await refused('del-revoked', 'revoked')
  insertDelegation(f, { id: 'del-expired', ...mine, expiresAt: new Date(Date.now() - 1000) })
  await refused('del-expired', 'expired')
  await refused('del-missing', 'unknown id')
  await refused('', 'an empty id is an id, and nobody has it')
  // a damaged row covers nothing — and is not an outage: retrying would not mend it
  for (const [column, value] of [['scopes', 'not json'], ['scopes', '"*"'], ['scopes', '{}'], ['scopes', '[1]'], ['expires_at', 'someday']]) {
    const kept = f.storage.raw.prepare(`SELECT ${column} AS v FROM delegations WHERE id = 'del-ok'`).get() as { v: string }
    f.storage.raw.prepare(`UPDATE delegations SET ${column} = ? WHERE id = 'del-ok'`).run(value)
    await refused('del-ok', `${column} = ${value}`)
    f.storage.raw.prepare(`UPDATE delegations SET ${column} = ? WHERE id = 'del-ok'`).run(kept.v)
  }
  assert.ok(await loadIdentity(f.identity.userId, { delegationId: 'del-ok' }))
  f.storage.raw.prepare('UPDATE users SET status = ? WHERE id = ?').run('deprecated', f.identity.userId)
  await refused('del-ok', 'inactive owner')
  f.storage.close()
})

test('accounts that cannot be read are an outage, not an unknown caller — nobody is told to sign in again', async () => {
  const f = await assembleUndoDomain()
  insertDelegation(f, { id: 'del-outage', subjectId: f.identity.userId, scopes: ['item.create'] })
  const { accountById } = accountSource
  const { delegationById } = f.storage
  const down = async () => { throw new Error('connect ECONNREFUSED') }
  const up = () => void ((accountSource.accountById = accountById), (f.storage.delegationById = delegationById))
  accountSource.accountById = f.storage.delegationById = down
  try {
    for (const asked of [() => loadIdentity(f.identity.userId), () => loadIdentity(f.identity.userId, { delegationId: 'del-outage' }), () => currentIdentityOf(f.identity)])
      await assert.rejects(asked, (err: GateError & { cause?: Error }) => {
        assert.ok(err instanceof GateError)
        assert.deepEqual([err.stage, err.code, err.recovery?.action], [1, 'gate.execution_failed', 'retry'])
        assert.match(String(err.cause), /ECONNREFUSED/, 'the operator still learns what failed')
        assert.doesNotMatch(JSON.stringify(err), /ECONNREFUSED/, 'a surface that serializes the error does not publish what the engine said')
        return true
      })
    // … also when the accounts go away after the caller was identified: no engine text in the answer
    const during = await executeCommand('item.create', { name: 'x', contract: contractFor('item.create') }, f.identity)
    assert.deepEqual([during.ok, (during as { code?: string }).code, (during as { recovery?: { action?: string } }).recovery?.action], [false, 'gate.execution_failed', 'retry'])
    assert.doesNotMatch(JSON.stringify(during), /ECONNREFUSED/)
    up()
    assert.ok(await loadIdentity(f.identity.userId, { delegationId: 'del-outage' }), 'and once they can be read, everybody is somebody again')
    // tables that the source says are missing are no outage: a retry would not help
    accountSource.accountById = async () => { throw Object.assign(new Error('the table of accounts is missing in "app"'), { code: 'STORAGE_NOT_PREPARED' }) }
    const lines = await printedBy(async () => assert.rejects(() => loadIdentity(f.identity.userId), (err: GateError) => refusalShapeOf(err).code === 'gate.storage_not_prepared'))
    assert.deepEqual(lines.map((l) => [l.code, l.hint]), [['gate.storage_not_prepared', 'the table of accounts is missing in "app"']])
  } finally {
    up()
    f.storage.close()
  }
})
