/**
 * Waiting for the line of writers (I7) — every write takes its turn, and one long command used to hold everybody
 * behind it for as long as it ran: a refused request too, whose answer was ready but whose record had to wait (on an engine with one writer it still does).
 * The engine gives up after its limit (storage-conformance.ts); here is what the caller is told then.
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
  PROTOCOL_VERSION,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type ExecutionRefusal,
  type Identity,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

async function assemble() {
  resetKernelForTests()
  const storage = sqliteOperationStorage({ writeWaitMs: 150, auditWaitMs: 40 })
  registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY)')
  registerRoles(['clerk'])
  registerEventContracts({ 'item.created': z.object({ id: z.string() }).strict() })
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on('item.created', async (p) => void (await db.prepare('INSERT INTO items VALUES (?)').run(p.id)), { writes: ['items'] }),
  })
  registerCommand({
    name: 'item.create', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({ id: z.string() }).strict(), output: z.null(),
    execute: async (i) => ({ events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id } }], result: null }),
  })
  registerUndoReadGate(async () => {})
  registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const contract = { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.create')!, protocolVersion: PROTOCOL_VERSION }
  // another process on the same file, in the middle of a long write
  const other = sqliteOperationStorage({ path: storage.path })
  const whileHeld = async <T>(work: () => Promise<T>): Promise<T> => {
    let result!: T
    await other.immediate(async () => void (result = await work()))
    return result
  }
  const attempts = () => (storage.raw.prepare('SELECT payload FROM attempts ORDER BY seq').all() as Array<{ payload: string }>).map((r) => JSON.parse(r.payload))
  const items = () => (storage.raw.prepare('SELECT id FROM items').all() as Array<{ id: string }>).map((r) => r.id)
  return { me, contract, whileHeld, attempts, items, close: () => (other.close(), storage.close()) }
}

/** Runs `work` and collects the lines it writes to the standard error */
async function withStderr<T>(work: () => Promise<T>): Promise<{ answer: T; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = []
  const original = console.error
  console.error = (line: string) => void lines.push(JSON.parse(line))
  try {
    return { answer: await work(), lines }
  } finally {
    console.error = original
  }
}

test('a write whose turn does not come is told to retry — nothing was run, and the same key works afterwards', async () => {
  const f = await assemble()
  try {
    const request = { id: 'i1', requestKey: 'k1', contract: f.contract }
    const { answer, lines } = await withStderr(() => f.whileHeld(() => executeCommand('item.create', request, f.me)))
    const { reason, ...refusal } = answer as ExecutionRefusal
    assert.deepEqual(refusal, { ok: false, stage: 8, stageName: 'execute', code: 'gate.busy', recovery: { action: 'retry' } }, 'a state of the moment, not an incident')
    assert.match(reason, /nothing was run/i)
    assert.ok(!lines.some((l) => l.code === 'error.unclassified'), 'no error to look into')
    assert.deepEqual(f.items(), [])
    assert.equal((await executeCommand('item.create', request, f.me)).ok, true)
    assert.deepEqual(f.items(), ['i1'])
  } finally {
    f.close()
  }
})

test('a batch and an undo say the same, and the batch blames none of its items', async () => {
  const f = await assemble()
  try {
    const [batch, undo] = await f.whileHeld(async () => [
      await executeBatch([{ name: 'item.create', input: { id: 'i1', contract: f.contract } }], f.me, 'b1'),
      await executeUndo({ sourceSeq: 1, expectedPlanHash: 'x', requestKey: 'u1' }, f.me),
    ])
    for (const answer of [batch, undo] as ExecutionRefusal[]) {
      assert.equal(answer.code, 'gate.busy')
      assert.equal(answer.index, undefined)
    }
    assert.deepEqual(f.items(), [])
  } finally {
    f.close()
  }
})

test('a record that finds no turn is given up with one line — the answer it was about stays the same', async () => {
  const f = await assemble()
  try {
    const wrong = { id: 7, contract: f.contract }
    const calm = await executeCommand('item.create', wrong, f.me)
    assert.equal(f.attempts().length, 1)
    const { answer, lines } = await withStderr(() => f.whileHeld(() => executeCommand('item.create', wrong, f.me)))
    assert.deepEqual(answer, calm)
    assert.deepEqual(
      lines.map(({ ts: _, ...line }) => line),
      [{ code: 'audit.write_failed', auditKind: 'refused', command: 'item.create', stage: 4, errorClass: 'Error', errorCode: 'STORAGE_BUSY' }],
    )
    assert.equal(f.attempts().length, 1, 'the row is missing: the line is its only trace')
  } finally {
    f.close()
  }
})
