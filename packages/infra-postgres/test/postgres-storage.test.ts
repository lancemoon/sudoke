/**
 * Postgres integration tests — the same guarantees the SQLite suite proves, against a real
 * networked engine (Supabase pooler or any Postgres). Gated on PG_TEST_URL: without it the
 * suite skips locally (an engine-specific suite must not fail offline) and FAILS under CI; with
 * it, the target is first checked to be a throwaway database (see pg-env.ts), then every test runs
 * in its OWN throwaway schema (kernel_test_<n>) which is dropped afterwards.
 *
 * Engine-specific difference asserted here: reads outside a transaction do NOT wait behind an
 * open write transaction (unlike the serialized single SQLite connection) — MVCC serves the last
 * committed snapshot immediately, so the uncommitted row is invisible (no dirty read) and the
 * read completes without blocking.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import {
  catalogConsistencyErrors,
  commandRevisionOf,
  db,
  executeCommand,
  outsideLedger,
  PROTOCOL_VERSION,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  rebuildProjections,
  resetKernelForTests,
  sealRegistries,
  storageOf,
} from '@sudoke/kernel'
import type { Identity } from '@sudoke/kernel'
import { postgresStorage, DEFAULT_POSTGRES_LOCK_KEY } from '../src/index.js'

import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL as URL } from './pg-env.js'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'

/** Every write carries the current contract — the kernel's single regime (same shape as the SQLite suite) */
const withContract = (name: string, input: Record<string, unknown>) => ({
  ...input,
  contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION },
})
/** The suite's write helper — contract attached once, here */
const run = (name: 'item.create' | 'item.rename' | 'item.badOutput' | 'item.badEvent', input: Record<string, unknown>, identity: Identity) =>
  executeCommand(name, withContract(name, input), identity)

/** Per-test throwaway schemas — dropped in teardown */
const schemas: string[] = []
const admin = URL ? postgres(URL, { prepare: false, max: 2, onnotice: () => {} }) : null

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin) // before the first schema exists — nothing is dropped on a refused target
})

test.after(async () => {
  if (!admin) return
  for (const s of schemas) await admin.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await admin.end({ timeout: 5 })
})

/** Assembles the minimal item domain on a fresh schema in the target database */
async function assemble(waits: { writeWaitMs?: number; auditWaitMs?: number } = { writeWaitMs: 30_000, auditWaitMs: 30_000 }, options: { max?: number; connection?: Record<string, string> } = {}) {
  const S = `${BASE_SCHEMA}_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(S)
  resetKernelForTests()
  // these tests park transactions for seconds and look at who waits: by default nobody gives up
  const port = postgresStorage({ url: URL!, schema: S, jwtSecret: 'pg-test-secret', ...waits, options })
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
  registerErrorCodes({ 'pg.undo_unavailable': { description: 'Storage tests do not undo', recovery: 'stop' } })
  registerUndoPolicies({
    'item.created': { kind: 'unavailable', code: 'pg.undo_unavailable', reason: 'storage tests do not undo', mayRead: async () => {} },
    'item.renamed': { kind: 'unavailable', code: 'pg.undo_unavailable', reason: 'storage tests do not undo', mayRead: async () => {} },
  })
  // projection state lives in a real table in the same schema — SQL dialect through the kernel handle
  await db.exec(`CREATE TABLE ${S}.items (id TEXT PRIMARY KEY, name TEXT, status TEXT)`)
  await db.exec(`CREATE TABLE ${S}.jobs (id TEXT PRIMARY KEY)`)
  let brokenRename = false
  /** What item.create does on the side, in `execute` */
  let aside: () => Promise<unknown> = async () => {}
  // Race control — when armed, the item.created rule parks BEFORE its insert (replay and live alike).
  // Execution-point control instead of sleeps: the test decides exactly when the transaction holds its writes.
  let gate: { armed: boolean; reached: boolean; promise: Promise<void>; release: () => void } | null = null
  registerAppProjector({
    initTables: ['items'], // table names only — rebuild qualifies them with the adapter's schema
    preservedTables: [],
    outsideTables: [{ table: `${S}.jobs`, reason: 'a queue: rows come and go without an event' }],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        if (gate?.armed) {
          gate.armed = false // park exactly one caller — the test arms before starting its target
          gate.reached = true
          await gate.promise
        }
        await db.prepare(`INSERT INTO ${S}.items (id, name, status) VALUES (?,?,?)`).run(p.id, p.name, 'open')
      })
      on('item.renamed', async (p) => {
        if (brokenRename) throw new Error('projection rule failed during replay')
        await db.prepare(`UPDATE ${S}.items SET name=? WHERE id=?`).run(p.newName, p.id)
      })
    }),
  })
  registerCommand({
    name: 'item.create',
    description: 'Create an item',
    example: 'item.create',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i: { name: string }) => {
      await aside()
      const id = randomUUID()
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
    },
  })
  registerCommand({
    name: 'item.rename',
    description: 'Rename an item',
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
  registerCommand({
    name: 'item.badOutput',
    description: 'Emits a result that violates its output contract',
    example: 'item.badOutput',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ must: z.string() }),
    execute: async () => ({ events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: randomUUID(), payload: { id: 'x', name: 'x' } }], result: { wrong: true } }),
  })
  registerCommand({
    name: 'item.badEvent',
    description: 'Emits an unregistered event type',
    example: 'item.badEvent',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.null(),
    execute: async () => ({ events: [{ type: 'item.unregistered', aggregate_type: 'item', aggregate_id: 'x', payload: {} }], result: null }),
  })
  const inconsistencies = catalogConsistencyErrors()
  if (inconsistencies.length > 0) throw new Error(`test domain is inconsistent: ${inconsistencies.join(' / ')}`)
  sealRegistries()
  const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const identity: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] }
  return {
    port,
    identity,
    schema: S,
    onCreate: (act: () => Promise<unknown>) => (aside = act),
    breakRename: () => (brokenRename = true),
    fixRename: () => (brokenRename = false),
    /** Parks the next+ item.created projection rule before its insert; returns { reached, release, disarm } */
    armGate: () => {
      let release!: () => void
      const promise = new Promise<void>((r) => (release = r))
      gate = { armed: true, reached: false, promise, release }
      return {
        reached: () => gate!.reached,
        release: () => {
          release()
          gate = null
        },
        disarm: () => {
          release()
          gate = null
        },
      }
    },
  }
}

maybe('atomicity: an output-contract violation rolls back event·projection·idempotency·audit together', async () => {
  const { port, identity, schema: S } = await assemble()
  try {
    const refused = await run('item.badOutput', { name: 'x' }, identity)
    assert.equal(refused.ok, false)
    assert.equal(refused.stage, 8)
    assert.equal(refused.code, 'gate.output_contract_violation')
    assert.equal((await domainEvents(S)), 0) // the appended event row is gone
    assert.equal((await rowsOf(S)).length, 0) // …and the projection
    assert.deepEqual(await auditsOf(S), []) // …and the success audit
    assert.deepEqual((await attemptsOf(S)).map((a) => a.result), ['refused']) // the refusal itself is recorded — nothing else
  } finally {
    port.close?.()
  }
})

maybe('atomicity: an unregistered event type never reaches the ledger', async () => {
  const { port, identity, schema: S } = await assemble()
  try {
    const refused = await run('item.badEvent', { name: 'x' }, identity)
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'gate.event_contract_violation')
    assert.equal(await domainEvents(S), 0)
    assert.equal((await rowsOf(S)).length, 0)
  } finally {
    port.close?.()
  }
})

maybe('hooks only read here too: db refuses to write, and a row outside the ledger shares the fate of its command', async () => {
  const { port, identity, schema: S, onCreate } = await assemble()
  try {
    const ghost = `INSERT INTO ${S}.items (id, name, status) VALUES ('ghost', 'g', 'open')`
    for (const act of [() => db.prepare(ghost).run(), () => db.exec(ghost), () => storageOf().sql.prepare(ghost).run(), () => storageOf().sql.exec(ghost)]) {
      onCreate(act)
      const refused = await run('item.create', { name: 'x' }, identity)
      assert.deepEqual([refused.ok, !refused.ok && refused.code, (await rowsOf(S)).length], [false, 'gate.direct_write', 0])
    }
    const jobs = outsideLedger(`${S}.jobs`)
    const jobIds = async () => ((await db.prepare(`SELECT id FROM ${S}.jobs`).all()) as Array<{ id: string }>).map((r) => r.id)
    onCreate(() => jobs.prepare(`INSERT INTO ${S}.jobs (id) VALUES (?)`).run('kept'))
    assert.equal((await run('item.create', { name: 'x' }, identity)).ok, true)
    onCreate(async () => {
      await jobs.prepare(`INSERT INTO ${S}.jobs (id) VALUES (?)`).run('gone')
      throw new Error('later in the same run')
    })
    assert.equal((await run('item.create', { name: 'y' }, identity)).ok, false)
    assert.deepEqual(await jobIds(), ['kept'])
    assert.throws(() => outsideLedger(`${S}.events`), /kernel-owned/)
  } finally {
    port.close?.()
  }
})

maybe('replay determinism: rebuild reproduces identical rows; ledger·idempotency untouched', async () => {
  const { port, identity, schema: S } = await assemble()
  try {
    const a = await run('item.create', { name: 'alpha', requestKey: 'r1' }, identity)
    const b = await run('item.create', { name: 'beta', requestKey: 'r2' }, identity)
    const idA = (a as { result: { id: string } }).result.id
    const idB = (b as { result: { id: string } }).result.id
    await run('item.create', { name: 'alpha', requestKey: 'r1' }, identity) // a replay — no new event
    const before = await rowsOf(S)
    const eventsBefore = await domainEvents(S)
    await rebuildProjections()
    assert.deepEqual(await rowsOf(S), before)
    assert.equal(await domainEvents(S), eventsBefore)
    // the replayed projection is live data again — a further command works on it
    await db.prepare(`UPDATE ${S}.items SET name=? WHERE id=?`).run('alpha2', idA)
    assert.equal((await rowsOf(S)).find((r: { id: string }) => r.id === idB)!.name, 'beta')
  } finally {
    port.close?.()
  }
})

maybe('atomic rebuild: a rule failing mid-replay preserves the previous projections', async () => {
  const { port, identity, schema: S, breakRename, fixRename } = await assemble()
  try {
    const created = await run('item.create', { name: 'first' }, identity)
    const id = (created as { result: { id: string } }).result.id
    await run('item.rename', { id, newName: 'renamed' }, identity) // a rename event exists in the ledger
    const before = await rowsOf(S)
    breakRename()
    await assert.rejects(() => rebuildProjections(), /projection rule failed/)
    assert.deepEqual(await rowsOf(S), before) // mid-replay failure returns to the pre-init state
    fixRename()
    await rebuildProjections()
    assert.deepEqual(await rowsOf(S), before)
  } finally {
    port.close?.()
  }
})

maybe('restart survival: a fresh assembly on the same schema replays to the same state', async () => {
  const first = await assemble()
  let secondPort: ReturnType<typeof postgresStorage> | undefined
  try {
    const created = await run('item.create', { name: 'persisted', requestKey: 'keep' }, first.identity)
    assert.equal(created.ok, true)
    const liveRows = await rowsOf(first.schema)
    // a new process would boot the same way — reset kernel state, same physical ledger (same schema)
    resetKernelForTests()
    secondPort = postgresStorage({ url: URL!, schema: first.schema, jwtSecret: 'pg-test-secret' })
    registerStorage(secondPort)
    registerAccounts()
    registerRoles(['clerk'])
    registerEventContracts({
      'item.created': z.strictObject({ id: z.string(), name: z.string() }),
      'item.renamed': z.strictObject({ id: z.string(), newName: z.string() }),
    })
    registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
    registerErrorCodes({ 'pg.undo_unavailable': { description: 'Storage tests do not undo', recovery: 'stop' } })
    registerUndoPolicies({
      'item.created': { kind: 'unavailable', code: 'pg.undo_unavailable', reason: 'storage tests do not undo', mayRead: async () => {} },
      'item.renamed': { kind: 'unavailable', code: 'pg.undo_unavailable', reason: 'storage tests do not undo', mayRead: async () => {} },
    })
    registerAppProjector({
      initTables: ['items'], // table names only — rebuild qualifies them with the adapter's schema
      preservedTables: [],
      rules: (on) => on.tables({ writes: ['items'] }, () => {
        on('item.created', async (p) => {
          await db.prepare(`INSERT INTO ${first.schema}.items (id, name, status) VALUES (?,?,?)`).run(p.id, p.name, 'open')
        })
        on('item.renamed', async (p) => {
          await db.prepare(`UPDATE ${first.schema}.items SET name=? WHERE id=?`).run(p.newName, p.id)
        })
      }),
    })
    registerCommand({
      name: 'item.create',
      description: 'Create an item',
      example: 'item.create',
      allowedRoles: ['clerk'],
      scope: 'none',
      version: '1.0.0',
      input: z.object({ name: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), name: z.string() }),
      execute: async (i: { name: string }) => {
        const id = randomUUID()
        return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
      },
    })
    sealRegistries()
    const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk') // idempotent by email — same id
    const identity: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] }
    await rebuildProjections()
    assert.deepEqual(await rowsOf(first.schema), liveRows)
    // idempotency survives too — the same key replays instead of re-executing
    const again = await run('item.create', { name: 'persisted', requestKey: 'keep' }, identity)
    assert.equal(again.ok && again.replayed, true)
    assert.deepEqual(await rowsOf(first.schema), liveRows)
  } finally {
    first.port.close?.()
    secondPort?.close?.()
  }
})

maybe('ledgerRows pages the physical ledger by cursor·limit·direction (domain and audit rows together)', async () => {
  const { port, identity } = await assemble()
  try {
    await run('item.create', { name: 'one' }, identity)
    await run('item.create', { name: 'two' }, identity)
    const firstPage = await port.ledgerRows(0, 2, true)
    assert.equal(firstPage.length, 2)
    assert.ok(firstPage[0].seq < firstPage[1].seq)
    assert.ok(firstPage.some((r) => r.kind === 'audit')) // audit rows share the sequence
    const rest = await port.ledgerRows(firstPage[1].seq, 10, true)
    assert.ok(rest.length >= 2 && rest.every((r) => r.seq > firstPage[1].seq))
    const newest = await port.ledgerRows(0, 1, false)
    assert.equal(newest[0].seq, Math.max(...[...firstPage, ...rest].map((r) => r.seq)))
  } finally {
    port.close?.()
  }
})

maybe('postgresStorage is a pure factory — it never touches the kernel state by itself', async () => {
  const port = postgresStorage({ url: URL!, schema: `${BASE_SCHEMA}_pure`, jwtSecret: 'x' })
  schemas.push(`${BASE_SCHEMA}_pure`)
  await port.ledgerRows(0, 1, true) // let boot (CREATE SCHEMA·tables) finish before closing — a half-open pool rejects in-flight writes
  port.close?.()
  // no self-registration: without an explicit registerStorage the kernel has no storage
  resetKernelForTests()
  assert.throws(() => storageOf(), /No physical storage registered/)
})

// ===== networked-engine concurrency (advisory lock + MVCC) =====

maybe('overlapping write transactions serialize on the advisory lock — the later one sees the earlier commit', async () => {
  const { port, schema: S } = await assemble()
  try {
    const order: string[] = []
    await Promise.all([
      port.immediate(async () => {
        await db.prepare(`INSERT INTO ${S}.items (id, name, status) VALUES (?,?,?)`).run('a', 'first', 'open')
        order.push('a-wrote')
        await new Promise((r) => setTimeout(r, 40)) // yield — the second transaction must still wait on the lock
        order.push('a-done')
      }),
      port.immediate(async () => {
        // reads its own transaction's writes through the routed connection (AsyncLocalStorage)
        const seen = (await db.prepare(`SELECT COUNT(*) AS c FROM ${S}.items`).get()) as any
        order.push(`b-saw-${seen.c}`)
        await db.prepare(`INSERT INTO ${S}.items (id, name, status) VALUES (?,?,?)`).run('b', 'second', 'open')
      }),
    ])
    assert.deepEqual(order, ['a-wrote', 'a-done', 'b-saw-1']) // strict serialization: b ran after a committed, seeing exactly a's row
    assert.equal((await rowsOf(S)).length, 2)
  } finally {
    port.close?.()
  }
})

maybe('a writer reads what was committed before its turn, whatever isolation level the server defaults to — the last seat goes to one', async () => {
  // A server, a database or a role may default to repeatable read. There the first statement of a transaction fixes what all of it
  // reads, and the first statement of a writer is the one that waits for its turn: it would read the time before the wait.
  const { port, schema: S } = await assemble(undefined, { connection: { default_transaction_isolation: 'repeatable read' } })
  try {
    const takeLastSeat = (id: string, seated: () => Promise<void> = async () => {}) =>
      port.immediate(async () => {
        const taken = (await db.prepare(`SELECT COUNT(*) AS c FROM ${S}.items`).get()) as { c: unknown }
        if (Number(taken.c) > 0) return
        await db.prepare(`INSERT INTO ${S}.items (id, name, status) VALUES (?,?,?)`).run(id, id, 'open')
        await seated()
      })
    let leave!: () => void
    const staying = new Promise<void>((r) => (leave = r))
    let sat!: () => void
    const seated = new Promise<void>((r) => (sat = r))
    const first = takeLastSeat('a', async () => {
      sat()
      await staying
    })
    await seated
    const second = takeLastSeat('b')
    // the second one has sent its first statement when the database shows somebody waiting for the lock
    const waiting = () => admin!.unsafe(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)
    while ((await waiting()).length === 0) await new Promise((r) => setTimeout(r, 5))
    leave()
    await Promise.all([first, second])
    assert.deepEqual((await rowsOf(S)).map((r) => r.id), ['a'], 'the one seat was given twice — the second writer read the time before its turn')
  } finally {
    port.close?.()
  }
})

maybe('an outside read during an open write transaction serves the committed snapshot — no dirty read, no blocking', async () => {
  const { port, schema: S } = await assemble()
  try {
    let reached = false
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const tx = port.immediate(async () => {
      await db.prepare(`INSERT INTO ${S}.items (id, name, status) VALUES (?,?,?)`).run('ghost', 'uncommitted', 'open')
      reached = true
      await gate // park the transaction with the write uncommitted (lock held)
    })
    while (!reached) await new Promise((r) => setTimeout(r, 5)) // the write happened, the transaction is still open
    const read = rowsOf(S) // an outside read while the write transaction is open
    const completed = await Promise.race([read.then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))])
    assert.equal(completed, true) // MVCC: the read does NOT block behind the lock…
    const got = await read
    assert.ok(!got.some((r: { id: string }) => r.id === 'ghost')) // …and never saw the uncommitted row (no dirty read)
    release()
    await tx
    assert.ok((await rowsOf(S)).some((r: { id: string }) => r.id === 'ghost')) // after commit the row is visible
  } finally {
    port.close?.()
  }
})

maybe('nested transactions are a loud defect', async () => {
  const { port } = await assemble()
  try {
    await assert.rejects(
      () =>
        port.immediate(async () => {
          await port.immediate(async () => {})
        }),
      /Nested transaction/,
    )
  } finally {
    port.close?.()
  }
})

maybe('concurrent commands through the real gate: both commit, ledger and audits stay exact', async () => {
  const { port, identity, schema: S } = await assemble()
  try {
    const [r1, r2] = await Promise.all([
      run('item.create', { name: 'one' }, identity),
      run('item.create', { name: 'two' }, identity),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal((await rowsOf(S)).length, 2)
    assert.equal(await domainEvents(S), 2)
    const auditRows = await auditsOf(S)
    assert.equal(auditRows.length, 2) // exactly one 'ok' audit per attempt — the pairing rule holds under interleaving
    assert.ok(auditRows.every((a: { result: string }) => a.result === 'ok'))
  } finally {
    port.close?.()
  }
})

maybe('concurrent same-requestKey: the primary-key conflict settles to exactly one execution', async () => {
  const { port, identity, schema: S } = await assemble()
  try {
    const input = { name: 'once', requestKey: 'race-key' }
    const [a, b] = await Promise.all([run('item.create', input, identity), run('item.create', input, identity)])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    const replayed = [a.replayed === true, b.replayed === true].sort()
    assert.deepEqual(replayed, [false, true]) // one fresh execution, one settled replay — never two
    assert.equal((await rowsOf(S)).length, 1) // one projection row
    assert.equal(await domainEvents(S), 1) // one domain event — the loser's attempt rolled back with its transaction
    const results = async (of: Promise<any[]>) => (await of).map((x: { result: string }) => x.result)
    assert.deepEqual([await results(auditsOf(S)), await results(attemptsOf(S))], [['ok'], ['replay']]) // both attempts recorded (I8), each once
  } finally {
    port.close?.()
  }
})

// ===== helpers (schema-qualified — outside statements get no transaction-local search_path) =====
async function rowsOf(S: string) {
  return (await admin!.unsafe(`SELECT id, name, status FROM ${S}.items ORDER BY id`)) as any[]
}
async function auditsOf(S: string) {
  return ((await admin!.unsafe(`SELECT payload FROM ${S}.events WHERE kind='audit'`)) as any[]).map((a) => JSON.parse(a.payload))
}
async function attemptsOf(S: string) {
  return ((await admin!.unsafe(`SELECT payload FROM ${S}.attempts ORDER BY seq`)) as any[]).map((a) => JSON.parse(a.payload))
}
async function domainEvents(S: string) {
  return Number(((await admin!.unsafe(`SELECT COUNT(*) AS c FROM ${S}.events WHERE kind='domain'`)) as any[])[0].c)
}

// ===== review fixes (c5e1a89): write-lane unification — reproduced first, then fixed =====

maybe('a ledger append outside a transaction joins the write lane — a cursor consumer never misses a record', async () => {
  const { port, identity, schema: S, armGate } = await assemble()
  let g: ReturnType<typeof armGate> | null = null
  let held: Promise<unknown> | null = null
  try {
    g = armGate()
    // held command: its transaction has appended seq N (uncommitted) and parks before the projection insert
    held = run('item.create', { name: 'held', requestKey: 'gap-1' }, identity)
    while (!g.reached()) await new Promise((r) => setTimeout(r, 5))
    // the kernel appends audit rows inside its transactions only; the port promises the lane to whoever does it outside
    const append = port.appendAuditRow('{}')
    const finished = await Promise.race([append.then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))])
    assert.equal(finished, false, 'the row committed while the write transaction held a lower sequence')
    // cursor consumer: drain pages during the window, then to quiescence — it must receive EVERY record
    let cursor = 0
    const delivered: number[] = []
    const drain = async () => {
      for (;;) {
        const page = await port.ledgerRows(cursor, 1000, true)
        if (!page.length) break
        for (const r of page) if (r.seq > cursor) { cursor = r.seq; delivered.push(r.seq) }
        if (page.length < 1000) break
      }
    }
    await drain() // window state: nothing beyond the last committed sequence may become visible
    g!.release()
    g = null
    const a = (await held) as { ok: boolean }
    held = null
    await append
    assert.equal(a.ok, true)
    await drain()
    await drain() // poll to quiescence, as a real subscriber would
    const total = Number(((await admin!.unsafe(`SELECT COUNT(*) AS c FROM ${S}.events`)) as any[])[0].c)
    assert.equal(delivered.length, total, `the cursor consumer received ${delivered.length} of ${total} records — a lower sequence committed after the cursor had already passed it`)
  } finally {
    // an assertion failure here must not leave the parked command holding the lane for the engine's
    // idle-transaction killer — that ghost poisons every later run for its whole lifetime
    g?.release()
    if (held) await Promise.race([held.catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    port.close?.()
  }
})

maybe('a long command holds back neither a refusal nor a dry run — both are answered and recorded while it is still writing', async () => {
  const { port, identity, schema: S, armGate } = await assemble() // with limits so long that whoever stood in line would wait to the end
  const g = armGate()
  const stderr: string[] = []
  const original = console.error
  try {
    const seqBefore = async () => Number((await admin!.unsafe(`SELECT COALESCE(MAX(seq), 0) AS s FROM ${S}.events`))[0].s)
    const head = await seqBefore()
    let ended = false
    const held = run('item.create', { name: 'held' }, identity).finally(() => (ended = true))
    while (!g.reached()) await new Promise((r) => setTimeout(r, 5))
    setTimeout(() => g.release(), 1500)
    console.error = (line: string) => void stderr.push(line)
    const timed = async (work: Promise<unknown>) => {
      const from = performance.now()
      const answer = (await work) as { ok: boolean; code?: string; dryRun?: boolean }
      return { answer, ms: performance.now() - from }
    }
    const [refused, dry] = await Promise.all([
      timed(run('item.create', { name: '' }, identity)),
      timed(run('item.create', { name: 'maybe', dryRun: true }, identity)),
    ])
    assert.equal(refused.answer.code, 'gate.schema_invalid')
    assert.equal(dry.answer.dryRun, true)
    for (const [what, { ms }] of [['the refusal', refused], ['the dry run', dry]] as const) assert.ok(ms < 900, `${what} took ${Math.round(ms)} ms behind a command that has nothing to do with it`)
    const recorded = await attemptsOf(S)
    assert.equal(ended, false, 'the long command is still open')
    assert.deepEqual(recorded.map((a) => a.result).sort(), ['dry-run', 'refused'], 'the records are there already')
    assert.deepEqual(stderr, [], 'none was given up')
    console.error = original
    assert.equal(((await held) as { ok: boolean }).ok, true, 'the long command itself is not disturbed')
    assert.equal(await seqBefore(), head + 2, 'the ledger counted its event and its audit row, and nothing else')
  } finally {
    console.error = original
    g.release()
    await port.close()
  }
})

maybe('a record that finds no free connection is given up after its limit — with one line, and the same answer', async () => {
  const { port, identity } = await assemble({ writeWaitMs: 30_000, auditWaitMs: 150 }, { max: 1 })
  const stderr: string[] = []
  const original = console.error
  try {
    // an app that asks for a second command inside a transaction holds the only connection itself
    console.error = (line: string) => void stderr.push(line)
    const from = performance.now()
    const refused = (await port.immediate(() => executeCommand('no.such.command', {}, identity))) as { code?: string }
    assert.ok(performance.now() - from < 2000, 'it does not wait for itself')
    assert.equal(refused.code, 'gate.unknown_command')
    assert.deepEqual(stderr.map((l) => JSON.parse(l)).map((l) => [l.code, l.auditKind, l.errorCode]), [['audit.write_failed', 'refused', 'STORAGE_BUSY']])
    console.error = original
    assert.equal((await executeCommand('no.such.command', {}, identity)).ok, false)
    assert.equal((await port.attemptLog.rows(0, 9, true)).length, 1, 'the connection is usable again, and nothing is written late')
  } finally {
    console.error = original
    await port.close()
  }
})

maybe('waiting for a free connection counts as waiting — and the limit ends where the turn begins', async () => {
  const S = `${BASE_SCHEMA}_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(S)
  // a lane of its own: another test file holding the default one for a moment would outlast this short limit
  const port = postgresStorage({ url: URL!, schema: S, jwtSecret: 'pg-test-secret', lockKey: 0x53554643 /* 'SUFC' */, writeWaitMs: 120, options: { max: 1, connection: { lock_timeout: 4321 } } })
  try {
    await port.domainRows() // booted
    let release!: () => void
    let entered!: () => void
    const inside = new Promise<void>((r) => (entered = r))
    const held = port.immediate(async () => {
      const [{ lock_timeout }] = (await port.sql.prepare('SHOW lock_timeout').all()) as Array<{ lock_timeout: string }>
      assert.equal(lock_timeout, '4321ms', 'the app\'s own setting is back for the app\'s own statements')
      entered()
      await new Promise<void>((r) => (release = r))
    })
    await Promise.race([inside, held])
    let ran = false
    const from = performance.now()
    await assert.rejects(port.immediate(async () => void (ran = true)), { code: 'STORAGE_BUSY' })
    assert.ok(performance.now() - from < 1000)
    release()
    await held
    assert.equal(await port.immediate(async () => 'next'), 'next', 'the pool\'s only connection is usable again')
    assert.equal(ran, false)
  } finally {
    await port.close()
  }
})

maybe('the wait is limited before it begins by the shape of the statement — Postgres promises no order inside one select list', async () => {
  const S = `${BASE_SCHEMA}_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(S)
  const sent: string[] = []
  const port = postgresStorage({ url: URL!, schema: S, jwtSecret: 'pg-test-secret', lockKey: 0x53554643, options: { debug: (_c, q) => void sent.push(String(q)) } })
  try {
    await port.domainRows() // booted: from here on the lane is taken by commands only
    sent.length = 0
    await port.immediate(async () => {})
    const taking = sent.filter((q) => /pg_advisory_xact_lock/.test(q))
    assert.equal(taking.length, 1)
    assert.deepEqual(sent.filter((q) => /lock_timeout/.test(q)), taking, 'one statement, one round trip')
    // a plan node hands its row up only when it is complete, so what a lower node computes has happened before
    const plan = ((await admin!.unsafe(`EXPLAIN (VERBOSE, COSTS OFF) ${taking[0]}`)) as Array<{ 'QUERY PLAN': string }>).map((r) => r['QUERY PLAN'])
    const steps = plan.filter((line) => /Output:/.test(line)).map((line) => [...line.matchAll(/current_setting|set_config|pg_advisory_xact_lock/g)].map((m) => m[0]))
    assert.deepEqual(steps, [['set_config', 'set_config'], ['pg_advisory_xact_lock'], ['set_config'], ['current_setting', 'current_setting']], `top to bottom: put back (and set the limit for idling, in whatever order), wait, shorten, remember\n${plan.join('\n')}`)
  } finally {
    await port.close()
  }
})

maybe('the two limits are whole milliseconds — zero would mean "for ever" to the database', () => {
  for (const waits of [{ writeWaitMs: 0 }, { auditWaitMs: 0 }, { writeWaitMs: 1.5 }, { auditWaitMs: Number.POSITIVE_INFINITY }, { writeWaitMs: '100' as unknown as number }])
    assert.throws(() => postgresStorage({ url: URL!, jwtSecret: 's', ...waits }), /whole number of milliseconds/, JSON.stringify(waits))
})

maybe('rebuild joins the write lane — two concurrent rebuilds serialize and both succeed', async () => {
  const { port, identity, schema: S, armGate } = await assemble()
  try {
    await run('item.create', { name: 'seed-1' }, identity)
    await run('item.create', { name: 'seed-2' }, identity)
    const g = armGate()
    const r1 = rebuildProjections() // parks inside its first replayed rule (deletes done, snapshot read)
    while (!g.reached()) await new Promise((r) => setTimeout(r, 5))
    const r2 = rebuildProjections() // must take the same write lane — head-on it replays into r1's lane and collides
    // pre-fix: r2 runs to completion while r1 still parks (no lock) — then r1 replays into r2's committed rows and dies.
    // post-fix: r2 blocks at the advisory lock until r1 commits, then re-deletes and replays — both succeed.
    const r2Early = await Promise.race([
      Promise.resolve(r2).then(() => 'r2-finished-while-r1-parked'),
      new Promise((r) => setTimeout(() => r('r2-waiting-for-the-lane'), 3000)),
    ])
    g.release()
    const [o1, o2] = await Promise.allSettled([r1, r2])
    if (o1.status === 'rejected') assert.fail(`first rebuild failed: ${String(o1.reason)}`)
    if (o2.status === 'rejected') assert.fail(`second rebuild failed: ${String(o2.reason)}`)
    assert.equal(r2Early, 'r2-waiting-for-the-lane', 'the second rebuild finished while the first still held the replay lane')
    const after = await rowsOf(S)
    await rebuildProjections()
    assert.deepEqual(await rowsOf(S), after) // final projections == a fresh ledger replay
  } finally {
    port.close?.()
  }
})

maybe('a command holding the lane overlaps a starting rebuild — the rebuild queues at the DB lock, and final projections equal a fresh replay', async () => {
  const { port, identity, schema: S, armGate } = await assemble()
  let g: ReturnType<typeof armGate> | null = null
  let cmd: Promise<unknown> | null = null
  try {
    await run('item.create', { name: 'seed-1' }, identity) // the gate is armed AFTER the seed — the seed must not park on it
    g = armGate()
    // 1. the command parks (event appended, projection pending) — it holds the write lane
    cmd = run('item.create', { name: 'during', requestKey: 'gap-3' }, identity)
    while (!g.reached()) await new Promise((r) => setTimeout(r, 5))
    // 2. the rebuild starts while the command provably holds the lane
    const r = rebuildProjections()
    // 3. confirm IN THE DATABASE that the rebuild is queued on the advisory lock. Bounded twice: the
    //    overall deadline AND a per-query race — a stalled catalog query must not stretch the test.
    const lockProbe = postgres(URL!, { prepare: false, max: 1 }) // dedicated connection — isolated from other pools
    try {
      const holders = Number(
        ((await lockProbe.unsafe(`SELECT COUNT(*) AS c FROM pg_locks WHERE locktype = 'advisory' AND objid = ${DEFAULT_POSTGRES_LOCK_KEY} AND granted = true`)) as any[])[0].c,
      )
      assert.equal(holders, 1, `expected exactly the parked command on the lane, found ${holders} holders — a stray session from an earlier run is blocking everything`)
      const deadline = Date.now() + 15000
      let queued = false
      while (Date.now() < deadline && !queued) {
        const waiting = await Promise.race([
          lockProbe.unsafe(`SELECT COUNT(*) AS c FROM pg_locks WHERE locktype = 'advisory' AND objid = ${DEFAULT_POSTGRES_LOCK_KEY} AND granted = false`) as Promise<any[]>,
          new Promise<any[]>((r) => setTimeout(() => r([] as any[]), 10000)),
        ]).then((rows) => Number((rows as any[])[0]?.c ?? 0))
        if (waiting >= 1) queued = true
        else await new Promise((r2) => setTimeout(r2, 100))
      }
      assert.equal(queued, true, 'the rebuild never queued on the advisory lock while the command held the lane — it is racing instead of waiting')
    } finally {
      await lockProbe.end({ timeout: 2 }).catch(() => {})
    }
    // 4. release, complete, and compare the final projections with a fresh ledger replay
    g.release()
    g = null
    const a = (await cmd) as { ok: boolean }
    cmd = null
    await r
    assert.equal(a.ok, true)
    const after = await rowsOf(S)
    await rebuildProjections()
    assert.deepEqual(await rowsOf(S), after) // final projections == a fresh ledger replay
  } finally {
    // a failed assertion must not leave the parked command holding the lane for the engine's
    // idle-transaction killer — that ghost poisons every later run for its whole lifetime
    g?.release()
    if (cmd) await Promise.race([cmd.catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    port.close?.()
  }
})

maybe('the write lane spans adapter instances — a second port holding the lock blocks kernel commands on the first', async () => {
  const { port, identity, armGate: _unused, schema: S } = await assemble()
  void _unused
  const port2 = postgresStorage({ url: URL!, schema: S, jwtSecret: 'pg-test-secret' })
  try {
    await port2.ledgerRows(0, 1, true) // boot the second port (schema DDL is IF NOT EXISTS — no-op here) and warm a connection
    let release2!: () => void
    let reached2 = false
    const hold = port2.immediate(async () => {
      reached2 = true
      await new Promise<void>((r) => (release2 = r))
    })
    while (!reached2) await new Promise((r) => setTimeout(r, 5))
    const cmd = run('item.create', { name: 'cross' }, identity)
    const finished = await Promise.race([cmd.then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))])
    assert.equal(finished, false, 'a kernel command slipped past another adapter instance holding the write lock')
    release2()
    await hold
    const res = await cmd
    assert.equal(res.ok, true)
    assert.equal((await rowsOf(S)).length, 1)
  } finally {
    port.close?.()
    port2.close?.()
  }
})

maybe('the domain-ledger read lane serves the three domain lookups and joins the caller context', async () => {
  const { port, identity } = await assemble()
  try {
    const mk = async (name: string) => {
      const r = (await run('item.create', { name }, identity)) as { ok: boolean; result?: { id: string } }
      assert.equal(r.ok, true)
      return r.result!.id
    }
    const a = await mk('alpha')
    const b = await mk('beta')
    // by sequence — domain rows only
    const seqOf = async (id: string) => ((await port.domainEventRowsAfter(0, { aggregateIds: [id] }))[0]!.seq)
    const sa = await seqOf(a)
    const bySeq = await port.domainEventRowBySeq(sa)
    assert.equal(bySeq!.type, 'item.created')
    assert.equal(await port.domainEventRowBySeq(99999999), undefined)
    // latest of one type on one aggregate — unbounded, newest wins (rename after create)
    const renamed = (await run('item.rename', { id: a, newName: 'alpha2' }, identity)) as { ok: boolean }
    assert.equal(renamed.ok, true)
    const latest = await port.latestDomainEventRow('item.renamed', a)
    assert.equal(latest!.aggregate_id, a)
    assert.equal(await port.latestDomainEventRow('item.created', 'no-such-aggregate'), undefined)
    // strictly after, exact type AND aggregate filters, ascending, explicit limit only
    assert.deepEqual(
      (await port.domainEventRowsAfter(sa, { aggregateIds: [a], types: ['item.renamed'] })).map((r) => r.type),
      ['item.renamed'],
      'the anchor seq itself is excluded; the other aggregate is filtered out',
    )
    assert.deepEqual((await port.domainEventRowsAfter(sa, {})).map((r) => r.aggregate_id).sort(), [a, b].sort())
    assert.deepEqual((await port.domainEventRowsAfter(0, { limit: 2 })).length, 2, 'an explicit limit pages; there is no default')
    // inside a write transaction the lane reads the caller own uncommitted append
    const seen = await port.immediate(async () => {
      const rowsBefore = (await port.domainEventRowsAfter(0, {})).length
      const s = await port.appendDomainRow({ type: 'item.created', aggregate_type: 'item', aggregate_id: 'tx-1', payload: { id: 'tx-1', name: 'uncommitted' } }, '2026-01-01T00:00:00Z')
      return { rowsBefore, rowsDuring: (await port.domainEventRowsAfter(0, {})).length, s }
    })
    assert.equal(seen.rowsDuring, seen.rowsBefore + 1, 'the transaction observes its own write through the read lane')
    // committed — visible after the transaction too
    assert.ok((await port.domainEventRowBySeq(seen.s)), 'the appended row committed')
  } finally {
    port.close?.()
  }
})

console.log(URL ? `ℹ️ PG suite ran against a REAL database (schema base: ${BASE_SCHEMA})` : 'ℹ️ PG suite SKIPPED — set PG_TEST_URL to run it against a real Postgres')
