/**
 * A write that idles in its turn, on Postgres: the shared scenes (packages/kernel/test/idle-limit-scenes.ts), and what only a server does. It ends the
 * session, so the adapter loses a connection in the middle of a transaction while the code of that transaction still runs. Same gating as the
 * other Postgres suites.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import postgres from 'postgres'
import * as kernel from '@sudoke/kernel'
import { assembleIdle, idleLimitScenes, LIMIT, quietly } from '../../kernel/test/idle-limit-scenes.js'
import { postgresStorage, requestPostgresStorage, type PostgresStorage } from '../src/index.js'
import { openPostgresStorage } from '../src/postgres.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'

const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
let opened = 0

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  await admin?.end({ timeout: 5 })
})

/** `connection` are settings of the session, `role` who connects. (Not through postgresStorage: it takes no limit as short as a test wants) */
interface Options { idleLimitMs?: number; max?: number; role?: string; connection?: Record<string, string> }
const open = async (options: Options) => {
  const { max, role, connection, ...rest } = options
  const schema = `${BASE_SCHEMA}_idle_${++opened}_${Date.now() % 100000}`
  const { port } = openPostgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-idle-secret', lockKey: 0x53554944 /* 'SUID' — this file's own lane */, auditWaitMs: 5000, options: { ...(max === undefined ? {} : { max }), ...(role ? { user: role } : {}), ...(connection ? { connection } : {}) }, ...rest })
  return {
    port,
    table: (name: string) => `${schema}.${name}`,
    close: async () => {
      await port.close()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    },
  }
}
idleLimitScenes(maybe, open, 'limit')

const SETTING = `SELECT pg_backend_pid() AS pid, current_setting('idle_in_transaction_session_timeout') AS value`
const session = async (port: PostgresStorage) => (await port.sql.prepare(SETTING).get()) as { pid: number; value: string }
const withPort = async (options: Options, fn: (port: PostgresStorage, table: (name: string) => string) => Promise<void>) => {
  const s = await open(options)
  try {
    await fn(s.port, s.table)
  } finally {
    await s.close()
  }
}
const IDLE = { code: 'STORAGE_IDLE_LIMIT' }

maybe('the limit belongs to the one write transaction: the connection it ran on does not carry it further', () =>
  withPort({ idleLimitMs: LIMIT, max: 1 }, async (port) => {
    const before = await session(port)
    assert.equal(before.value, '0', 'the server of this suite has no limit of its own')
    assert.deepEqual(await port.immediate(() => session(port)), { pid: before.pid, value: `${LIMIT}ms` })
    assert.deepEqual(await session(port), before, 'after a commit')
    await assert.rejects(() => port.immediate(async () => Promise.reject(new Error('no'))), /no/)
    assert.deepEqual(await session(port), before, 'after a rollback')
    assert.equal((await port.rebuild([], () => session(port))).value, '0', 'a rebuild has none')
    const seen = await port.operationLedger!.readSnapshot(async () => {
      await session(port)
      await delay(LIMIT * 2)
      return session(port)
    })
    assert.deepEqual(seen, before, 'a transaction that only reads holds nobody up, and may wait on the same connection')
  }))

maybe('30 seconds where nothing is said, and with 0 the server\'s own setting stands', async () => {
  await withPort({}, async (port) => assert.equal((await port.immediate(() => session(port))).value, '30s'))
  await withPort({ idleLimitMs: 0 }, async (port) => assert.equal((await port.immediate(() => session(port))).value, '0'))
  for (const idleLimitMs of [-1, 1.5, Number.NaN, 2 ** 31, '5' as unknown as number]) assert.throws(() => postgresStorage({ url: PG_URL!, jwtSecret: 's', idleLimitMs }), /idleLimitMs must be a whole number/)
  for (const factory of [postgresStorage, requestPostgresStorage])
    for (const idleLimitMs of [1, 150, 999]) assert.throws(() => factory({ url: PG_URL!, jwtSecret: 's', idleLimitMs }), /idleLimitMs must be 1000 milliseconds or more, or 0/)
})

maybe('the connection the server ended leaves the pool, also when it was the only one: the next request gets another', () =>
  quietly(() =>
    withPort({ idleLimitMs: LIMIT, max: 1 }, async (port, table) => {
      await port.sql.exec(`CREATE TABLE ${table('t')} (id TEXT)`)
      const first = (await session(port)).pid
      const add = (id: string) => port.sql.prepare(`INSERT INTO ${table('t')} VALUES (?)`).run(id)
      const kept = async () => ((await port.sql.prepare(`SELECT id FROM ${table('t')}`).all()) as Array<{ id: string }>).map((r) => r.id)
      let late: unknown
      let lateDone!: () => void
      const over = new Promise<void>((r) => (lateDone = r))
      const slow = port.immediate(async () => {
        await add('gone')
        await delay(LIMIT * 3)
        late = await Promise.allSettled([add('late'), port.sql.exec('SELECT 1'), port.appendAuditRow('{}'), port.immediate(async () => {}), port.operationLedger!.readSnapshot(async () => {}), port.tableActivity.observe(async () => {})])
        lateDone()
      })
      const queued = session(port).then((s) => s.pid) // waits in the pool behind the only connection
      await assert.rejects(slow, IDLE)
      const second = await queued
      assert.notEqual(second, first)
      assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => session(port).then((s) => s.pid))), Array(20).fill(second), 'one connection, and it is well')
      await over
      assert.deepEqual((late as PromiseSettledResult<unknown>[]).map((r) => r.status === 'rejected' && (r.reason as { code?: string }).code), Array(6).fill(IDLE.code), 'what its code asks for afterwards runs nowhere')
      await port.immediate(() => add('next'))
      assert.deepEqual(await kept(), ['next'])
      assert.equal((await port.ledgerRows(0, 10, true)).length, 0)
      const left = (await admin!.unsafe(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${first}`)) as unknown as Array<{ n: number }>
      assert.equal(left[0].n, 0)
    }),
  ))

maybe('a connection lost for another reason in the middle of a write is not called idle, and its code writes nowhere either', () =>
  quietly(() =>
    withPort({ idleLimitMs: 60_000, max: 2 }, async (port, table) => {
      await port.sql.exec(`CREATE TABLE ${table('t')} (id TEXT)`)
      const add = (id: string) => port.sql.prepare(`INSERT INTO ${table('t')} VALUES (?)`).run(id)
      const kept = async () => ((await port.sql.prepare(`SELECT id FROM ${table('t')}`).all()) as Array<{ id: string }>).map((r) => r.id)
      for (const statementRuns of [false, true]) {
        const ended: unknown[] = []
        let done!: () => void
        const over = new Promise<void>((r) => (done = r))
        const cut = port.immediate(async () => {
          const { pid } = await session(port)
          setTimeout(() => void admin!.unsafe(`SELECT pg_terminate_backend(${pid})`).execute(), 50)
          if (statementRuns) await port.sql.exec('SELECT pg_sleep(5)').catch(() => {})
          else await delay(400)
          await add('late').catch((err) => ended.push(err))
          done()
        })
        await assert.rejects(cut, (err: { code?: string }) => err.code !== IDLE.code)
        await over
        assert.equal(ended.length, 1)
        assert.deepEqual(await kept(), [])
        await port.immediate(() => session(port))
      }
    }),
  ))

maybe('what the code itself throws is handed through, also when it looks like a lost connection and comes just under the limit', () =>
  withPort({ idleLimitMs: 1000 }, async (port) => {
    const theirs = Object.assign(new Error('the other service is down'), { code: 'ECONNREFUSED' })
    await assert.rejects(port.immediate(async () => (await delay(870), Promise.reject(theirs))), (err) => err === theirs)
  }))

maybe('a command whose table changes are observed is ended the same way', () =>
  quietly(() =>
    withPort({ idleLimitMs: LIMIT, max: 2 }, async (port) => {
      await assert.rejects(() => port.tableActivity.observe(() => port.immediate(() => delay(LIMIT * 2))), IDLE)
      assert.deepEqual((await port.tableActivity.observe(() => port.immediate(() => delay(1)))).written, [])
      await delay(LIMIT * 2)
    }),
  ))

// ===== a limit of the server, the database, the role or the connection =====

const roles: string[] = []
test.after(async () => {
  const last = roles.length > 0 ? postgres(PG_URL!, { max: 1, onnotice: () => {} }) : null
  for (const role of roles) await last!.unsafe(`DROP ROLE IF EXISTS ${role}`)
  await last?.end({ timeout: 5 })
})
/** A role with a limit of its own. (A superuser, because the server is there for these tests alone) */
const roleWith = async (limit: string): Promise<string> => {
  const role = `kernel_test_idle_${process.pid}_${roles.length + 1}`
  roles.push(role)
  await admin!.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER; ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '${limit}'`)
  return role
}
const idling = (port: PostgresStorage, ms: number) => async () => {
  await session(port)
  await delay(ms)
  return session(port)
}
const THEIRS = { code: 'STORAGE_IDLE_LIMIT', message: /300 ms.*not idleLimitMs.*idle_in_transaction_session_timeout, set for the server, the database, the role or the connection/ }

maybe('a role with a shorter limit keeps it: that one ends the write, and is named — whether the adapter has a longer one or sets none', () =>
  quietly(async () => {
    const role = await roleWith('300ms')
    for (const idleLimitMs of [undefined, 0])
      await withPort({ role, max: 1, ...(idleLimitMs === undefined ? {} : { idleLimitMs }) }, async (port) => {
        const outside = await session(port)
        assert.equal(outside.value, '300ms')
        assert.deepEqual(await port.immediate(() => session(port)), outside, 'the same within, and before and after')
        assert.deepEqual(await session(port), outside)
        await assert.rejects(port.immediate(idling(port, 700)), THEIRS)
        await assert.rejects(port.immediate(async () => (await session(port), await delay(700), 'no statement follows')), THEIRS)
        const after = await session(port)
        assert.notEqual(after.pid, outside.pid)
        assert.equal(after.value, '300ms')
        await delay(500)
      })
  }))

maybe('… and the caller of a command gets the refusal, with its one record', () =>
  quietly(async () => {
    const s = await open({ role: await roleWith('300ms') })
    const f = await assembleIdle(s)
    try {
      const answer = await f.name('a', 'x', [700])
      assert.deepEqual([answer.ok, !answer.ok && answer.code, !answer.ok && answer.recovery], [false, 'gate.idle_limit', { action: 'stop' }])
      await f.codeEnded()
      assert.deepEqual([await f.items(), (await f.attempts()).map((a) => a.code)], [[], ['gate.idle_limit']])
    } finally {
      kernel.resetKernelForTests()
      await s.close()
    }
  }))

maybe('a role with a longer limit is held to that of the adapter, for the one transaction', () =>
  quietly(async () => {
    await withPort({ role: await roleWith('10min'), max: 1, idleLimitMs: LIMIT }, async (port) => {
      const outside = await session(port)
      assert.equal(outside.value, '10min')
      assert.deepEqual(await port.immediate(() => session(port)), { ...outside, value: `${LIMIT}ms` })
      assert.deepEqual(await session(port), outside)
      await assert.rejects(port.immediate(idling(port, 700)), (err: Error & { code?: string }) => err.code === IDLE.code && !/not idleLimitMs/.test(err.message))
      assert.equal((await session(port)).value, '10min')
      await delay(500)
    })
  }))

maybe('a rebuild and a read snapshot are under the limit of the server alone, and say what ended them and where it is set', () =>
  quietly(async () => {
    await withPort({ role: await roleWith('300ms'), max: 1, idleLimitMs: 60_000 }, async (port) => {
      for (const [what, run] of [['The rebuild', (fn: () => Promise<unknown>) => port.rebuild([], fn)], ['The read snapshot', (fn: () => Promise<unknown>) => port.operationLedger.readSnapshot(fn)]] as const) {
        const outside = await session(port)
        assert.deepEqual(await run(() => session(port)), outside, 'as it is')
        await assert.rejects(run(idling(port, 700)), { code: 'STORAGE_SESSION_IDLE_LIMIT', message: new RegExp(`^${what} asked nothing of the database for more than 300 ms, and the idle limit of the server.*ALTER ROLE`) })
        assert.equal((await session(port)).value, '300ms')
        await delay(500)
      }
    })
  }))

maybe('the smaller limit is found whatever unit the server writes it with', async () => {
  for (const value of ['999ms', '1500ms', '90s', '1min', '90min', '1h', '36h', '1d', '24d', '2147483646ms'])
    await withPort({ idleLimitMs: 2 ** 31 - 1, max: 1, connection: { idle_in_transaction_session_timeout: value } }, async (port) => {
      const outside = await session(port)
      assert.notEqual(outside.value, '0')
      assert.deepEqual(await port.immediate(() => session(port)), outside, value)
      assert.deepEqual(await session(port), outside)
    })
})

maybe('an ordinary error that looks like a lost connection is answered at once: the connection is there', () =>
  quietly(() =>
    withPort({ max: 1 }, async (port, table) => {
      await port.sql.exec(`CREATE TABLE ${table('t')} (id TEXT)`)
      const { pid } = await session(port)
      for (const code of ['08000', '08P01', '57P01', '57014']) {
        const raise = () => port.sql.exec(`DO $$ BEGIN RAISE EXCEPTION 'the app says so' USING ERRCODE = '${code}'; END $$`)
        const write = () => port.sql.exec(`INSERT INTO ${table('t')} VALUES ('a')`)
        const from = performance.now()
        await assert.rejects(port.immediate(async () => (await write(), await raise())), { code, message: 'the app says so' })
        await assert.rejects(port.immediate(async () => (await write(), await raise().catch(() => {}))), { code }, 'also when the code swallows it')
        await assert.rejects(port.rebuild([], raise), { code })
        await assert.rejects(port.operationLedger.readSnapshot(raise), { code })
        assert.ok(performance.now() - from < 500, `${code}: ${Math.round(performance.now() - from)} ms`)
      }
      assert.equal((await session(port)).pid, pid, 'the same connection all along')
      assert.deepEqual([...(await port.sql.prepare(`SELECT * FROM ${table('t')}`).all())], [])
    }),
  ))
