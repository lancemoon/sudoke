/**
 * Undo scenes — whole undo stories through the public API, run on every shipped engine (the kernel's test adapter over
 * SQLite, and Postgres). What an undo decides rests on what the engine answers about operations and their compensations,
 * so a story that holds on one engine says nothing about the other.
 *
 * The domain is a card with two fields. Editing writes one event per changed field (declared field undo), creating is
 * undone by deleting (declared, '*'), deleting is undone by restoring (a hand-written handler). The read gate asks for an
 * assignment, and every compensation command has scope 'none': nothing but the gates stands between a revoked assignment
 * and an undo.
 */
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeBatch,
  executeCommand,
  executeUndo,
  GateError,
  previewUndo,
  PROTOCOL_VERSION,
  readAttempts,
  readDomainEventsAfter,
  readLedger,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerFieldUndo,
  registerRoles,
  registerStorage,
  registerUndoHandler,
  registerUndoPolicies,
  registerUndoReadGate,
  registerUndoTouches,
  resetKernelForTests,
  sealRegistries,
  undoStatus,
} from '../src/index.js'
import type { ExecutionSuccess, Identity, StoragePort, UndoPreview, UndoStatusRow } from '../src/index.js'
import { ensureUser, registerAccounts } from './accounts.js'

export interface SceneStore {
  port: StoragePort
  /** A table's name as this engine spells it */
  table: (name: string) => string
  close: () => Promise<void> | void
}

const TEAM = 'team-1'
const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })

export async function assembleCards({ port, table }: SceneStore) {
  resetKernelForTests()
  registerStorage(port)
  registerAccounts()
  registerRoles(['clerk', 'guest'])
  const cards = table('cards')
  await db.exec(`CREATE TABLE ${cards} (id TEXT PRIMARY KEY, title TEXT NOT NULL, colour TEXT NOT NULL)`)
  const read = async (id: string) => {
    const row = (await db.prepare(`SELECT title, colour FROM ${cards} WHERE id = ?`).get(id)) as { title: string; colour: string } | null | undefined
    return row ? { title: row.title, colour: row.colour } : null
  }

  /** The assignments as they are now */
  const live = { scopes: [TEAM] }
  /** The scopes each place was handed, by place */
  const seen: Record<string, string[][]> = {}
  const saw = (where: string, identity: Identity) => (seen[where] ??= []).push([...identity.scopes])
  /** Runs inside the planner, before it reads the card */
  const hooks: { beforeCurrent?: () => Promise<void> } = {}

  registerAppPolicy({ scopesFor: async () => [...live.scopes], authorize: async () => null, delegationCovers: async () => false })
  const change = z.strictObject({ id: z.string(), from: z.string(), to: z.string() })
  const whole = z.strictObject({ id: z.string(), title: z.string(), colour: z.string() })
  registerEventContracts({ 'card.created': whole, 'card.titled': change, 'card.coloured': change, 'card.noted': z.strictObject({ id: z.string() }), 'card.deleted': whole, 'card.restored': whole })
  registerErrorCodes({
    'card.not_assigned': { description: 'The card belongs to another team', recovery: 'stop' },
    'card.no_undo': { description: 'This is not undone', recovery: 'stop' },
    'card.changed_since': { description: 'The card was deleted or restored since', recovery: 'stop' },
    'card.missing': { description: 'No such card', recovery: 'stop' },
  })
  registerAppProjector({
    initTables: ['cards'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['cards'] }, () => {
      for (const type of ['card.created', 'card.restored'])
        on(type, async (p) => void (await db.prepare(`INSERT INTO ${cards} (id, title, colour) VALUES (?,?,?)`).run(p.id, p.title, p.colour)))
      on('card.titled', async (p) => void (await db.prepare(`UPDATE ${cards} SET title = ? WHERE id = ?`).run(p.to, p.id)))
      on('card.coloured', async (p) => void (await db.prepare(`UPDATE ${cards} SET colour = ? WHERE id = ?`).run(p.to, p.id)))
      on('card.deleted', async (p) => void (await db.prepare(`DELETE FROM ${cards} WHERE id = ?`).run(p.id)))
      on('card.noted', async () => {}, { writes: [] })
    }),
  })
  const command = (name: string, fields: Record<string, z.ZodTypeAny>, eventsOf: (i: any) => Promise<Array<[type: string, payload: Record<string, unknown>]>>) =>
    registerCommand({
      name, description: name, example: name, allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.strictObject({ id: z.string(), ...fields }), output: z.null(),
      execute: async (i: any, identity: Identity) => {
        saw('execute', identity)
        return { events: (await eventsOf(i)).map(([type, payload]) => ({ type, aggregate_type: 'card', aggregate_id: i.id, payload: { id: i.id, ...payload } })), result: null }
      },
    })
  const present = async (id: string) => {
    const card = await read(id)
    if (!card) throw new GateError(8, 'execute', 'No such card', { code: 'card.missing' })
    return card
  }
  const text = z.string().min(1)
  command('card.create', { title: text, colour: text }, async (i) => [['card.created', { title: i.title, colour: i.colour }]])
  command('card.restore', { title: text, colour: text }, async (i) => [['card.restored', { title: i.title, colour: i.colour }]])
  command('card.delete', {}, async (i) => [['card.deleted', { ...(await present(i.id)) }]])
  command('card.note', {}, async () => [['card.noted', {}]])
  command('card.edit', { title: text.optional(), colour: text.optional() }, async (i) => {
    const card = await present(i.id)
    return [
      ...(i.title !== undefined && i.title !== card.title ? [['card.titled', { from: card.title, to: i.title }] as [string, Record<string, unknown>]] : []),
      ...(i.colour !== undefined && i.colour !== card.colour ? [['card.coloured', { from: card.colour, to: i.colour }] as [string, Record<string, unknown>]] : []),
    ]
  })

  registerUndoReadGate(async (_source, identity) => {
    saw('mayRead', identity)
    if (!identity.scopes.includes(TEAM)) throw new GateError(3, 'policy', 'Another team looks after this card', { code: 'card.not_assigned' })
  })
  const mayPreview = async (_source: unknown, identity: Identity) => void saw('mayPreview', identity)
  const current = async (id: string, identity: Identity) => {
    saw('current', identity)
    await hooks.beforeCurrent?.()
    return read(id)
  }
  registerFieldUndo({
    id: 'card-edit-undo', version: '1.0.0', command: 'card.edit', current, mayPreview,
    events: {
      'card.titled': { fields: { title: (p) => p.from }, input: (e) => ({ id: e.aggregateId, title: e.payload.from }) },
      'card.coloured': { fields: { colour: (p) => p.from }, input: (e) => ({ id: e.aggregateId, colour: e.payload.from }) },
    },
  })
  registerFieldUndo({ id: 'card-create-undo', version: '1.0.0', command: 'card.delete', current, events: { 'card.created': { fields: '*', input: (e) => ({ id: e.aggregateId }) } } })
  registerUndoHandler({
    id: 'card-delete-undo', version: '1.0.0', compensationCommand: 'card.restore',
    plan: async (source) => {
      const { seq, aggregateId, payload } = source.events.at(-1)!
      const since = await readDomainEventsAfter(seq, { aggregateIds: [aggregateId], types: ['card.deleted', 'card.restored'], inEffect: true })
      const blockers = since.length > 0 ? [{ code: 'card.changed_since', reason: 'The card was deleted or restored since' }] : []
      const was = payload as { id: string; title: string; colour: string }
      return { command: 'card.restore', input: was, changes: [{ target: `card:${aggregateId}`, field: 'existence', before: null, after: was.title }], blockers }
    },
  })
  registerUndoPolicies({
    'card.deleted': { kind: 'supported', handlerId: 'card-delete-undo' },
    'card.restored': { kind: 'unavailable', code: 'card.no_undo', reason: 'Delete the card again' },
    'card.noted': { kind: 'unavailable', code: 'card.no_undo', reason: 'Notes stay' },
  })
  registerUndoTouches({ 'card.deleted': '*', 'card.restored': '*', 'card.noted': [] })
  sealRegistries()

  const userId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const me: Identity = { userId, name: 'Clerk', role: 'clerk', scopes: [TEAM] }

  const written = (res: { ok: boolean }): number => {
    assert.ok(res.ok, JSON.stringify(res))
    return (res as ExecutionSuccess).operation!.seq
  }
  const preview = async (sourceSeq: number, as = me) => (await previewUndo({ sourceSeq }, as)) as UndoPreview
  return {
    port, table, me, live, seen, hooks, read, preview,
    execute: executeUndo,
    /** Runs a command; answers the sequence its undo starts from */
    run: async (name: string, input: Record<string, unknown>) => written(await executeCommand(name, { ...input, contract: contractOf(name) }, me)),
    batch: async (items: Array<[name: string, input: Record<string, unknown>]>) =>
      assert.ok((await executeBatch(items.map(([name, input]) => ({ name, input: { ...input, contract: contractOf(name) } })), me)).ok),
    /** Previews and executes; answers the sequence of the compensation */
    undo: async (sourceSeq: number) => {
      const p = await preview(sourceSeq)
      assert.ok(p.planHash, `seq ${sourceSeq}: ${JSON.stringify(p)}`)
      return written(await executeUndo({ sourceSeq, expectedPlanHash: p.planHash, acceptLosses: true }, me))
    },
    status: async (sourceSeq: number, as = me) => {
      const res = await undoStatus({ sourceSeqs: [sourceSeq] }, as)
      return (res as unknown as { results: UndoStatusRow[] }).results[0]
    },
    /** The sequence the caller is told to undo first */
    blockedBy: async (sourceSeq: number) => {
      const p = await preview(sourceSeq)
      assert.deepEqual([p.status, p.blockers[0]?.code], ['blocked', 'undo.later_change'], JSON.stringify(p))
      const { reason } = p.blockers[0]
      return Number((/undo seq (\d+) first/.exec(reason) ?? /\(seq (\d+)\).*undo that one first/.exec(reason))?.[1])
    },
  }
}
export type Cards = Awaited<ReturnType<typeof assembleCards>>

export function undoScenes(engine: string, test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<SceneStore>): void {
  const scene = (name: string, fn: (c: Cards) => Promise<void>) =>
    test(`${engine} undo: ${name}`, async () => {
      const store = await open()
      try {
        await fn(await assembleCards(store))
      } finally {
        await store.close()
      }
    })
  const titleOf = async (c: Cards) => (await c.read('1'))?.title
  const start = (c: Cards) => c.run('card.create', { id: '1', title: 'A', colour: 'red' })
  const retitle = (c: Cards, title: string) => c.run('card.edit', { id: '1', title })

  // ——— what counts as a later change

  scene('A→B→C — after the later change was undone, the earlier one can be undone', async (c) => {
    await start(c)
    const first = await retitle(c, 'B')
    const second = await retitle(c, 'C')
    assert.equal(await c.blockedBy(first), second)
    await c.undo(second)
    await c.undo(first)
    assert.equal(await titleOf(c), 'A')
  })

  scene('A→B→C→D — undone one by one, back to the start, and the creation after them', async (c) => {
    const created = await start(c)
    const seqs = [await retitle(c, 'B'), await retitle(c, 'C'), await retitle(c, 'D')]
    for (const [seq, left] of [[seqs[2], 'C'], [seqs[1], 'B'], [seqs[0], 'A']] as const) {
      await c.undo(seq)
      assert.equal(await titleOf(c), left)
    }
    await c.undo(created)
    assert.equal(await c.read('1'), null)
  })

  scene('a change that was restored counts again, to any depth — and the blocker names what can be undone now', async (c) => {
    await start(c)
    const first = await retitle(c, 'B')
    const second = await retitle(c, 'C')
    let last = second
    for (const [title, counts] of [['B', false], ['C', true], ['B', false], ['C', true], ['B', false]] as const) {
      last = await c.undo(last)
      assert.equal(await titleOf(c), title)
      if (counts) assert.equal(await c.blockedBy(first), last, 'the change itself is already undone once; its restoration is what an undo takes')
      else assert.equal((await c.preview(first)).status, 'available')
    }
    await c.undo(first)
    assert.equal(await titleOf(c), 'A')
  })

  scene('a compensation counts where what it undid came before', async (c) => {
    await start(c)
    const first = await retitle(c, 'B')
    const second = await retitle(c, 'C')
    const secondUndone = await c.undo(second)
    const firstUndone = await c.undo(first)
    assert.equal(await c.blockedBy(secondUndone), firstUndone, 'C cannot come back over A')
    await c.undo(firstUndone)
    await c.undo(secondUndone)
    assert.equal(await titleOf(c), 'C')
  })

  scene('one of two later changes was undone — the other still blocks', async (c) => {
    await start(c)
    const first = await retitle(c, 'B')
    await c.undo(await retitle(c, 'C'))
    const third = await retitle(c, 'D')
    assert.equal(await c.blockedBy(first), third)
  })

  scene('two fields interleaved — each is judged by its own changes', async (c) => {
    await start(c)
    const title = await retitle(c, 'B')
    const colour = await c.run('card.edit', { id: '1', colour: 'blue' })
    const both = await c.run('card.edit', { id: '1', title: 'C', colour: 'green' })
    assert.equal(await c.blockedBy(title), both)
    assert.equal(await c.blockedBy(colour), both + 1, 'the event of the same operation that touched this field — any row of an operation stands for it')
    await c.undo(both)
    await c.undo(title)
    assert.deepEqual(await c.read('1'), { title: 'A', colour: 'blue' })
    await c.undo(colour)
    assert.deepEqual(await c.read('1'), { title: 'A', colour: 'red' })
  })

  scene('a deletion that was undone does not count, one that stands does', async (c) => {
    const created = await start(c)
    const first = await retitle(c, 'B')
    await c.undo(await c.run('card.delete', { id: '1' }))
    assert.equal((await c.preview(first)).status, 'available')
    await c.run('card.delete', { id: '1' })
    await c.run('card.restore', { id: '1', title: 'B', colour: 'red' }) // restored by hand: the ledger links nothing
    assert.equal((await c.preview(first)).blockers[0].code, 'undo.later_change')
    assert.equal((await c.preview(created)).blockers[0].code, 'undo.later_change')
  })

  scene('a creation: a change that was undone does not block, and a note is still reported as lost', async (c) => {
    const created = await start(c)
    await c.undo(await retitle(c, 'B'))
    await c.run('card.note', { id: '1' })
    const p = await c.preview(created)
    assert.deepEqual([p.status, p.losses.map((l) => [l.code, l.count])], ['warning', [['undo.attached_lost', 1]]], JSON.stringify(p))
  })

  scene('the items of a batch are operations of their own', async (c) => {
    await start(c)
    await c.batch([['card.edit', { id: '1', title: 'B' }], ['card.edit', { id: '1', title: 'C' }]])
    const [first, second] = (await readDomainEventsAfter(0, { types: ['card.titled'] })).map((e) => e.seq)
    assert.equal(await c.blockedBy(first), second)
    await c.undo(second)
    await c.undo(first)
    assert.equal(await titleOf(c), 'A')
  })

  scene('readDomainEventsAfter({ inEffect }) leaves out what was undone, and cuts to the limit after that', async (c) => {
    await start(c)
    const first = await retitle(c, 'B')
    const second = await retitle(c, 'C')
    const undone = await c.undo(second)
    const third = await retitle(c, 'D')
    const seqs = async (filter: Parameters<typeof readDomainEventsAfter>[1]) => (await readDomainEventsAfter(first, filter)).map((e) => e.seq)
    assert.deepEqual(await seqs({}), [second, undone, third])
    assert.deepEqual(await seqs({ inEffect: true }), [third])
    assert.deepEqual(await seqs({ inEffect: true, limit: 1 }), [third])
    assert.deepEqual(await seqs({ inEffect: true, limit: 0 }), await seqs({ limit: 0 }))
    await c.undo(third)
    await c.undo(undone)
    assert.deepEqual(await seqs({ inEffect: true }), [second])
  })

  // ——— the moment of execution

  scene('an assignment revoked after the request began refuses the execution, with the gate’s own code', async (c) => {
    await start(c)
    const seq = await retitle(c, 'B')
    const p = await c.preview(seq)
    c.live.scopes = []
    for (const where of Object.keys(c.seen)) delete c.seen[where]
    const res = await c.execute({ sourceSeq: seq, expectedPlanHash: p.planHash! }, c.me)
    assert.deepEqual(c.seen, { mayRead: [[]] }, 'the gate was asked with the assignments of now, and nothing ran after it')
    assert.deepEqual([res.ok, (res as { stage?: number }).stage, (res as { code?: string }).code], [false, 3, 'card.not_assigned'])
    assert.equal(await titleOf(c), 'B')
    // the control: an identity built now is refused by the preview as well
    assert.equal((await c.preview(seq, { ...c.me, scopes: [] })).status, 'denied')
  })

  scene('every hook of an execution is handed the assignments of now — also one that was added since', async (c) => {
    await start(c)
    const seq = await retitle(c, 'B')
    const p = await c.preview(seq)
    c.live.scopes = [TEAM, 'team-2']
    for (const where of Object.keys(c.seen)) delete c.seen[where]
    assert.ok((await c.execute({ sourceSeq: seq, expectedPlanHash: p.planHash! }, c.me)).ok)
    const now = [[TEAM, 'team-2']]
    assert.deepEqual(c.seen, { mayRead: now, mayPreview: now, current: now, execute: now })
  })

  scene('role, account and delegation are read at the execution too', async (c) => {
    await start(c)
    const seq = await retitle(c, 'B')
    const users = c.table('users')
    const delegations = c.table('delegations')
    const set = (sql: string, ...args: unknown[]) => c.port.sql.prepare(sql).run(...args)
    await set(
      `INSERT INTO ${delegations} (id, subject_id, name, scopes, issued_at, expires_at) VALUES (?,?,?,?,?,?)`,
      'd1', c.me.userId, 'Agent', '["card.edit"]', new Date().toISOString(), new Date(Date.now() + 3_600_000).toISOString(),
    )
    const agent: Identity = { ...c.me, act: 'Agent', delegation: { id: 'd1', name: 'Agent', scopes: ['card.edit'] } }
    const planHash = (await c.preview(seq, agent)).planHash!
    assert.equal(planHash, (await c.preview(seq)).planHash)
    // the same answers as an ordinary command gives (execution-recheck.test.ts)
    const cases: Array<[what: string, as: Identity, answer: [stage: number, code: string], change: () => Promise<unknown>, back: () => Promise<unknown>]> = [
      ['role demoted', c.me, [3, 'gate.role_denied'], () => set(`UPDATE ${users} SET role = 'guest'`), () => set(`UPDATE ${users} SET role = 'clerk'`)],
      ['account deactivated', c.me, [3, 'auth.relogin_required'], () => set(`UPDATE ${users} SET status = 'off'`), () => set(`UPDATE ${users} SET status = 'active'`)],
      ['account behind a delegation deactivated', agent, [2, 'gate.delegation_denied'], () => set(`UPDATE ${users} SET status = 'off'`), () => set(`UPDATE ${users} SET status = 'active'`)],
      ['delegation narrowed', agent, [2, 'gate.delegation_denied'], () => set(`UPDATE ${delegations} SET scopes = '["card.note"]'`), () => set(`UPDATE ${delegations} SET scopes = '["card.edit"]'`)],
      ['delegation revoked', agent, [2, 'gate.delegation_denied'], () => set(`UPDATE ${delegations} SET revoked_at = ?`, new Date().toISOString()), () => set(`UPDATE ${delegations} SET revoked_at = NULL`)],
      ['delegation expired', agent, [2, 'gate.delegation_denied'], () => set(`UPDATE ${delegations} SET expires_at = ?`, new Date(0).toISOString()), () => set(`UPDATE ${delegations} SET expires_at = ?`, new Date(Date.now() + 3_600_000).toISOString())],
      ['delegation of another account', agent, [2, 'gate.delegation_denied'], () => set(`UPDATE ${delegations} SET subject_id = 'somebody'`), () => set(`UPDATE ${delegations} SET subject_id = ?`, c.me.userId)],
    ]
    for (const [what, as, answer, change, back] of cases) {
      const rows = (await readLedger({ limit: 100 })).length
      const attempts = (await readAttempts({ limit: 100 })).length
      await change()
      const res = await c.execute({ sourceSeq: seq, expectedPlanHash: planHash }, as)
      assert.equal(res.ok, false, what)
      assert.deepEqual([(res as { stage?: number }).stage, (res as { code?: string }).code], answer, what)
      assert.equal((await readLedger({ limit: 100 })).length, rows, `${what}: nothing in the ledger`)
      const recorded = await readAttempts({ limit: 100 })
      assert.equal(recorded.length, attempts + 1, `${what}: one record of the attempt`)
      const record = recorded.reduce((a, b) => (a.seq > b.seq ? a : b))
      const { stage, code } = record.payload as { stage: number; code: string }
      assert.deepEqual([record.result, record.command, stage, code], ['refused', 'undo', ...answer], `${what}: recorded with the same answer`)
      await back()
    }
    assert.ok((await c.execute({ sourceSeq: seq, expectedPlanHash: planHash }, agent)).ok, 'the control: with everything back, the same call runs')
  })

  // ——— what undid it

  scene('status, preview and refusal of an undone operation name the compensation, and undoing that restores', async (c) => {
    await start(c)
    const seq = await c.run('card.edit', { id: '1', title: 'B', colour: 'blue' }) // the compensation writes two events: the pointer is the first
    const p = await c.preview(seq)
    assert.equal(p.undoneBy, undefined)
    assert.equal((await c.status(seq)).undoneBy, undefined)
    const done = (await c.execute({ sourceSeq: seq, expectedPlanHash: p.planHash! }, c.me)) as ExecutionSuccess
    const [status, again] = [await c.status(seq), await c.preview(seq)]
    assert.deepEqual([status.status, status.undoneBy], ['already_undone', done.operation])
    assert.deepEqual([again.status, again.undoneBy], ['already_undone', done.operation])
    const refused = await c.execute({ sourceSeq: seq, expectedPlanHash: p.planHash! }, c.me)
    assert.equal(refused.ok, false)
    assert.match((refused as { reason: string }).reason, new RegExp(`undo seq ${done.operation!.seq} `))
    // whoever may not read the operation is not told
    const outsider = { ...c.me, scopes: [] }
    assert.deepEqual(await c.status(seq, outsider), { sourceSeq: seq, status: 'denied', code: 'card.not_assigned' })
    assert.equal((await c.preview(seq, outsider)).undoneBy, undefined)

    await c.undo(status.undoNext!.seq)
    assert.deepEqual(await c.read('1'), { title: 'B', colour: 'blue' })
  })

  scene('a chain of undos: status, preview and refusal of the first operation name the one to undo now, at any depth', async (c) => {
    await start(c)
    const seq = await retitle(c, 'B')
    const chain: number[] = []
    for (const [title, restored] of [['A', false], ['B', true], ['A', false], ['B', true]] as const) {
      chain.push(await c.undo(chain.at(-1) ?? seq))
      const [first, last] = [chain[0], chain.at(-1)!]
      assert.equal(await titleOf(c), title)
      const [status, p] = [await c.status(seq), await c.preview(seq)]
      for (const answer of [status, p]) assert.deepEqual([answer.status, answer.undoneBy?.seq, answer.undoNext?.seq, answer.restored], ['already_undone', first, last, restored], `depth ${chain.length}`)
      const { reason, code } = (await c.execute({ sourceSeq: seq, expectedPlanHash: 'x' }, c.me)) as { reason: string; code?: string }
      assert.equal(code, 'undo.already_undone')
      assert.match(reason, new RegExp(restored ? `was undone and restored.*to undo the change again, undo seq ${last} instead` : `was undone already — to bring it back, undo seq ${last} instead`))
      // every link of the chain names the same end, which is an ordinary operation
      for (const [i, link] of chain.slice(0, -1).entries()) {
        const row = await c.status(link)
        assert.deepEqual([row.undoneBy?.seq, row.undoNext?.seq, row.restored], [chain[i + 1], last, (chain.length - i) % 2 === 1])
      }
      const end = await c.status(last)
      assert.deepEqual([end.status, 'undoNext' in end, 'restored' in end], ['supported', false, false])
    }
    // following the answer goes one step back
    await c.undo((await c.status(seq)).undoNext!.seq)
    assert.equal(await titleOf(c), 'A')
    // whoever may not read the operation is told none of it
    assert.deepEqual(await c.status(seq, { ...c.me, scopes: [] }), { sourceSeq: seq, status: 'denied', code: 'card.not_assigned' })
  })
}
