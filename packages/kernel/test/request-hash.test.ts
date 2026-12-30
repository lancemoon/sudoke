/**
 * The canonical form behind the kernel's digests — the idempotency input hash and the undo plan hash.
 *
 * Stored hashes outlive kernel versions: a resend of a request recorded before an upgrade must still match,
 * so two hashes are pinned literally (computed with the kernels 0.12.3 and 0.14.0). And a digest must see every value the
 * request carries — in-process callers and undo planners may hand over a Date, which plain key
 * enumeration reads as an empty object.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  executeCommand,
  previewUndo,
  PROTOCOL_VERSION,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerUndoHandler,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type Identity,
  type UndoPreview,
} from '../src/index.js'
import { canonicalJson } from '../src/canonical.js'
import { memoryStorage } from './memory-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

async function assemble(planDate: () => Date = () => new Date(0)) {
  resetKernelForTests()
  const storage = memoryStorage()
  storage.jwtSecret = () => new TextEncoder().encode('golden-secret')
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({ 'a.done': z.any() })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => on('a.done', async () => {}, { writes: [] }) })
  registerCommand({ name: 'a.b', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.any(), output: z.null(), execute: async () => ({ events: [{ type: 'a.done', aggregate_type: 'a', aggregate_id: '1', payload: {} }], result: null }) })
  registerUndoReadGate(async () => {})
  registerUndoHandler({ id: 'h', version: '1.0.0', compensationCommand: 'a.b', plan: async () => ({ command: 'a.b', input: { due: planDate() }, changes: [] }) })
  registerUndoPolicies({ 'a.done': { kind: 'supported', handlerId: 'h' } })
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const send = (input: Record<string, unknown>) =>
    executeCommand('a.b', { ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('a.b')!, protocolVersion: PROTOCOL_VERSION } }, me) as Promise<{ ok: boolean; code?: string; replayed?: boolean; operation?: { seq: number } }>
  return { storage, me, send }
}

test('a stored request hash survives a kernel upgrade — the algorithm is pinned by a literal', async () => {
  const f = await assemble()
  // the contract identity joins the hash, so the revision is spelled out: it is what 0.12.3 hashed and what its client resends.
  // Since 0.15 (P10) the same contract has the same digest under the scheme r2
  const request = { z: 1, a: ['x', null, { c: true, b: 1.5 }], t: '한글' }
  const digest = 'f580cc7e2e33fc5dfa68895f18bf479678e250244f36c63c3e9074d3a55684b2'
  assert.equal(commandRevisionOf('a.b'), `r2:${digest}`)
  assert.equal((await f.send({ ...request, requestKey: 'k' })).ok, true)
  const [[, row]] = [...f.storage.idempotencyRows]
  row.inputHash = 'h2:a58dba65c6d031c2324c33f581a7b70b370eaa9565242dbd23a5541c6b6225fd' // as 0.12.3 stored it
  const resend = (body: object) =>
    executeCommand('a.b', { ...body, requestKey: 'k', contract: { commandVersion: '1.0.0', commandRevision: `r1:${digest}`, protocolVersion: PROTOCOL_VERSION } }, f.me) as Promise<{ ok: boolean; code?: string; replayed?: boolean }>
  assert.equal((await resend(request)).replayed, true, 'the stored result comes before the contract check: an old revision does not cost it')
  assert.equal((await resend({ ...request, z: 2 })).code, 'gate.idempotency_key_conflict')
})

test('a request sent before the upgrade is resent as it was built: with the old contract it has its answer, with the new one it is a conflict', async () => {
  const f = await assemble()
  const { inputHash, resultJson } = {
    // the row that kernel 0.14.0 (commit ef2bbac) stored for this request, run from a copy of its sources with the assembly above
    inputHash: 'h2:cccbfe1c6bc53c98a8becc0e45eee7962094a29c0178d8189ad2df78307f8b59',
    resultJson: '{"result":null,"events":["a.done"],"producer":{"commandName":"a.b","commandVersion":"1.0.0","commandRevision":"r1:f580cc7e2e33fc5dfa68895f18bf479678e250244f36c63c3e9074d3a55684b2","protocolVersion":"1.3.0","role":"clerk","rights":{"scope":"none"}},"operation":{"id":"op_6e1d0c8c-6917-4704-b925-c578b56b5288","seq":3}}',
  }
  await f.storage.insertIdempotency({ subjectId: f.me.userId, act: '', command: 'a.b', requestKey: 'k', inputHash, resultJson, createdAt: '2026-12-01T00:00:00.000Z' })
  const body = { order: { lines: [{ sku: 'B-1', qty: 2 }], note: 'schön' }, at: '2026-12-01T09:00:00+09:00' }
  const built = { commandVersion: '1.0.0', commandRevision: 'r1:f580cc7e2e33fc5dfa68895f18bf479678e250244f36c63c3e9074d3a55684b2', protocolVersion: '1.3.0' }
  const resend = (contract: object, requestKey = 'k') => executeCommand('a.b', { ...body, requestKey, contract }, f.me) as Promise<{ ok: boolean; code?: string; replayed?: boolean; operation?: { seq: number } }>
  const answer = await resend(built)
  assert.deepEqual([answer.replayed, answer.operation?.seq], [true, 3])
  const current = { ...built, commandRevision: commandRevisionOf('a.b')! }
  assert.equal((await resend(current)).code, 'gate.idempotency_key_conflict', 'the client read the catalog again and rebuilt the request')
  assert.equal(f.storage.eventRows.length, 0, 'nothing ran a second time')
  // a new request carries the new contract, and only that
  assert.equal((await resend(built, 'k2')).code, 'gate.contract_changed')
  assert.equal((await resend(current, 'k2')).ok, true)
})

test('two requests that differ only in a Date are two requests', async () => {
  const f = await assemble()
  assert.equal((await f.send({ due: new Date(1), requestKey: 'k' })).ok, true)
  assert.equal((await f.send({ due: new Date(1), requestKey: 'k' })).replayed, true)
  assert.equal((await f.send({ due: new Date(1).toISOString(), requestKey: 'k' })).replayed, true, 'the same instant as JSON text is the same request')
  const other = await f.send({ due: new Date(2), requestKey: 'k' })
  assert.equal(other.code, 'gate.idempotency_key_conflict', 'never answered with the first request\'s result')
})

test('an undo plan whose Date moved is a different plan', async () => {
  let due = new Date(1)
  const f = await assemble(() => due)
  const seq = (await f.send({})).operation!.seq
  const hash = async () => ((await previewUndo({ sourceSeq: seq }, f.me)) as UndoPreview).planHash
  const before = await hash()
  assert.equal(await hash(), before, 'the same plan hashes the same')
  due = new Date(2)
  assert.notEqual(await hash(), before)
})

test('canonical form — keys sorted at every depth, JSON meaning for everything JSON can say', () => {
  assert.equal(canonicalJson({ b: [{ d: 1, c: undefined }], a: 'x' }), '{"a":"x","b":[{"c":null,"d":1}]}')
  assert.equal(canonicalJson(new Date(0)), '"1970-01-01T00:00:00.000Z"')
  assert.equal(canonicalJson({ toJSON: () => ({ b: 1, a: new Date(0) }) }), '{"a":"1970-01-01T00:00:00.000Z","b":1}')
})
