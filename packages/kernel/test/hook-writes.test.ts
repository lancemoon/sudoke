/**
 * Hooks read, they do not write (I3 · I4) — while the kernel runs app code to judge or execute a request, `db` refuses
 * to write: what a command changes is an event, applied by a projection rule, or a row of a table outside the ledger,
 * written through `outsideLedger`. Every kind of hook is tried, because each is called from a place of its own.
 * `storageOf().sql` is the same handle by another name, and every refused write leaves a line for the operator.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, executeBatch, executeCommand, executeQuery, executeUndo, GateError, outsideLedger, previewUndo, PROTOCOL_VERSION, storageOf, undoStatus } = kernel
const CODE = 'gate.direct_write'

/** What the kernel wrote to the standard error, parsed. Kept here so that the refusals below do not fill the test's output */
const printed: Array<Record<string, any>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line))) // Node 22 prints a warning of its own there

/** The hook that misbehaves, and how. `null`: every hook only reads */
let where: string | null = null
let deed: () => unknown = () => {}
const WRITE = "INSERT INTO items (id, status) VALUES ('ghost', 'open')"
const direct = () => db.prepare(WRITE).run()

/** Stands in every hook: reads, then does the deed if this is the hook under test */
const at = async (hook: string) => {
  const row = (await db.prepare('SELECT COUNT(*) AS n FROM items').get()) as { n: number }
  assert.equal(typeof row.n, 'number', 'reading works in every hook')
  assert.ok(Array.isArray(await db.prepare('SELECT id FROM items').all()))
  if (where === hook) await deed()
}
/** The same for a hook that cannot wait: whatever it starts is not awaited by anyone */
const atOnce = (hook: string) => {
  if (where === hook) void deed()
}

const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name)!, protocolVersion: PROTOCOL_VERSION })

/** `ruleSql`: the handle the projection rules write through. `check`: with the table check on */
async function assemble(ruleSql: () => kernel.SqlDialect = () => db, check = false) {
  kernel.resetKernelForTests()
  if (check) kernel.enableTableCheck()
  where = null
  deed = direct
  printed.length = 0
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, status TEXT NOT NULL); CREATE TABLE jobs (id TEXT PRIMARY KEY)')
  kernel.registerRoles(['clerk'])
  kernel.registerErrorCodes({ 'item.refused': { description: 'Refused', recovery: 'stop' } })
  kernel.registerAppPolicy({
    scopesFor: async () => (await at('scopesFor'), ['*']),
    authorize: async () => (await at('authorize'), null),
    delegationCovers: async () => (await at('delegationCovers'), true),
  })
  kernel.registerEventContracts({ 'item.created': z.strictObject({ id: z.string() }), 'item.closed': z.strictObject({ id: z.string(), from: z.string() }), 'item.reopened': z.strictObject({ id: z.string() }) })
  kernel.registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    outsideTables: [{ table: 'jobs', reason: 'a queue: rows come and go without an event' }],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => void (await ruleSql().prepare("INSERT INTO items (id, status) VALUES (?, 'open')").run(p.id)))
      on('item.closed', async (p) => void (await ruleSql().prepare("UPDATE items SET status = 'closed' WHERE id = ?").run(p.id)))
      on('item.reopened', async (p) => void (await ruleSql().prepare("UPDATE items SET status = 'open' WHERE id = ?").run(p.id)))
    }),
  })
  const statusOf = async (id: string) => ((await db.prepare('SELECT status FROM items WHERE id = ?').get(id)) as { status: string } | undefined)?.status ?? 'none'
  kernel.registerTransitionMachine('item', [
    { from: 'none', to: 'open', command: 'item.create', roles: ['clerk'] },
    { from: 'open', to: 'closed', command: 'item.close', roles: ['clerk'] },
    { from: 'closed', to: 'open', command: 'item.reopen', roles: ['clerk'] },
  ])
  const command = (verb: string, event: string, to: string, payload: (id: string) => Record<string, unknown>) =>
    kernel.registerCommand({
      name: `item.${verb}`, description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'item', version: '1.0.0', errors: ['item.refused'],
      input: z.object({ id: z.string(), refuse: z.boolean().optional() }).strict(), output: z.null(),
      targetOf: (i: { id: string }) => (atOnce(`${verb}.targetOf`), i.id),
      transition: {
        machine: 'item', command: `item.${verb}`,
        current: async (i: { id: string }, result?: unknown) => (await at(result === undefined ? `${verb}.current` : `${verb}.current after`), { id: i.id, status: await statusOf(i.id) }),
        target: () => (atOnce(`${verb}.target`), to),
      },
      precondition: async () => at(`${verb}.precondition`),
      invariants: async () => at(`${verb}.invariants`),
      execute: async (i) => {
        await at(`${verb}.execute`)
        if (i.refuse) throw new GateError(8, 'execute', 'No', { code: 'item.refused' })
        return { events: [{ type: event, aggregate_type: 'item', aggregate_id: i.id, payload: payload(i.id) }], result: null }
      },
    })
  command('create', 'item.created', 'open', (id) => ({ id }))
  command('close', 'item.closed', 'closed', (id) => ({ id, from: 'open' }))
  command('reopen', 'item.reopened', 'open', (id) => ({ id }))
  kernel.registerFieldUndo({
    id: 'close', version: '1', command: 'item.reopen',
    events: { 'item.closed': { fields: { status: (p) => p.from }, input: (e) => ({ id: e.payload.id }) } },
    current: async (id) => (await at('undo.current'), { status: await statusOf(id) }),
    mayRead: async () => at('undo.mayRead'),
    mayPreview: async () => at('undo.mayPreview'),
  })
  kernel.registerUndoHandler({
    id: 'create', version: '1', compensationCommand: 'item.close',
    plan: async (source) => (await at('undo.plan'), { command: 'item.close', input: { id: source.events[0].aggregateId }, changes: [] }),
  })
  kernel.registerUndoReadGate(async () => at('undo.gate'))
  kernel.registerUndoPolicies({ 'item.created': { kind: 'supported', handlerId: 'create' }, 'item.reopened': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.registerQuery({
    name: 'items', description: 'd', version: '1.0.0', callerScoped: false, scope: 'item', params: { id: z.string() }, output: z.any(),
    targetOf: async (p) => (await at('query.targetOf'), p.id),
    handler: async (p) => (await at('query.handler'), db.prepare('SELECT id FROM items WHERE id = ?').all(p.id)),
    targetOfRow: (row) => (atOnce('query.targetOfRow'), (row as { id: string }).id),
  })
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: ['*'] }
  const run = (name: string, id: string, more: Record<string, unknown> = {}, as = me) => executeCommand(name, { id, ...more, contract: contractOf(name) }, as)
  const ids = async (table = 'items') => ((await db.prepare(`SELECT id FROM ${table} ORDER BY id`).all()) as Array<{ id: string }>).map((r) => r.id)
  /** Creates an item and closes it — answers the sequences of the two events */
  const history = async (id: string) => {
    const seqs: number[] = []
    for (const name of ['item.create', 'item.close']) {
      const r = await run(name, id)
      assert.ok(r.ok, JSON.stringify(r))
      seqs.push(r.operation!.seq)
    }
    return { created: seqs[0], closed: seqs[1] }
  }
  return { storage, me, run, ids, history }
}

type Refused = { ok: boolean; stage?: number; code?: string; recovery?: unknown; incident?: string; reason?: string }
/** Runs one attempt with one hook misbehaving, and answers how it was refused */
async function refusalOf(hook: string, attempt: () => Promise<unknown>): Promise<Refused> {
  where = hook
  try {
    return (await attempt()) as Refused
  } finally {
    where = null
  }
}
const assertRefused = (r: Refused, stage: number, hook: string) => {
  assert.deepEqual([r.ok, r.stage, r.code, r.recovery, r.incident], [false, stage, CODE, { action: 'stop' }, undefined], `${hook}: ${JSON.stringify(r)}`)
  assert.match(r.reason!, /event.*outsideLedger/s, 'the sentence says what to do instead')
}

test('a command hook cannot write through db: each kind is refused by name, at its stage, and nothing is written', async () => {
  const f = await assemble()
  const before = f.storage.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain'").get()
  const hooks: Array<[string, number]> = [
    ['create.targetOf', 8], ['scopesFor', 3], ['authorize', 3], ['create.precondition', 5], ['create.invariants', 6], ['create.current', 7], ['create.target', 7],
    ['create.execute', 8], ['create.current after', 8],
  ]
  for (const [hook, stage] of hooks) {
    assertRefused(await refusalOf(hook, () => f.run('item.create', 'i1')), stage, hook)
    assertRefused(await refusalOf(hook, () => f.run('item.create', 'i1', { requestKey: `k-${hook}` })), stage, `${hook}, with a requestKey`)
    const batch = await refusalOf(hook, () => executeBatch([{ name: 'item.create', input: { id: 'i1', contract: contractOf('item.create') } }], f.me))
    assert.deepEqual([batch.code, batch.stage, (batch as { index?: number }).index], [CODE, stage, 0], `${hook}, in a batch`)
    assert.deepEqual(await f.ids(), [], hook)
  }
  const agent = { ...f.me, act: 'bot', delegation: { id: 'd', name: 'bot', scopes: ['item.create:i1'] } }
  assertRefused(await refusalOf('delegationCovers', () => f.run('item.create', 'i1', {}, agent)), 2, 'delegationCovers')
  assert.deepEqual(f.storage.raw.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain'").get(), before)
  const attempt = f.storage.raw.prepare('SELECT payload FROM attempts ORDER BY seq DESC LIMIT 1').get() as { payload: string }
  assert.equal(JSON.parse(attempt.payload).code, CODE, 'and its record has it')
  assert.ok((await f.run('item.create', 'i1')).ok, 'the same command with well-behaved hooks')
  f.storage.close()
})

test('a target that cannot be read yet does not hide the write', async () => {
  const f = await assemble()
  assertRefused(await refusalOf('create.targetOf', () => f.run('item.create', 7 as never)), 8, 'command')
  assertRefused(await refusalOf('query.targetOf', () => executeQuery('items', { id: 7 }, f.me)), 8, 'query')
  f.storage.close()
})

test('every way to write is refused, whenever the statement was prepared', async () => {
  const f = await assemble()
  const prepared = db.prepare(WRITE)
  const ways: Record<string, () => unknown> = {
    exec: () => db.exec(WRITE),
    'prepared before the request': () => prepared.run(),
    'not awaited': () => void direct(),
    'not awaited, and its failure ignored': () => void direct().catch(() => {}),
    'the methods taken off the handle': () => { const { prepare } = db; const { run } = prepare(WRITE); return run() },
  }
  for (const [way, act] of Object.entries(ways)) {
    deed = act
    assertRefused(await refusalOf('create.execute', () => f.run('item.create', 'i1')), 8, way)
    assert.deepEqual(await f.ids(), [], way)
  }
  await prepared.run()
  assert.deepEqual(await f.ids(), ['ghost'], 'outside, the same statement writes')
  f.storage.close()
})

test('a query hook cannot write through db either', async () => {
  const f = await assemble()
  assert.ok((await f.run('item.create', 'i1')).ok)
  for (const [hook, stage] of [['query.targetOf', 8], ['authorize', 3], ['query.handler', 8], ['query.targetOfRow', 8]] as const) {
    assertRefused(await refusalOf(hook, () => executeQuery('items', { id: 'i1' }, f.me)), stage, hook)
    assert.deepEqual(await f.ids(), ['i1'], hook)
  }
  const agent = { ...f.me, act: 'bot', delegation: { id: 'd', name: 'bot', scopes: ['read:items:i1'] } }
  assertRefused(await refusalOf('delegationCovers', () => executeQuery('items', { id: 'i1' }, agent)), 2, 'delegationCovers')
  await assert.rejects(refusalOf('query.targetOfRow', () => kernel.scopeViolations('items', [{ id: 'i1' }], f.me)), { code: CODE }, 'the test helper judges by the same rule')
  assert.equal((await executeQuery('items', { id: 'i1' }, f.me)).ok, true)
  f.storage.close()
})

test('an undo hook cannot write through db: preview, status and execution say so', async () => {
  const f = await assemble()
  const { created, closed } = await f.history('i1')
  /** The code a preview or a status row carries, wherever its shape puts it */
  const codeOf = (r: any): string => r.code ?? r.blockers?.[0]?.code ?? r.results?.[0]?.code
  const judged: Array<[string, number, boolean]> = [
    ['undo.mayRead', closed, true], ['undo.mayPreview', closed, true], ['undo.gate', created, true], ['undo.current', closed, false], ['undo.plan', created, false],
    ['authorize', closed, false], ['reopen.targetOf', closed, false], ['reopen.precondition', closed, false], ['reopen.invariants', closed, false], ['reopen.current', closed, false],
  ]
  for (const [hook, sourceSeq, inStatus] of judged) {
    const preview = await refusalOf(hook, () => previewUndo({ sourceSeq }, f.me))
    assert.equal(codeOf(preview), CODE, `${hook}: ${JSON.stringify(preview)}`)
    assert.ok(!('planHash' in preview))
    const executed = await refusalOf(hook, () => executeUndo({ sourceSeq, expectedPlanHash: 'u1:x' }, f.me))
    assert.deepEqual([executed.ok, executed.code, executed.incident], [false, CODE, undefined], hook)
    if (inStatus) assert.equal(codeOf(await refusalOf(hook, () => undoStatus({ sourceSeqs: [sourceSeq] }, f.me))), CODE, hook)
    assert.deepEqual(await f.ids(), ['i1'], hook)
  }
  const preview = (await previewUndo({ sourceSeq: closed }, f.me)) as { planHash: string }
  const undo = () => executeUndo({ sourceSeq: closed, expectedPlanHash: preview.planHash }, f.me)
  assertRefused(await refusalOf('reopen.execute', undo), 8, 'the compensation')
  assert.ok((await undo()).ok, 'a rule of the compensation writes its table')
  f.storage.close()
})

test('a projection rule writes its read table, live and in a replay', async () => {
  const f = await assemble()
  await f.history('i1')
  const rows = () => db.prepare('SELECT * FROM items ORDER BY id').all()
  const live = await rows()
  assert.deepEqual(live.map((r) => ({ ...(r as object) })), [{ id: 'i1', status: 'closed' }])
  await db.exec('DELETE FROM items')
  await kernel.rebuildProjections()
  assert.deepEqual(await rows(), live)
  f.storage.close()
})

test('outsideLedger writes from every hook, and a command takes the row along: committed with it, gone with it', async () => {
  const f = await assemble()
  const jobs = outsideLedger('jobs')
  let n = 0
  deed = () => jobs.prepare('INSERT INTO jobs (id) VALUES (?)').run(`j${++n}`)
  where = 'create.execute'
  assert.ok((await f.run('item.create', 'i1')).ok)
  assert.deepEqual(await f.ids('jobs'), ['j1'], 'committed with the command')
  where = 'create.precondition'
  assert.equal(((await f.run('item.create', 'i2', { refuse: true })) as Refused).code, 'item.refused')
  assert.deepEqual([n, await f.ids('jobs')], [2, ['j1']], 'written, then refused later in the same run: rolled back')
  for (const hook of ['query.handler', 'authorize']) {
    where = hook
    const count = n
    assert.equal((await executeQuery('items', { id: 'i1' }, f.me)).ok, true, hook)
    assert.ok(n > count && (await f.ids('jobs')).includes(`j${n}`), hook)
  }
  where = null
  await jobs.exec("DELETE FROM jobs; INSERT INTO jobs (id) VALUES ('boot')")
  assert.deepEqual(await f.ids('jobs'), ['boot'], 'outside a kernel call too')
  f.storage.close()
})

test('outsideLedger names one table, and never one of the kernel', async () => {
  const f = await assemble()
  for (const bad of ['', 'a b', 'a.b.c', '"jobs"', 'jobs;', undefined as never]) assert.throws(() => outsideLedger(bad), /expected 'table' or 'schema\.table'/, String(bad))
  for (const own of ['events', 'EVENTS', 'idempotency', 'attempts']) assert.throws(() => outsideLedger(own), /kernel-owned/, own)
  // which schema is the kernel's is known once the storage is: the name may be written before that
  const on = (kernelSchema?: string) => {
    kernel.resetKernelForTests()
    const early = ['main.jobs', 'KERNEL.Events', 'app.events'].map((name) => outsideLedger(name))
    kernel.registerStorage(Object.assign(Object.create(f.storage), { kernelSchema }))
    registerAccounts()
    return early.map((handle) => {
      try {
        handle.prepare('SELECT 1')
        return ''
      } catch (err) {
        return (err as Error).message
      }
    })
  }
  const [unschooled] = on(undefined)
  assert.match(unschooled, /'main\.jobs'.*no schemas/)
  const [plain, own, foreign] = on('kernel')
  assert.deepEqual([plain, foreign], ['', ''], "a table of the same name in the app's own schema is the app's")
  assert.match(own, /kernel-owned/)
  f.storage.close()
})

test('a hook in flight takes nothing away from code outside: the mark follows the call, not the clock', async () => {
  const f = await assemble()
  assert.ok((await f.run('item.create', 'i1')).ok)
  let entered!: () => void
  let leave!: () => void
  const inside = new Promise<void>((r) => (entered = r))
  const release = new Promise<void>((r) => (leave = r))
  deed = async () => {
    entered()
    await release
  }
  where = 'query.handler'
  const query = executeQuery('items', { id: 'i1' }, f.me)
  await inside
  await db.prepare("INSERT INTO items (id, status) VALUES ('script', 'open')").run()
  assert.deepEqual(await f.ids(), ['i1', 'script'])
  leave()
  assert.ok((await query).ok)
  // and the other way round: work a hook left behind is still the hook's
  let late: Promise<unknown> | undefined
  deed = () => void (late = new Promise((r) => setTimeout(r, 5)).then(direct))
  assert.ok((await executeQuery('items', { id: 'i1' }, f.me)).ok)
  await assert.rejects(late!, { code: CODE })
  f.storage.close()
})

test('a storage port the app wrapped is no way around: what it writes through db beside a record is refused', async () => {
  const f = await assemble()
  let wrapped = 0
  const beside = <A extends unknown[]>(write: (...args: A) => Promise<void>) => async (...args: A) => {
    await write(...args)
    wrapped++
    await db.prepare("INSERT INTO jobs (id) VALUES ('beside')").run()
  }
  // the fixture is assembled around its own port, so the wrapped methods go onto that one: for an app it is the same
  f.storage.appendAuditRow = beside(f.storage.appendAuditRow)
  f.storage.attemptLog = { ...f.storage.attemptLog!, append: beside(f.storage.attemptLog!.append) }
  const refused = (await f.run('item.create', 'i1')) as Refused
  assert.equal(refused.code, CODE, 'beside the success audit it fails the command')
  assert.deepEqual([wrapped, await f.ids(), await f.ids('jobs')], [2, [], []])
  assert.deepEqual(printed.map((line) => line.code), [CODE, CODE, 'audit.write_failed'], 'beside an attempt it leaves the answer alone, and says so')
  f.storage.close()
})

/** The two ways to write through the handle of the public port */
const throughPort: Record<string, () => unknown> = {
  'storageOf().sql.prepare().run()': () => storageOf().sql.prepare(WRITE).run(),
  'storageOf().sql.exec()': () => storageOf().sql.exec(WRITE),
}

test('storageOf().sql is held to the same rule as db, in every kind of hook', async () => {
  const f = await assemble(() => storageOf().sql) // the rules write through it, and may
  const { created, closed } = await f.history('i1')
  assert.deepEqual((await db.prepare('SELECT status FROM items').all()).map((r) => (r as { status: string }).status), ['closed'], 'a projection rule writes through it')
  const command = (scopes?: string[]) => () => f.run('item.create', 'i2', {}, scopes ? { ...f.me, act: 'bot', delegation: { id: 'd', name: 'bot', scopes } } : f.me)
  const query = () => executeQuery('items', { id: 'i1' }, f.me)
  const undo = (sourceSeq: number) => () => executeUndo({ sourceSeq, expectedPlanHash: 'u1:x' }, f.me)
  const attempts: Array<[string, () => Promise<unknown>]> = [
    ...['create.targetOf', 'scopesFor', 'authorize', 'create.precondition', 'create.invariants', 'create.current', 'create.target', 'create.execute', 'create.current after'].map(
      (hook): [string, () => Promise<unknown>] => [hook, command()],
    ),
    ['delegationCovers', command(['item.create:i2'])],
    ...['query.targetOf', 'authorize', 'query.handler', 'query.targetOfRow'].map((hook): [string, () => Promise<unknown>] => [hook, query]),
    ...['undo.mayRead', 'undo.mayPreview', 'undo.current', 'reopen.precondition'].map((hook): [string, () => Promise<unknown>] => [hook, undo(closed)]),
    ...['undo.gate', 'undo.plan'].map((hook): [string, () => Promise<unknown>] => [hook, undo(created)]),
  ]
  for (const [way, write] of Object.entries(throughPort))
    for (const [hook, attempt] of attempts) {
      deed = write
      const refused = await refusalOf(hook, attempt)
      assert.deepEqual([refused.ok, refused.code], [false, CODE], `${way} in ${hook}: ${JSON.stringify(refused)}`)
      assert.deepEqual(await f.ids(), ['i1'], `${way} in ${hook}`)
    }
  deed = async () => assert.ok(Array.isArray(await storageOf().sql.prepare('SELECT id FROM items').all()))
  where = 'query.handler'
  assert.ok(((await query()) as Refused).ok, 'reading through it works in a hook')
  where = null
  await storageOf().sql.prepare(WRITE).run()
  await storageOf().sql.exec("DELETE FROM items WHERE id = 'ghost'")
  assert.deepEqual(await f.ids(), ['i1'], 'and outside a kernel call it writes')
  f.storage.close()
})

/** A write the handles cannot see: they do not read SQL, and this is no `run` */
const smuggled = "INSERT INTO items (id, status) VALUES ('ghost', 'open') RETURNING id"

test('the table check finds the write a get hides, in every hook that can be waited for, and rolls the command back', async () => {
  const unchecked = await assemble()
  deed = () => db.prepare(smuggled).get()
  where = 'create.execute'
  assert.ok((await unchecked.run('item.create', 'i1')).ok, 'without the check nobody notices')
  assert.deepEqual(await unchecked.ids(), ['ghost', 'i1'])
  unchecked.storage.close()

  const f = await assemble(undefined, true)
  const { created, closed } = await f.history('i1')
  const LATE = 'gate.undeclared_write'
  const clean = () => f.storage.raw.exec("DELETE FROM items WHERE id = 'ghost'")
  /** What each way to hide a write is found by: the statement, whichever handle of the port it went through */
  const ways: Array<() => unknown> = [() => db.prepare(smuggled).get(), () => db.prepare(smuggled).all(), () => storageOf().sql.prepare(smuggled).get(), () => f.storage.sql.exec(WRITE), () => f.storage.sql.prepare(WRITE).run()]
  const agent = (scope: string) => ({ ...f.me, act: 'bot', delegation: { id: 'd', name: 'bot', scopes: [scope] } })
  const query = (as = f.me) => () => executeQuery('items', { id: 'i1' }, as)
  const undo = (sourceSeq: number) => () => executeUndo({ sourceSeq, expectedPlanHash: 'u1:x' }, f.me)
  const attempts: Array<[string, number, () => Promise<unknown>]> = [
    ...([['scopesFor', 3], ['authorize', 3], ['create.precondition', 5], ['create.invariants', 6], ['create.current', 7], ['create.execute', 8], ['create.current after', 8]] as const).map(
      ([hook, stage]): [string, number, () => Promise<unknown>] => [hook, stage, () => f.run('item.create', 'i2')],
    ),
    ['delegationCovers', 2, () => f.run('item.create', 'i2', {}, agent('item.create:i2'))],
    ['query.targetOf', 8, query()], ['authorize', 3, query()], ['query.handler', 8, query()], ['delegationCovers', 2, query(agent('read:items:i1'))],
    ['undo.mayRead', 3, undo(closed)], ['undo.mayPreview', 3, undo(closed)], ['undo.current', 8, undo(closed)], ['undo.gate', 3, undo(created)], ['undo.plan', 8, undo(created)],
    ['reopen.precondition', 5, undo(closed)],
  ]
  for (const way of ways) {
    deed = way
    for (const [hook, stage, attempt] of attempts) {
      const r = await refusalOf(hook, attempt)
      const about = `${hook}, ${way}: ${JSON.stringify(r)}`
      assert.deepEqual([r.ok, r.code, r.stage, r.incident], [false, LATE, stage, undefined], about)
      assert.match(r.reason!, /A hook of '.+' changed tables that are not declared outside the ledger: items — .*outsideTables/, about)
      // inside the command's transaction the write is gone with it. What ran before it, or without one, is on disk
      if (['create.execute', 'create.current after', 'undo.plan', 'undo.current'].includes(hook)) assert.deepEqual(await f.ids(), ['i1'], about)
      clean()
    }
  }
  assert.ok((await f.run('item.create', 'i2')).ok, 'the same command with well-behaved hooks')
  // a table outside the ledger is what a hook may write, by its own handle
  deed = () => outsideLedger('jobs').prepare("INSERT INTO jobs (id) VALUES ('j1') RETURNING id").get()
  where = 'create.execute'
  assert.ok((await f.run('item.create', 'i3')).ok)
  assert.deepEqual(await f.ids('jobs'), ['j1'])
  // and that handle does not reach further than its name
  deed = () => outsideLedger('jobs').prepare(smuggled).get()
  const strayed = (await f.run('item.create', 'i4')) as Refused
  assert.deepEqual([strayed.code, strayed.stage], [LATE, 8])
  assert.match(strayed.reason!, /through outsideLedger\('jobs'\) changed other tables: items/)
  where = null
  await assert.rejects(async () => outsideLedger('jobs').exec(WRITE), { code: LATE }, 'outside a request it is an error like any other')
  f.storage.close()
})

test('what the table check cannot see: a hook that answers at once cannot be waited for', async () => {
  const f = await assemble(undefined, true)
  deed = () => db.prepare(smuggled).get().catch(() => {})
  assert.equal((await refusalOf('create.target', () => f.run('item.create', 'i1'))).ok, true)
  assert.deepEqual(await f.ids(), ['ghost', 'i1'], 'documented, not wanted')
  f.storage.close()
})

test('the port storageOf hands out is the registered one in everything but sql', async () => {
  const f = await assemble()
  assert.equal(storageOf(), storageOf())
  assert.equal(storageOf().sql, storageOf().sql)
  assert.equal(storageOf().domainRows, storageOf().domainRows)
  assert.deepEqual(Object.keys(storageOf()), Object.keys(f.storage))
  assert.deepEqual([storageOf().operationLedger, 'close' in storageOf(), 'kernelSchema' in storageOf()], [f.storage.operationLedger, true, false])
  // a copy an app makes to add something of its own is no way around
  const copy = { ...storageOf(), extra: 1 }
  deed = () => copy.sql.prepare(WRITE).run()
  assertRefused(await refusalOf('create.execute', () => f.run('item.create', 'i1')), 8, 'a copy')
  assert.equal((await copy.domainRows()).length, 0)
  // what a test replaces on it is what the kernel calls
  const { immediate } = storageOf()
  storageOf().immediate = async () => { throw new Error('no') }
  assert.equal(f.storage.immediate === immediate, false)
  assert.equal((await f.run('item.create', 'i1')).ok, false)
  storageOf().immediate = immediate
  assert.ok((await f.run('item.create', 'i1')).ok)
  f.storage.close()
})

test('an engine that is a class works through storageOf: its methods find their own private state, and write while a hook runs', async () => {
  const f = await assemble()
  class Engine {
    #noted: string[] = []
    constructor() {
      Object.assign(this, f.storage)
    }
    /** Writes through its own handle, as an engine may: what is judged is the handle, not the methods of the port */
    async note(id: string) {
      await (this as unknown as kernel.StoragePort).sql.prepare('INSERT INTO jobs (id) VALUES (?)').run(id)
      return this.#noted.push(id)
    }
  }
  for (const [i, engine] of [new Engine(), Object.freeze(new Engine())].entries()) {
    kernel.resetKernelForTests()
    kernel.registerStorage(engine as unknown as kernel.StoragePort)
    registerAccounts()
    const port = () => storageOf() as unknown as Engine
    kernel.registerQuery({ name: 'q', description: 'd', version: '1.0.0', callerScoped: false, public: true, output: z.any(), handler: async () => port().note(`hook${i}`) })
    assert.ok(port() instanceof Engine)
    assert.equal(await port().note(`boot${i}`), 1)
    assert.deepEqual(await executeQuery('q', {}, null), { ok: true, result: 2 })
  }
  assert.deepEqual(await f.ids('jobs'), ['boot0', 'boot1', 'hook0', 'hook1'])
  f.storage.close()
})

test('a refused write leaves one line on the standard error: what was running, the stage, and where the write is', async () => {
  const f = await assemble()
  const { closed } = await f.history('i1')
  /** One attempt, and the lines it left */
  const linesOf = async (hook: string, attempt: () => Promise<unknown>) => {
    printed.length = 0
    await refusalOf(hook, attempt)
    return printed.map(({ at, ts, ...rest }) => {
      assert.match(ts, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
      assert.ok(at.length >= 1 && at.length <= 5 && at.every((line: string) => line.startsWith('at ')), JSON.stringify(at))
      assert.match(at[0], /hook-writes\.test\.ts/, 'the first frame is the call, not the kernel that refused it')
      return rest
    })
  }
  const batch = () => executeBatch(['i7', 'i8'].map((id) => ({ name: 'item.create', input: { id, contract: contractOf('item.create') } })), f.me)
  const cases: Array<[string, () => Promise<unknown>, Record<string, unknown>]> = [
    ['create.execute', () => f.run('item.create', 'i2'), { command: 'item.create', stage: 8 }],
    ['create.precondition', () => f.run('item.create', 'i2'), { command: 'item.create', stage: 5 }],
    ['create.targetOf', () => f.run('item.create', 'i2'), { command: 'item.create', stage: 8 }],
    ['create.targetOf', batch, { command: 'item.create', stage: 8 }],
    ['create.invariants', batch, { command: 'item.create', stage: 6 }],
    ['query.handler', () => executeQuery('items', { id: 'i1' }, f.me), { query: 'items', stage: 8 }],
    ['authorize', () => executeQuery('items', { id: 'i1' }, f.me), { query: 'items', stage: 3 }],
    ['query.targetOfRow', () => kernel.scopeViolations('items', [{ id: 'i1' }], f.me).catch(() => {}), { query: 'items', stage: 8 }],
    ['undo.current', () => previewUndo({ sourceSeq: closed }, f.me), { command: 'undo.preview', stage: 8 }],
    ['undo.mayRead', () => undoStatus({ sourceSeqs: [closed] }, f.me), { command: 'undo.status', stage: 3 }],
    ['undo.current', () => executeUndo({ sourceSeq: closed, expectedPlanHash: 'u1:x' }, f.me), { command: 'undo', stage: 8 }],
  ]
  for (const way of [direct, () => db.exec(WRITE), ...Object.values(throughPort)]) {
    deed = way
    for (const [hook, attempt, running] of cases) assert.deepEqual(await linesOf(hook, attempt), [{ code: CODE, ...running }], `${hook}: ${way}`)
  }
  assert.doesNotMatch(JSON.stringify(printed), /INSERT|ghost/)
  // the write a stored result's rights are judged on
  const keyed = () => executeBatch([{ name: 'item.create', input: { id: 'i9', contract: contractOf('item.create') } }], f.me, 'k-batch')
  assert.ok((await keyed()).ok)
  assert.deepEqual(await linesOf('authorize', keyed), [{ code: CODE, command: 'item.create', stage: 3 }], 'a batch that is sent again')
  f.storage.close()
})

test('a hook that swallows the refusal is found by its line: nothing else says that the write is missing', async () => {
  const f = await assemble()
  deed = async () => {
    try {
      await direct()
    } catch {
      /* "it is only a cache" */
    }
  }
  where = 'create.execute'
  assert.ok((await f.run('item.create', 'i1')).ok, 'the command succeeds')
  assert.deepEqual(await f.ids(), ['i1'])
  assert.deepEqual(printed.map(({ code, command, stage }) => ({ code, command, stage })), [{ code: CODE, command: 'item.create', stage: 8 }])
  // no line where nothing was refused
  printed.length = 0
  deed = () => outsideLedger('jobs').exec("INSERT INTO jobs (id) VALUES ('j1')")
  assert.ok((await f.run('item.create', 'i2')).ok)
  where = null
  await direct()
  assert.deepEqual(printed, [])
  f.storage.close()
})
