/**
 * What an app may decide about its MCP surface — which commands·queries become tools, which tools it adds
 * itself, and when writes are paused. The contract: without options nothing changes; a list narrows every
 * place the surface would name or run an unpublished command (tool·catalog·contract·batch); a switch that
 * refuses, refuses before the gate; and the hints describe without ever deciding.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { allErrorCodes, executeCommand } from '@sudoke/kernel'
import { buildMcpServer, type McpSurfaceOptions } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from '../../kernel/test/undo-fixture.js'
import { contractFor } from '../../kernel/test/review-helpers.js'
import { calling, clientOf } from './connect.js'

type Body = Record<string, any>

const open = async (f: UndoFixture, options?: McpSurfaceOptions, extend?: (server: McpServer) => void) => {
  const server = await buildMcpServer({ name: 't', version: '1.0.0', catalogVersion: '1.0.0' }, calling(f.identity.userId), options)
  extend?.(server)
  const client = await clientOf(server)
  return {
    tools: async () => (await client.listTools()).tools,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args })
      const text = (res.content as { text: string }[])[0].text
      let body: Body = { text }
      try {
        body = JSON.parse(text) as Body
      } catch {
        // an SDK-level answer (an unknown tool) is plain text
      }
      return { isError: res.isError === true, body }
    },
    close: () => client.close(),
  }
}

const COMMON = ['batch', 'catalog', 'catalog_changes', 'catalog_status', 'command_contract', 'undo_execute', 'undo_preview', 'undo_status']
const itemCount = (f: UndoFixture) => Number((f.storage.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n)
const create = (name = 'A') => ({ name, contract: contractFor('item.create') })

test('without options every visible command stays a tool, as before', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f)
  const names = (await m.tools()).map((t) => t.name)
  for (const name of [...COMMON, 'cmd_item_create', 'cmd_item_rename', 'cmd_item_delete']) assert.ok(names.includes(name), name)
  await m.close()
  f.storage.close()
})

test('a command list narrows the tools, the catalog and the contract lookup together', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f, { expose: { commands: ['item.create'], queries: [] } })
  assert.deepEqual((await m.tools()).map((t) => t.name).sort(), [...COMMON, 'cmd_item_create'].sort())

  const catalog = (await m.call('catalog')).body
  assert.deepEqual(catalog.commands.map((c: Body) => c.name), ['item.create'])
  assert.deepEqual(catalog.queries, [])

  assert.equal((await m.call('command_contract', { command: 'item.create' })).body.ok, true)
  const hidden = await m.call('command_contract', { command: 'item.rename' })
  const absent = await m.call('command_contract', { command: 'no.such' })
  assert.equal(hidden.isError, true)
  assert.equal(hidden.body.reason.replace('item.rename', 'X'), absent.body.reason.replace('no.such', 'X'), 'unpublished reads exactly like unregistered')

  assert.equal((await m.call('cmd_item_create', create())).body.ok, true)
  assert.equal((await m.call('cmd_item_rename', { id: 'x', toName: 'B' })).isError, true, 'no tool exists')
  await m.close()
  f.storage.close()
})

test('batch does not carry an unpublished command past the list — the whole bundle is refused', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f, { expose: { commands: ['item.create'] } })
  const refused = await m.call('batch', {
    commands: [
      { name: 'item.create', input: create() },
      { name: 'item.delete', input: { id: 'x', contract: contractFor('item.delete') } },
    ],
  })
  assert.equal(refused.isError, true)
  assert.equal(refused.body.code, 'gate.unknown_command')
  assert.equal(itemCount(f), 0)
  // malformed envelopes still reach the gate, which refuses and audits them
  for (const commands of ['not-an-array', [null], []]) assert.equal((await m.call('batch', { commands })).isError, true)
  assert.equal((await m.call('batch', { commands: [{ name: 'item.create', input: create() }] })).body.ok, true)
  assert.equal(itemCount(f), 1)
  await m.close()
  f.storage.close()
})

test('an unknown name in a list fails the build — a typo never hides a tool silently', async () => {
  const f = await assembleUndoDomain()
  await assert.rejects(open(f, { expose: { commands: ['item.create', 'item.craete'] } }), /expose\.commands.*item\.craete/)
  await assert.rejects(open(f, { expose: { queries: ['nope'] } }), /expose\.queries.*nope/)
  f.storage.close()
})

test('expose.undo: false leaves the undo tools out', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f, { expose: { undo: false } })
  const names = (await m.tools()).map((t) => t.name)
  assert.deepEqual(names.filter((n) => n.startsWith('undo_')), [])
  assert.ok(names.includes('cmd_item_create'))
  await m.close()
  f.storage.close()
})

test('a tool the app registers on the returned server is listed as it is and can replace an unpublished command', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f, { expose: { commands: [], queries: [] } }, (server) => {
    server.registerTool('add_item_with_review', { description: 'app tool', _meta: { ui: 'ui://review' } }, async () => {
      const res = await executeCommand('item.create', create('from-app'), f.identity)
      return { content: [{ type: 'text', text: JSON.stringify(res) }] }
    })
  })
  const tools = await m.tools()
  assert.deepEqual(tools.filter((t) => !COMMON.includes(t.name)).map((t) => t.name), ['add_item_with_review'])
  assert.deepEqual(tools.find((t) => t.name === 'add_item_with_review')?._meta, { ui: 'ui://review' })
  assert.equal((await m.call('add_item_with_review')).body.ok, true)
  assert.equal(itemCount(f), 1)
  await m.close()
  f.storage.close()
})

test('writesDisabled refuses every write before the gate, keeps reads, and is asked on every call', async () => {
  const f = await assembleUndoDomain()
  let paused = false
  const m = await open(f, { writesDisabled: async () => paused })
  const made = (await m.call('cmd_item_create', create())).body
  assert.equal(made.ok, true)
  const preview = (await m.call('undo_preview', { sourceSeq: made.operation.seq })).body
  paused = true
  for (const [tool, args] of [
    ['cmd_item_create', create('B')],
    ['cmd_item_create', { ...create('B'), dryRun: true }],
    ['batch', { commands: [{ name: 'item.create', input: create('B') }] }],
    ['undo_execute', { sourceSeq: made.operation.seq, expectedPlanHash: String(preview.planHash ?? '') }],
  ] as const) {
    const { isError, body } = await m.call(tool, args as Record<string, unknown>)
    assert.equal(isError, true, tool)
    assert.equal(body.code, 'surface.writes_disabled', tool)
    assert.equal(body.recovery.action, allErrorCodes()[body.code].recovery, 'the code is in the published dictionary')
  }
  assert.equal(itemCount(f), 1)
  assert.equal((await m.call('catalog')).body.ok, true)
  assert.ok((await m.tools()).some((t) => t.name === 'cmd_item_create'), 'the list does not flicker with the switch')
  paused = false
  assert.equal((await m.call('cmd_item_create', create('B'))).body.ok, true, 'the next call sees the switch')
  await m.close()
  f.storage.close()
})

test('a writesDisabled that throws counts as paused', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f, {
    writesDisabled: () => {
      throw new Error('flag store down')
    },
  })
  assert.equal((await m.call('cmd_item_create', create())).body.code, 'surface.writes_disabled')
  assert.equal(itemCount(f), 0)
  await m.close()
  f.storage.close()
})

test('every tool tells reads from writes — destructive comes from the command, and is assumed when undeclared', async () => {
  const f = await assembleUndoDomain()
  const m = await open(f)
  const hints = Object.fromEntries((await m.tools()).map((t) => [t.name, t.annotations]))
  for (const name of ['catalog', 'catalog_status', 'catalog_changes', 'command_contract', 'undo_status', 'undo_preview']) assert.equal(hints[name]?.readOnlyHint, true, name)
  for (const name of ['batch', 'undo_execute', 'cmd_item_delete']) assert.deepEqual(hints[name], { readOnlyHint: false, destructiveHint: true, openWorldHint: false }, name)
  assert.equal(hints.cmd_item_create?.destructiveHint, false, 'item.create declares destructive: false')
  assert.equal((await m.call('catalog')).body.commands.find((c: Body) => c.name === 'item.create').destructive, false)
  await m.close()
  f.storage.close()
})
