/**
 * The tools add nothing to a call and take nothing from it — what is sent reaches the gate as it was sent, judged and normalized there and only there, and the
 * gate's answer comes back whole: the operation pointer, a replay, a refusal in the words of the other transports. The list describes the
 * same contracts, and exactly what this caller can call.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { executeCommand, previewUndo, registerCommand, type ExecutionSuccess, type Identity, type UndoPreview } from '@sudoke/kernel'
import { z } from 'zod'
import { buildMcpServer } from '../src/index.js'
import { assembleOrders, type Refusal } from '../../kernel/test/order-fixture.js'
import { contractFor, makeRenamed } from '../../kernel/test/review-helpers.js'
import { sqliteOperationStorage } from '../../kernel/test/sqlite-operation-storage.js'
import { assembleStores } from '../../kernel/test/store-fixture.js'
import { assembleUndoDomain, type UndoFixture } from '../../kernel/test/undo-fixture.js'
import { answerOf, calling, clientOf } from './connect.js'

const info = { name: 't', version: '1.0.0', catalogVersion: '1.0.0' }
const create = (extra: Record<string, unknown>) => ({ name: 'A', contract: contractFor('item.create'), ...extra })
const itemCount = (f: UndoFixture) => Number((f.storage.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n)
const opOf = (res: unknown) => (res as { operation?: { id: string; seq: number } }).operation
/** the ledger's own seqs for one operationId — what the pointer claims to point at */
const seqsOfOperation = (f: UndoFixture, operationId: string) =>
  (f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' AND json_extract(meta, '$.operationId') = ? ORDER BY seq").all(operationId) as { seq: number }[]).map((r) => Number(r.seq))

test('the MCP tool response carries the operation pointer as-is', async () => {
  const f = await assembleUndoDomain()
  const server = await buildMcpServer(info, calling(f.identity.userId))
  const client = await clientOf(server)
  try {
    const res = await client.callTool({ name: 'cmd_item_create', arguments: { name: 'M', contract: contractFor('item.create') } })
    const body = JSON.parse(((res.content as { text: string }[])[0]).text) as ExecutionSuccess
    assert.equal(body.ok, true)
    const op = opOf(body)!
    assert.ok(op.id.startsWith('op_'))
    assert.equal(op.seq, seqsOfOperation(f, op.id)[0], 'the MCP passthrough points at the real first ledger row')
    // the undo tools accept the same seq — the whole chain is pointer-driven
    const undoRes = await client.callTool({ name: 'undo_preview', arguments: { sourceSeq: op.seq } })
    const preview = JSON.parse(((undoRes.content as { text: string }[])[0]).text) as UndoPreview
    assert.equal(preview.status, 'unavailable') // item.created declares creation undo not supported
    assert.equal(preview.operationId, op.id)
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('through MCP — the tools forward options as sent, so the same refusals answer', async () => {
  const f = await assembleUndoDomain()
  const client = await clientOf(await buildMcpServer(info, calling(f.identity.userId)))
  const call = async (name: string, args: Record<string, unknown>) => (await answerOf(client, name, args)).body
  try {
    assert.equal((await call('cmd_item_create', create({ dryRun: 'true' }))).code, 'gate.schema_invalid')
    assert.equal((await call('cmd_item_create', create({ requestKey: 42 }))).code, 'gate.schema_invalid')
    const commands = [{ name: 'item.create', input: create({}) }]
    assert.equal((await call('batch', { commands, dryRun: 'true' })).code, 'gate.option_not_supported')
    assert.equal((await call('batch', { commands, requestKey: 42 })).code, 'gate.schema_invalid')
    assert.equal(itemCount(f), 0, 'no malformed call wrote anything')
    const { seq } = await makeRenamed(f)
    const { planHash } = (await previewUndo({ sourceSeq: seq }, f.identity)) as UndoPreview
    assert.equal((await call('undo_execute', { sourceSeq: seq, expectedPlanHash: planHash, dryRun: true })).code, 'gate.option_not_supported')
    assert.equal((await call('undo_preview', { sourceSeq: 'abc' })).code, 'gate.schema_invalid')
    assert.equal((await call('undo_status', { sourceSeqs: ['abc'] })).code, 'gate.schema_invalid')
    assert.equal((await call('undo_execute', { sourceSeq: seq, expectedPlanHash: planHash })).ok, true, 'the well-formed call still works')
  } finally {
    await client.close()
    f.storage.close()
  }
})

test('C-F01 an MCP tool call normalizes EXACTLY ONCE — a coerce+transform input stores the same value as the direct API', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage, withScaleCommand: true })
  const direct = await executeCommand('item.scale', { value: 2, requestKey: 'c1', contract: contractFor('item.scale') }, f.identity)
  assert.equal((direct as { result: { scaled: number } }).result.scaled, 200)
  const server = await buildMcpServer(info, calling(f.identity.userId))
  const client = await clientOf(server)
  try {
    // tools/list still DESCRIBES the domain contract — the raw-passthrough wrapper did not erase the types
    const list = await client.listTools()
    const create = list.tools.find((t) => t.name === 'cmd_item_create')!
    const schema = create.inputSchema as { properties?: Record<string, { type?: string }>; required?: string[] }
    assert.equal(schema.properties?.name?.type, 'string')
    assert.ok(schema.required?.includes('name'))
    // the same raw value through MCP must land on the SAME event value the direct API produced (200, not 20000)
    const res = await client.callTool({ name: 'cmd_item_scale', arguments: { value: 2, requestKey: 'c2', contract: contractFor('item.scale') } })
    const body = JSON.parse(((res.content as { text: string }[])[0]).text) as { ok: boolean; result?: { scaled: number } }
    assert.equal(body.ok, true)
    assert.equal(body.result!.scaled, 200)
    const row = storage.raw.prepare("SELECT payload FROM events WHERE type = 'item.scaled' ORDER BY seq DESC LIMIT 1").get() as { payload: string }
    assert.equal(JSON.parse(row.payload).scaled, 200)
  } finally {
    await client.close()
    storage.close()
  }
})

test('C-F02 a stored success redelivered over MCP replays under the gate — the SDK layer no longer refuses it with the current schema', async () => {
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  // the CALLER's contract view — computed while the old schema is still current, resent verbatim below
  const sent = { name: 'B', requestKey: 'm-old', contract: contractFor('item.create') }
  const caller = calling(f1.identity.userId)
  const server = await buildMcpServer(info, caller)
  const client = await clientOf(server)
  try {
    const first = await client.callTool({ name: 'cmd_item_create', arguments: { ...sent } })
    const firstBody = JSON.parse(((first.content as { text: string }[])[0]).text) as { ok: boolean }
    assert.equal(firstBody.ok, true)
    await client.close()
    // today's schema demands a new required field — a redelivery still replays under the OLD contract it was built against
    await assembleUndoDomain({ storage, createInput: z.object({ name: z.string().min(1), extra: z.string() }).strict() })
    const server2 = await buildMcpServer(info, caller)
    const client2 = await clientOf(server2)
    try {
      // the resent old input reaches the gate's replay-first ordering — the stored success is returned
      const resend = await client2.callTool({ name: 'cmd_item_create', arguments: { ...sent } })
      const body = JSON.parse(((resend.content as { text: string }[])[0]).text) as { ok: boolean; replayed?: boolean }
      assert.equal(body.ok, true, 'the redelivery replays — the SDK layer never judges the current business schema')
      assert.equal(body.replayed, true)
    } finally {
      await client2.close()
      await server2.close()
    }
  } finally {
    await server.close()
    storage.close()
  }
})

test('C-F09 command_contract publishes the machine shape of a command, and nothing of one the caller cannot see', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  // the machine-readable shape is published through the dedicated tool — same source as the fingerprint
  const server = await buildMcpServer(info, calling(f.identity.userId))
  const client = await clientOf(server)
  try {
    const res = await client.callTool({ name: 'command_contract', arguments: { command: 'item.create' } })
    const body = JSON.parse(((res.content as { text: string }[])[0]).text) as {
      ok: boolean
      revision?: string
      contract?: { input?: { shape?: { name?: unknown } } }
    }
    assert.equal(body.ok, true)
    assert.ok(body.revision, 'the published contract carries the revision it was fingerprinted from')
    const shape = body.contract?.input as { object?: { fields?: Record<string, unknown> } } | undefined
    assert.ok(shape?.object?.fields?.name, 'the machine shape spells the name field (type, required-ness, checks)')
    // a role that cannot see the command gets nothing
    const serverOut = await buildMcpServer(info, calling(f.outsider.userId))
    const clientOut = await clientOf(serverOut)
    try {
      const deniedRes = await clientOut.callTool({ name: 'command_contract', arguments: { command: 'item.create' } })
      assert.equal(deniedRes.isError, true, 'invisible commands publish no contract')
    } finally {
      await clientOut.close()
      await serverOut.close()
    }
  } finally {
    await client.close()
    await server.close()
  }
  storage.close()
})

test('the MCP tool schema describes the domain contract in tools/list and never judges, defaults or transforms arguments', async () => {
  const f = await assembleUndoDomain({
    createInput: z
      .object({
        name: z.string().min(1).describe('the item name'),
        level: z.coerce.number().default(5),
        tag: z.string().optional(),
      })
      .strict(),
  })
  const server = await buildMcpServer(info, calling(f.identity.userId))
  const client = await clientOf(server)
  try {
    const { tools } = await client.listTools()
    // an open input is spelled `true`: some clients mishandle zod's equivalent empty schema `{}`
    for (const t of tools.filter((t) => /^(cmd|query)_/.test(t.name))) assert.equal(t.inputSchema.additionalProperties, true, t.name)
    for (const t of tools) assert.notDeepEqual(t.inputSchema.additionalProperties, {}, t.name)
    const batch = tools.find((t) => t.name === 'batch')!.inputSchema as any
    assert.equal(batch.properties.commands.items.properties.input.additionalProperties, true, 'the batch item input is open too')
    const tool = tools.find((t) => t.name === 'cmd_item_create')!
    const schema = tool.inputSchema as { properties: Record<string, any>; required?: string[] }
    assert.deepEqual(schema.properties.name, { type: 'string', minLength: 1, description: 'the item name' })
    assert.equal(schema.properties.level.default, 5, 'the declared default is DESCRIBED')
    assert.deepEqual(schema.required, ['name'], 'required-ness follows the domain contract; protocol options stay optional')
    for (const option of ['dryRun', 'requestKey', 'contract']) assert.ok(schema.properties[option], `protocol option ${option} is listed`)
    // a call violating the business schema reaches the GATE (a canonical, audited refusal) — the SDK layer does not reject it
    const bad = await client.callTool({ name: 'cmd_item_create', arguments: { name: 7, surprise: true } })
    const body = JSON.parse((bad.content as { text: string }[])[0].text) as { ok: boolean; code?: string; stageName?: string }
    assert.equal(body.ok, false)
    assert.notEqual(body.stageName, undefined, `a gate refusal, not an SDK validation error: ${JSON.stringify(body)}`)
  } finally {
    await client.close()
    f.storage.close()
  }
})

test('command_contract refuses like the call itself would — unknown is unknown, hidden says why', async () => {
  const { me } = await assembleOrders({
    more: () =>
      registerCommand({
        name: 'vault.open', description: 'd', example: 'e', allowedRoles: ['clerk'], allowedAssurances: ['aal2'], scope: 'none', version: '1.0.0',
        input: z.object({}).strict(), output: z.null(), execute: async () => ({ events: [], result: null }),
      }),
  })
  const ask = async (who: Identity, command: string) => {
    const server = await buildMcpServer(info, { resolveIdentity: async () => who })
    const client = await clientOf(server)
    const { isError, body } = await answerOf(client, 'command_contract', { command })
    await client.close()
    return { ...(body as Refusal), isError }
  }
  assert.equal((await ask(me, 'order.place')).ok, true)
  const cases: Array<[string, Identity, string, number, string, string]> = [
    ['unknown', me, 'no.such', 0, 'gate.unknown_command', 'stop'],
    ['role', { ...me, role: 'boss' }, 'order.place', 3, 'gate.role_denied', 'stop'],
    ['delegation', { ...me, act: 'bot', delegation: { id: 'd', name: 'bot', scopes: ['x.y'] } }, 'order.place', 2, 'gate.delegation_denied', 'stop'],
    ['assurance', me, 'vault.open', 3, 'gate.assurance_required', 'reauthenticate'],
  ]
  for (const [label, who, command, stage, code, action] of cases) {
    const res = await ask(who, command)
    assert.equal(res.isError, true, label)
    assert.equal(res.stage, stage, `${label}: ${JSON.stringify(res)}`)
    assert.equal(res.code, code, label)
    assert.equal(res.recovery?.action, action, label)
  }
})

test('the tool list shows exactly the queries that can be called, under every kind of delegation', async () => {
  const f = await assembleStores()
  const names = ['seats', 'seat', 'takings', 'notices', 'ping']
  const scoped = ['seats', 'seat', 'takings', 'ping']
  const cases: Array<[scopes: string[], callable: string[]]> = [
    [['seat.book:T1'], ['ping']], [[], ['ping']], [['read:notices:T1'], ['ping']], [['read:seats:T1'], ['seats', 'ping']], [['read:seats'], ['seats', 'ping']],
    [['read:*:T1'], scoped], [['*:T1'], scoped], [['read:*'], names], [['*'], names],
  ]
  for (const [scopes, callable] of cases) {
    const label = JSON.stringify(scopes)
    const client = await clientOf(await buildMcpServer(info, { resolveIdentity: async () => f.agent(scopes) }))
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('query_')), callable.map((n) => `query_${n}`), label)
    const called = await answerOf(client, 'query_notices')
    assert.equal(called.isError, !callable.includes('notices'), 'a hidden tool called anyway is refused')
    if (called.isError) assert.equal(called.body.code, 'query.delegation_denied')
    await client.close()
  }
  f.storage.close()
})

test('the batch tool describes the limit the gate applies', async () => {
  const f = await assembleUndoDomain({ kernelOptions: { batchMaxItems: 25 } })
  const client = await clientOf(await buildMcpServer(info, calling(f.identity.userId)))
  const batch = JSON.stringify((await client.listTools()).tools.find((t) => t.name === 'batch'))
  assert.match(batch, /1-25 \{name, input\}/)
  assert.match(batch, /1 to 25 items/)
  await client.close()
  f.storage.close()
})
