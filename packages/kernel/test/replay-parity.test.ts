/**
 * Replay parity (I3) — the read tables a rebuild produces are the ones live execution produced, row for
 * row. Live application and replay must therefore hand a projection rule the SAME event: the same format
 * version, and the payload as the ledger recorded it (not the richer in-memory object it came from).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeCommand,
  PROTOCOL_VERSION,
  rebuildProjections,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerEventTranslations,
  registerEventVersions,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type Identity,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

async function assemble(payload: () => Record<string, unknown>) {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({ 'log.plain': z.any(), 'log.versioned': z.any() })
  registerEventVersions({ 'log.versioned': 4 })
  registerEventTranslations({ 'log.versioned': { 1: (p) => p, 2: (p) => p, 3: (p) => p } })
  await db.exec('CREATE TABLE seen (seq INTEGER PRIMARY KEY, type TEXT, version TEXT, keys TEXT, body TEXT)')
  registerAppProjector({
    initTables: ['seen'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['seen'] }, () => {
      for (const type of ['log.plain', 'log.versioned'])
        on(type, async (p, ctx) => {
          const describe = (v: unknown) => (v === undefined ? 'undefined' : v === null ? 'null' : `${(v as object).constructor.name}:${String(v)}`)
          await db.prepare('INSERT INTO seen VALUES (?,?,?,?,?)').run(
            ctx.seq, type, String(ctx.eventVersion), Object.keys(p).join(','), Object.values(p).map(describe).join('|'),
          )
        })
    }),
  })
  registerCommand({
    name: 'log.write', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.null(),
    execute: async () => ({
      events: ['log.plain', 'log.versioned'].map((type) => ({ type, aggregate_type: 'log', aggregate_id: 'l1', payload: payload() })),
      result: null,
    }),
  })
  registerUndoReadGate(async () => {})
  registerUndoPolicies(Object.fromEntries(['log.plain', 'log.versioned'].map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const write = () => executeCommand('log.write', { contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('log.write')!, protocolVersion: PROTOCOL_VERSION } }, me)
  const rows = () => db.prepare('SELECT * FROM seen ORDER BY seq').all() as Promise<Array<{ type: string; version: string; keys: string; body: string }>>
  return { storage, write, rows }
}

test('a projection rule receives the same format version live and on replay — 1 when none was registered', async () => {
  const f = await assemble(() => ({ id: 'a' }))
  assert.equal((await f.write()).ok, true)
  const live = await f.rows()
  assert.deepEqual(live.map((r) => [r.type, r.version]), [['log.plain', '1'], ['log.versioned', '4']])
  await rebuildProjections()
  assert.deepEqual(await f.rows(), live)
  f.storage.close()
})

test('a projection rule receives the payload the ledger recorded — live and replay see the same keys and types', async () => {
  const f = await assemble(() => ({ at: new Date(0), missing: undefined, ratio: Number.NaN, nested: { gone: undefined, when: new Date(1) } }))
  assert.equal((await f.write()).ok, true)
  const live = await f.rows()
  await rebuildProjections()
  assert.deepEqual(await f.rows(), live, 'the rebuilt rows equal the live ones')
  assert.equal(live[0].keys, 'at,ratio,nested')
  assert.match(live[0].body, /^String:1970-01-01T00:00:00\.000Z\|null\|/)
  f.storage.close()
})

test('a rule that edits the payload it was given changes nothing outside it', async () => {
  const shared = { id: 'a', list: [1] }
  const f = await assemble(() => shared)
  assert.equal((await f.write()).ok, true)
  shared.list.push(2)
  await rebuildProjections()
  assert.equal(((await f.rows())[0] as { body: string }).body.includes('Array:1'), true)
  f.storage.close()
})
