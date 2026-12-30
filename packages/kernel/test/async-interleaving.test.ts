/**
 * Async interleaving tests — gate behavior when command hooks yield (await) mid-flight.
 * The memory fixture does not serialize (that is the physical adapter's job, proven in
 * infra-sqlite/test), so these tests assert what the KERNEL must uphold no matter how
 * interleaved the hooks get: audit pairing (one row per attempt), exactly-once execution
 * under a same-key race (the primary-key conflict is emulated — the memory fixture's Map
 * has no constraint of its own), and refusal paths that throw after an await point.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  executeCommand,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  commandRevisionOf,
  PROTOCOL_VERSION,
  registerUndoPolicies,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  resetKernelForTests,
  sealRegistries,
} from '../src/index.js'
import { GateError, type Identity } from '../src/types.js'
import { memoryStorage } from './memory-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

/** Every write carries the current contract — the kernel's single regime */
const write = (name: string, input: Record<string, unknown>, identity: Identity) =>
  executeCommand(name, { ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION } }, identity)

/** Test domain with controllable hooks — item.slowCreate parks inside execute, item.gatedCheck parks inside precondition */
async function assemble() {
  resetKernelForTests()
  const storage = memoryStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({
    'item.created': z.strictObject({ id: z.string(), name: z.string() }),
  })
  registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'undo not exercised here', mayRead: async () => {} } })
  registerAppPolicy({
    scopesFor: async () => ['*'],
    authorize: async () => null,
    delegationCovers: async () => false,
  })
  const items = new Map<string, string>()
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        items.set(p.id, p.name)
      })
    }),
  })
  registerCommand({
    name: 'item.slowCreate',
    description: 'Create an item, parking inside execute until its gate resolves',
    example: 'item.slowCreate',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i) => {
      await gates.slowCreate
      const id = randomUUID()
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
    },
  })
  registerCommand({
    name: 'item.gatedCheck',
    description: 'Precondition parks until its gate resolves, then reads the shared items map',
    example: 'item.gatedCheck',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ seen: z.number() }),
    precondition: async (i) => {
      await gates.gatedCheck
      if (items.size === 0) throw new GateError(5, 'precondition', 'No such item', { code: 'item.not_found' })
    },
    execute: async () => ({ events: [], result: { seen: items.size } }),
  })
  registerCommand({
    name: 'item.asyncThrow',
    description: 'Throws after an await point — the refusal path must survive yields',
    example: 'item.asyncThrow',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.null(),
    invariants: async () => {
      await new Promise((r) => setTimeout(r, 5))
      throw new GateError(6, 'invariant', 'thrown after a yield on purpose', { code: 'item.async_throw' })
    },
    execute: async () => ({ events: [], result: null }),
  })
  registerTransitionMachine('items', [])
  sealRegistries()
  const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const identity: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] }
  return { storage, items, identity }
}

/** Per-test gates — resolved with a deferred each assemble */
const gates: { slowCreate: Promise<void>; slowCreateRelease: () => void; gatedCheck: Promise<void>; gatedCheckRelease: () => void } = {} as never
function armGates() {
  let slowCreateRelease!: () => void
  let gatedCheckRelease!: () => void
  ;(gates as never as Record<string, unknown>).slowCreate = new Promise<void>((r) => (slowCreateRelease = r))
  ;(gates as never as Record<string, unknown>).gatedCheck = new Promise<void>((r) => (gatedCheckRelease = r))
  ;(gates as never as Record<string, unknown>).slowCreateRelease = slowCreateRelease
  ;(gates as never as Record<string, unknown>).gatedCheckRelease = gatedCheckRelease
}

test('two concurrent commands with yielding hooks: both commit, pairing rule holds', async () => {
  armGates()
  const { storage, items, identity } = await assemble()
  const p1 = write('item.slowCreate', { name: 'one' }, identity)
  const p2 = write('item.slowCreate', { name: 'two' }, identity)
  // both executions are parked mid-hook — neither has finished
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(storage.eventRows.length, 0)
  gates.slowCreateRelease()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(items.size, 2)
  assert.equal(storage.eventRows.length, 2) // one domain event per execution — no lost append
  const audits = storage.auditRows.map((a) => JSON.parse(a))
  assert.equal(audits.length, 2) // exactly one 'ok' audit per attempt (I8) — no extra, no missing
  assert.ok(audits.every((a) => a.result === 'ok'))
})

test('a refusal thrown after an await point: stage·code intact, exactly one record, nothing in the ledger', async () => {
  armGates()
  const { storage, identity } = await assemble()
  const res = await write('item.asyncThrow', { name: 'x' }, identity)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 6)
  assert.equal(res.code, 'item.async_throw')
  assert.deepEqual([storage.eventRows.length, storage.auditRows.length], [0, 0])
  const attempts = storage.attemptRows.map((a) => JSON.parse(a))
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].result, 'refused')
  assert.equal(attempts[0].stage, 6)
})

test('same requestKey racing: the primary-key conflict (emulated) settles to exactly one execution', async () => {
  armGates()
  const { storage, identity } = await assemble()
  // the memory fixture has no constraint of its own — emulate the physical PK so the loser's
  // insert surfaces as a constraint error inside the transaction, exactly as SQLite/Postgres would
  const origInsert = storage.insertIdempotency.bind(storage)
  const keyOf = (r: { subjectId: string; act: string; command: string; requestKey: string }) =>
    `${r.subjectId}|${r.act}|${r.command}|${r.requestKey}`
  storage.insertIdempotency = async (row) => {
    if (storage.idempotencyRows.has(keyOf(row))) throw new Error('UNIQUE constraint failed: idempotency.subject_id')
    return origInsert(row)
  }
  gates.slowCreateRelease() // no parking needed — the race is in the key, not the hook
  const input = { name: 'once', requestKey: 'race' }
  const [a, b] = await Promise.all([write('item.slowCreate', input, identity), write('item.slowCreate', input, identity)])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  const replayed = [a.replayed === true, b.replayed === true].sort()
  assert.deepEqual(replayed, [false, true]) // one fresh execution, one settled replay — never two
  // Row-count exactness (the loser's writes vanish with its rolled-back transaction — one event,
  // audits exactly 'ok'+'replay') is asserted against real SQLite in infra-sqlite/test; the memory
  // fixture has no rollback, so the loser's intermediate rows persist here and counts prove nothing.
  assert.ok(storage.idempotencyRows.size >= 1) // the winner's stored result exists
})

test('a hook that yields lets another command land first — the later hook observes its effect', async () => {
  armGates()
  const { items, identity } = await assemble()
  // gatedCheck parks in its precondition; a slowCreate lands while it waits; on release it sees the item
  const check = write('item.gatedCheck', { name: 'x' }, identity)
  await new Promise((r) => setTimeout(r, 5))
  gates.slowCreateRelease()
  const created = await write('item.slowCreate', { name: 'landed' }, identity)
  assert.equal(created.ok, true)
  assert.equal(items.size, 1)
  gates.gatedCheckRelease()
  const done = await check // the precondition passed against the state AFTER the other command landed
  assert.equal(done.ok, true)
  // sanity echo of the same scenario with an empty store: the parked precondition refuses once released
  armGates()
  const { identity: identity2 } = await assemble()
  const refused = write('item.gatedCheck', { name: 'x' }, identity2)
  await new Promise((r) => setTimeout(r, 5))
  gates.gatedCheckRelease()
  const r = await refused
  assert.equal(r.ok, false)
  assert.equal(r.code, 'item.not_found')
})
