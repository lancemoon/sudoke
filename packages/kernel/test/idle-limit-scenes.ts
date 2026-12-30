/**
 * A write that waits for something else while it has its turn (I7) — a command whose hook calls a slow service held every other
 * writer for as long as that took. The engine ends such a write when it was idle between two statements for longer than its limit
 * (storage.ts, capability 9), and here is what the caller, the records and the other writers see of it.
 *
 * Scenes for every engine: idle-limit.test.ts runs them on SQLite, infra-postgres/test/idle-limit.test.ts on Postgres. The engines
 * differ in one thing, and the scenes say it: a server ends the transaction at the limit, while an engine within the process can only refuse to keep it
 * once its code has come back.
 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { ensureUser, registerAccounts } from './accounts.js'

export interface IdleStore {
  port: kernel.StoragePort
  /** An app table's name as this engine spells it */
  table: (name: string) => string
  close: () => Promise<void> | void
}
export type OpenIdleStore = (options: { idleLimitMs?: number }) => Promise<IdleStore>
type Payload = Record<string, unknown>
/** What a command does before it answers: wait so many milliseconds, read, write a row outside the ledger, or go on after an error */
type Step = number | 'read' | 'job' | 'job, whatever happens' | 'a refused command'

export const LIMIT = 300
const TOO_LONG = LIMIT * 2

export async function assembleIdle(s: IdleStore) {
  const [items, jobs] = [s.table('items'), s.table('jobs')]
  await s.port.sql.exec(`CREATE TABLE ${items} (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE ${jobs} (id TEXT)`)
  kernel.resetKernelForTests()
  kernel.registerStorage(s.port)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts({ 'item.named': z.strictObject({ id: z.string(), from: z.string().nullable(), to: z.string() }) })
  const nameOf = async (id: string) => ((await kernel.db.prepare(`SELECT name FROM ${items} WHERE id = ?`).get(id)) as { name: string } | undefined)?.name ?? null
  const told: kernel.ObservedRefusal[] = []
  kernel.registerRefusalObserver((notice) => void told.push(notice))
  /** How long the rule waits, live and in a replay */
  let ruleWaits = 0
  kernel.registerAppProjector({
    initTables: [items], preservedTables: [], outsideTables: [{ table: jobs, reason: 'a queue' }],
    rules: (on) =>
      on('item.named', async (p) => {
        await delay(ruleWaits)
        await kernel.db.prepare(`INSERT INTO ${items} VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name`).run(p.id, p.to)
      }, { writes: [items] }),
  })
  const queue = kernel.outsideLedger(jobs)
  /** The commands' own code, which may go on long after its answer. A scene that is over must leave none behind: it would go on in the next one */
  const running: Promise<unknown>[] = []
  let undoWaits = 0
  const take = async (steps: readonly Step[], id: string): Promise<void> => {
    for (const step of steps) {
      if (typeof step === 'number') await delay(step)
      else if (step === 'read') await nameOf(id)
      else if (step === 'job') await queue.prepare(`INSERT INTO ${jobs} VALUES (?)`).run(id)
      else if (step === 'job, whatever happens') await queue.prepare(`INSERT INTO ${jobs} VALUES (?)`).run(id).catch(() => {})
      else await kernel.executeCommand('item.name', { nonsense: true }, me)
    }
  }
  kernel.registerCommand({
    name: 'item.name', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({ id: z.string(), to: z.string(), steps: z.array(z.union([z.number(), z.string()])).optional() }), output: z.null(),
    execute: async (i) => {
      const from = await nameOf(i.id)
      const steps = take((i.steps ?? []) as Step[], i.id)
      running.push(steps.catch(() => {}).then(() => delay(30)))
      await steps
      return { events: [{ type: 'item.named', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, from, to: i.to } }], result: null }
    },
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerFieldUndo({
    id: 'item-name-undo', version: '1.0.0', command: 'item.name',
    events: { 'item.named': { fields: { name: (p) => p.from }, input: (e) => ({ id: e.aggregateId, to: e.payload.from, ...(undoWaits ? { steps: [undoWaits] } : {}) }) } },
    current: async (id) => ({ name: await nameOf(id) }),
  })
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const contract = { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('item.name')!, protocolVersion: kernel.PROTOCOL_VERSION }
  return {
    port: s.port, me, told,
    name: (id: string, to: string, steps: Step[] = [], more: Payload = {}) => kernel.executeCommand('item.name', { id, to, steps, ...more, contract }, me),
    item: (id: string, to: string, steps: Step[] = []) => ({ name: 'item.name', input: { id, to, steps, contract } }),
    items: async () => ((await s.port.sql.prepare(`SELECT id FROM ${items} ORDER BY id`).all()) as Array<{ id: string }>).map((r) => r.id),
    jobs: async () => (await s.port.sql.prepare(`SELECT id FROM ${jobs}`).all()).length,
    ledger: async () => (await s.port.ledgerRows(0, 100, true)).length,
    attempts: async () => (await kernel.readAttempts()).map((r) => r.payload as Payload),
    ruleWaits: (ms: number) => (ruleWaits = ms),
    undoWaits: (ms: number) => (undoWaits = ms),
    codeEnded: () => Promise.all(running),
  }
}

/** Fails if `work` leaves a rejection nobody handles, an exception nobody catches, or a line about an unexpected error */
export async function quietly(work: () => Promise<void>): Promise<void> {
  const noise: unknown[] = []
  const heard = (err: unknown) => void noise.push(err)
  const original = console.error
  console.error = (line: unknown) => void noise.push(line)
  process.on('unhandledRejection', heard)
  process.on('uncaughtException', heard)
  try {
    await work()
    await delay(20)
  } finally {
    process.off('unhandledRejection', heard)
    process.off('uncaughtException', heard)
    console.error = original
  }
  assert.deepEqual(noise, [])
}

/** `endsAt`: when the line is free again — at the `limit`, or at the `end` of the code that waited */
export function idleLimitScenes(test: (name: string, fn: () => Promise<void>) => void, open: OpenIdleStore, endsAt: 'limit' | 'end'): void {
  const scene = (name: string, fn: (f: Awaited<ReturnType<typeof assembleIdle>>) => Promise<void>, idleLimitMs = LIMIT) =>
    test(name, async () => {
      const s = await open({ idleLimitMs })
      const f = await assembleIdle(s)
      try {
        await fn(f)
      } finally {
        await f.codeEnded()
        kernel.resetKernelForTests()
        await s.close()
      }
    })
  const ended = { ok: false, stage: 8, stageName: 'execute', code: 'gate.idle_limit', recovery: { action: 'stop' } }

  scene('a command that waits past the limit in its turn is refused by name — nothing of it stays, and one record tells', async (f) => {
    await quietly(async () => {
      const ways: Step[][] = [[TOO_LONG], [TOO_LONG, 'read'], ['job', TOO_LONG, 'job'], [TOO_LONG, 'job, whatever happens', 'job, whatever happens']]
      for (const [i, steps] of ways.entries()) {
        const answer = await f.name('a', 'x', steps, { requestKey: 'k' })
        assert.ok(!answer.ok, JSON.stringify(answer))
        const { reason, ...refusal } = answer
        assert.deepEqual(refusal, ended, JSON.stringify(steps))
        assert.match(reason, /nothing was saved/i)
        await f.codeEnded()
        assert.deepEqual([await f.items(), await f.jobs(), await f.ledger()], [[], 0, 0], `${JSON.stringify(steps)}: also after the code that waited has come back`)
        const attempts = await f.attempts()
        assert.equal(attempts.length, i + 1, 'one record')
        assert.deepEqual([attempts[i].result, attempts[i].command, attempts[i].code], ['refused', 'item.name', 'gate.idle_limit'])
        const { laneMs } = attempts[i] as { laneMs: number }
        assert.ok(laneMs >= (endsAt === 'limit' ? LIMIT * 0.8 : TOO_LONG - 5) && laneMs < 5000, `the time in the lane is in it: ${laneMs}`)
        assert.deepEqual(f.told.map((n) => n.refusal.code), Array(i + 1).fill('gate.idle_limit'), 'the observer is told')
      }
      assert.equal((await f.name('a', 'x', [], { requestKey: 'k' })).ok, true, 'the key was not used up')
      assert.deepEqual(await f.items(), ['a'])
    })
  })

  scene('it is the wait between statements that counts, not the length of the whole', async (f) => {
    const often = Array.from({ length: 8 }, () => [LIMIT / 3, 'read'] as Step[]).flat()
    const from = performance.now()
    const answer = await f.name('a', 'x', often)
    assert.ok(answer.ok, JSON.stringify(answer))
    assert.ok(performance.now() - from > LIMIT * 2)
  })

  scene('a rebuild may wait as long as it likes', async (f) => {
    assert.ok((await f.name('a', 'x')).ok)
    f.ruleWaits(TOO_LONG)
    await kernel.rebuildProjections()
    assert.deepEqual(await f.items(), ['a'])
    const live = await f.name('b', 'y')
    assert.ok(!live.ok && live.code === 'gate.idle_limit', 'the same rule in a command may not')
    await delay(TOO_LONG)
  })

  scene('0 turns the limit off', async (f) => {
    assert.ok((await f.name('a', 'x', [TOO_LONG, 'read'])).ok)
  }, 0)

  scene('a batch says which of its commands waited, and an undo is held to the limit too', async (f) => {
    await quietly(async () => {
      const batch = await kernel.executeBatch([f.item('a', 'x'), f.item('b', 'y', [TOO_LONG]), f.item('c', 'z')], f.me)
      assert.deepEqual([batch.ok, !batch.ok && batch.code, !batch.ok && batch.index], [false, 'gate.idle_limit', 1])
      await f.codeEnded()
      assert.deepEqual([await f.items(), await f.ledger()], [[], 0])
      await f.name('a', 'x')
      const done = await f.name('a', 'y')
      assert.ok(done.ok && done.operation)
      const before = await f.ledger()
      f.undoWaits(TOO_LONG)
      const preview = await kernel.previewUndo({ sourceSeq: done.operation.seq }, f.me)
      assert.ok('planHash' in preview && preview.planHash, JSON.stringify(preview))
      const undone = await kernel.executeUndo({ sourceSeq: done.operation.seq, expectedPlanHash: preview.planHash }, f.me)
      assert.deepEqual([undone.ok, !undone.ok && undone.code], [false, 'gate.idle_limit'])
      await f.codeEnded()
      assert.equal(await f.ledger(), before)
      assert.deepEqual((await f.attempts()).map((a) => a.command), ['batch', 'undo'])
    })
  })

  scene(`whoever stands behind it gets the turn at once — ${endsAt === 'limit' ? 'at the limit, while the code that waited still waits' : 'when the code that waited has come back'}`, async (f) => {
    const from = performance.now()
    const slow = f.name('a', 'x', [LIMIT * 4])
    await delay(20)
    const next = await f.name('b', 'y')
    const ms = performance.now() - from
    assert.ok(next.ok, JSON.stringify(next))
    if (endsAt === 'limit') assert.ok(ms > LIMIT * 0.8 && ms < LIMIT * 3, `after ${Math.round(ms)} ms`)
    else assert.ok(ms >= LIMIT * 4 - 5, `after ${Math.round(ms)} ms`)
    assert.equal((await slow).ok, false)
    await f.codeEnded()
    assert.deepEqual(await f.items(), ['b'])
  })

  scene('the store works as before afterwards, for many at a time', async (f) => {
    await quietly(async () => {
      for (let round = 0; round < 3; round++) {
        assert.equal((await f.name('slow', 'x', [TOO_LONG, 'job'])).ok, false)
        const answers = await Promise.all(Array.from({ length: 15 }, (_, i) => f.name(`${round}-${i}`, 'y', ['read'])))
        assert.ok(answers.every((a) => a.ok), JSON.stringify(answers.find((a) => !a.ok)))
      }
      await f.codeEnded()
      assert.deepEqual([(await f.items()).length, await f.jobs(), (await f.attempts()).length], [45, 0, 3])
    })
  })

  scene('a refusal the command met on its way is recorded as well, before the limit and after it', async (f) => {
    await quietly(async () => {
      assert.equal((await f.name('a', 'x', ['a refused command', TOO_LONG, 'a refused command'])).ok, false)
      await f.codeEnded()
      assert.deepEqual((await f.attempts()).map((a) => a.code).sort(), ['gate.contract_required', 'gate.contract_required', 'gate.idle_limit'])
    })
  })
}
