/**
 * SQLite integration tests — the guarantees the kernel states on its storage port, proven against the
 * real engine with the same minimal test domain as the kernel contract tests (no app imports).
 * Covers: transaction atomicity (full rollback on contract·audit failures), replay determinism,
 * atomic rebuild (a failed rebuild preserves the previous projections), restart survival —
 * and the async-bridge contract: overlapping storage operations serialize on the single connection
 * (no dirty reads, no nested BEGIN, concurrent-retry settlement under real interleaving).
 *
 * Each assemble() resets the process kernel in place (resetKernelForTests) and registers a fresh
 * physical port on the given dataDir — a second assemble on the same dir simulates a process restart.
 *
 * Process-kill scenarios live in crash-recovery.test.ts (a child process SIGKILLed while holding the
 * write lock, then a restart on the same file). Two-process races stay in the app-level policy-test.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  catalogConsistencyErrors,
  db,
  executeCommand,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerUndoPolicies,
  commandRevisionOf,
  PROTOCOL_VERSION,
  registerEventContracts,
  registerRoles,
  registerStorage,
  rebuildProjections,
  resetKernelForTests,
  sealRegistries,
  storageOf,
} from '@sudoke/kernel'
import type { CommandDefinition, Identity } from '@sudoke/kernel'
import { sqliteStorage } from '../src/index.js'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'

/** Every write carries the current contract — the kernel's single regime */
const withContract = (name: string, input: Record<string, unknown>) => ({
  ...input,
  contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION },
})

/** Assembles the minimal item domain on a fresh temp SQLite DB (caller cleans dataDir up) */
async function assemble(dataDir: string) {
  resetKernelForTests()
  const port = sqliteStorage({ dataDir })
  registerStorage(port)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({
    'item.created': z.strictObject({ id: z.string(), name: z.string() }),
    'item.renamed': z.strictObject({ id: z.string(), newName: z.string() }),
  })
  registerAppPolicy({
    scopesFor: async () => ['*'],
    authorize: async () => null,
    delegationCovers: async () => false,
  })
  registerUndoPolicies({
    'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'storage tests do not undo', mayRead: async () => {} },
    'item.renamed': { kind: 'unavailable', code: 'undo.unavailable', reason: 'storage tests do not undo', mayRead: async () => {} },
  })
  // projection state lives in a real table — SQL dialect through the kernel handle
  await db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, name TEXT, status TEXT)')
  let brokenRename = false
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        await db.prepare('INSERT INTO items (id, name, status) VALUES (?,?,?)').run(p.id, p.name, 'open')
      })
      on('item.renamed', async (p) => {
        if (brokenRename) throw new Error('projection rule failed during replay')
        await db.prepare('UPDATE items SET name=? WHERE id=?').run(p.newName, p.id)
      })
    }),
  })
  const cmd = (name: string, rest: Pick<CommandDefinition, 'output' | 'execute'>) =>
    registerCommand({
      name,
      description: `test command ${name}`,
      example: `${name}`,
      allowedRoles: ['clerk'],
      scope: 'none',
      version: '1.0.0',
      input: z.object({ name: z.string().min(1) }).strict(),
      ...rest,
    })
  cmd('item.create', {
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i: { name: string }) => {
      const id = randomUUID()
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
    },
  })
  registerCommand({
    name: 'item.rename',
    description: 'test command item.rename',
    example: 'item.rename',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string(), newName: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i: { id: string; newName: string }) => ({
      events: [{ type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, newName: i.newName } }],
      result: { id: i.id, name: i.newName },
    }),
  })
  cmd('item.badOutput', {
    output: z.object({ must: z.string() }),
    execute: async () => ({ events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: randomUUID(), payload: { id: 'x', name: 'x' } }], result: { wrong: true } }),
  })
  cmd('item.badEvent', {
    output: z.null(),
    execute: async () => ({ events: [{ type: 'item.unregistered', aggregate_type: 'item', aggregate_id: 'x', payload: {} }], result: null }),
  })
  const inconsistencies = catalogConsistencyErrors()
  if (inconsistencies.length > 0) throw new Error(`test domain is inconsistent: ${inconsistencies.join(' / ')}`)
  sealRegistries()
  const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const identity: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] }
  return { port, identity, breakRename: () => (brokenRename = true), fixRename: () => (brokenRename = false) }
}

const rows = async () => (await db.prepare('SELECT id, name, status FROM items ORDER BY id').all()) as any[]
const audits = async () => ((await db.prepare("SELECT payload FROM events WHERE kind='audit'").all()) as any[]).map((a) => JSON.parse(a.payload))
const attempts = async () => ((await db.prepare('SELECT payload FROM attempts ORDER BY seq').all()) as any[]).map((a) => JSON.parse(a.payload))
const domainEvents = async () => ((await db.prepare("SELECT COUNT(*) AS c FROM events WHERE kind='domain'").get()) as any).c

test('atomicity: an output-contract violation rolls back event·projection·idempotency·audit together', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity } = await assemble(dataDir)
  try {
    const refused = await executeCommand('item.badOutput', withContract('item.badOutput', { name: 'x' }), identity)
    assert.equal(refused.ok, false)
    assert.equal(refused.stage, 8)
    assert.equal(refused.code, 'gate.output_contract_violation')
    assert.equal(await domainEvents(), 0) // the appended event row is gone
    assert.equal((await rows()).length, 0) // …and the projection
    assert.deepEqual(await audits(), []) // …and the success audit
    assert.deepEqual((await attempts()).map((a) => a.result), ['refused']) // the refusal itself is recorded — nothing else
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('atomicity: an unregistered event type never reaches the ledger', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity } = await assemble(dataDir)
  try {
    const refused = await executeCommand('item.badEvent', withContract('item.badEvent', { name: 'x' }), identity)
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'gate.event_contract_violation')
    assert.equal(await domainEvents(), 0)
    assert.equal((await rows()).length, 0)
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('replay determinism: rebuild reproduces identical rows; ledger·idempotency untouched', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity } = await assemble(dataDir)
  try {
    const a = await executeCommand('item.create', withContract('item.create', { name: 'alpha', requestKey: 'r1' }), identity)
    const b = await executeCommand('item.create', withContract('item.create', { name: 'beta', requestKey: 'r2' }), identity)
    const idA = (a as { result: { id: string } }).result.id
    const idB = (b as { result: { id: string } }).result.id
    await executeCommand('item.create', withContract('item.create', { name: 'alpha', requestKey: 'r1' }), identity) // a replay — no new event
    const before = await rows()
    const eventsBefore = await domainEvents()
    await rebuildProjections()
    assert.deepEqual(await rows(), before)
    assert.equal(await domainEvents(), eventsBefore)
    // the replayed projection is live data again — a further command works on it
    await db.prepare('UPDATE items SET name=? WHERE id=?').run('alpha2', idA)
    assert.equal((await rows()).find((r) => r.id === idB)!.name, 'beta')
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('atomic rebuild: a rule failing mid-replay preserves the previous projections', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity, breakRename, fixRename } = await assemble(dataDir)
  try {
    const created = await executeCommand('item.create', withContract('item.create', { name: 'first' }), identity)
    const id = (created as { result: { id: string } }).result.id
    await executeCommand('item.rename', withContract('item.rename', { id, newName: 'renamed' }), identity) // a rename event exists in the ledger
    const before = await rows()
    breakRename()
    await assert.rejects(() => rebuildProjections(), /projection rule failed/)
    assert.deepEqual(await rows(), before) // mid-replay failure returns to the pre-init state
    fixRename()
    await rebuildProjections()
    assert.deepEqual(await rows(), before)
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('restart survival: a fresh assembly on the same dataDir replays to the same state', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const first = await assemble(dataDir)
  let secondPort: ReturnType<typeof sqliteStorage> | undefined
  try {
    const created = await executeCommand('item.create', withContract('item.create', { name: 'persisted', requestKey: 'keep' }), first.identity)
    assert.equal(created.ok, true)
    const liveRows = await rows()
    // a new process would boot the same way — reset kernel state, same physical ledger
    secondPort = (await assemble(dataDir)).port
    await rebuildProjections()
    assert.deepEqual(await rows(), liveRows)
    // idempotency survives too — the same key replays instead of re-executing
    const secondClerk = await ensureUser('clerk@t.dev', 'Clerk', 'clerk') // idempotent by email — same id
    const again = await executeCommand('item.create', withContract('item.create', { name: 'persisted', requestKey: 'keep' }), { userId: secondClerk, name: 'Clerk', role: 'clerk', scopes: ['*'] })
    assert.equal(again.ok && again.replayed, true)
    assert.deepEqual(await rows(), liveRows)
  } finally {
    first.port.close()
    secondPort?.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('ledgerRows pages the physical ledger by cursor·limit·direction (domain and audit rows together)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity } = await assemble(dataDir)
  try {
    await executeCommand('item.create', withContract('item.create', { name: 'one' }), identity)
    await executeCommand('item.create', withContract('item.create', { name: 'two' }), identity)
    const firstPage = await port.ledgerRows(0, 2, true)
    assert.equal(firstPage.length, 2)
    assert.ok(firstPage[0].seq < firstPage[1].seq)
    assert.ok(firstPage.some((r) => r.kind === 'audit')) // audit rows share the sequence
    const rest = await port.ledgerRows(firstPage[1].seq, 10, true)
    assert.ok(rest.length >= 2 && rest.every((r) => r.seq > firstPage[1].seq))
    const newest = await port.ledgerRows(0, 1, false)
    assert.equal(newest[0].seq, Math.max(...[...firstPage, ...rest].map((r) => r.seq)))
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('sqliteStorage is a pure factory — it never touches the kernel state by itself', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  try {
    const port = sqliteStorage({ dataDir })
    port.close()
    // no self-registration: without an explicit registerStorage the kernel has no storage
    resetKernelForTests()
    assert.throws(() => storageOf(), /No physical storage registered/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

// ===== async bridge: serialization on the single connection =====

test('overlapping write transactions serialize — no nested BEGIN, the later one sees the earlier commit', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port } = await assemble(dataDir)
  try {
    const order: string[] = []
    // two immediate closures, each with an await INSIDE (the interleaving window the queue must close)
    await Promise.all([
      port.immediate(async () => {
        await db.prepare('INSERT INTO items (id, name, status) VALUES (?,?,?)').run('a', 'first', 'open')
        order.push('a-wrote')
        await new Promise((r) => setTimeout(r, 20)) // yield — the second closure must still wait
        order.push('a-done')
      }),
      port.immediate(async () => {
        // reads its own transaction's write directly (bypasses the queue via the tx context)
        const seen = await db.prepare('SELECT COUNT(*) AS c FROM items').get()
        order.push(`b-saw-${(seen as any).c}`)
        await db.prepare('INSERT INTO items (id, name, status) VALUES (?,?,?)').run('b', 'second', 'open')
      }),
    ])
    assert.deepEqual(order, ['a-wrote', 'a-done', 'b-saw-1']) // strict serialization: b ran after a committed, seeing exactly a's row
    assert.equal((await rows()).length, 2)
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('an outside read racing an open write transaction waits — no dirty read, result appears only after commit', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port } = await assemble(dataDir)
  try {
    let reached = false
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const tx = port.immediate(async () => {
      await db.prepare('INSERT INTO items (id, name, status) VALUES (?,?,?)').run('ghost', 'uncommitted', 'open')
      reached = true
      await gate // park the transaction with the write on the connection, uncommitted
    })
    while (!reached) await new Promise((r) => setTimeout(r, 5)) // the write happened, the tx is still open
    const read = rows() // an outside read racing the open transaction
    const early = await Promise.race([read.then(() => true), new Promise((r) => setTimeout(() => r(false), 60))])
    assert.equal(early, false) // the read did NOT complete mid-transaction — it never saw uncommitted data
    release()
    await tx
    const got = await read
    assert.ok(got.some((r: { id: string }) => r.id === 'ghost')) // after commit the same read returns the row
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('nested transactions are a loud defect — the queue is not reentrant', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port } = await assemble(dataDir)
  try {
    await assert.rejects(
      () =>
        port.immediate(async () => {
          await port.immediate(async () => {})
        }),
      /Nested transaction/,
    )
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('concurrent commands through the real gate: both commit, ledger and audits stay exact', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity } = await assemble(dataDir)
  try {
    const [r1, r2] = await Promise.all([
      executeCommand('item.create', withContract('item.create', { name: 'one' }), identity),
      executeCommand('item.create', withContract('item.create', { name: 'two' }), identity),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal((await rows()).length, 2)
    assert.equal(await domainEvents(), 2)
    const auditRows = await audits()
    assert.equal(auditRows.length, 2) // exactly one 'ok' audit per attempt — the pairing rule holds under interleaving
    assert.ok(auditRows.every((a: { result: string }) => a.result === 'ok'))
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('concurrent same-requestKey: exactly one execution lands, the other replays the stored result', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const { port, identity } = await assemble(dataDir)
  try {
    const input = { name: 'once', requestKey: 'race-key' }
    const [a, b] = await Promise.all([executeCommand('item.create', withContract('item.create', input), identity), executeCommand('item.create', withContract('item.create', input), identity)])
    // whichever path the interleaving takes (direct replay or concurrent-retry settlement), the observable outcome is one execution
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    const replayedFlags = [a.replayed === true, b.replayed === true].sort()
    assert.deepEqual(replayedFlags, [false, true]) // exactly one first-run, one replay
    assert.equal((await rows()).length, 1) // one projection row
    assert.equal(await domainEvents(), 1) // one domain event — the loser's attempt rolled back
    const results = async (of: Promise<any[]>) => (await of).map((x: { result: string }) => x.result)
    assert.deepEqual([await results(audits()), await results(attempts())], [['ok'], ['replay']]) // both attempts recorded (I8), each once
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('rebuild refuses a schema-qualified table name — SQLite has no schemas, and the port declares no kernelSchema', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const port = sqliteStorage({ dataDir, jwtSecret: 'sqlite-test-secret' })
  try {
    assert.equal(port.kernelSchema, undefined, 'no kernel schema — the kernel refuses qualified projection tables at the seal')
    await port.sql.exec('CREATE TABLE items (id TEXT PRIMARY KEY)')
    await port.sql.prepare('INSERT INTO items (id) VALUES (?)').run('a')
    for (const name of ['public.items', 'main.items', 'items; DROP TABLE items'])
      await assert.rejects(async () => port.rebuild([name], async () => {}), /Invalid replay-init table name for SQLite/, name)
    assert.equal(((await port.sql.prepare('SELECT COUNT(*) AS c FROM items').get()) as { c: number }).c, 1, 'nothing was cleared')
    await port.rebuild(['items'], async () => {})
    assert.equal(((await port.sql.prepare('SELECT COUNT(*) AS c FROM items').get()) as { c: number }).c, 0, 'a bare name clears as before')
  } finally {
    port.close?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('changedByEmptying: names in any case and odd ones, and no key counts while the connection does not enforce them', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-'))
  const port = sqliteStorage({ dataDir, jwtSecret: 'sqlite-test-secret' })
  try {
    await port.sql.exec(`CREATE TABLE Items (id TEXT PRIMARY KEY); CREATE TABLE "odd ""name" (item TEXT REFERENCES ITEMS ON DELETE CASCADE); CREATE TABLE Tags (item TEXT REFERENCES items (id) ON DELETE CASCADE)`)
    const odd = { table: 'odd "name', references: 'items', onDelete: 'CASCADE' }
    assert.deepEqual(await port.changedByEmptying(['items']), [{ table: 'Tags', references: 'items', onDelete: 'CASCADE' }, odd])
    assert.deepEqual(await port.changedByEmptying(['items', 'TAGS']), [odd])
    const left = async () => {
      await port.sql.exec(`DELETE FROM Tags; DELETE FROM Items; INSERT INTO Items VALUES ('a'); INSERT INTO Tags VALUES ('a')`)
      await port.rebuild(['items'], async () => {})
      return (await port.sql.prepare('SELECT * FROM Tags').all()).length
    }
    assert.equal(await left(), 0, 'the adapter leaves node:sqlite\'s default on: keys are enforced')
    await port.sql.exec('PRAGMA foreign_keys = OFF')
    assert.deepEqual(await port.changedByEmptying(['items']), [])
    assert.equal(await left(), 1, 'and nothing is carried over')
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
