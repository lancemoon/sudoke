/**
 * A connection per request (requestPostgresStorage): one registered storage, and each request on connections of its own that end with it. The
 * port contract is run against it inside a scope; what is particular to it is below. There is no Workers runtime here: what is tested is the
 * module on Node, with a real Postgres. Same gating as the other Postgres suites.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import postgres from 'postgres'
import { z } from 'zod'
import * as kernel from '@sudoke/kernel'
import { quietly } from '../../kernel/test/idle-limit-scenes.js'
import { storagePortConformance } from '../../kernel/test/storage-conformance.js'
import { requestPostgresStorage, type RequestPostgresStorage, type RequestPostgresStorageOptions } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'

const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
let opened = 0

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  await admin?.end({ timeout: 5 })
})

const newSchema = () => `${BASE_SCHEMA}_req_${++opened}_${Date.now() % 100000}`
const lockKey = 0x53555251 /* 'SURQ' — this file's own lane */
const dropped = (schema: string) => admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)

// The suite asks for further adapters while a test runs, and a scope exists only around a function. So each test gets, before it starts, as many
// storages with an open scope as it may ask for, in every setting the suite uses
type Limits = NonNullable<Parameters<Awaited<ReturnType<Parameters<typeof storagePortConformance>[2]>>['reopen']>[0]>
const SETTINGS: Limits[] = [{}, { writeWaitMs: 400, auditWaitMs: 80 }, { writeWaitMs: 5000, auditWaitMs: 5000 }, { writeWaitMs: 5000, auditWaitMs: 80 }, { writeWaitMs: 60, auditWaitMs: 60 }, { idleLimitMs: 1000 }, { idleLimitMs: 0 }]
let scoped: { schema: string; free: Array<{ limits: string; port: RequestPostgresStorage }>; unprepared: RequestPostgresStorage }
const mark = globalThis as Record<symbol, unknown>
const LOOK_ONLY = Symbol.for('sudoke.look-only')
const inScopes = (name: string, fn: () => Promise<void>) =>
  maybe(name, async () => {
    const schema = newSchema()
    const make = (more: Partial<RequestPostgresStorageOptions>) => requestPostgresStorage({ schema, jwtSecret: 'pg-request-secret', lockKey, ...more })
    const free = SETTINGS.flatMap((limits) => [0, 1].map(() => ({ limits: JSON.stringify(limits), port: make(limits) })))
    mark[LOOK_ONLY] = true // it counts when the storage is made, like at the assembly of an app
    free.push({ limits: 'look only', port: make({}) })
    delete mark[LOOK_ONLY]
    scoped = { schema, free, unprepared: make({ ensureSchema: false }) }
    try {
      await [...free.map((f) => f.port), scoped.unprepared].reduce<() => Promise<void>>((inner, port) => () => port.withRequestConnection(PG_URL!, inner), fn)()
    } finally {
      await dropped(schema)
    }
  })
storagePortConformance('Postgres, a connection per request,', inScopes, async () => {
  const { schema, free, unprepared } = scoped
  const reopen = (limits: Limits = {}) => {
    const at = free.findIndex((f) => f.limits === (mark[LOOK_ONLY] ? 'look only' : JSON.stringify(limits)))
    assert.ok(at >= 0, `no storage is left for ${JSON.stringify(limits)} — add the setting to SETTINGS`)
    return free.splice(at, 1)[0].port
  }
  const port = reopen()
  await port.sql.exec('SELECT 1')
  return {
    port,
    reopen,
    table: (name) => `${schema}.${name}`,
    unprepared: async () => {
      await port.sql.exec(`DROP TABLE ${schema}.attempts`)
      return unprepared
    },
    close: () => {},
  }
})

/** The connections of one test, by the name they give themselves */
const connections = async (name: string): Promise<number> => ((await admin!.unsafe(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = '${name}'`)) as unknown as Array<{ n: number }>)[0].n
const gone = async (name: string): Promise<void> => {
  for (let i = 0; i < 50 && (await connections(name)) > 0; i++) await delay(10) // the server notices a closed socket a moment later
  assert.equal(await connections(name), 0, 'no connection is left')
}
const withStorage = async (options: Partial<RequestPostgresStorageOptions>, fn: (storage: RequestPostgresStorage, name: string, schema: string) => Promise<void>) => {
  const schema = newSchema()
  const { options: driver, ...rest } = options
  try {
    await fn(requestPostgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-request-secret', lockKey, options: { connection: { application_name: schema }, ...driver }, ...rest }), schema, schema)
  } finally {
    await dropped(schema)
  }
}
const pidOf = async (storage: RequestPostgresStorage) => ((await storage.sql.prepare('SELECT pg_backend_pid() AS pid').get()) as { pid: number }).pid
const NONE = { code: 'NO_REQUEST_CONNECTION' }

maybe('outside a request nothing is connected and every call says so; what the assembly asks for needs no connection', () =>
  withStorage({}, async (storage, name, schema) => {
    assert.deepEqual([storage.kernelSchema, storage.attemptLog.outsideWriteLane], [schema, true])
    assert.match(storage.schemaSql(), /CREATE TABLE/)
    const statement = storage.sql.prepare('SELECT ?::int AS n') // at module level
    for (const call of [
      () => statement.get(1), () => storage.sql.exec('SELECT 1'), () => storage.ledgerRows(0, 1, true), () => storage.immediate(async () => {}), () => storage.rebuild([], async () => {}), () => storage.schemaStatus(),
      () => storage.operationLedger.readSnapshot(async () => {}), () => storage.attemptLog.rows(0, 1, true), () => storage.tableActivity.observe(async () => {}), async () => storage.jwtSecret(),
    ])
      await assert.rejects(call, (err: Error) => (assert.match(err.message, /withRequestConnection/), (err as { code?: string }).code === NONE.code), String(call))
    assert.equal(await connections(name), 0)
    assert.deepEqual({ ...((await storage.withRequestConnection({}, () => statement.get(7))) as object) }, { n: 7 })
    await gone(name)
  }))

maybe('the connections end with the request, whether it answers or throws, and what it left running is finished first', () =>
  quietly(() =>
    withStorage({}, async (storage, name, schema) => {
      assert.equal(await storage.withRequestConnection(PG_URL!, () => 'nothing asked'), 'nothing asked')
      assert.equal(await connections(name), 0, 'a request that asks nothing opens nothing')
      const rows = () => storage.withRequestConnection({}, async () => ((await storage.sql.prepare(`SELECT id FROM ${schema}.t ORDER BY id`).all()) as Array<{ id: string }>).map((r) => r.id))
      const add = (id: string) => storage.sql.prepare(`INSERT INTO ${schema}.t VALUES (?)`).run(id)
      await storage.withRequestConnection({}, async () => {
        await storage.sql.exec(`CREATE TABLE ${schema}.t (id TEXT)`)
        assert.ok((await connections(name)) >= 1)
      })
      await gone(name)
      const boom = new Error('boom')
      let leaked!: () => Promise<unknown>
      await assert.rejects(
        storage.withRequestConnection({}, async () => {
          leaked = () => delay(1).then(() => add('leaked'))
          for (const id of ['1', '2', '3', '4', '5', '6']) void add(id) // more than there are connections
          void storage.immediate(async () => (await delay(50), await add('in a transaction')))
          setTimeout(() => void leaked().catch((err: { code?: string }) => assert.equal(err.code, NONE.code)), 0).unref()
          throw boom
        }),
        (err) => err === boom,
      )
      await gone(name)
      const kept = await rows()
      assert.deepEqual(kept.filter((id) => id !== 'leaked'), ['1', '2', '3', '4', '5', '6', 'in a transaction'])
    }),
  ))

maybe('a request that has ended serves nobody any more, and it ends within its time whatever still runs', () =>
  quietly(() =>
    withStorage({ closeWaitMs: 150 }, async (storage, name, schema) => {
      await storage.withRequestConnection({}, () => storage.sql.exec(`CREATE TABLE ${schema}.t (id TEXT)`))
      const late: Array<Promise<unknown>> = []
      const from = performance.now()
      await storage.withRequestConnection({}, async () => {
        await storage.sql.exec('SELECT 1')
        late.push(
          storage.sql.exec('SELECT pg_sleep(0.8)'), // the server runs it to its end, whoever is still there
          storage.immediate(async () => {
            await storage.sql.exec(`INSERT INTO ${schema}.t VALUES ('half')`)
            await delay(600)
            late.push(storage.sql.exec(`INSERT INTO ${schema}.t VALUES ('late')`))
            await late.at(-1)
          }),
        )
        for (const l of late) l.catch(() => {})
      })
      const ms = performance.now() - from
      assert.ok(ms < 700, `${Math.round(ms)} ms`)
      await delay(700)
      assert.equal(late.length, 3)
      for (const outcome of await Promise.allSettled(late)) assert.equal(outcome.status, 'rejected')
      await assert.rejects(late[2], NONE)
      await gone(name)
      assert.deepEqual([...((await storage.withRequestConnection({}, () => storage.sql.prepare(`SELECT id FROM ${schema}.t`).all())) as unknown[])], [])
    }),
  ))

maybe('connections that fail to close change nothing for the caller: the answer or the error of the request, and a line for the operator', async () => {
  const broken = Object.assign(new TypeError('socket of postgres://admin:hunter2@db is broken'), { code: 'E_BROKEN' })
  // a real connection whose goodbye throws
  const socket = async () => {
    const { hostname, port } = new URL(PG_URL!)
    const s = connect(Number(port || 5432), hostname)
    await once(s, 'connect')
    s.end = () => {
      s.destroy()
      throw broken
    }
    return s
  }
  await withStorage({ options: { socket } as object }, async (storage) => {
    const lines: string[] = []
    const original = console.error
    console.error = (line: string) => void lines.push(line)
    try {
      const boom = new Error('boom')
      const asks = async () => (await storage.sql.exec('SELECT 1'), 'answer')
      assert.equal(await storage.withRequestConnection({}, asks), 'answer')
      await assert.rejects(storage.withRequestConnection({}, async () => (await asks(), Promise.reject(boom))), (err) => err === boom)
      let closing!: Promise<void>
      assert.equal(await storage.withRequestConnection({ waitUntil: (p) => (closing = p) }, asks), 'answer')
      await closing
      assert.equal(await storage.withRequestConnection({ waitUntil: () => { throw new RangeError('the context is gone') } }, () => 'nothing asked'), 'nothing asked')
    } finally {
      console.error = original
    }
    const told = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.ok(told.every((l) => l.code === 'storage.close_failed' && typeof l.ts === 'string'))
    assert.deepEqual(told.map(({ errorClass, errorCode }) => [errorClass, errorCode]), [...Array(3).fill(['TypeError', 'E_BROKEN']), ['RangeError', undefined]])
    assert.ok(!lines.join().includes('hunter2'))
  })
})

maybe('a tool that knows only the port gets a connection — without the secret where nobody gave it one', () =>
  withStorage({}, async (storage, name, schema) => {
    await storage.withConnection(() => storage.sql.exec('SELECT 1'))
    assert.equal(await storage.withConnection(async () => (assert.ok(storage.jwtSecret().length > 0), 'answer')), 'answer')
    const worker = requestPostgresStorage({ schema, lockKey, options: { connection: { application_name: schema } } })
    await assert.rejects(() => worker.withConnection(async () => {}), /connection string/)
    await worker.withConnection(async () => {
      assert.equal((await worker.schemaStatus()).problem, undefined)
      assert.equal(await worker.withConnection(() => pidOf(worker)), await pidOf(worker), 'inside a scope it is the same one')
      assert.throws(() => worker.jwtSecret(), /without the secret of the server/)
    }, PG_URL!)
    await gone(name)
  }))

maybe('waitUntil takes over the closing, and the answer does not wait for it', () =>
  withStorage({}, async (storage, name) => {
    let closing: Promise<void> | undefined
    const from = performance.now()
    const answer = await storage.withRequestConnection({ url: PG_URL!, waitUntil: (p) => (closing = p) }, async () => {
      await storage.sql.exec('SELECT 1')
      void storage.sql.exec('SELECT pg_sleep(0.5)')
      return 'answer'
    })
    assert.equal(answer, 'answer')
    assert.ok(performance.now() - from < 450)
    assert.ok(closing)
    await closing
    assert.ok(performance.now() - from > 450)
    await gone(name)
  }))

maybe('a scope within a scope is the same request, unless that is over; another database is refused', () =>
  withStorage({}, async (storage, name) => {
    let after!: Promise<number>
    const [outer, inner, again] = await storage.withRequestConnection({}, async () => {
      const outer = await pidOf(storage)
      const inner = await storage.withRequestConnection(PG_URL!, () => pidOf(storage))
      await assert.rejects(() => storage.withRequestConnection('postgres://127.0.0.1:1/other_test', async () => {}), /different database/)
      after = delay(150).then(() => storage.withRequestConnection({}, () => pidOf(storage)))
      return [outer, inner, await pidOf(storage)]
    })
    assert.deepEqual([inner, again], [outer, outer])
    assert.notEqual(await after, outer, 'what outlives the request opens a connection of its own')
    await gone(name)
  }))

maybe('the wrong options and a missing connection string are said where they are given', async () => {
  for (const wrong of [{ closeWaitMs: 0 }, { writeWaitMs: 0 }, { idleLimitMs: -1 }]) assert.throws(() => requestPostgresStorage(wrong), /whole number of milliseconds/)
  const storage = requestPostgresStorage()
  await assert.rejects(() => storage.withRequestConnection({}, async () => {}), /connection string/)
  await assert.rejects(() => storage.withRequestConnection(PG_URL!, async () => {}), /jwtSecret/)
})

maybe('requests share what they learned about the tables, not that they are missing', () =>
  withStorage({ ensureSchema: false }, async (storage, name, schema) => {
    const sent: string[] = []
    const watched = requestPostgresStorage({ url: PG_URL!, schema, jwtSecret: 's', ensureSchema: false, options: { debug: (_c, q) => void sent.push(String(q)) } })
    const read = () => watched.withRequestConnection({}, () => watched.ledgerRows(0, 1, true))
    for (let i = 0; i < 2; i++) await assert.rejects(read, { code: 'STORAGE_NOT_PREPARED' })
    await admin!.unsafe(storage.schemaSql())
    const looks = () => sent.filter((q) => /obj_description/.test(q)).length
    const before = looks()
    for (let i = 0; i < 3; i++) await read()
    assert.equal(looks(), before + 1)
    assert.ok(name)
  }))

/** A small app on one registered storage, assembled and sealed with no request in sight */
function assembleApp(storage: RequestPostgresStorage, schema: string) {
  kernel.resetKernelForTests()
  kernel.registerStorage(storage)
  kernel.registerIdentitySource({ accountById: async (id) => ({ id, name: id, role: 'clerk', active: true }) })
  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts({ 'item.made': z.strictObject({ id: z.string(), pid: z.number() }) })
  kernel.registerAppProjector({
    initTables: [`${schema}.items`], preservedTables: [],
    rules: (on) => on('item.made', async (p) => void (await kernel.db.prepare(`INSERT INTO ${schema}.items VALUES (?, ?, pg_backend_pid())`).run(p.id, p.pid)), { writes: [`${schema}.items`] }),
  })
  kernel.registerCommand({
    name: 'item.make', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({ id: z.string(), refuse: z.boolean().optional() }), output: z.object({ pid: z.number() }),
    execute: async ({ id, refuse }) => {
      const first = await pidOf(storage)
      await delay(5)
      if (refuse) await kernel.executeCommand('item.nothing', {}, { userId: id, name: id, role: 'clerk', scopes: [] })
      assert.equal(await pidOf(storage), first, 'a transaction stays on its connection')
      return { events: [{ type: 'item.made', aggregate_type: 'item', aggregate_id: id, payload: { id, pid: first } }], result: { pid: first } }
    },
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'item.made': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.sealRegistries()
  const contract = { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('item.make')!, protocolVersion: kernel.PROTOCOL_VERSION }
  return (id: string, more = {}) => kernel.executeCommand('item.make', { id, ...more, contract }, { userId: id, name: id, role: 'clerk', scopes: [] })
}

maybe('requests at the same time never meet on a connection, and their writes still stand in one line', () =>
  quietly(() =>
    withStorage({ writeWaitMs: 20_000 }, async (storage, name, schema) => {
      const make = assembleApp(storage, schema)
      try {
        await storage.withRequestConnection({}, () => storage.sql.exec(`CREATE TABLE ${schema}.items (id TEXT, pid INTEGER, rule_pid INTEGER)`))
        const requests = await Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            storage.withRequestConnection({}, async () => {
              const own = new Set<number>()
              for (let n = 0; n < 4; n++) {
                own.add(await pidOf(storage))
                await delay(i % 3)
              }
              const answer = await make(`r${i}`)
              assert.ok(answer.ok, JSON.stringify(answer))
              own.add((answer.result as { pid: number }).pid)
              return [...own]
            }),
          ),
        )
        const all = requests.flat()
        assert.equal(new Set(all).size, all.length, 'no server process served two requests')
        await gone(name)
        const { rows, ledger } = await storage.withRequestConnection({}, async () => ({
          rows: (await storage.sql.prepare(`SELECT * FROM ${schema}.items`).all()) as Array<{ pid: number; rule_pid: number }>,
          ledger: await storage.ledgerRows(0, 100, true),
        }))
        assert.ok(rows.length === 12 && rows.every((r) => r.pid === r.rule_pid))
        assert.deepEqual(ledger.map((r) => r.kind), Array.from({ length: 12 }, () => ['domain', 'audit']).flat(), 'each command with its audit, one after the other')
      } finally {
        kernel.resetKernelForTests()
      }
    }),
  ))

maybe('one request opens at most the connections it is given: 3, a refusal within a command included', () =>
  withStorage({}, async (storage, name, schema) => {
    const make = assembleApp(storage, schema)
    try {
      await storage.withRequestConnection({}, async () => {
        await storage.sql.exec(`CREATE TABLE ${schema}.items (id TEXT, pid INTEGER, rule_pid INTEGER)`)
        const answers = await Promise.all([make('a', { refuse: true }), ...Array.from({ length: 10 }, () => storage.sql.prepare('SELECT pg_sleep(0.02)').get())])
        assert.equal((answers[0] as { ok: boolean }).ok, true)
        assert.equal(await connections(name), 3)
        assert.deepEqual((await kernel.readAttempts()).map((a) => a.command), ['item.nothing'])
      })
    } finally {
      kernel.resetKernelForTests()
    }
  }))
