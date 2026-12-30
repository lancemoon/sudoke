/**
 * Refusal classification — a refusal is the only textbook an unattended agent has, so its stage, code and
 * recovery must say what actually happened. Each test here pins one case that used to answer something
 * else: an input error reported as an execution failure, a deliberate refusal reported as "try again", an
 * unknown command reported as "log in again", a broken storage read reported as "not allowed".
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandAccessRefusalOf,
  executeBatch,
  executeCommand,
  executeQuery,
  GateError,
  lookupCommand,
  previewUndo,
  refusalShapeOf,
  registerCommand,
  registerQuery,
  registerUndoHandler,
  registerUndoPolicies,
  registerUndoReadGate,
  type Identity,
} from '../src/index.js'
import { assembleOrders as assemble, contract, type Refusal } from './order-fixture.js'

test('a missing nested object is an input error (stage 4) — the target extractor never turns it into an execution failure', async () => {
  const { me, place } = await assemble()
  for (const input of [{}, { customer: null }, { requestKey: 'k1' }]) {
    const res = await place(input)
    assert.equal(res.stage, 4, JSON.stringify(res))
    assert.equal(res.code, 'gate.schema_invalid')
    assert.equal(res.recovery?.action, 'fix_input')
    assert.match(res.reason ?? '', /customer/, 'the sentence names the field')
  }
  const batch = (await executeBatch([{ name: 'order.place', input: { contract: contract('order.place') } }], me, 'b1')) as Refusal
  assert.equal(batch.code, 'gate.schema_invalid')
  assert.equal(batch.index, 0)
})

test('an extractor that throws on a VALID input is a domain defect and stays an execution failure', async () => {
  const { place } = await assemble({ create: { targetOf: () => { throw new Error('bug in targetOf') } } })
  const res = await place({ customer: { id: 'c1' } })
  assert.equal(res.stage, 8)
  assert.equal(res.code, 'gate.execution_failed')
})

test('permission stages keep their order on a keyed request — delegation (2) answers before role (3)', async () => {
  const { me, place } = await assemble()
  const agent: Identity = { ...me, role: 'boss', act: 'bot', delegation: { id: 'd', name: 'bot', scopes: ['other.command'] } }
  for (const key of [{}, { requestKey: 'k' }]) {
    const res = await place({ customer: { id: 'c1' }, ...key }, agent)
    assert.equal(res.stage, 2, `${JSON.stringify(key)} → ${JSON.stringify(res)}`)
    assert.equal(res.code, 'gate.delegation_denied')
  }
})

test('a refusal thrown by a query handler keeps its stage, code and recovery — it is not "retry"', async () => {
  const { me } = await assemble({
    more: () => {
      const q = (name: string, handler: () => Promise<unknown>) => registerQuery({ name, description: 'd', callerScoped: false, version: '1.0.0', output: z.any(), handler })
      q('hidden', async () => { throw new GateError(3, 'policy', 'Another customer\'s order', { code: 'order.hidden' }) })
      q('stale', async () => { throw new GateError(5, 'precondition', 'Read the list again', { code: 'order.stale', recovery: { query: 'orders' } }) })
      q('broken', async () => { throw new Error('connection reset') })
      q('uncoded', async () => { throw new GateError(3, 'policy', 'no code') })
    },
  })
  assert.deepEqual(await executeQuery('hidden', {}, me), {
    ok: false, stage: 3, stageName: 'policy', reason: 'Another customer\'s order', code: 'order.hidden', recovery: { action: 'stop' },
  })
  assert.deepEqual(await executeQuery('stale', {}, me), {
    ok: false, stage: 5, stageName: 'precondition', reason: 'Read the list again', code: 'order.stale', recovery: { action: 'refresh', query: 'orders' },
  })
  // everything that is not a stated refusal is still the transient failure it always was
  for (const name of ['broken', 'uncoded']) {
    const res = (await executeQuery(name, {}, me)) as Refusal
    assert.equal(res.stage, 8, name)
    assert.equal(res.code, 'query.execution_failed', name)
    assert.equal(res.recovery?.action, 'retry', name)
  }
})

test('a policy that fails to answer is an execution failure — never "denied", on a write and on a redelivery', async () => {
  let down = false
  const { place } = await assemble({ policyFails: () => down })
  const first = await place({ customer: { id: 'c1' }, requestKey: 'k' })
  assert.equal(first.ok, true, JSON.stringify(first))
  down = true
  for (const [label, res] of [['write', await place({ customer: { id: 'c1' } })], ['redelivery', await place({ customer: { id: 'c1' }, requestKey: 'k' })]] as const) {
    assert.equal(res.ok, false, label)
    assert.equal(res.stage, 8, `${label}: ${JSON.stringify(res)}`)
    assert.equal(res.code, 'gate.execution_failed', label)
  }

})

test('an undo preview whose policy check breaks is an execution failure — a read hook that throws is still a denial', async () => {
  let down = false
  let hookFails = false
  const { me, place } = await assemble({
    policyFails: () => down,
    undo: () => {
      registerUndoReadGate(async () => { if (hookFails) throw new Error('history service unreachable') })
      registerUndoHandler({
        id: 'order-undo', version: '1.0.0', compensationCommand: 'order.place',
        plan: async (source) => ({ command: 'order.place', input: { customer: { id: source.events[0].aggregateId } }, changes: [] }),
      })
      registerUndoPolicies({ 'order.placed': { kind: 'supported', handlerId: 'order-undo' } })
    },
  })
  const seq = ((await place({ customer: { id: 'c1' } })) as unknown as { operation: { seq: number } }).operation.seq
  const preview = async () => (await previewUndo({ sourceSeq: seq }, me)) as unknown as Refusal & { status?: string; blockers?: Array<{ code: string }> }
  assert.equal((await preview()).status, 'available')
  down = true
  const broken = await preview()
  assert.equal(broken.status, undefined, 'no verdict is claimed — "denied" would send the caller away for good')
  assert.equal(broken.code, 'gate.execution_failed')
  // the hook itself is the app's yes/no — one that cannot answer keeps the operation closed (fail closed)
  hookFails = true
  const denied = await preview()
  assert.equal(denied.status, 'denied')
  assert.equal(denied.blockers?.[0].code, 'policy.denied')
})

test('a batch item that throws something other than an Error is still a refusal naming the item', async () => {
  for (const thrown of ['text', undefined, null, 7]) {
    const { me } = await assemble({ create: { execute: async () => { throw thrown } } })
    const res = (await executeBatch([{ name: 'order.place', input: { customer: { id: 'c1' }, contract: contract('order.place') } }], me)) as Refusal
    assert.equal(res.code, 'gate.execution_failed', String(thrown))
    assert.equal(res.index, 0)
    assert.ok((res.reason ?? '').startsWith('#0 order.place: '), res.reason)
  }
})

test('why a command is not available is answered like the call itself would answer it', async () => {
  const { me } = await assemble({
    more: () =>
      registerCommand({
        name: 'vault.open', description: 'd', example: 'e', allowedRoles: ['clerk'], allowedAssurances: ['aal2'], scope: 'none', version: '1.0.0',
        input: z.object({}).strict(), output: z.null(), execute: async () => ({ events: [], result: null }),
      }),
  })
  assert.ok(!commandAccessRefusalOf(lookupCommand('order.place')!, me), 'available')
  const cases: Array<[string, Identity, string, number, string, string]> = [
    ['role', { ...me, role: 'boss' }, 'order.place', 3, 'gate.role_denied', 'stop'],
    ['delegation', { ...me, act: 'bot', delegation: { id: 'd', name: 'bot', scopes: ['x.y'] } }, 'order.place', 2, 'gate.delegation_denied', 'stop'],
    ['assurance', me, 'vault.open', 3, 'gate.assurance_required', 'reauthenticate'],
  ]
  for (const [label, who, command, stage, code, action] of cases) {
    const told = refusalShapeOf(commandAccessRefusalOf(lookupCommand(command)!, who)!)
    assert.deepEqual([told.stage, told.code, told.recovery?.action], [stage, code, action], label)
    const called = (await executeCommand(command, { customer: { id: 'c1' }, contract: contract(command) }, who)) as Refusal
    assert.deepEqual([called.stage, called.code, called.recovery?.action], [stage, code, action], `${label}: the call`)
  }
})
