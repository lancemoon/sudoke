/**
 * What the package hands out (I3 · I4) — no exported function applies an event the ledger does not hold. A read table
 * filled that way agrees with nobody: no record says why the row is there, and the next replay takes it away.
 *
 * What it must not keep back (I6), so that a surface an app writes answers in the kernel's words, is proved where such a surface is:
 * packages/mcp is built from exported names only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, executeCommand, PROTOCOL_VERSION, rebuildProjections } = kernel

async function assemble() {
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, seq INTEGER)')
  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts({ 'item.created': z.object({ id: z.string() }).strict() })
  kernel.registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on('item.created', async (p, ctx) => void (await db.prepare('INSERT INTO items VALUES (?, ?)').run(p.id, ctx.seq)), { writes: ['items'] }),
  })
  kernel.registerCommand({
    name: 'item.create', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({ id: z.string() }).strict(), output: z.null(),
    execute: async (i) => ({ events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id } }], result: null }),
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.sealRegistries()
  const items = async () => ((await db.prepare('SELECT id FROM items ORDER BY id').all()) as Array<{ id: string }>).map((r) => r.id)
  return { storage, items }
}

test('an app cannot apply an event to the read tables without recording it', async () => {
  const f = await assemble()
  // what an app could write in one line: import the function, hand it an event of its own making
  const apply = (kernel as Record<string, unknown>).applyDomainEvent as ((e: unknown, ctx: unknown) => Promise<void>) | undefined
  await apply?.({ type: 'item.created', aggregate_type: 'item', aggregate_id: 'ghost', payload: { id: 'ghost' } }, { seq: 0, ts: '2026-01-01T00:00:00.000Z', eventVersion: 1 })
  assert.deepEqual(await f.items(), [], 'no row without a record')
  assert.equal(apply, undefined, 'the function is not part of the package surface')
  f.storage.close()
})

test('the two ways left both end at the ledger: a command, and a replay of what commands recorded', async () => {
  const f = await assemble()
  const me = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const res = await executeCommand(
    'item.create',
    { id: 'i1', contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.create')!, protocolVersion: PROTOCOL_VERSION } },
    me,
  )
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.deepEqual(await f.items(), ['i1'])
  await rebuildProjections()
  assert.deepEqual(await f.items(), ['i1'])
  f.storage.close()
})
