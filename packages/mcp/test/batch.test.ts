/**
 * The batch MCP tool — the write lane cmd_* serves, opened as ONE common tool over the kernel's
 * executeBatch (the same entry REST apps call). Proves the acceptance contract: listing beside the
 * common tools, per-item gate judgment with atomic rollback, an envelope the SDK layer DESCRIBES but
 * never judges (0·21·non-array reach the gate as audited gate.schema_invalid), item-level option
 * refusals, top-level requestKey replay and conflict, refusal parity with the direct lane (no new
 * exposure for hidden commands), and call-time identity (unauthenticated·deactivated).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { executeBatch, type Identity } from '@sudoke/kernel'
import { buildMcpServer, type McpIdentitySource } from '../src/index.js'
import { assembleUndoDomain, type UndoFixture } from '../../kernel/test/undo-fixture.js'
import { contractFor } from '../../kernel/test/review-helpers.js'
import { calling, clientOf, nobody } from './connect.js'

type ToolBody = Record<string, unknown> & { ok?: boolean; code?: string; stage?: number; results?: unknown[]; replayed?: boolean }

const callBatch = async (client: import('@modelcontextprotocol/sdk/client/index.js').Client, args: Record<string, unknown>) => {
  const res = await client.callTool({ name: 'batch', arguments: args })
  return { isError: res.isError === true, body: JSON.parse(((res.content as { text: string }[])[0]).text) as ToolBody }
}

const connect = async (caller: McpIdentitySource, instructions?: string) => clientOf(await buildMcpServer({ name: 't', version: '1.0.0', catalogVersion: '1.0.0', instructions }, caller))

const itemCount = (f: UndoFixture) => Number((f.storage.raw.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n)

/** two valid creates — the canonical happy-path bundle */
const twoCreates = () => [
  { name: 'item.create', input: { name: 'A', contract: contractFor('item.create') } },
  { name: 'item.create', input: { name: 'B', contract: contractFor('item.create') } },
]

test('tools/list answers batch beside the common tools — an unauthenticated call is refused before anything executes', async () => {
  const f = await assembleUndoDomain()
  const anon = await connect(nobody)
  try {
    const listed = await anon.listTools()
    const names = listed.tools.map((t) => t.name)
    assert.ok(names.includes('batch'), `batch is listed for any identity (got: ${names.join(', ')})`)
    const { isError, body } = await callBatch(anon, { commands: twoCreates() })
    assert.equal(isError, true)
    assert.equal(body.code, 'auth.token_invalid')
    assert.equal(body.stage, 1)
  } finally {
    await anon.close()
  }
  f.storage.close()
})

test('a 1-20 batch executes through the gate — items answer per-item results and operation pointers', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    const { isError, body } = await callBatch(client, { commands: twoCreates() })
    assert.equal(isError, false)
    assert.equal(body.ok, true)
    const results = body.results as Array<{ name: string; ok: boolean; result: { name: string }; operation?: { id: string; seq: number } }>
    assert.equal(results.length, 2)
    assert.deepEqual(results.map((r) => r.name), ['item.create', 'item.create'])
    for (const r of results) {
      assert.equal(r.ok, true)
      assert.ok(r.operation?.id.startsWith('op_'), 'each item answers its own operation pointer (0.8.0 contract)')
    }
    assert.equal(itemCount(f), 2)
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('the SDK layer never judges the envelope — 0 items, 21 items and a non-array reach the gate as gate.schema_invalid', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    for (const commands of [[], Array.from({ length: 21 }, () => twoCreates()[0]), 'not-an-array'] as unknown[]) {
      const { isError, body } = await callBatch(client, { commands })
      assert.equal(isError, true)
      assert.equal(body.code, 'gate.schema_invalid', `the gate — not the SDK schema — refuses the envelope (${typeof commands})`)
      assert.equal(body.stage, 4)
    }
    assert.equal(itemCount(f), 0, 'nothing executed in any of the three refusals')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('a mid-batch refusal rolls the whole batch back — only the refusal remains', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    const commands = [
      ...twoCreates(),
      { name: 'item.rename', input: { id: 'no-such-item', toName: 'X', contract: contractFor('item.rename') } },
    ]
    const { isError, body } = await callBatch(client, { commands })
    assert.equal(isError, true)
    assert.equal(body.code, 'item.not_found')
    assert.ok(String(body.reason ?? '').includes('#2'), 'the refusal names the failing index')
    assert.equal(itemCount(f), 0, 'the two earlier creates were rolled back with the refused third item')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('item-level requestKey·dryRun and a tool-level dryRun are refused — nothing executes', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    const itemKey = [{ name: 'item.create', input: { name: 'A', requestKey: 'item-level', contract: contractFor('item.create') } }]
    const itemDry = [{ name: 'item.create', input: { name: 'A', dryRun: true, contract: contractFor('item.create') } }]
    for (const [label, args] of [
      ['item requestKey', { commands: itemKey }],
      ['item dryRun', { commands: itemDry }],
      ['tool dryRun', { commands: twoCreates(), dryRun: true }],
    ] as const) {
      const { isError, body } = await callBatch(client, args as Record<string, unknown>)
      assert.equal(isError, true, label)
      assert.equal(body.code, 'gate.option_not_supported', label)
    }
    assert.equal(itemCount(f), 0, 'no option-bearing batch executed anything')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('the top-level requestKey replays the stored batch — a different input under the same key is a conflict', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    const first = await callBatch(client, { commands: twoCreates(), requestKey: 'bundle-1' })
    assert.equal(first.isError, false)
    const again = await callBatch(client, { commands: twoCreates(), requestKey: 'bundle-1' })
    assert.equal(again.isError, false)
    assert.equal(again.body.replayed, true, 'the resend answers the stored result, not a re-execution')
    assert.deepEqual(again.body.results, first.body.results)
    assert.equal(itemCount(f), 2, 'the replay wrote nothing new')
    const conflict = await callBatch(client, {
      commands: [{ name: 'item.create', input: { name: 'C', contract: contractFor('item.create') } }],
      requestKey: 'bundle-1',
    })
    assert.equal(conflict.isError, true)
    assert.equal(conflict.body.code, 'gate.idempotency_key_conflict')
    assert.equal(itemCount(f), 2, 'the conflicting input executed nothing')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('a hidden command refuses with the SAME code as the direct lane — the tool adds no exposure', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.outsider.userId))
  try {
    const commands = twoCreates()
    const { isError, body } = await callBatch(client, { commands })
    assert.equal(isError, true)
    // REST calls executeBatch directly — equality with this call IS the parity contract
    const direct = (await executeBatch(commands, f.outsider as Identity)) as ToolBody
    assert.equal(body.code, direct.code, 'same refusal code as the direct (REST) lane')
    assert.equal(body.stage, direct.stage)
    assert.equal(body.reason, direct.reason, 'same refusal sentence — no new information through the tool')
    assert.equal(itemCount(f), 0)
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('a batch stored on the direct (REST) lane replays through the MCP tool — one idempotency row, two transports', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    const commands = twoCreates()
    const direct = await executeBatch(commands, f.identity, 'cross-1')
    assert.equal((direct as ToolBody).ok, true)
    const { isError, body } = await callBatch(client, { commands, requestKey: 'cross-1' })
    assert.equal(isError, false)
    assert.equal(body.replayed, true, 'the MCP resend answers the row the direct lane stored — the items traveled byte-for-byte both ways (RawArgField)')
    assert.deepEqual(body.results, (direct as ToolBody).results)
    assert.equal(itemCount(f), 2, 'the cross-transport replay wrote nothing new')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('boundary atomicity — a refusal at the 20th item rolls items 1-19 back', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    const commands = [
      ...Array.from({ length: 19 }, (_, i) => ({ name: 'item.create', input: { name: `N${i}`, contract: contractFor('item.create') } })),
      { name: 'item.rename', input: { id: 'no-such-item', toName: 'X', contract: contractFor('item.rename') } },
    ]
    assert.equal(commands.length, 20, 'the gate cap itself — the boundary the rollback must survive')
    const { isError, body } = await callBatch(client, { commands })
    assert.equal(isError, true)
    assert.equal(body.code, 'item.not_found')
    assert.equal(itemCount(f), 0, 'all 19 earlier creates rolled back with the refused 20th item')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('a user deactivated AFTER the server was built is refused at call time', async () => {
  const f = await assembleUndoDomain()
  const client = await connect(calling(f.identity.userId))
  try {
    f.storage.raw.prepare("UPDATE users SET status = 'inactive' WHERE id = ?").run(f.identity.userId)
    const { isError, body } = await callBatch(client, { commands: twoCreates() })
    assert.equal(isError, true)
    assert.equal(body.code, 'auth.token_invalid')
    assert.equal(itemCount(f), 0, 'the deactivated caller executed nothing')
  } finally {
    await client.close()
  }
  f.storage.close()
})

test('appInfo.instructions reaches the client at initialize — omitted, nothing is sent', async () => {
  const f = await assembleUndoDomain()
  const described = await connect(nobody, 'Item records. Use it to look up or change an item.')
  const plain = await connect(nobody)
  try {
    assert.equal(described.getInstructions(), 'Item records. Use it to look up or change an item.')
    assert.equal(plain.getInstructions(), undefined)
  } finally {
    await described.close()
    await plain.close()
  }
  f.storage.close()
})
