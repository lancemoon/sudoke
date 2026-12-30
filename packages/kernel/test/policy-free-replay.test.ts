/**
 * A policy-free assembly — every command scope:'none', no registerAppPolicy — is a supported shape
 * (policy.ts: scopesFor then contributes an empty scope list). A requestKey redelivery in such an
 * assembly must REPLAY the stored result: the rights re-proof needs no scope decision there.
 *
 * Regression: the re-proof computed the judged identity through appPolicy() unconditionally, so every
 * redelivery (single command, batch, removed command, undo) was refused as policy.unregistered.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeBatch,
  executeCommand,
  executeUndo,
  loadIdentity,
  previewUndo,
  PROTOCOL_VERSION,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerFieldUndo,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  sealRegistries,
  type Identity,
  type UndoPreview,
} from '../src/index.js'
import { sqliteOperationStorage, type SqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

async function assemble(opts: { storage?: SqliteOperationStorage; withCreate?: boolean } = {}) {
  resetKernelForTests()
  const storage = opts.storage ?? sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY, name TEXT NOT NULL)')
  registerRoles(['clerk'])
  // NO registerAppPolicy — nothing here needs a scope decision
  registerEventContracts({
    'thing.created': z.strictObject({ id: z.string(), name: z.string() }),
    'thing.renamed': z.strictObject({ id: z.string(), from: z.string(), to: z.string() }),
    'thing.deleted': z.strictObject({ id: z.string() }),
  })
  const read = async (id: string) => (await db.prepare('SELECT id, name FROM things WHERE id = ?').get(id)) as { id: string; name: string } | null
  registerAppProjector({
    initTables: ['things'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['things'] }, () => {
      on('thing.created', async (p) => void (await db.prepare('INSERT INTO things (id, name) VALUES (?, ?)').run(p.id, p.name)))
      on('thing.renamed', async (p) => void (await db.prepare('UPDATE things SET name = ? WHERE id = ?').run(p.to, p.id)))
      on('thing.deleted', async (p) => void (await db.prepare('DELETE FROM things WHERE id = ?').run(p.id)))
    }),
  })
  const common = { allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0', output: z.object({ id: z.string() }) }
  if (opts.withCreate !== false)
    registerCommand({
      ...common, name: 'thing.create', description: 'Create', example: 'thing.create {"id":"a","name":"A"}',
      input: z.object({ id: z.string(), name: z.string() }).strict(),
      execute: async (i: { id: string; name: string }) => ({ events: [{ type: 'thing.created', aggregate_type: 'thing', aggregate_id: i.id, payload: i }], result: { id: i.id } }),
    })
  registerCommand({
    ...common, name: 'thing.rename', description: 'Rename', example: 'thing.rename {"id":"a","name":"B"}',
    input: z.object({ id: z.string(), name: z.string() }).strict(),
    execute: async (i: { id: string; name: string }) => ({
      events: [{ type: 'thing.renamed', aggregate_type: 'thing', aggregate_id: i.id, payload: { id: i.id, from: (await read(i.id))!.name, to: i.name } }],
      result: { id: i.id },
    }),
  })
  registerCommand({
    ...common, name: 'thing.delete', description: 'Delete', example: 'thing.delete {"id":"a"}',
    input: z.object({ id: z.string() }).strict(),
    execute: async (i: { id: string }) => ({ events: [{ type: 'thing.deleted', aggregate_type: 'thing', aggregate_id: i.id, payload: { id: i.id } }], result: { id: i.id } }),
  })
  const mayRead = async () => {}
  registerFieldUndo({
    id: 'thing-rename-undo', version: '1.0.0', command: 'thing.rename', mayRead,
    events: { 'thing.renamed': { fields: { name: (p: { from: string }) => p.from }, input: (e) => ({ id: e.aggregateId, name: (e.payload as { from: string }).from }) } },
    current: async (id) => read(id),
  })
  registerFieldUndo({
    id: 'thing-create-undo', version: '1.0.0', command: 'thing.delete', mayRead,
    events: { 'thing.created': { fields: '*', input: (e) => ({ id: e.aggregateId }) }, 'thing.deleted': { fields: '*', input: (e) => ({ id: e.aggregateId }) } },
    current: async (id) => read(id),
  })
  sealRegistries()
  const identity = (await loadIdentity(await ensureUser('clerk@t.dev', 'Clerk', 'clerk')))!
  return { storage, identity, read }
}

const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
const events = (s: SqliteOperationStorage) => Number((s.raw.prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'domain'").get() as { c: number }).c)

test('policy-free assembly: a single-command requestKey redelivery replays the stored result', async () => {
  const f = await assemble()
  const sent = { id: 'a', name: 'A', requestKey: 'k1', contract: contractOf('thing.create') }
  const first = await executeCommand('thing.create', { ...sent }, f.identity)
  assert.equal(first.ok, true, JSON.stringify(first))
  const again = await executeCommand('thing.create', { ...sent }, f.identity)
  assert.equal(again.ok && again.replayed, true, JSON.stringify(again))
  assert.equal(events(f.storage), 1, 'no second execution')
  f.storage.close()
})

test('policy-free assembly: a batch redelivery replays', async () => {
  const f = await assemble()
  const items = [
    { name: 'thing.create', input: { id: 'a', name: 'A', contract: contractOf('thing.create') } },
    { name: 'thing.rename', input: { id: 'a', name: 'B', contract: contractOf('thing.rename') } },
  ]
  const first = await executeBatch(items, f.identity, 'b1')
  assert.equal(first.ok, true, JSON.stringify(first))
  const again = await executeBatch(items, f.identity, 'b1')
  assert.equal(again.ok && again.replayed, true, JSON.stringify(again))
  assert.equal(events(f.storage), 2)
  f.storage.close()
})

test('policy-free assembly: a redelivery for a since-removed command replays from the recorded rights', async () => {
  const f = await assemble()
  const sent = { id: 'a', name: 'A', requestKey: 'k1', contract: contractOf('thing.create') }
  assert.equal((await executeCommand('thing.create', { ...sent }, f.identity)).ok, true)
  const g = await assemble({ storage: f.storage, withCreate: false })
  const again = await executeCommand('thing.create', { ...sent }, g.identity)
  assert.equal(again.ok && again.replayed, true, JSON.stringify(again))
  f.storage.close()
})

test('policy-free assembly: an undo executes and its requestKey redelivery replays', async () => {
  const f = await assemble()
  assert.equal((await executeCommand('thing.create', { id: 'a', name: 'A', contract: contractOf('thing.create') }, f.identity)).ok, true)
  const renamed = await executeCommand('thing.rename', { id: 'a', name: 'B', contract: contractOf('thing.rename') }, f.identity)
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  const sourceSeq = (renamed as { operation: { seq: number } }).operation.seq
  const preview = (await previewUndo({ sourceSeq }, f.identity as Identity)) as UndoPreview
  assert.equal(preview.status, 'available', JSON.stringify(preview))
  const request = { sourceSeq, expectedPlanHash: preview.planHash!, requestKey: 'u1' }
  const done = await executeUndo(request, f.identity)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal((await f.read('a'))?.name, 'A')
  const again = await executeUndo(request, f.identity)
  assert.equal(again.ok && again.replayed, true, JSON.stringify(again))
  assert.equal(events(f.storage), 3, 'the compensation ran once')
  f.storage.close()
})
