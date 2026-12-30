/**
 * Who is calling an MCP server — answered by a function of the app, asked when the server is built and again at every list and every call. A caller
 * who is missing, or valid no longer, is refused in the words of stage 1 and nothing runs; accounts that cannot be read are an outage and no verdict;
 * a session too weak for a tool does not see it, and is told how to go on when it calls it anyway.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadIdentity } from '@sudoke/kernel'
import { buildMcpServer, type McpIdentitySource } from '../src/index.js'
import { accountSource } from '../../kernel/test/accounts.js'
import { assembleOrders, contract } from '../../kernel/test/order-fixture.js'
import { contractFor } from '../../kernel/test/review-helpers.js'
import { assembleVault, at, contractOf, domainEvents, lastAudit } from '../../kernel/test/session-fixture.js'
import { assembleUndoDomain, type UndoFixture } from '../../kernel/test/undo-fixture.js'
import { answerOf as call, calling, clientOf, nobody } from './connect.js'

const HOUR = 3_600_000
const info = { name: 't', version: '1.0.0', catalogVersion: '1.0.0' }
const connect = async (caller: McpIdentitySource) => clientOf(await buildMcpServer(info, caller))
const bodyOf = (res: unknown) => JSON.parse(((res as { content: { text: string }[] }).content)[0].text) as Record<string, any>
const itemCount = (f: UndoFixture) => Number((f.storage.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n)
const insertDelegation = (f: UndoFixture, id: string) =>
  f.storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, f.identity.userId, 'Agent', '["*"]', new Date().toISOString(), new Date(Date.now() + HOUR).toISOString())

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

test('the caller is a function, and an Authorization header is told where it is verified now', async () => {
  const f = await assembleUndoDomain()
  for (const wrong of ['Bearer x', undefined, null, () => null, {}]) await assert.rejects(() => buildMcpServer(info, wrong as never), /takes \{ resolveIdentity \}.*identityFromToken/)
  f.storage.close()
})

test('without a caller, cmd_* and private query_* answer the stage-1 refusal and execute nothing', async () => {
  const f = await assembleUndoDomain()
  const anon = await connect(nobody)
  try {
    for (const [tool, args] of [
      ['cmd_item_create', { name: 'A', contract: contractFor('item.create') }],
      ['query_item.list', {}],
    ] as const) {
      const { isError, body } = await call(anon, tool, args)
      assert.equal(isError, true, tool)
      assert.equal(body.code, 'auth.token_invalid', tool)
      assert.equal(body.stage, 1, tool)
      assert.deepEqual(body.recovery, { action: 'reauthenticate' }, tool)
    }
    assert.equal(itemCount(f), 0)
  } finally {
    await anon.close()
  }
  f.storage.close()
})

test('a delegation revoked AFTER the server was built is refused at call time on cmd_* and query_*', async () => {
  const f = await assembleUndoDomain()
  insertDelegation(f, 'del-mcp')
  const client = await connect(calling(f.identity.userId, 'del-mcp'))
  try {
    const before = await call(client, 'cmd_item_create', { name: 'A', contract: contractFor('item.create') })
    assert.equal(before.isError, false, 'the delegation works while valid')
    f.storage.raw.prepare('UPDATE delegations SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), 'del-mcp')
    for (const [tool, args] of [
      ['cmd_item_create', { name: 'B', contract: contractFor('item.create') }],
      ['query_item.list', {}],
    ] as const) {
      const { isError, body } = await call(client, tool, args)
      assert.equal(isError, true, tool)
      assert.equal(body.code, 'auth.token_invalid', tool)
      assert.match(String(body.reason), /invalidated/, tool)
    }
    assert.equal(itemCount(f), 1, 'only the pre-revocation create landed')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('accounts that cannot be read are an outage on every tool, not an unknown caller — also for a server built meanwhile', async () => {
  const f = await assembleUndoDomain()
  const { accountById } = accountSource
  const down = async () => { throw new Error('connect ECONNREFUSED') }
  const up = () => void (accountSource.accountById = accountById)
  const client = await connect(calling(f.identity.userId))
  accountSource.accountById = down
  try {
    for (const tool of ['cmd_item_create', 'catalog', 'catalog_status', 'undo_status']) {
      const { body: refused } = await call(client, tool)
      assert.deepEqual([refused.ok, refused.stage, refused.code, refused.recovery.action], [false, 1, 'gate.execution_failed', 'retry'], tool)
    }
    assert.ok((await client.listTools()).tools.some((t) => t.name === 'catalog_status'), 'the tool list still answers — as for nobody')
    // a resolver that builds on loadIdentity passes the outage on, while one that fails on its own has identified nobody
    for (const [resolveIdentity, code] of [
      [async () => { const base = await loadIdentity(f.identity.userId); return base && { ...base, session: { assurance: 'aal2' } } }, 'gate.execution_failed'],
      [async () => { throw new Error('JWTExpired') }, 'auth.token_invalid'],
    ] as const) {
      const other = await connect({ resolveIdentity })
      assert.equal((await call(other, 'catalog_status')).body.code, code)
      await other.close()
    }
    const builtDuring = await connect(calling(f.identity.userId))
    up()
    assert.equal((await call(client, 'catalog_status')).body.ok, true, 'the same server works again once the accounts can be read')
    assert.equal((await call(builtDuring, 'catalog_status')).body.ok, true, 'also one that was built during the outage')
    await builtDuring.close()
    // tables that the source says are missing are no outage: a retry would not help
    accountSource.accountById = async () => { throw Object.assign(new Error('the table of accounts is missing in "app"'), { code: 'STORAGE_NOT_PREPARED' }) }
    const lines = await printedBy(async () => assert.equal((await call(client, 'catalog_status')).body.code, 'gate.storage_not_prepared'))
    assert.deepEqual(lines.map((l) => [l.code, l.hint]), [['gate.storage_not_prepared', 'the table of accounts is missing in "app"']])
    await client.close()
  } finally {
    up()
    f.storage.close()
  }
})

test('an identity source that was down while the MCP server was built is heard again on the next call', async () => {
  const { me } = await assembleOrders()
  let up = false
  const server = await buildMcpServer({ name: 't', version: '1', catalogVersion: '1' }, { resolveIdentity: async () => { if (!up) throw new Error('jwks unreachable'); return me } })
  const client = await clientOf(server)
  const place = async () => (await call(client, 'cmd_order_place', { customer: { id: 'c1' }, contract: contract('order.place') })).body
  assert.equal((await place()).code, 'auth.token_invalid')
  up = true
  assert.equal((await place()).ok, true, 'the write tools work again, like the query tools always did')
  await client.close()
})

test('buildMcpServer({ resolveIdentity }) — list, command, query, catalog and undo tools run on the injected identity; the kernel verifies nothing itself', async () => {
  const f = await assembleVault()
  let resolved = 0
  const server = await buildMcpServer(info, {
    // what a surface does: verify ITS token (an external provider's — never the kernel secret), load
    // the account through the kernel, attach what only the session knows
    resolveIdentity: async () => {
      resolved++
      return at((await loadIdentity(f.admin.userId))!, 'aal2')
    },
  })
  assert.ok(resolved >= 1, 'identified through the injected source at build time')
  const client = await clientOf(server)
  try {
    const before = resolved
    const tools = (await client.listTools()).tools.map((t) => t.name)
    assert.ok(resolved > before, 'and again at list time')
    for (const name of ['cmd_vault_open', 'cmd_note_add', 'query_vault.contents', 'query_notes', 'catalog', 'undo_preview', 'batch']) assert.ok(tools.includes(name), name)
    const opened = bodyOf(await client.callTool({ name: 'cmd_vault_open', arguments: { id: 'v1', contract: contractOf('vault.open') } }))
    assert.equal(opened.ok, true, JSON.stringify(opened))
    assert.equal(lastAudit(f).subject.userId, f.admin.userId)
    assert.equal(lastAudit(f).subject.assurance, 'aal2')
    assert.deepEqual(bodyOf(await client.callTool({ name: 'query_vault.contents', arguments: {} })), { ok: true, result: ['gold'] })
    const catalog = bodyOf(await client.callTool({ name: 'catalog', arguments: {} }))
    assert.deepEqual(catalog.identity.session, { assurance: 'aal2' })
    assert.ok(catalog.commands.some((c: { name: string }) => c.name === 'vault.open'))
    const status = bodyOf(await client.callTool({ name: 'undo_status', arguments: { sourceSeqs: [opened.operation.seq] } }))
    assert.equal(status.ok, true, JSON.stringify(status))
    const preview = bodyOf(await client.callTool({ name: 'undo_preview', arguments: { sourceSeq: opened.operation.seq } }))
    assert.equal(preview.status, 'unavailable', 'the undo surface answers for the injected identity (this domain declares undo unavailable)')
    assert.equal(bodyOf(await client.callTool({ name: 'catalog_status', arguments: {} })).ok, true)
  } finally {
    await client.close()
    f.storage.close()
  }
})

test('an injected identity below the requirement — the tool is hidden, a call is refused with the stable code, and a step-up applies to the next request', async () => {
  const f = await assembleVault()
  let assurance: string | null = 'aal1'
  const server = await buildMcpServer(info, {
    resolveIdentity: async () => (assurance === null ? null : at((await loadIdentity(f.admin.userId))!, assurance)),
  })
  const client = await clientOf(server)
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name)
    assert.equal(tools.includes('cmd_vault_open'), false, 'hidden from the aal1 session')
    assert.equal(tools.includes('query_vault.contents'), false)
    assert.ok(tools.includes('cmd_note_add'))
    // a hidden tool called anyway reaches the gate — the refusal tells the caller how to recover
    const refused = await client.callTool({ name: 'cmd_vault_open', arguments: { id: 'v1', contract: contractOf('vault.open') } })
    assert.equal(refused.isError, true)
    assert.equal(bodyOf(refused).code, 'gate.assurance_required')
    assert.deepEqual(bodyOf(refused).recovery, { action: 'reauthenticate' })
    assert.equal(bodyOf(await client.callTool({ name: 'query_vault.contents', arguments: {} })).code, 'query.assurance_required')
    assert.equal(bodyOf(await client.callTool({ name: 'command_contract', arguments: { command: 'vault.open' } })).ok, false, 'the contract of a hidden command is not disclosed')
    assert.equal(domainEvents(f), 0)
    // step-up: the SAME server instance re-reads the identity source on the next request
    assurance = 'aal2'
    assert.ok((await client.listTools()).tools.some((t) => t.name === 'cmd_vault_open'))
    assert.equal(bodyOf(await client.callTool({ name: 'cmd_vault_open', arguments: { id: 'v1', contract: contractOf('vault.open') } })).ok, true)
    // the source stops identifying the caller (token expired) — refused as unauthenticated from then on
    assurance = null
    const expired = await client.callTool({ name: 'cmd_note_add', arguments: { id: 'n1', contract: contractOf('note.add') } })
    assert.equal(bodyOf(expired).code, 'auth.token_invalid')
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).filter((n) => n.startsWith('cmd_')), [])
  } finally {
    await client.close()
    f.storage.close()
  }
})

test('an identity source that answers null or throws identifies nobody', async () => {
  const f = await assembleVault()
  for (const resolveIdentity of [async () => null, async () => { throw new Error('jwks unreachable') }]) {
    const client = await connect({ resolveIdentity })
    try {
      const res = await client.callTool({ name: 'cmd_note_add', arguments: { id: 'n1', contract: contractOf('note.add') } })
      assert.equal(res.isError, true)
      assert.equal(bodyOf(res).code, 'auth.token_invalid')
      assert.equal(bodyOf(await client.callTool({ name: 'catalog_status', arguments: {} })).code, 'auth.token_invalid')
    } finally {
      await client.close()
    }
  }
  // an identity as loadIdentity answers it carries no session assurance, so it cannot run a command that declares a requirement
  assert.equal((await loadIdentity(f.admin.userId))?.session, undefined)
  const client = await connect(calling(f.admin.userId))
  try {
    assert.equal(bodyOf(await client.callTool({ name: 'cmd_note_add', arguments: { id: 'n2', contract: contractOf('note.add') } })).ok, true)
    assert.equal(bodyOf(await client.callTool({ name: 'cmd_vault_open', arguments: { id: 'v1', contract: contractOf('vault.open') } })).code, 'gate.assurance_required')
  } finally {
    await client.close()
    f.storage.close()
  }
})
