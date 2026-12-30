/**
 * The domain guide's app — the files the guide prints, assembled and used as a person, a colleague and an agent
 * would. The guide promises that its pieces work together and follow the structure the checks expect, so the
 * shipped checks run over it too.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  allEventContractTypes, commandRevisionOf, contractViolations, db, executeCommand, executeQuery, executeUndo,
  loadIdentity, PROTOCOL_VERSION, previewUndo, readLedger, rebuildProjections, scopeViolations, verifyProjectionTables, type Identity,
} from '../src/index.js'
import { ensureUser, identityFromToken, login } from '@sudoke/identity'
import { REPO, runnableExamples, writeExamples } from './docs-examples.js'

const { dir: APP, load } = writeExamples(runnableExamples())
process.env.APP_DATA_DIR = join(APP, 'data')
await (await load('src/assemble.ts')).assembleApp()

const account = async (name: string, role: string): Promise<Identity> => (await loadIdentity(await ensureUser(`${name}@t.dev`, name, role, 'pw')))!
const admin = await account('admin', 'admin')
const mina = await account('mina', 'manager')
const joon = await account('joon', 'manager')
const run = async (name: string, input: Record<string, unknown>, me: Identity): Promise<any> =>
  executeCommand(name, { ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name), protocolVersion: PROTOCOL_VERSION } }, (await loadIdentity(me.userId)) && me.delegation ? me : (await loadIdentity(me.userId))!)
const register = async (name: string, managerId: string | null): Promise<string> => {
  const r = await run('client.register', { name, region: 'domestic', managerId }, admin)
  assert.equal(r.ok, true, JSON.stringify(r))
  return r.result.clientId
}

test('a command succeeds, and refuses what its rules refuse', async () => {
  const clientId = await register('Daehyun', mina.userId)
  const moved = await run('client.setRegion', { clientId, region: 'overseas' }, mina)
  assert.deepEqual(moved.result, { clientId, region: 'overseas' })
  const refusals: Array<[string, object, Identity, string, number]> = [
    ['client.setRegion', { clientId, region: 'overseas' }, mina, 'client.same_region', 6],
    ['client.setRegion', { clientId, region: 'domestic' }, joon, 'client.not_yours', 3],
    ['client.setRegion', { clientId: crypto.randomUUID(), region: 'domestic' }, admin, 'client.not_found', 5],
    ['client.setRegion', { clientId, region: 'mars' }, mina, 'gate.schema_invalid', 4],
    ['client.register', { name: 'Daehyun', region: 'domestic', managerId: null }, admin, 'client.name_taken', 6],
    ['client.register', { name: 'New', region: 'domestic', managerId: null }, mina, 'gate.role_denied', 3],
  ]
  for (const [name, input, me, code, stage] of refusals) {
    const r = await run(name, input as Record<string, unknown>, me)
    assert.deepEqual([r.ok, r.code, r.stage], [false, code, stage], `${name} ${JSON.stringify(input)}`)
  }
})

test('the warning pattern and the transition table', async () => {
  const clientId = await register('Hansol', null)
  const warned = await run('client.close', { clientId }, admin)
  assert.deepEqual([warned.code, warned.canForce], ['client.close_is_final', true])
  assert.equal((await run('client.close', { clientId, force: true }, admin)).ok, true)
  const again = await run('client.close', { clientId, force: true }, admin)
  assert.deepEqual([again.code, again.stage, again.recovery.action], ['gate.transition_denied', 7, 'refresh'])
})

test('an agent acts within its delegation, until it is revoked', async () => {
  const mine = await register('Mirae', mina.userId)
  const other = await register('Nara', mina.userId)
  const issued = await run('delegation.issue', { name: 'night-runner', scopes: [`client.setRegion:${mine}`, `read:clients:${mine}`], days: 1 }, mina)
  assert.equal(issued.ok, true, JSON.stringify(issued))
  const agent = (await identityFromToken(`Bearer ${issued.result.token}`))!
  assert.equal(agent.act, 'night-runner')
  assert.equal((await run('client.setRegion', { clientId: mine, region: 'overseas' }, agent)).ok, true)
  assert.equal((await run('client.setRegion', { clientId: other, region: 'overseas' }, agent)).code, 'gate.delegation_denied')
  const seen = (await executeQuery('clients', {}, agent)) as any
  assert.deepEqual(seen.result.map((c: any) => c.id), [mine], 'a list holds what the delegation names')
  assert.equal(((await executeQuery('clients', { clientId: mine }, agent)) as any).result.length, 1)
  assert.equal(((await executeQuery('clients', { clientId: other }, agent)) as any).code, 'query.delegation_denied')
  const writer = { ...agent, delegation: { ...agent.delegation!, scopes: [`client.setRegion:${mine}`] } }
  assert.equal(((await executeQuery('clients', {}, writer)) as any).code, 'query.delegation_denied', 'an entry for a command reads nothing')

  assert.equal((await run('delegation.revoke', { id: issued.result.id }, joon)).code, 'delegation.not_found', "someone else's delegation")
  assert.equal((await run('delegation.revoke', { id: issued.result.id }, mina)).ok, true)
  assert.equal(await identityFromToken(`Bearer ${issued.result.token}`), null)
})

test('the token of a delegation is answered once: neither a resend nor any table has it', async () => {
  const send = () => run('delegation.issue', { name: 'once', scopes: ['read:clients'], days: 1, requestKey: 'issue-once' }, mina)
  const first = await send()
  const again = await send()
  assert.ok(first.result.token)
  assert.deepEqual([again.ok, again.replayed, again.result.id, again.result.token, again.omitted], [true, true, first.result.id, undefined, ['token']])
  const kept = JSON.stringify([await db.prepare('SELECT * FROM idempotency').all(), await db.prepare('SELECT * FROM events').all(), await db.prepare('SELECT * FROM attempts').all()])
  assert.ok(!kept.includes(first.result.token))
})

test('a password changes with its command, not through an agent, and is recorded nowhere', async () => {
  const issued = await run('delegation.issue', { name: 'bot', scopes: ['*'], days: 1 }, joon)
  const agent = (await identityFromToken(`Bearer ${issued.result.token}`))!
  assert.equal((await run('user.changePassword', { current: 'pw', next: 'long enough now' }, agent)).code, 'gate.delegation_denied')
  assert.equal((await run('user.changePassword', { current: 'other', next: 'long enough now' }, joon)).code, 'user.wrong_password')
  assert.ok((await run('user.changePassword', { current: 'pw', next: 'long enough now' }, joon)).ok)
  assert.equal(await login('joon@t.dev', 'pw'), null)
  assert.ok(await login('joon@t.dev', 'long enough now'))
  assert.doesNotMatch(JSON.stringify([await readLedger({ limit: 1000 }), await db.prepare('SELECT * FROM attempts').all()]), /long enough now|scrypt/)
})

test('undo follows the declaration and the read gate', async () => {
  const clientId = await register('Seoul Trading', mina.userId)
  const moved = await run('client.setRegion', { clientId, region: 'overseas' }, mina)
  assert.equal(((await previewUndo({ sourceSeq: moved.operation.seq }, joon)) as any).status, 'denied')
  const me = (await loadIdentity(mina.userId))!
  const preview = (await previewUndo({ sourceSeq: moved.operation.seq }, me)) as any
  assert.deepEqual([preview.status, preview.changes[0].before, preview.changes[0].after], ['available', 'overseas', 'domestic'])
  assert.equal(((await executeUndo({ sourceSeq: moved.operation.seq, expectedPlanHash: preview.planHash }, me)) as any).ok, true)
  const created = (await readLedger({ kind: 'domain', limit: 1000 })).find((r) => r.type === 'client.registered' && r.aggregate_id === clientId)!
  assert.equal(((await previewUndo({ sourceSeq: created.seq }, me)) as any).status, 'unavailable')
})

test('the query answers its contract, and only what the caller may see', async () => {
  for (const [me, sees] of [[(await loadIdentity(admin.userId))!, 5], [(await loadIdentity(mina.userId))!, 4], [(await loadIdentity(joon.userId))!, 0]] as const) {
    const r = (await executeQuery('clients', {}, me)) as any
    assert.equal(r.ok, true)
    assert.deepEqual(contractViolations('clients', r.result), [])
    assert.deepEqual(await scopeViolations('clients', r.result, me), [])
    assert.equal(r.result.length, sees, me.name)
  }
  assert.equal(((await executeQuery('clients', { region: 'mars' }, admin)) as any).code, 'query.params_invalid')
})

test('the ledger alone rebuilds every table the rules fill', async () => {
  const tables = async () => JSON.stringify([await db.prepare('SELECT * FROM clients ORDER BY id').all(), await db.prepare('SELECT * FROM delegations ORDER BY id').all()])
  const before = await tables()
  await rebuildProjections()
  assert.equal(await tables(), before)
  assert.deepEqual(await verifyProjectionTables(), [], 'and they write the tables they declare')
})

test('every event type has its sentence, and the shipped checks accept the app', async () => {
  const { summarize } = await load('surface/main/src/summary.ts')
  for (const type of allEventContractTypes()) assert.notEqual(summarize(type, { name: 'x', expiresAt: '2026-01-01T00:00:00.000Z' }), type, type)
  const check = spawnSync(process.execPath, [join(REPO, 'packages/dev-checks/check-domain.mjs'), '--strict', '--layout'], { cwd: APP, encoding: 'utf8' })
  assert.equal(check.status, 0, check.stdout)
  assert.match(check.stdout, /violations: 0 \(files: \d+, commands: 6, event contracts: 6\)/)

  const assembled = spawnSync(process.execPath, ['--conditions=@sudoke/source', '--import', 'tsx', join(REPO, 'packages/dev-checks/check-app.mjs')], { cwd: APP, encoding: 'utf8' })
  assert.equal(assembled.status, 0, assembled.stdout + assembled.stderr)
  assert.match(assembled.stdout, /check:app — .*violations: 0, .*commands: 6 /)

  const dump = spawnSync(process.execPath, ['--conditions=@sudoke/source', '--import', 'tsx', join(REPO, 'packages/dev-checks/catalog-dump.mjs'), '--out', 'catalog.json'], { cwd: APP, encoding: 'utf8' })
  assert.equal(dump.status, 0, dump.stdout + dump.stderr)
  const { inventory } = JSON.parse(readFileSync(join(APP, 'catalog.json'), 'utf8'))
  assert.deepEqual(inventory.commands.map((c: { name: string }) => c.name), ['client.close', 'client.register', 'client.setRegion', 'delegation.issue', 'delegation.revoke', 'user.changePassword'])
})
