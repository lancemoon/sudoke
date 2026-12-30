/**
 * The time a command held the write lane (I7) — everybody else who writes waits for that long, and until now nothing said which
 * command it was. The success audit tells (`laneMs`), and so does the record of a refusal that came after the turn: the long
 * holder that fails is the one an operator looks for.
 *
 * It is a number about the run. No answer has it, no stored result, and no request hash.
 *
 * Scenes for every engine: lane-time.test.ts runs them on SQLite, infra-postgres/test/lane-time.test.ts on Postgres.
 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { ensureUser, registerAccounts } from './accounts.js'

export interface LaneStore {
  port: kernel.StoragePort
  /** An app table's name as this engine spells it */
  table: (name: string) => string
  close: () => Promise<void> | void
}
type Payload = Record<string, unknown>

/** Long beside anything the engines do by themselves here, short enough to wait for */
const SLOW = 200
/** Timers may fire a little early by the monotonic clock */
const AT_LEAST = SLOW - 5

export function laneTimeScenes(test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<LaneStore>): void {
  const scene = (name: string, fn: (f: Awaited<ReturnType<typeof assemble>>) => Promise<void>) =>
    test(name, async () => {
      const s = await open()
      try {
        await fn(await assemble(s))
      } finally {
        kernel.resetKernelForTests()
        await s.close()
      }
    })

  async function assemble(s: LaneStore) {
    const items = s.table('items')
    await s.port.sql.exec(`CREATE TABLE ${items} (id TEXT PRIMARY KEY, name TEXT)`)
    kernel.resetKernelForTests()
    kernel.registerStorage(s.port)
    registerAccounts()
    kernel.registerRoles(['clerk'])
    kernel.registerErrorCodes({ 'item.no': { description: 'No', recovery: 'stop' } })
    kernel.registerEventContracts({ 'item.named': z.strictObject({ id: z.string(), from: z.string().nullable(), to: z.string() }) })
    const nameOf = async (id: string) => ((await kernel.db.prepare(`SELECT name FROM ${items} WHERE id = ?`).get(id)) as { name: string } | undefined)?.name ?? null
    kernel.registerAppProjector({
      initTables: [items], preservedTables: [],
      rules: (on) => on('item.named', async (p) => void (await kernel.db.prepare(`INSERT INTO ${items} VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name`).run(p.id, p.to)), { writes: [items] }),
    })
    kernel.registerCommand({
      name: 'item.name', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', errors: ['item.no'],
      input: z.strictObject({ id: z.string(), to: z.string(), wait: z.number().optional() }), output: z.null(),
      invariants: async (i) => {
        await delay(i.wait ?? 0)
        if (i.to === 'no') throw new kernel.GateError(6, 'invariant', 'No', { code: 'item.no' })
      },
      execute: async (i) => ({ events: [{ type: 'item.named', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, from: await nameOf(i.id), to: i.to } }], result: null }),
    })
    kernel.registerUndoReadGate(async () => {})
    kernel.registerFieldUndo({
      id: 'item-name-undo', version: '1.0.0', command: 'item.name',
      events: { 'item.named': { fields: { name: (p) => p.from }, input: (e) => ({ id: e.aggregateId, to: e.payload.from, wait: SLOW }) } },
      current: async (id) => ({ name: await nameOf(id) }),
    })
    kernel.sealRegistries()
    const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
    const contract = { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('item.name')!, protocolVersion: kernel.PROTOCOL_VERSION }
    return {
      port: s.port, me,
      name: (id: string, to: string, more: Payload = {}) => kernel.executeCommand('item.name', { id, to, ...more, contract }, me),
      item: (id: string, to: string, wait = 0) => ({ name: 'item.name', input: { id, to, wait, contract } }),
      audits: async () => (await kernel.readLedger({ kind: 'audit' })).map((r) => r.payload as Payload),
      attempts: async () => (await kernel.readAttempts()).map((r) => r.payload as Payload),
    }
  }
  const held = (record: Payload | undefined): number => {
    assert.ok(Number.isInteger(record?.laneMs), `whole milliseconds, not ${JSON.stringify(record?.laneMs)}`)
    return record!.laneMs as number
  }

  scene('the success audit says how long the command held the lane, and waiting for the turn is not part of it', async (f) => {
    const slow = f.name('a', 'x', { wait: SLOW })
    await delay(20)
    const waited = f.name('b', 'y') // stands behind the first for most of its time
    assert.deepEqual([(await slow).ok, (await waited).ok], [true, true])
    const [first, second] = (await f.audits()).map(held)
    assert.ok(first >= AT_LEAST && first < 5000, `held ${first} ms`)
    assert.ok(second >= 0 && second < AT_LEAST / 2, `held ${second} ms`)
  })

  scene('it is in no answer and in no stored result, and a resend does not repeat it', async (f) => {
    const sent = () => f.name('a', 'x', { requestKey: 'k' })
    const [answer, again] = [await sent(), await sent()]
    assert.ok(answer.ok && again.ok)
    held((await f.audits())[0])
    assert.ok(!JSON.stringify([answer, again]).includes('laneMs'))
    const stored = await f.port.findIdempotency(f.me.userId, '', 'item.name', 'k')
    assert.ok(stored && !stored.resultJson.includes('laneMs'), stored?.resultJson)
    assert.deepEqual((await f.attempts()).map((a) => [a.result, 'laneMs' in a]), [['replay', false]])
  })

  scene('a batch is one transaction: one figure, on the audit of its last item, which says of how many', async (f) => {
    const answer = await kernel.executeBatch([f.item('a', 'x', SLOW), f.item('b', 'y'), f.item('c', 'z')], f.me)
    assert.ok(answer.ok, JSON.stringify(answer))
    const audits = await f.audits()
    assert.deepEqual(audits.map((a) => ['laneMs' in a, a.batchItems]), [[false, undefined], [false, undefined], [true, 3]])
    assert.ok(held(audits[2]) >= AT_LEAST)
  })

  scene('an undo is measured like the command it runs', async (f) => {
    await f.name('a', 'x')
    const done = await f.name('a', 'y')
    assert.ok(done.ok && done.operation)
    const preview = await kernel.previewUndo({ sourceSeq: done.operation.seq }, f.me)
    assert.ok('planHash' in preview && preview.planHash, JSON.stringify(preview))
    const undone = await kernel.executeUndo({ sourceSeq: done.operation.seq, expectedPlanHash: preview.planHash }, f.me)
    assert.ok(undone.ok, JSON.stringify(undone))
    const audit = (await f.audits()).at(-1)
    assert.ok(audit?.undo)
    assert.ok(held(audit) >= AT_LEAST)
  })

  scene('a refusal that came after the turn says it too; what never had the lane says nothing', async (f) => {
    await f.name('a', 'no', { wait: SLOW })
    await f.name('a', 'x', { dryRun: true })
    await f.name('a', 'x', { wait: 'soon' })
    await kernel.executeBatch([f.item('a', 'x', SLOW), f.item('b', 'no')], f.me)
    await kernel.executeUndo({ sourceSeq: 999, expectedPlanHash: 'x' }, f.me)
    const attempts = await f.attempts()
    assert.deepEqual(attempts.map((a) => [a.command, a.result, 'laneMs' in a]), [
      ['item.name', 'refused', true], ['item.name', 'dry-run', false], ['item.name', 'refused', false], ['batch', 'refused', true], ['undo', 'refused', true],
    ])
    for (const at of [0, 3]) assert.ok(held(attempts[at]) >= AT_LEAST)
  })
}
