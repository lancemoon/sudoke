/**
 * A connection that is lost while a statement runs on it — a restart, a failover, an administrator. Wherever the adapter opens a transaction of its own, a command or not, the
 * caller gets a rejected promise that names the lost connection, nothing goes to a socket that is gone (the driver throws there where nobody can catch
 * it), and the pool serves the next request, also when it has one connection. Same gating as the other Postgres suites.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import postgres from 'postgres'
import { quietly } from '../../kernel/test/idle-limit-scenes.js'
import { postgresStorage, requestPostgresStorage, type PostgresStorage } from '../src/index.js'
import { inTransaction, poolClient } from '../src/open-transaction.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'

const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 2, onnotice: () => {} }) : null
const lockKey = 0x53554c43 /* 'SULC' — this file's own lane */
const LOST = /^(CONNECTION_CLOSED|CONNECTION_DESTROYED|ECONNRESET|EPIPE|57P01)$/
const mark = globalThis as Record<symbol, unknown>
const LOOK_ONLY = Symbol.for('sudoke.look-only')
let opened = 0

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  await admin?.end({ timeout: 5 })
})

/** Ends the session of this name that waits for a lock */
async function cutWhoWaits(name: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const waiting = (await admin!.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${name}' AND wait_event_type = 'Lock'`)) as unknown as unknown[]
    if (waiting.length > 0) return
    await delay(5)
  }
  assert.fail('nobody waited for a lock')
}
/** Holds a lock, starts `work`, and cuts the connection that waits behind the lock. Answers the code `work` ended with */
async function cutWhile(name: string, lock: string, work: () => Promise<unknown>): Promise<string> {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let locked!: () => void
  const ready = new Promise<void>((r) => (locked = r))
  const holder = admin!.begin(async (tx) => {
    await tx.unsafe(lock)
    locked()
    await held
  })
  await ready
  try {
    const outcome = work().then(() => 'done', (err: { code?: string }) => String(err.code))
    await cutWhoWaits(name)
    return await Promise.race([outcome, delay(4000).then(() => 'no answer')])
  } finally {
    release()
    await holder
  }
}

type Way = (port: PostgresStorage, table: string) => Promise<unknown>
const change = (port: PostgresStorage, table: string) => port.sql.prepare(`DELETE FROM ${table} WHERE id = ?`).run('a')
const read = (port: PostgresStorage, table: string) => port.sql.prepare(`SELECT id FROM ${table}`).all()
const attempt = { ts: '2026-01-01T00:00:00.000Z', result: 'refused', command: 'x', payload: '{}' }
const LANE = `SELECT pg_advisory_xact_lock(${lockKey})`
/** What a caller does, and the lock it stands behind: that of a table (the test's own unless said) or of the lane */
const WAYS: Record<string, { way: Way; behind?: string; lookOnly?: boolean }> = {
  'a statement whose table changes are observed': { way: (port, table) => port.tableActivity.observe(() => change(port, table)) },
  '… one without parameters': { way: (port, table) => port.tableActivity.observe(() => port.sql.exec(`DELETE FROM ${table}`)) },
  'a statement of a tool that only looks': { way: read, lookOnly: true },
  'a transaction of a tool that only looks': { way: (port, table) => port.immediate(() => read(port, table)), lookOnly: true },
  'a read snapshot': { way: (port, table) => port.operationLedger.readSnapshot(() => read(port, table)) },
  '… whose code goes on after the error': { way: (port, table) => port.operationLedger.readSnapshot(async () => (await read(port, table).catch(() => {}), await read(port, table))) },
  'a rebuild': { way: (port, table) => port.rebuild([table], async () => {}) },
  'a command': { way: (port, table) => port.immediate(() => change(port, table)) },
  'a command that waits for its turn': { way: (port) => port.immediate(async () => {}), behind: LANE },
  'a rebuild that waits for its turn': { way: (port) => port.rebuild([], async () => {}), behind: LANE },
  'the record of an attempt': { way: (port) => port.attemptLog.append(attempt), behind: 'attempts' },
  'an audit row outside a command': { way: (port) => port.appendAuditRow('{}'), behind: 'events' },
  'a statement by itself': { way: change },
}

for (const [what, { way, behind, lookOnly }] of Object.entries(WAYS))
  maybe(`${what}, its connection lost while it runs: a rejected promise, no exception beside it, a pool that works`, async () => {
    for (const max of [1, 3]) {
      const schema = `${BASE_SCHEMA}_lost_${++opened}_${Date.now() % 100000}`
      const options = { max, connection: { application_name: schema } }
      const open = () => postgresStorage({ url: PG_URL!, schema, jwtSecret: 's', lockKey, auditWaitMs: 5000, options })
      const table = `${schema}.t`
      const first = open()
      await first.sql.exec(`CREATE TABLE ${table} (id TEXT)`)
      if (lookOnly) mark[LOOK_ONLY] = true
      const port = lookOnly ? open() : first
      delete mark[LOOK_ONLY]
      try {
        await quietly(async () => {
          await port.sql.prepare('SELECT 1').get()
          const lock = behind === LANE ? LANE : `LOCK TABLE ${behind ? `${schema}.${behind}` : table} IN ACCESS EXCLUSIVE MODE`
          for (let i = 0; i < 3; i++) {
            assert.match(await cutWhile(schema, lock, () => way(port, table)), LOST, `${max} connection(s)`)
            const from = performance.now()
            const after = await Promise.race([Promise.all([port.sql.prepare('SELECT ?::int AS n').get(1), port.sql.prepare('SELECT 2 AS n').get(), port.immediate(() => port.sql.prepare('SELECT 3 AS n').get())]), delay(3000).then(() => 'the pool is stuck')])
            assert.deepEqual((after as Array<{ n: number }>).map?.((r) => r.n) ?? after, [1, 2, 3], `${max} connection(s), after ${Math.round(performance.now() - from)} ms`)
          }
        })
      } finally {
        await Promise.all([port.close(), first.close()])
        await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      }
    }
  })

maybe('the same for the connections of a request, and for the first use, which makes the tables', () =>
  quietly(async () => {
    const schema = `${BASE_SCHEMA}_lost_${++opened}_${Date.now() % 100000}`
    const options = { connection: { application_name: schema } }
    const requests = requestPostgresStorage({ url: PG_URL!, schema, jwtSecret: 's', lockKey, options })
    const booting = () => requests.withConnection(() => requests.sql.exec('SELECT 1'))
    try {
      assert.match(await cutWhile(schema, LANE, booting), LOST)
      await booting()
      await requests.withConnection(() => requests.sql.exec(`CREATE TABLE ${schema}.t (id TEXT)`))
      const observed = () => requests.withConnection(async () => {
        await requests.tableActivity.observe(() => requests.sql.exec(`DELETE FROM ${schema}.t`))
      })
      assert.match(await cutWhile(schema, `LOCK TABLE ${schema}.t IN ACCESS EXCLUSIVE MODE`, observed), LOST)
      await observed()
    } finally {
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    }
  }))

// ===== what is asked again, on a driver that answers as the test wants =====

const lastWords = () => Object.assign(new Error('terminating connection due to administrator command'), { severity: 'FATAL', code: '57P01' })
const fakePool = (members: object) => ({ options: { max: 3 }, ...members }) as unknown as postgres.Sql

test('the code of a transaction that has begun never runs twice, even if the driver rejects with an answer that would be asked again', async () => {
  for (const [what, enter] of [
    ['while the code still runs', (run: () => Promise<unknown>) => void run()],
    ['when the code is done', (run: () => Promise<unknown>) => run()],
  ] as const) {
    let begins = 0
    let runs = 0
    const err = lastWords()
    const pool = fakePool({
      begin: async (_mode: string, fn: (tx: unknown) => Promise<unknown>) => {
        begins++
        await enter(() => fn({ unsafe: async () => [] }))
        throw err
      },
    })
    const work = inTransaction(pool, '', async (tx) => {
      runs++
      await tx.client.unsafe('SELECT 1')
      await delay(20)
      return 'done'
    })
    await assert.rejects(work, (e) => e === err, what)
    await delay(40)
    assert.deepEqual([begins, runs], [1, 1], what)
  }
})

test('… and one that was not entered is asked again: for as many connections as the pool has, and its code runs once', async () => {
  const poolThatRejects = (times: number) => {
    const seen = { begins: 0 }
    const begin = async (_mode: string, fn: (tx: unknown) => Promise<unknown>) => {
      if (seen.begins++ < times) throw lastWords()
      return fn({ unsafe: async () => [] })
    }
    return { seen, pool: fakePool({ begin }) }
  }
  for (const stale of [1, 3]) {
    let runs = 0
    const { seen, pool } = poolThatRejects(stale)
    assert.equal(await inTransaction(pool, '', async () => (runs++, 'done')), 'done')
    assert.deepEqual([seen.begins, runs], [stale + 1, 1])
  }
  const { seen, pool } = poolThatRejects(Infinity)
  await assert.rejects(inTransaction(pool, '', async () => assert.fail('never entered')), { code: '57P01' })
  assert.equal(seen.begins, 4)
})

test('a single statement is asked again only if the driver says that it was handed to no session', async () => {
  for (const [state, asked] of [[null, 2], [{ pid: 1 }, 1], [undefined, 1]] as const) {
    let times = 0
    const unsafe = () => Object.assign(times++ === 0 ? Promise.reject(lastWords()) : Promise.resolve(['row']), { state })
    const answer = poolClient(fakePool({ unsafe })).unsafe('INSERT …')
    if (asked === 2) assert.deepEqual(await answer, ['row'])
    else await assert.rejects(async () => answer, { code: '57P01' })
    assert.equal(times, asked, String(state))
  }
})
