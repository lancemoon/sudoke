/**
 * What a client gets, to the letter — the tools of a small app with their descriptions, input schemas and hints, and an answer of each kind of tool.
 * shelf-answers.json was written by the MCP surface while it was still inside the kernel (0.14): moving it here changed nothing a client sees.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerCommand } from '@sudoke/kernel'
import { z } from 'zod'
import { buildMcpServer, mcpToolNameOf } from '../src/index.js'
import { clientOf } from './connect.js'
import { assembleShelf, withoutKernelTexts } from './shelf-app.js'
import { shelfAnswers } from './shelf-answers.js'

const pinned = JSON.parse(readFileSync(new URL('shelf-answers.json', import.meta.url), 'utf8')) as Awaited<ReturnType<typeof shelfAnswers>>
const info = { name: 'shelf', version: '1.0.0', catalogVersion: '1.0.0' }

test('the tool list and the answers are those of the surface that was inside the kernel, byte for byte', async () => {
  const { lists, answers } = await shelfAnswers(buildMcpServer)
  assert.deepEqual([lists.reader, lists.nobody], [pinned.lists.reader, pinned.lists.nobody])
  assert.deepEqual(lists.keeper.map((t) => t.name), pinned.lists.keeper.map((t) => t.name))
  // compared as text: the order of the members counts too
  lists.keeper.forEach((tool, i) => assert.equal(JSON.stringify(tool), JSON.stringify(pinned.lists.keeper[i]), tool.name))
  assert.equal(answers.length, pinned.answers.length)
  answers.forEach((a, i) => assert.equal(JSON.stringify({ ...a, text: withoutKernelTexts(a.text) }), JSON.stringify(pinned.answers[i]), `${a.tool}, asked by ${a.asked}`))
  // one of each kind was asked
  const kinds = new Set(pinned.answers.map((a) => a.tool.replace(/^(cmd|query)_.*/, '$1')))
  assert.deepEqual([...kinds].sort(), ['batch', 'catalog', 'catalog_changes', 'catalog_status', 'cmd', 'command_contract', 'query', 'undo_execute', 'undo_preview', 'undo_status'])
})

test('a command registered anywhere is a tool, with nothing written for it', async () => {
  const f = await assembleShelf(undefined, () =>
    registerCommand({
      name: 'shelf.dustOff', description: 'Dust the shelf off', example: 'shelf.dustOff {}', allowedRoles: ['keeper'], scope: 'none', version: '1.0.0',
      input: z.object({ cloth: z.string() }).strict(), output: z.null(), execute: async () => ({ events: [], result: null }),
    }),
  )
  const client = await clientOf(await buildMcpServer(info, { resolveIdentity: async () => f.keeper }))
  const tool = (await client.listTools()).tools.find((t) => t.name === mcpToolNameOf('shelf.dustOff'))
  assert.deepEqual([tool?.name, tool?.description], ['cmd_shelf_dust_off', '[keeper] Dust the shelf off'])
  assert.deepEqual(tool?.inputSchema.required, ['cloth'])
  await client.close()
  f.storage.close()
})

test('listing the tools calls the default functions of the contracts, building the server does not', async () => {
  let calls = 0
  const f = await assembleShelf(() => calls++)
  const during = async (run: () => Promise<unknown>) => {
    calls = 0
    await run()
    return calls
  }
  const connect = async (who: typeof f.keeper) => clientOf(await buildMcpServer(info, { resolveIdentity: async () => who }))
  let keeper!: Awaited<ReturnType<typeof connect>>
  assert.equal(await during(async () => (keeper = await connect(f.keeper))), 0, 'building')
  // the conversion to JSON schema reads the default twice, and no result is kept from one list to the next
  for (const which of ['the first list', 'the next list']) assert.equal(await during(() => keeper.listTools()), 2, which)
  // every tool is converted before the list is cut down to what the caller may use
  const reader = await connect(f.reader)
  assert.equal(await during(async () => assert.ok(!(await reader.listTools()).tools.some((t) => t.name === 'cmd_book_add'))), 2, 'a tool the caller does not see')
  assert.equal(await during(() => keeper.callTool({ name: 'cmd_book_add', arguments: { id: 'b1' } })), 0, 'a call: only the gate fills a default in, and this one never got that far')
  for (const client of [keeper, reader]) await client.close()
  f.storage.close()
})

test('a default that differs from call to call is listed with the value of the moment', async () => {
  const f = await assembleShelf(undefined, () =>
    registerCommand({
      name: 'shelf.label', description: 'Label the shelf', example: 'shelf.label {}', allowedRoles: ['keeper'], scope: 'none', version: '1.0.0',
      input: z.object({ code: z.string().default(() => crypto.randomUUID()) }).strict(), output: z.null(), execute: async () => ({ events: [], result: null }),
    }),
  )
  const client = await clientOf(await buildMcpServer(info, { resolveIdentity: async () => f.keeper }))
  const listed = async () => ((await client.listTools()).tools.find((t) => t.name === 'cmd_shelf_label')!.inputSchema.properties as { code: { default: string } }).code.default
  const [first, next] = [await listed(), await listed()]
  assert.match(first, /^[\da-f-]{36}$/)
  assert.notEqual(first, next)
  await client.close()
  f.storage.close()
})
