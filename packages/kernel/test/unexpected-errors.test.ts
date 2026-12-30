/**
 * What an unexpected error tells the outside (I6·I8) — nothing of its own text. A driver or an HTTP client writes
 * connection strings, addresses and row values into its messages; the response reaches the caller (often an agent)
 * and the audit row stays for good. Both carry a fixed sentence and an incident number; the standard error carries
 * the same number beside what an operator needs to find the place.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  executeBatch,
  executeCommand,
  executeQuery,
  GateError,
  previewUndo,
  PROTOCOL_VERSION,
  readAttempts,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type CommandDefinition,
  type Identity,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const SECRET_TEXT = 'connect ECONNREFUSED postgres://app:S3cretPw@db.internal:5432/prod — Key (email)=(a@b.c) already exists\n    at S3cretPw (/looks/like/a/frame.js:1:1)'
const LEAKS = /S3cretPw|db\.internal|a@b\.c|ECONNREFUSED postgres/

class DriverError extends Error {
  code = '23505'
}
const boom = () => { throw new DriverError(SECRET_TEXT) }

async function assemble(over: Partial<CommandDefinition> = {}, hooks: { readGate?: () => void } = {}) {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerErrorCodes({ 'item.taken': { description: 'taken', recovery: 'fix_input' } })
  registerEventContracts({ 'item.created': z.object({ id: z.string() }).strict() })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => on('item.created', async () => {}, { writes: [] }) })
  const event = { type: 'item.created', aggregate_type: 'item', aggregate_id: 'i', payload: { id: 'i' } }
  const base = { description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0', input: z.object({}).strict(), output: z.null() }
  registerCommand({ ...base, name: 'item.create', execute: async () => ({ events: [event], result: null }), ...over })
  registerCommand({ ...base, name: 'item.plain', execute: async () => ({ events: [event], result: null }) })
  const query = (name: string, handler: () => Promise<unknown>, params?: Record<string, z.ZodType>) =>
    registerQuery({ name, description: 'd', clientScoped: false, version: '1.0.0', output: z.any(), handler, ...(params ? { params } : {}) })
  query('broken', async () => boom())
  query('uncoded', async () => { throw new GateError(3, 'policy', SECRET_TEXT) })
  query('params', async () => null, { a: z.string().transform(() => boom()) })
  registerUndoReadGate(async () => hooks.readGate?.())
  registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const contract = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name)!, protocolVersion: PROTOCOL_VERSION })
  return { storage, me, contract, write: (name = 'item.create', extra: object = {}) => executeCommand(name, { ...extra, contract: contract(name) }, me) }
}

interface Refused { ok: boolean; stage: number; code?: string; reason: string; incident?: string; cause?: unknown; index?: number; recovery?: { action?: string } }

/** Runs one call and answers what it returned beside the lines it wrote to the standard error */
async function watched<T>(run: () => Promise<T>): Promise<{ res: T; lines: string[] }> {
  const lines: string[] = []
  const original = console.error
  console.error = (line: string) => void lines.push(line)
  try {
    return { res: await run(), lines }
  } finally {
    console.error = original
  }
}

/** The three places one unexpected error shows up in agree, and none of them repeats its text */
async function assertContained(res: Refused, lines: string[], expected: Record<string, unknown>, audit: 'audited' | 'not audited' = 'audited') {
  assert.equal(res.ok, false)
  assert.match(res.incident ?? '', /^inc_[\w-]{8,}$/)
  assert.equal(lines.length, 1, lines.join('\n'))
  const line = JSON.parse(lines[0])
  for (const [k, v] of Object.entries({ code: 'error.unclassified', incident: res.incident, refusal: res.code, stage: res.stage, ...expected })) assert.deepEqual(line[k], v, `${k} on the standard error: ${lines[0]}`)
  assert.doesNotMatch(lines[0], LEAKS, 'the standard error keeps the discipline of the audit.write_failed line')
  assert.doesNotMatch(JSON.stringify(res), LEAKS)
  assert.ok(!Object.keys(res).includes('cause'), 'the original is there for code in the same process, never for a serializer')
  if (audit === 'not audited') return
  const [row] = await readAttempts({ ascending: false, limit: 1 })
  const recorded = row.payload as { reason?: string; incident?: string; code?: string }
  assert.deepEqual([recorded.reason, recorded.incident, recorded.code], [res.reason, res.incident, res.code])
}

test('execute, precondition and invariant: a fixed sentence and an incident number, the text stays inside', async () => {
  const sentences = new Set<string>()
  for (const [hook, stage, code] of [['execute', 8, 'gate.execution_failed'], ['precondition', 5, 'gate.precondition_error'], ['invariants', 6, 'gate.invariant_error']] as const) {
    const f = await assemble({ [hook]: async () => boom() })
    const { res, lines } = await watched(() => f.write() as Promise<Refused>)
    assert.deepEqual([res.stage, res.code, res.recovery?.action], [stage, code, 'stop'])
    await assertContained(res, lines, { command: 'item.create', errorClass: 'DriverError', errorCode: '23505' })
    assert.equal((res.cause as Error).message, SECRET_TEXT)
    const { at } = JSON.parse(lines[0]) as { at: string[] }
    assert.match(at[0], /unexpected-errors\.test\.ts/, 'the place is named')
    sentences.add(res.reason)
    const again = await watched(() => f.write() as Promise<Refused>)
    assert.equal(again.res.reason, res.reason, 'the same sentence every time')
    assert.notEqual(again.res.incident, res.incident, 'another number every time')
    f.storage.close()
  }
  assert.equal(sentences.size, 3)
})

test('a batch names the item and keeps the incident through its prefix', async () => {
  const f = await assemble({ execute: async () => boom() })
  const item = (name: string) => ({ name, input: { contract: f.contract(name) } })
  const { res, lines } = await watched(() => executeBatch([item('item.plain'), item('item.create')], f.me) as Promise<Refused>)
  assert.deepEqual([res.index, res.code], [1, 'gate.execution_failed'])
  assert.match(res.reason, /^#1 item\.create: /)
  await assertContained(res, lines, { command: 'item.create' })
  assert.equal((res.cause as Error).message, SECRET_TEXT)
  f.storage.close()
})

test('a query handler, and a parameter whose transform fails', async () => {
  const f = await assemble()
  for (const [name, params, stage, code] of [['broken', {}, 8, 'query.execution_failed'], ['uncoded', {}, 8, 'query.execution_failed'], ['params', { a: 'x' }, 4, 'query.params_invalid']] as const) {
    const { res, lines } = await watched(() => executeQuery(name, params, f.me) as Promise<Refused>)
    assert.deepEqual([res.stage, res.code], [stage, code], name)
    await assertContained(res, lines, { query: name }, 'not audited')
    assert.equal((res.cause as Error).message, SECRET_TEXT)
  }
  f.storage.close()
})

test('a read gate that breaks keeps the operation closed without saying what broke', async () => {
  let broken = false
  const f = await assemble({}, { readGate: () => { if (broken) boom() } })
  const { operation } = (await f.write()) as { operation: { seq: number } }
  broken = true
  const { res, lines } = await watched(() => previewUndo({ sourceSeq: operation.seq }, f.me))
  const preview = res as { status: string; blockers: Array<{ code: string; reason: string; incident?: string }> }
  assert.equal(preview.status, 'denied')
  assert.equal(preview.blockers[0].code, 'policy.denied')
  assert.doesNotMatch(JSON.stringify(preview), LEAKS)
  assert.equal(preview.blockers[0].incident, JSON.parse(lines[0]).incident)
  assert.doesNotMatch(lines[0], LEAKS)
  f.storage.close()
})

test('a GateError without a code is not a stated refusal either: its sentence may be anything', async () => {
  const f = await assemble({ invariants: async () => { throw new GateError(6, 'invariant', SECRET_TEXT) } })
  const { res, lines } = await watched(() => f.write() as Promise<Refused>)
  assert.deepEqual([res.stage, res.code], [6, 'gate.invariant_error'])
  await assertContained(res, lines, { errorClass: 'GateError' })
  f.storage.close()
})

test('a coded GateError says what it says — no incident, nothing on the standard error', async () => {
  const f = await assemble({ invariants: async () => { throw new GateError(6, 'invariant', 'This name is taken', { code: 'item.taken' }) } })
  const { res, lines } = await watched(() => f.write())
  assert.deepEqual(res, { ok: false, stage: 6, stageName: 'invariant', reason: 'This name is taken', code: 'item.taken', recovery: { action: 'fix_input' } })
  assert.deepEqual(lines, [])
  f.storage.close()
})

test('whatever is thrown is contained: text, an object with odd members, nothing', async () => {
  const odd = { code: SECRET_TEXT, get message() { throw new Error('getter') } }
  for (const thrown of ['S3cretPw', odd, null, undefined]) {
    const f = await assemble({ execute: async () => { throw thrown } })
    const { res, lines } = await watched(() => f.write() as Promise<Refused>)
    assert.equal(res.code, 'gate.execution_failed')
    await assertContained(res, lines, {})
    assert.equal(res.cause, thrown)
    f.storage.close()
  }
})
