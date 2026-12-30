/** The README's route, as printed, in the app of the kernel's own guides: it compiles beside them, lists and calls tools, and refuses in the words of a
 * route an app writes by hand. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { ensureUser, issueUserToken } from '@sudoke/identity'
import { compileProblems, guideExamples, writeExamples } from '../../kernel/test/docs-examples.js'

const examples = guideExamples([fileURLToPath(new URL('../README.md', import.meta.url))])
const { dir, load } = writeExamples(examples)
process.chdir(dir) // the quick start keeps its data in ./data
{
  const { log } = console
  console.log = () => {} // … and prints what it did
  try {
    await load('app.ts')
  } finally {
    console.log = log
  }
}

/** One request to the route, answered as JSON-RPC */
const call = async (method: string, params: object, bearer?: string): Promise<any> => {
  const { handleMcp } = await load('mcp.ts')
  const res: Response = await handleMcp(
    new Request('http://app/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  )
  assert.equal(res.status, 200, await res.clone().text())
  return ((await res.json()) as any).result
}

test('the route compiles under strict settings, beside every example of the kernel', () => {
  assert.ok(examples.has('mcp.ts'))
  assert.deepEqual(compileProblems(dir, [...examples.keys()]), [])
})

test('the MCP route lists and calls tools, one server per request', async () => {
  const token = await issueUserToken(await ensureUser('clerk@example.com', 'Clerk', 'clerk'))
  const names = (await call('tools/list', {}, token)).tools.map((t: { name: string }) => t.name)
  for (const tool of ['cmd_item_create', 'query_history', 'catalog', 'catalog_status', 'catalog_changes', 'command_contract', 'batch', 'undo_status', 'undo_preview', 'undo_execute'])
    assert.ok(names.includes(tool), `${tool} is listed`)
  const anonymous = await call('tools/call', { name: 'cmd_item_create', arguments: { name: 'x' } })
  assert.equal(JSON.parse(anonymous.content[0].text).code, 'auth.token_invalid')
  const { handleMcp } = await load('mcp.ts')
  assert.equal((await handleMcp(new Request('http://app/mcp'))).status, 405)
})

test('a route written by hand and command_contract refuse in the same words', async () => {
  const { contractRoute } = await load('contract-route.ts')
  const visitor = await issueUserToken(await ensureUser('visitor@example.com', 'Visitor', 'visitor', 'pw'))
  const byHand = await contractRoute(new Request('http://app/api/contracts/item.create', { headers: { authorization: `Bearer ${visitor}` } }))
  const byTool = await call('tools/call', { name: 'command_contract', arguments: { command: 'item.create' } }, visitor)
  const refusal = (await byHand.json()) as { code: string }
  assert.equal(refusal.code, 'gate.role_denied')
  assert.deepEqual(refusal, JSON.parse(byTool.content[0].text))
})
