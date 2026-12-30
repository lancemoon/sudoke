/**
 * The guides' examples, as printed: every runnable block is type-checked under the strict settings a new app
 * starts with, and the README quick start and the integration guide's surface run against the real kernel and the
 * shipped SQLite engine. An example that no longer works fails here instead of in the hands of the agent that
 * copied it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureUser, identityFromToken, issueDelegationToken, issueUserToken } from '@sudoke/identity'
import { storageOf } from '../src/index.js'
import { compileProblems, guideExamples, writeExamples } from './docs-examples.js'

const examples = guideExamples()
const { dir: APP, load } = writeExamples(examples)

test('every example compiles under strict settings', () => {
  assert.deepEqual(compileProblems(APP, [...examples.keys()]), [])
})

test('the README quick start prints what its comments promise', async () => {
  process.chdir(APP) // the example keeps its data in ./data
  const printed: any[] = []
  const { log } = console
  console.log = (v: unknown) => void printed.push(v)
  try {
    await load('app.ts')
  } finally {
    console.log = log
  }
  const [created, refused] = printed
  assert.equal(created.ok, true)
  assert.deepEqual(created.events, ['item.created'])
  assert.match(created.operation.id, /^op_/)
  assert.equal(created.operation.seq, 1)
  assert.deepEqual(refused, {
    ok: false, stage: 6, stageName: 'invariant', reason: '"Stapler" already exists — choose another name',
    code: 'item.name_taken', recovery: { action: 'fix_input' },
  })
})

const post = (path: string, body: unknown, token?: string) =>
  new Request(`http://app${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } })
const signIn = async (handle: (r: Request) => Promise<Response>): Promise<string> =>
  ((await (await handle(post('/api/auth/login', { email: 'clerk@example.com', password: 'change-me' }))).json()) as { token: string }).token

test('the REST surface and its client: a write, a resend, a stale contract, a refusal', async () => {
  const { handle } = await load('rest.ts')
  const { client } = await load('client.ts')
  const token = await signIn(handle)
  const send = (url: string | URL | Request, init?: RequestInit) => handle(new Request(new URL(String(url), 'http://app'), init))
  const api = client(token, send as typeof fetch)

  const written = await api.run('item.create', { name: 'Tape' }, 'click-1')
  assert.equal(written.ok, true, JSON.stringify(written))
  const resent = await api.run('item.create', { name: 'Tape' }, 'click-1')
  assert.deepEqual([resent.ok, resent.replayed, resent.operation], [true, true, written.operation], 'a lost answer is asked for again, not written again')
  assert.equal((await api.run('item.create', { name: 'Tape' })).code, 'item.name_taken')
  assert.equal((await api.run('item.unknown', {})).code, 'gate.unknown_command')

  // the status follows the stage, and a request is never cleaned up on the way
  const write = async (body: unknown) => {
    const res = await handle(post('/api/commands/item.create', body, token))
    const { code, ok } = (await res.json()) as { code?: string; ok: boolean }
    return [res.status, ok, code]
  }
  const catalog = (await (await send('/api/catalog', { headers: { authorization: `Bearer ${token}` } })).json()) as any
  const contract = { commandVersion: '1.0.0', commandRevision: catalog.commands[0].revision, protocolVersion: catalog.protocolVersion }
  assert.deepEqual(await write({ name: 'Glue', contract, dryRun: 'true' }), [400, false, 'gate.schema_invalid'], '"true" is refused, not run')
  assert.deepEqual(await write({ name: 'Glue' }), [400, false, 'gate.contract_required'])
  assert.deepEqual(await write({ name: 'Glue', contract: { ...contract, commandRevision: 'r1:old' } }), [400, false, 'gate.contract_changed'])
  assert.deepEqual(await write({ name: 'Glue', contract, dryRun: true }), [200, true, undefined])
  assert.deepEqual(await write({ name: 'Tape', contract }), [409, false, 'item.name_taken'])

  assert.equal((await handle(post('/api/auth/login', { email: 'clerk@example.com' }))).status, 401)
  assert.equal((await handle(post('/api/commands/item.create', { name: 'x' }))).status, 401)
  assert.equal((await handle(post('/api/nowhere', {}, token))).status, 404)
  const batch = await handle(post('/api/batch', { commands: [{ name: 'item.create', input: { name: 'Pins', contract } }] }, token))
  assert.equal(batch.status, 200)
  const undo = await handle(post('/api/undo/preview', { sourceSeq: written.operation.seq }, token))
  assert.equal(((await undo.json()) as { status: string }).status, 'unavailable', 'the example declares no way back')
})

test('the history query pages backwards through domain events', async () => {
  const { handle } = await load('rest.ts')
  const headers = { authorization: `Bearer ${await signIn(handle)}` }
  const page = async (query: string) => ((await (await handle(new Request(`http://app/api/queries/history${query}`, { headers }))).json()) as any).result
  const newest = await page('')
  assert.ok(newest.length >= 3 && newest.every((r: any) => r.type === 'item.created'))
  assert.ok(newest[0].seq > newest[1].seq, 'newest first')
  assert.deepEqual((await page(`?before=${newest[1].seq}`)).map((r: any) => r.seq), newest.slice(2).map((r: any) => r.seq))
})

test('the attempts query shows what succeeded and what did not, and the prune command deletes the old ones', async () => {
  const { handle } = await load('rest.ts')
  const { client } = await load('client.ts')
  const token = await signIn(handle)
  const api = client(token, ((url: string, init?: RequestInit) => handle(new Request(new URL(url, 'http://app'), init))) as typeof fetch)
  assert.equal((await api.run('item.create', { name: 'Tape' })).code, 'item.name_taken')
  const shown = async () => ((await (await handle(new Request('http://app/api/queries/attempts', { headers: { authorization: `Bearer ${token}` } }))).json()) as any).result.map((r: any) => r.payload)
  const [latest, ...others] = await shown()
  assert.deepEqual([latest.result, latest.code], ['refused', 'item.name_taken'])
  assert.ok(others.some((r: any) => r.result === 'ok') && others.some((r: any) => r.result === 'dry-run'))

  await storageOf().attemptLog!.append({ ts: '2020-01-01T00:00:00.000Z', result: 'refused', command: 'item.create', payload: '{}' })
  assert.deepEqual((await api.run('attempts.prune', { days: 90 })).result, { deleted: 1 })
  assert.deepEqual((await shown())[0].kernelWork.map((w: any) => [w.kind, w.count]), [['attempts.pruned', 1]])
})

test('the manifest script records every contract, and the check finds an event that changed under its version', async () => {
  const { releaseManifest, checkRelease } = await load('manifest.ts')
  const before = JSON.parse(JSON.stringify(releaseManifest('1.0.0')))
  assert.ok(before.commands.length > 0 && before.queries.length > 0)
  assert.ok(before.events.some((e: { type: string; version: number }) => e.type === 'item.created' && e.version === 1))
  assert.deepEqual(checkRelease(before, releaseManifest('1.0.1')), [])
  before.events.find((e: { type: string }) => e.type === 'item.created').shape = { any: true }
  assert.match(checkRelease(before, releaseManifest('1.0.1')).join('\n'), /^event shape changed without a new event version: item\.created/)
})

test('a route written by hand refuses in the words of the kernel', async () => {
  const { contractRoute } = await load('contract-route.ts')
  const { handle } = await load('rest.ts')
  const ask = async (name: string, token?: string) => {
    const res = await contractRoute(new Request(`http://app/api/contracts/${name}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }))
    return { status: res.status, body: (await res.json()) as any }
  }

  const clerk = await signIn(handle)
  const { status, body } = await ask('item.create', clerk)
  assert.deepEqual([status, body.ok, body.batchMaxItems], [200, true, 20])
  const written = await handle(post('/api/commands/item.create', { name: 'Ruler', contract: body.contract }, clerk))
  assert.equal(written.status, 200, 'the contract it hands out is the one the gate wants')

  const anonymous = await ask('item.create')
  assert.deepEqual([anonymous.status, anonymous.body.code], [401, 'auth.token_invalid'])
  const unknown = await ask('item.nothing', clerk)
  assert.deepEqual([unknown.status, unknown.body.code, unknown.body.recovery], [404, 'gate.unknown_command', { action: 'stop' }])
  const visitor = await issueUserToken(await ensureUser('visitor@example.com', 'Visitor', 'visitor', 'pw'))
  const denied = await ask('item.create', visitor)
  assert.deepEqual([denied.status, denied.body.stage, denied.body.code], [403, 3, 'gate.role_denied'])

  // accounts that cannot be read: the caller learns that it is not about the token, and nothing of the driver's text
  const storage = storageOf()
  const { sql } = storage
  const { error } = console
  storage.sql = { ...sql, prepare: () => { throw new Error('connect postgres://admin:hunter2@db') } }
  console.error = () => {}
  try {
    const down = await ask('item.create', clerk)
    assert.deepEqual([down.status, down.body.code, down.body.recovery], [500, 'gate.execution_failed', { action: 'retry' }])
    assert.doesNotMatch(JSON.stringify(down.body), /hunter2/)
  } finally {
    storage.sql = sql
    console.error = error
  }
})

test('the delegation the guide describes is read back as an agent acting for its owner', async () => {
  // the rows the domain guide's projection writes: the kernel reads delegations from these columns
  const owner = { id: await ensureUser('clerk@example.com', 'Clerk', 'clerk') }
  const expires = new Date(Date.now() + 60_000)
  const row = { id: 'd1', subject_id: owner.id, name: 'night-runner', scopes: JSON.stringify(['item.create']), issued_at: new Date().toISOString(), expires_at: expires.toISOString() }
  await storageOf().sql
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run(row.id, row.subject_id, row.name, row.scopes, row.issued_at, row.expires_at)
  const token = issueDelegationToken({ id: 'd1', subjectId: owner.id, name: 'night-runner', scopes: ['item.create'] }, expires)
  const agent = await identityFromToken(`Bearer ${token}`)
  assert.deepEqual([agent?.userId, agent?.act, agent?.delegation?.scopes], [owner.id, 'night-runner', ['item.create']])
})
