/**
 * Storage port conformance — the executable form of the contract in src/storage.ts. Every engine runs this
 * SAME suite (infra-sqlite, infra-postgres, the kernel's own test adapter), because a rule that each engine
 * tests in its own words is a rule the engines slowly disagree about: audit rows once carried a
 * differently formatted time on Postgres, and only an app noticed.
 *
 * What belongs here: anything the kernel or an app may rely on whatever the engine is. What stays in an
 * engine's own tests: how it keeps the promise (indexes, locks, boot, migrations, files).
 *
 * A new engine adopts it by calling storagePortConformance with a way to open a fresh, empty store.
 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import type { DomainEvent, EventOperationMeta, LedgerRow, StoragePort } from '../src/index.js'

export interface OpenedStore {
  port: StoragePort
  /** A second adapter over the same data — what another process would see. `limits` sets how long it stands in the
   * line of writers and how long it may idle there, in milliseconds */
  reopen: (limits?: { writeWaitMs?: number; auditWaitMs?: number; idleLimitMs?: number }) => StoragePort
  /** An app table's name as this engine spells it (schema-qualified where the engine has schemas) */
  table: (name: string) => string
  close: () => Promise<void> | void
  /** The engine on a store that lacks what the kernel needs and that it will not put right itself: it throws, or answers an
   * adapter whose every call does */
  unprepared: () => StoragePort | Promise<StoragePort>
  /** Optional capabilities this engine does not have. Said out loud: a missing one fails the suite */
  without?: ReadonlyArray<'idleLimit' | 'tableActivity' | 'changedByEmptying' | 'contentRewrite' | 'schemaStatus'>
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const now = () => new Date().toISOString()
const event = (type: string, id: string, payload: Record<string, unknown> = { id }): DomainEvent => ({ type, aggregate_type: 'item', aggregate_id: id, payload })
const meta = (operationId: string, extra: Partial<EventOperationMeta> = {}): EventOperationMeta => ({ operationId, commandName: 'item.create', ...extra })
const seqsOf = (rows: Array<{ seq: number }>) => rows.map((r) => r.seq)
const key = (over: Partial<Parameters<StoragePort['insertIdempotency']>[0]> = {}) => ({
  subjectId: 'u1', act: '', command: 'item.create', requestKey: 'k1', inputHash: 'h2:x', resultJson: '{"ok":1}', createdAt: now(), ...over,
})

/** What a tool does that asks a database how it is: engines opened meanwhile change nothing (storage.ts, capability 8) */
export async function lookingOnly<T>(fn: () => Promise<T>): Promise<T> {
  const mark = globalThis as Record<symbol, unknown>
  mark[Symbol.for('sudoke.look-only')] = true
  try {
    return await fn()
  } finally {
    delete mark[Symbol.for('sudoke.look-only')]
  }
}

export function storagePortConformance(engine: string, test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<OpenedStore>): void {
  const conforms = (name: string, fn: (s: OpenedStore) => Promise<void>) =>
    test(`${engine} conforms: ${name}`, async () => {
      const s = await open()
      try {
        await fn(s)
      } finally {
        await s.close()
      }
    })
  /** An app table with one text key, for transaction proofs */
  const withTable = async (s: OpenedStore) => {
    const t = s.table('conformance')
    await s.port.sql.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY)`)
    return {
      add: (id: string) => s.port.sql.prepare(`INSERT INTO ${t} (id) VALUES (?)`).run(id),
      ids: async () => ((await s.port.sql.prepare(`SELECT id FROM ${t} ORDER BY id`).all()) as Array<{ id: string }>).map((r) => r.id),
    }
  }

  conforms('a store that is not ready is named — STORAGE_NOT_PREPARED, from the opening or from every call, and nothing runs', async (s) => {
    const named = (err: Error & { code?: string }) => {
      assert.equal(err.code, 'STORAGE_NOT_PREPARED', String(err))
      assert.match(err.message, /attempts/, 'the message is the diagnosis: it says what is wrong')
      return true
    }
    let port: StoragePort | undefined
    try {
      port = await s.unprepared()
    } catch (err) {
      return void named(err as Error)
    }
    try {
      let ran = false
      const run = async () => void (ran = true)
      for (let round = 0; round < 2; round++)
        for (const call of [
          () => port!.delegationById('x'), () => port!.ledgerRows(0, 1, true), () => port!.appendAuditRow('{}'), () => port!.immediate(run), () => port!.rebuild([], run),
          () => port!.operationLedger!.readSnapshot(run), () => port!.attemptLog!.append(attempt('refused')), () => port!.attemptLog!.rows(0, 1, true), () => port!.sql.exec('SELECT 1'), () => port!.sql.prepare('SELECT 1').get(),
        ])
          await assert.rejects(async () => call(), named, String(call))
      assert.equal(ran, false)
    } finally {
      await port.close?.()
    }
  })

  conforms('schemaStatus — a store that is ready says so, and names the engine and the database without a secret', async (s) => {
    const { port } = s
    if (!port.schemaStatus) return assert.ok(s.without?.includes('schemaStatus'), 'the engine has no schemaStatus — implement it, or say so in `without`')
    await port.sql.exec('SELECT 1') // an engine may prepare its tables at the first use; the status itself waits for nothing
    const { engine: name, database, missing, problem } = await port.schemaStatus()
    assert.ok(name && database)
    assert.deepEqual([missing, problem], [[], undefined])
    assert.ok(!database.includes(new TextDecoder().decode(port.jwtSecret())))
    if (port.schemaSql) assert.match(port.schemaSql(), /CREATE TABLE/)
  })

  conforms('schemaStatus — a store that is not ready says what is wrong, whether or not it can be opened', async (s) => {
    if (!s.port.schemaStatus) return
    const { missing, problem } = await lookingOnly(async () => {
      const port = await s.unprepared()
      try {
        return await port.schemaStatus!()
      } finally {
        await port.close?.()
      }
    })
    assert.match(problem ?? '', /attempts/)
    assert.ok(Array.isArray(missing))
  })

  conforms('an adapter opened to look only reads, and whatever it is asked to do it changes nothing', async (s) => {
    if (!s.port.schemaStatus) return
    const t = await withTable(s)
    await t.add('a')
    await s.port.appendDomainRow(event('item.created', 'a'), now())
    await lookingOnly(async () => {
      const port = s.reopen()
      const name = s.table('conformance')
      try {
        assert.equal((await port.schemaStatus!()).problem, undefined)
        assert.equal((await port.ledgerRows(0, 10, true)).length, 1)
        const add = () => port.sql.prepare(`INSERT INTO ${name} (id) VALUES ('b')`).run()
        for (const change of [
          add, () => port.sql.prepare(`INSERT INTO ${name} (id) VALUES ('b') RETURNING id`).get(), () => port.sql.exec(`CREATE TABLE ${s.table('another')} (id TEXT)`), () => port.sql.exec(`DELETE FROM ${name}`),
          () => port.immediate(add), () => port.rebuild(['conformance'], async () => {}), () => port.appendAuditRow('{}'), () => port.appendDomainRow(event('item.created', 'b'), now()), () => port.attemptLog!.append(attempt('refused')),
        ])
          await assert.rejects(async () => change(), String(change))
      } finally {
        await port.close?.()
      }
    })
    assert.deepEqual([await t.ids(), (await s.port.ledgerRows(0, 10, true)).length, (await s.port.attemptLog!.rows(0, 10, true)).length], [['a'], 1, 0])
  })

  conforms('the ledger is one ordered sequence, and every row — audit rows included — carries an ISO-8601 UTC time', async ({ port }) => {
    const op = port.operationLedger!
    const a = await port.appendDomainRow(event('item.created', 'a'), now())
    await port.appendAuditRow('{"result":"ok"}')
    const b = await op.appendDomainRowWithMeta(event('item.renamed', 'a', { id: 'a', n: 1 }), now(), meta('op-1', { eventVersion: 3 }))
    const rows = await port.ledgerRows(0, 10, true)
    assert.deepEqual(rows.map((r) => [r.kind, r.type]), [['domain', 'item.created'], ['audit', 'audit.command'], ['domain', 'item.renamed']])
    assert.ok(a < rows[1].seq && rows[1].seq < b, 'sequences grow in append order')
    for (const r of rows) {
      assert.match(r.ts, ISO_UTC, `${r.kind} row time "${r.ts}" — a time without a zone is read as local time by every consumer`)
      assert.ok(Math.abs(Date.parse(r.ts) - Date.now()) < 60_000, `${r.kind} row time is now`)
      assert.equal(typeof r.payload, 'string', 'payloads travel as JSON text')
      assert.equal(typeof r.seq, 'number')
    }
    assert.deepEqual([rows[0].version, rows[0].meta], [1, undefined], 'a row without an envelope stays distinguishable')
    assert.equal(rows[2].version, 3)
    assert.deepEqual(JSON.parse(rows[2].meta!), meta('op-1', { eventVersion: 3 }))
    assert.deepEqual(JSON.parse(rows[2].payload), { id: 'a', n: 1 })
  })

  conforms('ledgerRows — cursor, limit, direction and the kind·before filter', async ({ port }) => {
    for (let i = 0; i < 4; i++) {
      await port.appendDomainRow(event('item.created', `i${i}`), now())
      await port.appendAuditRow('{}')
    }
    const all = seqsOf(await port.ledgerRows(0, 100, true))
    assert.equal(all.length, 8)
    assert.deepEqual(seqsOf(await port.ledgerRows(all[2], 3, true)), all.slice(3, 6), 'strictly after the cursor')
    assert.deepEqual(seqsOf(await port.ledgerRows(0, 3, false)), all.slice(-3).reverse())
    assert.deepEqual(seqsOf(await port.ledgerRows(0, 3, false, { before: all[4] })), all.slice(1, 4).reverse(), 'strictly before')
    const domain = all.filter((_, i) => i % 2 === 0)
    assert.deepEqual(seqsOf(await port.ledgerRows(0, 3, true, { kind: 'domain' })), domain.slice(0, 3), 'the limit counts the rows asked for')
    assert.deepEqual(seqsOf(await port.ledgerRows(domain[0], 9, false, { kind: 'audit', before: all[7] })), [all[5], all[3], all[1]])
  })

  conforms('the domain lane answers domain rows only, exactly as filtered', async ({ port }) => {
    const s1 = await port.appendDomainRow(event('item.created', 'a'), now())
    const s2 = await port.appendDomainRow(event('item.renamed', 'b', { n: 1 }), now())
    await port.appendAuditRow('{}')
    const s3 = await port.appendDomainRow(event('item.renamed', 'b', { n: 2 }), now())
    const audit = (await port.ledgerRows(0, 10, true)).find((r) => r.kind === 'audit')!.seq
    assert.equal((await port.domainEventRowBySeq(s2))?.aggregate_id, 'b')
    assert.equal(await port.domainEventRowBySeq(audit), undefined, 'an audit row is never a domain event')
    assert.equal(await port.domainEventRowBySeq(99_999), undefined)
    assert.equal((await port.latestDomainEventRow('item.renamed', 'b'))?.seq, s3)
    assert.equal(await port.latestDomainEventRow('item.renamed', 'nobody'), undefined)
    assert.equal((await port.latestDomainEventRow('item.renamed', 'b', s3))?.seq, s2, 'strictly before the sequence')
    assert.equal(await port.latestDomainEventRow('item.renamed', 'b', s2), undefined)
    assert.deepEqual(seqsOf(await port.domainEventRowsAfter(0, {})), [s1, s2, s3])
    assert.deepEqual(seqsOf(await port.domainEventRowsAfter(s1, { aggregateIds: ['a', 'b'], types: ['item.renamed'] })), [s2, s3])
    assert.deepEqual(seqsOf(await port.domainEventRowsAfter(0, { limit: 2 })), [s1, s2])
    assert.deepEqual(seqsOf(await port.domainRows()), [s1, s2, s3])
  })

  conforms('the operation ledger groups an operation and finds its compensation', async ({ port }) => {
    const op = port.operationLedger!
    const a1 = await op.appendDomainRowWithMeta(event('item.created', 'a'), now(), meta('op-A'))
    const b1 = await op.appendDomainRowWithMeta(event('item.created', 'b'), now(), meta('op-B'))
    const a2 = await op.appendDomainRowWithMeta(event('item.noted', 'a'), now(), meta('op-A'))
    await port.appendDomainRow(event('item.created', 'old'), now()) // a legacy row belongs to no operation
    const undo = await op.appendDomainRowWithMeta(event('item.deleted', 'a'), now(), meta('op-U', { undoOfOperationId: 'op-A', undoSourceSeq: a1 }))
    assert.deepEqual(seqsOf(await op.eventsOfOperation('op-A')), [a1, a2])
    assert.deepEqual(seqsOf(await op.eventsOfOperation('op-B')), [b1])
    assert.deepEqual(await op.eventsOfOperation('op-none'), [])
    assert.deepEqual(await op.compensationsOf('op-A'), [undo])
    assert.deepEqual(await op.compensationsOf('op-B'), [])
  })

  conforms('delegations — a row is answered as it is stored, a missing one is undefined', async ({ port, table }) => {
    // the port declares `| undefined`: an engine answering null passes every truthiness check and fails the first strict one
    assert.strictEqual(await port.delegationById('nothing'), undefined)
    const row = { id: 'd1', subject_id: 'u1', name: 'bot', scopes: '["*"]', issued_at: now(), expires_at: now(), revoked_at: null }
    await port.sql.prepare(`INSERT INTO ${table('delegations')} (id, subject_id, name, scopes, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`).run(...Object.values(row).slice(0, 6))
    assert.deepEqual({ ...(await port.delegationById('d1')) }, row)
  })

  conforms('idempotency — one stored result per subject·act·command·key, and a duplicate fails the whole transaction', async (s) => {
    const { port } = s
    const t = await withTable(s)
    await port.insertIdempotency(key())
    assert.deepEqual(await port.findIdempotency('u1', '', 'item.create', 'k1'), { inputHash: 'h2:x', resultJson: '{"ok":1}' })
    for (const other of [{ subjectId: 'u2' }, { act: 'bot' }, { command: 'item.rename' }, { requestKey: 'k2' }]) {
      const k = key(other)
      assert.strictEqual(await port.findIdempotency(k.subjectId, k.act, k.command, k.requestKey), undefined)
      await port.insertIdempotency(k)
    }
    await assert.rejects(() =>
      port.immediate(async () => {
        await t.add('lost')
        await port.appendDomainRow(event('item.created', 'lost'), now())
        await port.insertIdempotency(key())
      }),
    )
    assert.deepEqual(await t.ids(), [], 'the write that raced is gone with its event')
    assert.equal((await port.domainRows()).length, 0)
  })

  conforms('immediate — commits together, rolls back together, and hands the original error through', async (s) => {
    const { port } = s
    const t = await withTable(s)
    assert.equal(await port.immediate(async () => (await t.add('kept'), 42)), 42)
    const boom = new Error('boom')
    await assert.rejects(
      () =>
        port.immediate(async () => {
          await t.add('gone')
          await port.appendDomainRow(event('item.created', 'gone'), now())
          await port.appendAuditRow('{}')
          assert.deepEqual(await t.ids(), ['gone', 'kept'], 'a transaction reads its own writes')
          throw boom
        }),
      (err) => err === boom,
    )
    assert.deepEqual(await t.ids(), ['kept'])
    assert.equal((await port.ledgerRows(0, 10, true)).length, 0)
    await assert.rejects(() => port.immediate(() => port.immediate(async () => {})), /[Nn]ested/)
  })

  conforms('overlapping writers run one after another and never see each other half-done', async (s) => {
    const { port } = s
    const t = await withTable(s)
    const trace: string[] = []
    const writer = (id: string) =>
      port.immediate(async () => {
        trace.push(`${id} saw ${(await t.ids()).length}`)
        await t.add(id)
        await delay(15) // the window in which the other writer must wait
        trace.push(`${id} done`)
      })
    await Promise.all([writer('a'), writer('b'), writer('c')])
    const order = trace.filter((x) => x.endsWith('done')).map((x) => x[0])
    assert.deepEqual(trace, order.flatMap((id, i) => [`${id} saw ${i}`, `${id} done`]))
  })

  /** Holds the line of writers with one adapter until told to let go */
  const holdLine = async (port: StoragePort) => {
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    let entered!: () => void
    const inside = new Promise<void>((r) => (entered = r))
    const done = port.immediate(async () => {
      entered()
      await held
    })
    await inside
    return async () => {
      release()
      await done
    }
  }
  const timed = async (work: Promise<unknown>) => {
    const from = performance.now()
    const error = await work.then(
      () => undefined,
      (err: unknown) => err as { code?: unknown },
    )
    return { ms: performance.now() - from, code: error?.code }
  }

  for (const [who, pick] of [
    ['the same adapter', (holder: StoragePort, _other: StoragePort) => holder],
    ['another adapter', (_holder: StoragePort, other: StoragePort) => other],
  ] as const)
    conforms(`a writer waits for its turn for a limited time, then says STORAGE_BUSY — behind ${who}`, async (s) => {
      const t = await withTable(s)
      const waits = { writeWaitMs: 400, auditWaitMs: 80 }
      const [holder, other] = [s.reopen(waits), s.reopen(waits)]
      const waiter = pick(holder, other)
      let letGo = async () => {}
      try {
        await Promise.all([holder.delegationById('-'), other.delegationById('-')]) // both are connected: from here on only the line is measured
        letGo = await holdLine(holder)
        let ran = false
        const audit = await timed(waiter.appendAuditRow('{"late":true}'))
        assert.equal(audit.code, 'STORAGE_BUSY', 'an audit record outside a transaction')
        assert.ok(audit.ms < 350, `gives up after its own, shorter limit (${Math.round(audit.ms)} ms)`)
        for (const [what, enter] of [
          ['a command', () => waiter.immediate(async () => void (ran = true))],
          ['a rebuild', () => waiter.rebuild(['conformance'], async () => void (ran = true))],
        ] as const) {
          const outcome = await timed(enter())
          assert.equal(outcome.code, 'STORAGE_BUSY', what)
          assert.ok(outcome.ms > 300 && outcome.ms < 1200, `${what} waits its limit, not longer (${Math.round(outcome.ms)} ms)`)
        }
        await letGo()
        // whoever gave up is gone: the line serves the next one, and nothing of the others happens late
        await waiter.immediate(async () => void (await waiter.sql.prepare(`INSERT INTO ${s.table('conformance')} (id) VALUES (?)`).run('next')))
        assert.deepEqual(await t.ids(), ['next'])
        assert.equal(ran, false, 'what gave up never ran')
        assert.deepEqual(await s.port.ledgerRows(0, 10, true), [], 'and left no late audit row')
      } finally {
        await letGo()
        await holder.close?.()
        await other.close?.()
      }
    })

  /** One attempt that did not succeed, as the kernel hands it over */
  const attempt = (result: string, command = 'item.create', ts = now()) => ({ ts, result, command, payload: JSON.stringify({ result, command }) })

  conforms('attempts — a table and a sequence of their own: the ledger neither shows nor counts them', async ({ port }) => {
    const log = port.attemptLog!
    const s1 = await port.appendDomainRow(event('item.created', 'a'), now())
    const ts = now()
    await log.append(attempt('refused', 'item.create', ts))
    for (const [result, command] of [['dry-run', 'item.create'], ['refused', 'item.rename'], ['replay', 'item.create'], ['refused', 'item.create']]) await log.append(attempt(result, command))
    const s2 = await port.appendDomainRow(event('item.created', 'b'), now())
    assert.equal(s2, s1 + 1, 'an attempt takes no number of the ledger')
    assert.equal((await port.ledgerRows(0, 10, true)).length, 2)

    const rows = await log.rows(0, 10, true)
    assert.deepEqual(rows[0], { seq: rows[0].seq, ts, result: 'refused', command: 'item.create', payload: '{"result":"refused","command":"item.create"}' })
    assert.deepEqual(rows.map((r) => r.result), ['refused', 'dry-run', 'refused', 'replay', 'refused'])
    const all = seqsOf(rows)
    assert.ok(all.every((seq, i) => typeof seq === 'number' && (i === 0 || seq > all[i - 1])), 'sequences grow in the order of the appends')
    assert.deepEqual(seqsOf(await log.rows(all[1], 2, true)), all.slice(2, 4), 'strictly after')
    assert.deepEqual(seqsOf(await log.rows(0, 2, false)), [all[4], all[3]])
    assert.deepEqual(seqsOf(await log.rows(0, 2, false, { before: all[3] })), [all[2], all[1]], 'strictly before')
    assert.deepEqual(seqsOf(await log.rows(0, 2, true, { result: 'refused' })), [all[0], all[2]], 'the limit counts the rows asked for')
    assert.deepEqual(seqsOf(await log.rows(0, 9, true, { command: 'item.create', result: 'refused' })), [all[0], all[4]])
    assert.deepEqual(await log.rows(Number.MAX_SAFE_INTEGER, 5, true), [])
    await Promise.all(Array.from({ length: 12 }, () => log.append(attempt('refused', 'many'))))
    assert.equal((await log.rows(0, 99, true, { command: 'many' })).length, 12)
  })

  conforms('attempts — deleting old ones belongs to the caller\'s transaction, and no number comes twice', async ({ port }) => {
    const log = port.attemptLog!
    const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`
    for (const day of [1, 2, 3]) await log.append(attempt('refused', `day${day}`, at(day)))
    const commands = async () => (await log.rows(0, 10, true)).map((r) => r.command)
    await assert.rejects(() =>
      port.immediate(async () => {
        assert.equal(await log.deleteBefore(at(3)), 2)
        assert.deepEqual(await commands(), ['day3'], 'a transaction sees its own deletion')
        throw new Error('rolled back')
      }),
    )
    assert.deepEqual(await commands(), ['day1', 'day2', 'day3'])
    assert.equal(await port.immediate(() => log.deleteBefore(at(1))), 0, 'strictly older')
    const newest = (await log.rows(0, 1, false))[0].seq
    assert.equal(await port.immediate(() => log.deleteBefore(at(9))), 3)
    await log.append(attempt('refused'))
    assert.ok((await log.rows(0, 1, true))[0].seq > newest, 'a reader with a cursor never meets an old number again')
  })

  conforms('attempts — a record while a long write is open: beside it, or behind it within the limit, as the engine declares', async (s) => {
    const { outsideWriteLane } = s.port.attemptLog!
    assert.equal(typeof outsideWriteLane, 'boolean')
    const commandsOf = async (port: StoragePort) => (await port.attemptLog!.rows(0, 10, true)).map((r) => r.command)
    const patient = { writeWaitMs: 5000, auditWaitMs: 5000 }
    const [holder, other] = [s.reopen(patient), s.reopen(patient)]
    const hurried = s.reopen({ writeWaitMs: 5000, auditWaitMs: 80 })
    let letGo = async () => {}
    try {
      await Promise.all([holder, other, hurried].map((p) => p.delegationById('-')))
      letGo = await holdLine(holder)
      if (outsideWriteLane) {
        for (const [who, port] of [['another adapter', other], ['the adapter that writes', holder]] as const) {
          const { ms, code } = await timed(port.attemptLog!.append(attempt('refused', who)))
          assert.equal(code, undefined)
          assert.ok(ms < 1000, `${who} does not wait for the write (${Math.round(ms)} ms)`)
        }
        assert.deepEqual(await commandsOf(other), ['another adapter', 'the adapter that writes'], 'the rows are there while the write is still open')
        await letGo()
        await assert.rejects(() => holder.immediate(async () => (await holder.attemptLog!.append(attempt('refused', 'inside')), Promise.reject(new Error('rolled back')))), /rolled back/)
        assert.equal((await commandsOf(other)).at(-1), 'inside', 'nor does it join a transaction of the caller')
      } else {
        const late = await timed(hurried.attemptLog!.append(attempt('refused', 'late')))
        assert.equal(late.code, 'STORAGE_BUSY')
        assert.ok(late.ms < 1000, `gives up after the limit for records (${Math.round(late.ms)} ms)`)
        const waiting = timed(holder.attemptLog!.append(attempt('refused', 'behind')))
        await delay(50)
        await letGo()
        assert.equal((await waiting).code, undefined)
        assert.deepEqual(await commandsOf(holder), ['behind'], 'recorded as soon as the write ends, visible at once — and what gave up is not written late')
        await holder.immediate(async () => holder.attemptLog!.append(attempt('refused', 'inside')))
        assert.deepEqual(await commandsOf(holder), ['behind', 'inside'], 'inside a transaction of the caller there is no line to wait in')
      }
    } finally {
      await letGo()
      for (const p of [holder, other, hurried]) await p.close?.()
    }
  })

  conforms('the limit is for the wait alone — a transaction that has its turn takes the time it needs', async (s) => {
    const t = await withTable(s)
    const port = s.reopen({ writeWaitMs: 60, auditWaitMs: 60 })
    try {
      await port.immediate(async () => {
        await delay(200)
        await port.appendAuditRow('{}')
        await port.sql.prepare(`INSERT INTO ${s.table('conformance')} (id) VALUES (?)`).run('slow')
      })
      assert.deepEqual(await t.ids(), ['slow'])
    } finally {
      await port.close?.()
    }
  })

  conforms('a write that idles in its turn past the limit is not kept: STORAGE_IDLE_LIMIT, whatever its code answers — and the line goes on', async (s) => {
    if (s.without?.includes('idleLimit')) return
    const LIMIT = 1000 // the shortest the shipped engines take
    const TOO_LONG = LIMIT * 1.4
    const t = await withTable(s)
    const port = s.reopen({ idleLimitMs: LIMIT })
    const add = (id: string) => port.sql.prepare(`INSERT INTO ${s.table('conformance')} (id) VALUES (?)`).run(id)
    let codeEnded: Promise<unknown> = Promise.resolve()
    const idling = (code: () => Promise<unknown>) => port.immediate(() => (codeEnded = code()) as Promise<unknown>)
    const boom = new Error('boom')
    const late: unknown[] = []
    try {
      for (const [what, code] of [
        ['it answers', async () => (await add('a'), await delay(TOO_LONG), 'done')],
        ['it throws something else', async () => (await add('b'), await delay(TOO_LONG), Promise.reject(boom))],
        ['it goes on writing', async () => {
          await add('c')
          await delay(TOO_LONG)
          for (const write of [() => add('d'), () => port.appendDomainRow(event('item.created', 'd'), now()), () => port.appendAuditRow('{}')]) await write().then(() => late.push('written'), (err: { code?: string }) => late.push(err.code))
        }],
      ] as const) {
        const { code: outcome } = await timed(idling(code))
        assert.equal(outcome, 'STORAGE_IDLE_LIMIT', what)
        await codeEnded.catch(() => {})
        assert.deepEqual([await t.ids(), (await s.port.ledgerRows(0, 10, true)).length], [[], 0], what)
      }
      assert.deepEqual(late, Array(3).fill('STORAGE_IDLE_LIMIT'))
      await port.immediate(async () => {
        for (let i = 0; i < 6; i++) {
          await delay(LIMIT / 4)
          await add(`busy${i}`)
        }
      })
      assert.equal((await t.ids()).length, 6, 'one that keeps asking may take longer than the limit')
      assert.equal(await port.rebuild(['conformance'], async () => (await delay(TOO_LONG), await add('rebuilt'), 'done')), 'done')
      assert.equal(await port.operationLedger!.readSnapshot(async () => (await port.domainRows(), await delay(TOO_LONG), (await port.domainRows()).length)), 0, 'nobody stands behind a read')
      assert.deepEqual(await t.ids(), ['rebuilt'])
    } finally {
      await port.close?.()
    }
    const unlimited = s.reopen({ idleLimitMs: 0 })
    try {
      assert.equal(await unlimited.immediate(async () => (await delay(400), 7)), 7)
    } finally {
      await unlimited.close?.()
    }
  })

  conforms('a statement left un-awaited by a finished transaction never joins someone else\'s', async (s) => {
    const { port } = s
    const t = await withTable(s)
    let release!: () => void
    const released = new Promise<void>((r) => (release = r))
    let stray!: Promise<unknown>
    await port.immediate(async () => {
      stray = released.then(() => t.add('stray')) // a forgotten await: it runs after this transaction committed
    })
    await assert.rejects(() =>
      port.immediate(async () => {
        await t.add('other')
        release()
        await delay(30) // the stray statement is issued while THIS transaction is open
        throw new Error('rolled back')
      }),
    )
    await stray
    assert.deepEqual(await t.ids(), ['stray'], 'it was not rolled back with a transaction it did not belong to')
  })

  conforms('rebuild — clears and refills atomically, and never touches the kernel\'s own tables', async (s) => {
    const { port } = s
    const t = await withTable(s)
    await port.appendDomainRow(event('item.created', 'a'), now())
    await port.insertIdempotency(key())
    await t.add('before')
    await assert.rejects(() => port.rebuild(['conformance'], async () => { await t.add('half'); throw new Error('mid-way') }), /mid-way/)
    assert.deepEqual(await t.ids(), ['before'], 'a failed replay leaves the previous rows')
    for (const name of ['events', 'EVENTS', 'idempotency', 'Idempotency', 'attempts', 'Attempts'])
      await assert.rejects(async () => port.rebuild([name], async () => {}), /kernel-owned/, `${name} must be refused by the engine itself`)
    for (const name of ['a b', 'x;y', '']) await assert.rejects(async () => port.rebuild([name], async () => {}), /[Ii]nvalid/, JSON.stringify(name))
    assert.equal((await port.domainRows()).length, 1)
    assert.ok(await port.findIdempotency('u1', '', 'item.create', 'k1'))
    assert.equal(await port.rebuild(['conformance'], async () => (await t.add('after'), 'done')), 'done')
    assert.deepEqual(await t.ids(), ['after'])
  })

  conforms('a sequence no event can have is simply not there — however large a caller writes it', async ({ port }) => {
    await port.appendDomainRow(event('item.created', 'a'), now())
    for (const seq of [0, -1, 2 ** 31, Number.MAX_SAFE_INTEGER]) assert.equal(await port.domainEventRowBySeq(seq), undefined, String(seq))
    assert.deepEqual(await port.ledgerRows(Number.MAX_SAFE_INTEGER, 5, true), [])
    assert.deepEqual(await port.domainEventRowsAfter(Number.MAX_SAFE_INTEGER, {}), [])
    assert.equal((await port.ledgerRows(0, 5, false, { before: Number.MAX_SAFE_INTEGER })).length, 1)
  })

  conforms('readSnapshot — one moment for the whole closure, also inside a transaction', async (s) => {
    const { port } = s
    await withTable(s)
    const snapshot = port.operationLedger!.readSnapshot
    await port.appendDomainRow(event('item.created', 'a'), now())
    let writer!: Promise<unknown>
    const seen = await snapshot(async () => {
      const first = (await port.domainEventRowsAfter(0, {})).length
      writer = Promise.resolve().then(() => delay(0)) // give another caller the chance to write
      await delay(15)
      return [first, (await port.domainEventRowsAfter(0, {})).length]
    })
    await writer
    assert.deepEqual(seen, [1, 1])
    assert.equal(await port.immediate(() => snapshot(async () => 7)), 7)
    await assert.rejects(() => snapshot(async () => { throw new Error('planner failed') }), /planner failed/)
    assert.equal((await port.domainRows()).length, 1, 'the store is usable after a failed snapshot')
  })

  conforms('the app dialect — ? is a parameter only where SQL has one', async (s) => {
    const { port } = s
    const t = s.table('dialect')
    await port.sql.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY, "odd?" TEXT); CREATE TABLE ${s.table('second')} (id TEXT)`) // exec takes several statements
    await port.sql.prepare(`INSERT INTO ${t} (id, "odd?") VALUES (?, 'why?')`).run('a')
    const row = (await port.sql
      .prepare(
        `SELECT id, "odd?" AS odd, 'it''s ?' AS lit -- is this ok?
         FROM ${t} /* and this? */ WHERE id = ? AND "odd?" = ?`,
      )
      .get('a', 'why?')) as { id: string; odd: string; lit: string }
    assert.deepEqual([row.id, row.odd, row.lit], ['a', 'why?', "it's ?"])
    assert.ok((await port.sql.prepare(`SELECT id FROM ${t} WHERE id = ?`).get('missing')) == null, 'no row reads as a nullish value')
    assert.equal((await port.sql.prepare(`SELECT id FROM ${t} WHERE id = ?`).all('missing')).length, 0)
    assert.equal(Number(((await port.sql.prepare(`UPDATE ${t} SET "odd?" = ? WHERE id = ?`).run('x', 'a')) as { changes: number | bigint }).changes), 1)
  })

  conforms('changedByEmptying — the keys that carry a DELETE to other tables, and the rebuild does just that', async (s) => {
    const { port } = s
    if (!port.changedByEmptying) return assert.ok(s.without?.includes('changedByEmptying'), 'the engine has no changedByEmptying — implement it, or say so in `without`')
    const [a, gone, blank, plain, own, beyond] = ['keys_a', 'keys_gone', 'keys_blank', 'keys_plain', 'keys_own', 'keys_beyond'].map(s.table)
    await port.sql.exec(`CREATE TABLE ${a} (id TEXT PRIMARY KEY, n INTEGER, m INTEGER, UNIQUE (n, m));
      CREATE TABLE ${gone} (id TEXT PRIMARY KEY, a TEXT REFERENCES ${a} (id) ON DELETE CASCADE);
      CREATE TABLE ${blank} (id TEXT, a TEXT REFERENCES ${a} (id) ON DELETE SET NULL, b TEXT DEFAULT NULL REFERENCES ${a} (id) ON DELETE SET DEFAULT, n INTEGER, m INTEGER, FOREIGN KEY (n, m) REFERENCES ${a} (n, m) ON DELETE SET NULL);
      CREATE TABLE ${plain} (id TEXT, a TEXT REFERENCES ${a} (id));
      CREATE TABLE ${own} (id TEXT PRIMARY KEY, up TEXT REFERENCES ${own} (id) ON DELETE CASCADE);
      CREATE TABLE ${beyond} (id TEXT, g TEXT REFERENCES ${gone} (id) ON DELETE CASCADE)`)
    const told = async (...tables: string[]) => (await port.changedByEmptying!(tables)).map((k) => [k.table, k.references, k.onDelete]).sort()
    const cascade = [gone, a, 'CASCADE']
    const blanked = [[blank, a, 'SET DEFAULT'], [blank, a, 'SET NULL']]
    assert.deepEqual(await told(a), [...blanked, cascade], 'on empty tables too; several keys of one kind are told once')
    assert.deepEqual(await told(a, gone), [[beyond, gone, 'CASCADE'], ...blanked], 'a table that is emptied itself is not told, one behind it is')
    assert.deepEqual(await told(a, gone, blank, beyond), [])
    assert.deepEqual(await told(own), [], 'a table that points to itself')
    assert.deepEqual(await told(blank, plain), [], 'the keys point away from these')
    assert.deepEqual(await told(), [])
    assert.deepEqual(await port.immediate(() => told(a, gone, blank)), [[beyond, gone, 'CASCADE']], 'inside a transaction')

    await port.sql.exec(`INSERT INTO ${a} VALUES ('x', 1, 2); INSERT INTO ${gone} VALUES ('g', 'x'); INSERT INTO ${blank} VALUES ('b', 'x', 'x', 1, 2); INSERT INTO ${beyond} VALUES ('d', 'g')`)
    const rows = (table: string) => port.sql.prepare(`SELECT * FROM ${table}`).all()
    await port.rebuild([a], async () => {
      assert.deepEqual([(await rows(gone)).length, (await rows(beyond)).length], [0, 0])
      assert.deepEqual((await rows(blank)).map((r) => ({ ...(r as object) })), [{ id: 'b', a: null, b: null, n: null, m: null }])
    })
  })

  /** Two tables, the second one pointing to the first, and how to observe what happens to them */
  const withObserved = async (s: OpenedStore) => {
    const activity = s.port.tableActivity
    if (!activity) {
      assert.ok(s.without?.includes('tableActivity'), 'the engine has no tableActivity — implement it, or say so in `without`')
      return undefined
    }
    const [a, b] = [s.table('watched_a'), s.table('watched_b')]
    await s.port.sql.exec(`CREATE TABLE ${a} (id TEXT PRIMARY KEY, n INTEGER); CREATE TABLE ${b} (id TEXT PRIMARY KEY, a TEXT REFERENCES ${a} (id) ON DELETE CASCADE);
      INSERT INTO ${a} VALUES ('x', 1), ('y', 1), ('z', 1); INSERT INTO ${b} VALUES ('bx', 'x')`)
    const writtenBy = async (fn: () => Promise<unknown>) => [...(await activity.observe(fn)).written].sort()
    return { a, b, activity, writtenBy, sql: s.port.sql }
  }

  conforms('tableActivity — every kind of write is told, by the table it changed; a read and a write that hits nothing are not', async (s) => {
    const o = await withObserved(s)
    if (!o) return
    const { a, b, sql } = o
    const prepared = sql.prepare(`UPDATE ${a} SET n = 5 WHERE id = 'x'`)
    const cases: Array<[string, () => Promise<unknown>, string[]]> = [
      ['insert', () => sql.prepare(`INSERT INTO ${a} VALUES ('i', 1)`).run(), [a]],
      ['update', () => sql.prepare(`UPDATE ${a} SET n = 2 WHERE id = ?`).run('x'), [a]],
      ['update to the same value', () => sql.prepare(`UPDATE ${a} SET n = n WHERE id = 'x'`).run(), [a]],
      ['prepared before anybody observed', () => prepared.run(), [a]],
      ['delete', () => sql.prepare(`DELETE FROM ${b} WHERE id = 'bx'`).run(), [b]],
      ['upsert that updates', () => sql.prepare(`INSERT INTO ${a} VALUES ('x', 1) ON CONFLICT (id) DO UPDATE SET n = 9`).run(), [a]],
      ['INSERT … RETURNING through get', () => sql.prepare(`INSERT INTO ${b} VALUES ('g', 'x') RETURNING id`).get(), [b]],
      ['UPDATE … RETURNING through all', () => sql.prepare(`UPDATE ${a} SET n = 3 RETURNING id`).all(), [a]],
      ['a cascade', () => sql.prepare(`DELETE FROM ${a} WHERE id = 'x'`).run(), [a, b]],
      ['delete everything', () => sql.prepare(`DELETE FROM ${a} WHERE id <> 'y'`).run(), [a]],
      ['several statements at once', () => sql.exec(`INSERT INTO ${a} VALUES ('m', 1); INSERT INTO ${b} VALUES ('m', 'm')`), [a, b]],
      ['two statements side by side', () => Promise.all([sql.prepare(`INSERT INTO ${a} VALUES ('p', 1)`).run(), sql.prepare(`UPDATE ${b} SET a = NULL WHERE id = 'm'`).run()]), [a, b]],
      ['a write of the port itself', () => s.port.appendDomainRow(event('item.created', 'a'), now()), [s.table('events')]],
      ['read', async () => (await sql.prepare(`SELECT * FROM ${a} JOIN ${b} ON true`).all(), await sql.prepare(`SELECT id FROM ${a} WHERE id = 'y'`).get()), []],
      ['update that matches no row', () => sql.prepare(`UPDATE ${a} SET n = 2 WHERE id = 'nobody'`).run(), []],
      ['delete that matches no row', () => sql.prepare(`DELETE FROM ${b} WHERE id = 'nobody'`).run(), []],
      ['upsert that does nothing', () => sql.prepare(`INSERT INTO ${a} VALUES ('y', 1) ON CONFLICT (id) DO NOTHING`).run(), []],
      ['nothing', async () => {}, []],
    ]
    const rolledBack = new Error('rolled back')
    for (const [what, fn, tables] of cases) {
      await assert.rejects(s.port.immediate(async () => (assert.deepEqual(await o.writtenBy(fn), tables, `${what}, inside a transaction`), Promise.reject(rolledBack))), (err) => {
        if (err !== rolledBack) throw err
        return true
      })
      assert.deepEqual(await o.writtenBy(fn), tables, `${what}, outside a transaction`)
    }
  })

  conforms('tableActivity — an observation covers its own code, nests, and hands results and errors through', async (s) => {
    const o = await withObserved(s)
    if (!o) return
    const { a, b, activity, writtenBy, sql } = o
    const add = (table: string, id: string) => sql.prepare(`INSERT INTO ${table} (id) VALUES (?)`).run(id)
    assert.deepEqual(await activity.observe(async () => 42), { result: 42, written: [] })
    let within: readonly string[] = []
    const stepsOut = async () => {
      await add(b, 'own')
      await activity.unobserved(async () => {
        await add(a, 'apart')
        await s.port.immediate(() => add(a, 'apart, in a transaction'))
        within = (await activity.observe(() => add(a, 'observed again'))).written
      })
    }
    assert.deepEqual([await writtenBy(stepsOut), within], [[b], [a]], 'unobserved: what ran apart is not told, an observation within it works')
    assert.deepEqual(await s.port.immediate(() => writtenBy(() => activity.unobserved(() => add(a, 'one transaction')))), [a], 'inside a transaction there is nothing to step out of')
    const boom = new Error('boom')
    await assert.rejects(() => activity.observe(async () => (await add(a, 'e'), Promise.reject(boom))), (err) => err === boom)

    const nested = async (prefix: string) => {
      const inner: string[][] = []
      const outer = await writtenBy(async () => {
        inner.push(await writtenBy(() => add(b, `${prefix}1`)))
        inner.push(await writtenBy(async () => {}))
        await add(a, `${prefix}2`)
      })
      return { inner, outer }
    }
    const expected = { inner: [[b], []], outer: [a, b] }
    assert.deepEqual(await nested('out'), expected, 'outside a transaction')
    assert.deepEqual(await s.port.immediate(() => nested('in')), expected, 'inside one')
    assert.deepEqual(await writtenBy(() => s.port.immediate(() => add(a, 'own'))), [a], 'a transaction the code opens itself')
    assert.deepEqual(await writtenBy(() => s.port.rebuild(['watched_b'], async () => {})), [b], 'and one that clears a table')

    // before the observation, and beside it
    await s.port.immediate(async () => {
      await add(a, 'before')
      assert.deepEqual(await writtenBy(() => add(b, 'during')), [b])
    })
    let done = false
    const beside = (async () => {
      for (let i = 0; !done; i++) {
        await add(b, `beside${i}`)
        await delay(0)
      }
    })()
    try {
      const seen = await writtenBy(async () => {
        for (let i = 0; i < 10; i++) {
          await add(a, `w${i}`)
          await delay(1)
        }
      })
      assert.deepEqual(seen, [a], 'what another caller does meanwhile is not reported')
    } finally {
      done = true
      await beside
    }

    // a rollback, and a schema that changes on the way, leave the next observation right
    await assert.rejects(() => s.port.immediate(async () => (await writtenBy(() => add(a, 'gone')), Promise.reject(boom))))
    assert.deepEqual(await writtenBy(() => add(a, 'after')), [a])
    const c = s.table('watched_c')
    const late = await writtenBy(async () => {
      await sql.exec(`CREATE TABLE ${c} (id TEXT)`)
      await add(c, 'c')
    })
    assert.deepEqual(late, [c], 'a table made during the observation')
  })

  conforms('the content of recorded rows is replaced by number or key, and nothing else of them — in the caller\'s transaction only', async (s) => {
    const { port } = s
    const erase = port.contentRewrite
    if (!erase) return assert.ok(s.without?.includes('contentRewrite'), 'the engine cannot replace content, and its suite does not say so (`without`)')
    const op = port.operationLedger!
    const e1 = await op.appendDomainRowWithMeta(event('item.created', 'a', { name: 'Ada' }), now(), meta('op-1'))
    await port.appendAuditRow('{"input":"Ada"}')
    const e2 = await port.appendDomainRow(event('item.created', 'b', { name: 'Bob' }), now())
    await port.attemptLog!.append(attempt('refused'))
    await port.attemptLog!.append(attempt('replay'))
    const stored = (operation: string) => JSON.stringify({ result: { name: 'Ada', text: 'it\u0000s \\u0000 \ud800' }, operation: { id: operation, seq: 1 } })
    const batch = JSON.stringify({ result: { results: [{ name: 'x' }, 'text', { result: 1, operation: { id: 'op-1', seq: 1 } }] } })
    await port.insertIdempotency(key({ resultJson: stored('op-1') }))
    await port.insertIdempotency(key({ requestKey: 'k2', resultJson: stored('op-2') }))
    await port.insertIdempotency(key({ requestKey: 'k3', command: 'batch', resultJson: batch }))
    await port.insertIdempotency(key({ requestKey: 'k4', resultJson: batch })) // the shape of a batch, and none
    await port.insertIdempotency(key({ requestKey: 'k5', command: 'batch', resultJson: '{"result":{"results":"op-1"}}' }))
    await port.insertIdempotency(key({ requestKey: 'k6', act: 'agent', resultJson: '{"result":"op-1"}' }))
    const seen = async () => ({ ledger: await port.ledgerRows(0, 10, true), attempts: await port.attemptLog!.rows(0, 10, true), stored: await port.findIdempotency('u1', '', 'item.create', 'k1') })
    const before = await seen()
    const [a1] = seqsOf(before.attempts)
    const audit = before.ledger[1].seq
    const event1 = { seq: e1, payload: '{"name":null}', version: 2, meta: JSON.stringify(meta('op-1', { eventVersion: 2 })) }

    const found = await port.immediate(() => erase.storedResultsOf(['op-1', 'nothing']))
    assert.deepEqual(found.map((r) => r.requestKey).sort(), ['k1', 'k3'], 'by the id at its two places')
    assert.deepEqual(found.find((r) => r.requestKey === 'k1'), { subjectId: 'u1', act: '', command: 'item.create', requestKey: 'k1', resultJson: stored('op-1') })

    const all = async () => {
      await erase.replaceEvents([event1, { seq: e2, payload: '{}', version: 1, meta: '{}' }])
      await erase.replaceAudits([{ seq: audit, payload: '{"input":null}' }])
      await erase.replaceAttempts([{ seq: a1, payload: '{}' }])
      await erase.replaceStoredResults([{ subjectId: 'u1', act: '', command: 'item.create', requestKey: 'k1', resultJson: '{"n":1}' }])
    }
    const nothing = async () => {
      await erase.replaceEvents([])
      await erase.replaceAudits([])
      await erase.replaceAttempts([])
      await erase.replaceStoredResults([])
    }
    for (const outside of [() => erase.replaceEvents([event1]), () => erase.replaceAudits([{ seq: audit, payload: '{}' }]), () => erase.replaceAttempts([{ seq: a1, payload: '{}' }]), () => erase.replaceStoredResults(found)])
      await assert.rejects(outside, /inside a write transaction/)
    await assert.rejects(() => port.immediate(async () => (await all(), assert.equal((await seen()).ledger[0].payload, '{"name":null}'), Promise.reject(new Error('rolled back')))), /rolled back/)
    for (const wrong of [
      () => erase.replaceEvents([event1, { ...event1, seq: audit }]), () => erase.replaceEvents([{ ...event1, seq: 999 }]), () => erase.replaceAudits([{ seq: e1, payload: '{}' }]),
      () => erase.replaceAttempts([{ seq: 999, payload: '{}' }]), () => erase.replaceStoredResults([{ ...found[0], act: 'other' }]),
    ])
      await assert.rejects(() => port.immediate(wrong), /not there, or is of another kind/)
    await port.immediate(nothing)
    assert.deepEqual(await seen(), before)

    await port.immediate(all)
    const after = await seen()
    const same = (r: LedgerRow) => [r.seq, r.ts, r.kind, r.type, r.aggregate_type, r.aggregate_id]
    assert.deepEqual(after.ledger.map(same), before.ledger.map(same))
    assert.deepEqual(after.ledger.map((r) => [r.payload, r.version, r.meta && JSON.parse(r.meta)]), [['{"name":null}', 2, meta('op-1', { eventVersion: 2 })], ['{"input":null}', before.ledger[1].version, undefined], ['{}', 1, {}]])
    assert.deepEqual(seqsOf(await op.eventsOfOperation('op-1')), [e1], 'still found by its envelope')
    assert.deepEqual(after.attempts, [{ ...before.attempts[0], payload: '{}' }, before.attempts[1]])
    assert.deepEqual(after.stored, { ...before.stored, resultJson: '{"n":1}' })
  })

  conforms('what one adapter wrote, the next one reads — and both sign with the same key', async ({ port, reopen }) => {
    const seq = await port.operationLedger!.appendDomainRowWithMeta(event('item.created', 'a'), now(), meta('op-1'))
    const secret = port.jwtSecret()
    assert.ok(secret.length >= 16, 'a signing key worth the name')
    assert.deepEqual(port.jwtSecret(), secret)
    const second = reopen()
    try {
      assert.deepEqual(seqsOf(await second.operationLedger!.eventsOfOperation('op-1')), [seq])
      assert.deepEqual(second.jwtSecret(), secret, 'tokens stay valid across a restart')
    } finally {
      await second.close?.()
    }
  })
}
