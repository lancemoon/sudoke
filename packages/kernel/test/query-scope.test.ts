/**
 * Reading under a delegation, and reading one target (I5 · I10) — what a delegation says about reads is judged like
 * what it says about writes: nothing is granted that is not written down, a target is judged before the handler runs,
 * the rows that come back are held to the same range, and the catalog lists exactly what can be called.
 *
 * The domain is a chain of stores: seats belong to a store, a notice belongs to none.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { z } from 'zod'
import {
  allErrorCodes, buildCatalogDocument, catalogConsistencyErrors, commandAccessOf, commandRevisionOf, executeCommand,
  executeQuery, GateError, loadIdentity, lookupCommand, lookupQuery, PROTOCOL_VERSION, queryAccessOf,
  queryAccessRefusalOf, queryRevisionOf, registerAppPolicy, registerCommand, registerErrorCodes, registerQuery, registerRoles, registerStorage,
  registerTransitionMachine, resetKernelForTests, scopeViolations, sealRegistries, visibleQueriesFor,
  type Identity, type QueryDefinition,
} from '../src/index.js'
import { defaultKernelState } from '../src/state.js'
import { memoryStorage } from './memory-storage.js'
import { registerAccounts } from './accounts.js'
import { assembleStores as assemble, command, query, SEATS, type Seat } from './store-fixture.js'

/** 'ok', or the code of the refusal */
const read = async (name: string, params: Record<string, unknown>, me: Identity | null): Promise<string> => {
  const r = await executeQuery(name, params, me)
  return r.ok ? 'ok' : r.code
}
const DENIED = 'query.delegation_denied'

test('1 — an entry for a command grants no read, whether the query has a scope or not', async () => {
  const f = await assemble()
  const agent = f.agent(['seat.book:T1'])
  const refused = await executeQuery('notices', {}, agent)
  assert.deepEqual(
    [await read('seats', { store: 'T1' }, agent), await read('seats', {}, agent), await read('notices', {}, agent)],
    [DENIED, DENIED, DENIED],
  )
  assert.ok(!refused.ok)
  assert.deepEqual([refused.stage, refused.stageName, refused.recovery], [2, 'delegation', { action: 'stop' }])
  assert.equal(await read('notices', {}, f.agent(['notice.post', 'notices'])), DENIED, 'a bare name is a command, even when a query has it')
  assert.equal(f.frames.length, 0, 'no handler ran')
})

test('2 — a delegation without entries reads nothing', async () => {
  const f = await assemble()
  assert.deepEqual([await read('seats', { store: 'T1' }, f.agent([])), await read('notices', {}, f.agent([]))], [DENIED, DENIED])
  assert.equal(await read('ping', {}, f.agent([])), 'ok', 'a public query asks nobody who they are')
})

test('3 — read:query:target allows that query for that target, and nothing else', async () => {
  const f = await assemble()
  const agent = f.agent(['read:seats:T1'])
  assert.equal(await read('seats', { store: 'T1' }, agent), 'ok')
  assert.equal(await read('seats', { store: 'T2' }, agent), DENIED)
  assert.equal(await read('seat', { id: 's1' }, agent), DENIED, 'another query')
  assert.equal(await read('notices', {}, agent), DENIED)
  assert.equal(await read('notices', {}, f.agent(['read:notices:T1'])), DENIED, 'a target cannot be proven for a query without a scope')
  assert.equal(await read('notices', {}, f.agent(['read:notices'])), 'ok')
  for (const near of ['read', 'read:', 'read:seat', 'Read:seats', 'read:seatsx', ':T1']) assert.equal(await read('seats', { store: 'T1' }, f.agent([near])), DENIED, near)
})

test('3b — a read entry runs no command, and a target may hold colons', async () => {
  const f = await assemble()
  const write = async (me: Identity) =>
    executeCommand('seat.book', { store: 'T1', dryRun: true, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('seat.book'), protocolVersion: PROTOCOL_VERSION } }, me)
  const refused = await write(f.agent(['read:*', 'read:seat.book', 'read:*:T1']))
  assert.equal(!refused.ok && refused.code, 'gate.delegation_denied')
  assert.equal(commandAccessOf(lookupCommand('seat.book')!, f.agent(['read:*'])).visible, false)
  assert.deepEqual(queryAccessOf(lookupQuery('seats')!, f.agent(['read:seats:region:north'])), { visible: true, restriction: { type: 'delegation-targets', targets: ['region:north'] } })
})

test('4 — read:*:target allows every query with a scope for that target, and none without', async () => {
  const f = await assemble()
  const agent = f.agent(['read:*:T1'])
  assert.deepEqual([await read('seats', { store: 'T1' }, agent), await read('seat', { id: 's1' }, agent)], ['ok', 'ok'])
  assert.deepEqual([await read('seats', { store: 'T2' }, agent), await read('seat', { id: 's3' }, agent)], [DENIED, DENIED], 'a target that was looked up is judged as well')
  assert.equal(await read('notices', {}, agent), DENIED)
})

test('5 — the wide entries: read:*, * and *:target', async () => {
  const f = await assemble()
  for (const wide of ['read:*', '*']) {
    const agent = f.agent([wide])
    assert.deepEqual([await read('seats', { store: 'T3' }, agent), await read('seat', { id: 's3' }, agent), await read('notices', {}, agent)], ['ok', 'ok', 'ok'], wide)
    assert.equal(await read('seats', { store: 'T3' }, f.agent([wide], f.clerk)), 'store.not_yours', `${wide} is still the rights of the person behind it`)
  }
  const one = f.agent(['*:T1'])
  assert.deepEqual([await read('seats', { store: 'T1' }, one), await read('seats', { store: 'T2' }, one), await read('notices', {}, one)], ['ok', DENIED, DENIED])
})

test('6 — a call without a target: the handler must have promised to filter, and is told to what', async () => {
  const f = await assemble()
  const agent = f.agent(['read:*:T1', 'read:seats:T2'])
  const unnamed = await executeQuery('seat', { id: 'nowhere' }, agent)
  assert.ok(!unnamed.ok)
  assert.equal(unnamed.code, DENIED)
  assert.match(unnamed.reason, /target/, 'the sentence says that a target is missing')

  const listed = await executeQuery('seats', {}, agent)
  assert.deepEqual(listed, { ok: true, result: SEATS.filter((s) => ['T1', 'T2'].includes(s.store)) })
  assert.deepEqual(f.frames.at(-1), { delegationTargets: ['T1', 'T2'] })
  await executeQuery('seats', { store: 'T1' }, agent)
  assert.deepEqual(f.frames.at(-1), { target: 'T1', delegationTargets: ['T1', 'T2'] })
  // an entry without a target lifts the limit, and a person has none
  for (const me of [f.agent(['read:seats:T1', 'read:*']), f.boss]) {
    await executeQuery('seats', {}, me)
    assert.deepEqual(f.frames.at(-1), {})
  }
  assert.throws(() => (f.frames[0]!.delegationTargets as string[]).push('T3'), TypeError, 'a handler cannot widen what its rows are held to')
})

test('7 — a person is judged by the app policy, with a target and without', async () => {
  const f = await assemble()
  assert.equal(await read('seats', { store: 'T1' }, f.clerk), 'ok')
  const refused = await executeQuery('seats', { store: 'T3' }, f.clerk)
  assert.deepEqual(refused, { ok: false, stage: 3, stageName: 'policy', reason: 'Not your store', code: 'store.not_yours', recovery: { action: 'stop' } })
  assert.equal(await read('seat', { id: 's4' }, f.clerk), 'store.not_yours', 'found through the seat')
  assert.deepEqual(await executeQuery('seats', {}, f.clerk), { ok: true, result: SEATS.slice(0, 3) }, 'the policy reads "no target" as the whole range')
  assert.equal(await read('takings', {}, f.clerk), 'store.pick_one', 'or refuses it')
  assert.equal(await read('takings', { store: 'T1' }, f.clerk), 'ok')
  f.asked.length = 0
  await executeQuery('notices', {}, f.clerk)
  assert.deepEqual(f.asked, [], 'a query without a scope asks the policy nothing')
})

test('8 — refusals answer in the order of the stages: 2, then 3, then 4', async () => {
  let looked = 0
  const f = await assemble(() => {
    registerQuery({
      ...query, name: 'strict', description: 'Strict', scope: 'store', allowedRoles: ['boss'], params: { at: z.object({ store: z.string() }), n: z.coerce.number() },
      targetOf: (p) => { looked++; return (p as unknown as { at: { store: string } }).at.store }, handler: async () => 1,
    })
  })
  const at = { store: 'T1' }
  assert.equal(await read('strict', { at, n: 'x' }, f.agent([], f.clerk)), DENIED, 'delegation before role and parameters')
  assert.equal(await read('strict', { at: { store: 'T2' }, n: 'x' }, f.agent(['read:strict:T1'], f.clerk)), DENIED, 'also when only the target is outside')
  looked = 0
  assert.equal(await read('strict', { at, n: 'x' }, f.clerk), 'query.role_denied', 'role before parameters')
  assert.equal(looked, 0, 'nothing is looked up for a role that may not ask')
  assert.equal(await read('strict', { at, n: 'x' }, f.boss), 'query.params_invalid')
  assert.equal(await read('strict', {}, f.boss), 'query.params_invalid', 'an extractor that trips over unreadable parameters means no target')
  assert.equal(await read('strict', { at, n: '1' }, f.agent(['read:strict:T1'])), 'ok')
  assert.equal(await read('seat', { id: ' s1 ' }, f.agent(['read:seat:T1'])), 'ok', 'the target comes from the parameters as the contract reads them')
})

test('8b — an extractor that refuses is heard, one that fails is a defect', async (t) => {
  const f = await assemble(() => {
    registerQuery({ ...query, name: 'known', description: 'd', scope: 'store', targetOf: async () => { throw new GateError(5, 'precondition', 'No such seat', { code: 'seat.not_found' }) }, handler: async () => 1 })
    registerQuery({ ...query, name: 'broken', description: 'd', scope: 'store', targetOf: async () => { throw new Error('secret text') }, handler: async () => 1 })
  })
  assert.deepEqual(await executeQuery('known', {}, f.boss), { ok: false, stage: 5, stageName: 'precondition', reason: 'No such seat', code: 'seat.not_found', recovery: { action: 'fix_input' } })
  t.mock.method(console, 'error', () => {})
  const failed = await executeQuery('broken', {}, f.boss)
  assert.ok(!failed.ok)
  assert.equal(failed.code, 'query.execution_failed')
  assert.ok(failed.incident && !JSON.stringify(failed).includes('secret text'))
})

test('9 — a row outside the range takes the whole answer back', async (t) => {
  const printed = t.mock.method(console, 'error', () => {})
  let rows: unknown = SEATS
  const f = await assemble(() => {
    registerQuery({
      ...query, name: 'leaky', description: 'Forgets to filter', clientScoped: true, scope: 'store', params: { store: z.string().optional() },
      targetOf: (p) => p.store, targetOfRow: (row) => (row as Seat).store, handler: async () => rows,
    })
  })
  const refused = await executeQuery('leaky', {}, f.agent(['read:leaky:T1']))
  assert.ok(!refused.ok)
  assert.deepEqual([refused.code, refused.stage, refused.recovery], ['query.scope_violation', 8, { action: 'stop' }])
  assert.ok(!('result' in refused) && !/T2|T3|s3/.test(JSON.stringify(refused)), 'nothing of the rows is told')
  const lines = printed.mock.calls.map((c) => JSON.parse(String(c.arguments[0])))
  assert.deepEqual(lines, [{ code: 'query.scope_violation', query: 'leaky', ts: lines[0]?.ts }], 'the operator hears of the defect: the name of the query, nothing of its rows')
  assert.match(lines[0].ts, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  assert.equal(await read('leaky', { store: 'T1' }, f.agent(['read:leaky:T1'])), 'query.scope_violation', 'a named target does not excuse the other rows')
  assert.equal(await read('leaky', {}, f.clerk), 'query.scope_violation', 'a person is held to the policy')
  f.asked.length = 0
  assert.equal(await read('leaky', { store: 'T1' }, f.boss), 'ok')
  assert.deepEqual(f.asked, ['store:T1', 'store:T2', 'store:T3'], 'each target once per call, the one named in the call included')

  // a single row is judged like a list of one; no row is nothing to judge
  rows = SEATS[2]
  assert.equal(await read('leaky', {}, f.agent(['read:leaky:T1'])), 'query.scope_violation')
  rows = null
  assert.equal(await read('leaky', {}, f.agent(['read:leaky:T1'])), 'ok')
  // a row that names no target cannot be proven to be inside
  rows = [{ id: 's9' }]
  f.asked.length = 0
  assert.equal(await read('leaky', {}, f.agent(['read:leaky:T1'])), 'query.scope_violation')
  assert.deepEqual([await read('leaky', {}, f.clerk), f.asked], ['ok', ['store:undefined', 'store:undefined']], 'only the calls themselves were judged')
})

test('9b — scopeViolations gives a test the same verdict in words', async () => {
  const f = await assemble()
  const agent = f.agent(['read:seats:T1'])
  assert.deepEqual(await scopeViolations('seats', SEATS.slice(0, 2), agent), [])
  const found = await scopeViolations('seats', [...SEATS, { id: 's9' }], agent)
  assert.equal(found.length, 3)
  assert.match(found[0], /T2/)
  assert.match(found[1], /T3/)
  assert.deepEqual((await scopeViolations('seats', SEATS, f.clerk)).length, 1)
  assert.equal((await scopeViolations('seats', [], f.agent([]))).length, 1, 'a caller who may not call the query may not have its answer')
  assert.match((await scopeViolations('seat', SEATS[0], agent))[0], /targetOfRow/)
  assert.match((await scopeViolations('nope', [], agent))[0], /Unknown query/)
})

test('9c — the rows of a page: rowsOf says where they are', async (t) => {
  const printed = t.mock.method(console, 'error', () => {})
  let page: unknown
  const paged = { ...query, description: 'A page', clientScoped: true, scope: 'store', targetOf: () => undefined, targetOfRow: (row: Seat) => row.store, handler: async () => page }
  const f = await assemble(() => {
    registerQuery({ ...paged, name: 'page', rowsOf: (r) => r.items })
    registerQuery({ ...paged, name: 'bare' })
  })
  const agent = f.agent(['read:*:T1'])
  page = { items: SEATS.slice(0, 2), total: 2 }
  assert.deepEqual(await executeQuery('page', {}, agent), { ok: true, result: page }, 'a clean page leaves as it is')
  assert.deepEqual(await scopeViolations('page', page, agent), [])
  page = { items: [...SEATS.slice(0, 2), SEATS[2]], total: 3 }
  const refused = await executeQuery('page', {}, agent)
  assert.ok(!refused.ok, 'one foreign row in the page')
  assert.deepEqual([refused.code, refused.stage, 'result' in refused], ['query.scope_violation', 8, false])
  const found = await scopeViolations('page', page, agent)
  assert.equal(found.length, 1)
  assert.match(found[0], /'T2'/)
  page = { items: SEATS, total: 4 }
  assert.equal(await read('page', {}, f.clerk), 'query.scope_violation', 'a person is held to the policy')
  assert.equal(await read('page', {}, f.boss), 'ok')
  assert.equal(await read('bare', {}, f.clerk), 'ok', 'without rowsOf the object is one row, and this one names no target')
  page = null
  assert.equal(await read('page', {}, agent), 'ok', 'no answer has no rows')

  // rows that cannot be found are not "no rows"
  printed.mock.resetCalls()
  for (const broken of [{ rows: SEATS }, { items: { 0: SEATS[2] } }, { items: 'T2' }, { items: Promise.resolve([]) }]) {
    page = broken
    const failed = await executeQuery('page', {}, agent)
    assert.ok(!failed.ok)
    assert.deepEqual([failed.code, failed.stage, typeof failed.incident], ['query.execution_failed', 8, 'string'])
    assert.match(String(failed.cause), /rowsOf.*'page'.*array/)
    await assert.rejects(scopeViolations('page', page, agent), /rowsOf.*'page'.*array/)
  }
  assert.equal(printed.mock.callCount(), 4, 'an incident each')
})

/** The lines of the standard error, as objects */
const linesOf = (printed: { mock: { calls: ReadonlyArray<{ arguments: readonly unknown[] }> } }) => printed.mock.calls.map((c) => JSON.parse(String(c.arguments[0])) as Record<string, string>)

test('9d — rows that name no target at all were not checked, and that is said: once per query on the standard error, and to every test', async (t) => {
  const printed = t.mock.method(console, 'error', () => {})
  let answer: unknown
  const scoped = { ...query, description: 'd', clientScoped: true, scope: 'store', targetOf: () => undefined, targetOfRow: (row: Seat) => row.store, handler: async () => answer }
  const f = await assemble(() => {
    registerQuery({ ...scoped, name: 'wrapped' })
    registerQuery({ ...scoped, name: 'sums' })
    registerQuery({ ...scoped, name: 'joined', rowsOf: (r) => [...r.mine, ...r.shared] })
  })
  answer = { rows: [SEATS[3]] } // T3 is not the clerk's, and rowsOf was forgotten
  assert.deepEqual(await executeQuery('wrapped', {}, f.clerk), { ok: true, result: answer }, 'nothing is refused for it')
  const [line, ...more] = await scopeViolations('wrapped', answer, f.clerk)
  assert.match(line, /'wrapped' were not checked.*rowsOf/)
  assert.deepEqual(more, [])
  assert.deepEqual(linesOf(printed), [{ code: 'row_check.no_target', query: 'wrapped', hint: linesOf(printed)[0]?.hint, ts: linesOf(printed)[0]?.ts }], 'the name of the query, nothing of its rows')
  assert.match(linesOf(printed)[0].hint, /rowsOf/)
  await executeQuery('wrapped', {}, f.boss)
  assert.equal(linesOf(printed).length, 1, 'once per query')

  answer = [{ store_id: 'T3' }, { store_id: 'T1' }] // a list, and targetOfRow looks for a field that is not there
  await executeQuery('sums', {}, f.clerk)
  assert.deepEqual(linesOf(printed).map((l) => l.query), ['wrapped', 'sums'], 'and for each query')
  assert.match((await scopeViolations('sums', answer, f.clerk))[0], /not checked/)

  answer = { mine: [{ id: 's1' }], shared: [] }
  assert.match((await scopeViolations('joined', answer, f.clerk))[0], /not checked/, 'rows were found, and none names a target')
  answer = { mine: [SEATS[0]], shared: [{ id: 'nobody' }] }
  assert.deepEqual(await scopeViolations('joined', answer, f.clerk), [], 'one target is a check: a row beside it without one is not judged for a person')
  answer = { mine: [SEATS[0]], shared: [SEATS[3]] }
  assert.match((await scopeViolations('joined', answer, f.clerk))[0], /'T3'/, 'rowsOf may join several lists')

  // under a delegation limited to targets such an answer is refused, as before, and the reason is the only line
  const limited = await scopeViolations('wrapped', { rows: [SEATS[3]] }, f.agent(['read:*:T1']))
  assert.equal(limited.length, 1)
  assert.match(limited[0], /names no target/)
})

test('9e — an answer with nothing in it is no answer that was not checked', async (t) => {
  const printed = t.mock.method(console, 'error', () => {})
  let answer: unknown
  const scoped = { ...query, description: 'd', clientScoped: true, scope: 'store', targetOf: () => undefined, targetOfRow: (row: Seat | undefined) => row?.store, handler: async () => answer }
  const f = await assemble(() => {
    registerQuery({ ...scoped, name: 'plain' })
    registerQuery({ ...scoped, name: 'pointed', rowsOf: (r) => r.items ?? [] })
  })
  const said = async (name: string) => {
    printed.mock.resetCalls()
    defaultKernelState.uncheckedQueriesTold.clear()
    assert.ok((await executeQuery(name, {}, f.clerk)).ok)
    const lines = await scopeViolations(name, answer, f.clerk)
    assert.equal(linesOf(printed).length, lines.length, `the log and the test say the same: ${inspect(answer)}`)
    return lines.length > 0
  }
  const loop: Record<string, unknown> = { items: [] }
  loop.self = loop
  for (const empty of [
    null, undefined, [], [null], {}, { items: [], total: 0 }, { items: [], total: 57, page: 3, at: '2026-01-01' }, { mine: [], shared: [] }, { item: null }, { items: [], next: null },
    { items: [], sums: { count: 0, amount: 0, text: '' } }, { by: { north: [], south: [] } }, { total: 0 }, 0, '', false, loop,
  ]) {
    answer = empty
    assert.equal(await said('plain'), false, `quiet: ${inspect(empty)}`)
  }
  for (const held of [
    { items: [{ id: 's9' }], total: 1 }, { items: ['s9'] }, { page: { items: [{ id: 's9' }] } }, { id: 's9', name: 'Seat' }, { total: 5 }, { seat: { id: 's9' }, bookings: [] },
    [{ id: 's9' }], [[]], [0], 5, 'text', { at: new Date(0) }, { by: { north: [], south: [{ id: 's9' }] } },
  ]) {
    answer = held
    assert.equal(await said('plain'), true, `said: ${inspect(held)}`)
  }
  // with rowsOf the definition says what a row is, and nothing is guessed
  for (const [held, unchecked] of [[{ note: 'no rows on purpose', count: 3 }, false], [{ items: [] }, false], [{ items: [null] }, false], [{ items: [{}] }, true]] as const) {
    answer = held
    assert.equal(await said('pointed'), unchecked, JSON.stringify(held))
  }
})

test('10 — the lists show exactly what can be called', async () => {
  const f = await assemble()
  const names = ['seats', 'seat', 'takings', 'notices', 'ping']
  const scoped = ['seats', 'seat', 'takings', 'ping']
  const cases: Array<[scopes: string[], callable: string[]]> = [
    [['seat.book:T1'], ['ping']], [[], ['ping']], [['read:notices:T1'], ['ping']], [['read:seats:T1'], ['seats', 'ping']], [['read:seats'], ['seats', 'ping']],
    [['read:*:T1'], scoped], [['*:T1'], scoped], [['read:*'], names], [['*'], names],
  ]
  for (const [scopes, expected] of cases) {
    const agent = f.agent(scopes)
    const callable: string[] = []
    for (const name of names) {
      const tried = await Promise.all([{ store: 'T1', id: 's1' }, { store: 'T2', id: 's3' }, {}].map((params) => read(name, params, agent)))
      if (tried.includes('ok')) callable.push(name)
    }
    const label = JSON.stringify(scopes)
    assert.deepEqual(callable, expected, label)
    assert.deepEqual(visibleQueriesFor(agent).map((q) => q.name), callable, label)
    assert.deepEqual(names.filter((name) => queryAccessRefusalOf(lookupQuery(name)!, agent) === null), callable, label)
    const doc = buildCatalogDocument(agent)
    assert.deepEqual(doc.queries.map((q) => q.name), callable, label)
  }
})

test('10b — the catalog says how far a query reaches', async () => {
  const f = await assemble()
  const entry = (me: Identity, name: string) => buildCatalogDocument(me).queries.find((q) => q.name === name) as { scope?: string; restriction?: unknown } | undefined
  assert.deepEqual([entry(f.boss, 'seats')?.scope, entry(f.boss, 'seats')?.restriction], ['store', { type: 'target-policy' }])
  assert.deepEqual([entry(f.boss, 'notices')?.scope, entry(f.boss, 'notices')?.restriction], ['none', undefined])
  assert.deepEqual(entry(f.agent(['read:seats:T1', '*:T2']), 'seats')?.restriction, { type: 'delegation-targets', targets: ['T1', 'T2'] })

  const seats = lookupQuery('seats')!
  assert.deepEqual(queryAccessOf(seats, null), { visible: false })
  assert.equal(queryAccessRefusalOf(seats, null)?.code, 'auth.token_invalid')
  assert.deepEqual(queryAccessOf(lookupQuery('ping')!, null), { visible: true })
  const denied = queryAccessRefusalOf(seats, f.agent(['seat.book']))
  assert.deepEqual([denied?.stage, denied?.code, denied?.recovery?.action], [2, DENIED, 'stop'])
  assert.equal(allErrorCodes()[DENIED].recovery, 'stop')
  assert.equal(allErrorCodes()['query.scope_violation'].recovery, 'stop')
})

/** An assembly of nothing but what is under test — answers why it cannot boot */
const refusalOfBoot = (register: () => void, policy = true): string => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  if (policy) registerAppPolicy({ scopesFor: async () => [], authorize: async () => null, delegationCovers: async () => false })
  try {
    register()
    sealRegistries()
    return ''
  } catch (err) {
    return (err as Error).message
  }
}

test('11 — a declaration that could not be kept stops the boot', () => {
  const q = (more: Partial<QueryDefinition>) => () => registerQuery({ ...query, name: 'q', description: 'd', handler: async () => null, ...more })
  const scoped = { scope: 'store', targetOf: () => 'T1' }
  assert.equal(refusalOfBoot(q({})), '')
  assert.equal(refusalOfBoot(q(scoped)), '')
  assert.match(refusalOfBoot(q({ scope: 'store' })), /scope 'store' has no targetOf: q/)
  assert.match(refusalOfBoot(q({ ...scoped, public: true })), /public and scope contradict each other: q/)
  assert.equal(refusalOfBoot(q({ public: true, scope: 'none' })), '', "'none' is what leaving it out means")
  assert.match(refusalOfBoot(q({ targetOfRow: () => 'T1' })), /targetOfRow.*scope.*: q/)
  assert.match(refusalOfBoot(q({ ...scoped, rowsOf: (r) => r.items })), /rowsOf without targetOfRow: q/)
  assert.equal(refusalOfBoot(q({ ...scoped, targetOfRow: () => 'T1', rowsOf: (r) => r.items })), '')
  assert.match(refusalOfBoot(q(scoped), false), /app policy.*\[q\]/)
  assert.match(refusalOfBoot(q({ name: 'store:seats' })), /':'.*store:seats/)
  assert.match(refusalOfBoot(() => registerCommand({ ...command, name: 'read', description: 'd', allowedRoles: ['clerk'], scope: 'none' })), /'read'.*reserved/)
  assert.deepEqual(catalogConsistencyErrors(), [])
})

test('12 — the fingerprints of commands, and of queries that declare no scope, are those of kernel 0.14 but for the repair of 0.15', () => {
  const build = (scope: Partial<QueryDefinition> = {}) => {
    const boot = refusalOfBoot(() => {
      registerRoles(['boss'])
      registerErrorCodes({ 'pin.denied': { description: 'Denied', recovery: 'stop' } })
      const cmd = { example: 'e', version: '1.0.0', output: z.null(), execute: async () => ({ events: [], result: null }) }
      registerCommand({ ...cmd, name: 'pin.free', description: 'Free', allowedRoles: ['clerk', 'boss'], scope: 'none', input: z.object({ a: z.string().min(1).describe('A') }).strict() })
      registerCommand({
        ...cmd, name: 'pin.scoped', description: 'Scoped', allowedRoles: ['boss'], allowedAssurances: ['aal2'], scope: 'store', targetOf: (i: { store: string }) => i.store,
        errors: ['pin.denied'], input: z.object({ store: z.string(), n: z.number().int().default(1) }).strict(),
      })
      registerTransitionMachine('pin', [{ from: 'a', to: 'b', command: 'pin.free', roles: ['clerk'] }])
      const q = { version: '1.0.0', handler: async () => [] }
      registerQuery({ ...q, name: 'pin.plain', description: 'Plain', clientScoped: false, output: z.array(z.string()), ...scope })
      registerQuery({
        ...q, name: 'pin.full', description: 'Full', clientScoped: true, allowedRoles: ['boss'], allowedAssurances: ['aal2'], behaviorRevision: 'b1',
        params: { store: z.string().optional().describe('store') }, output: z.array(z.object({ id: z.string() })),
      })
      registerQuery({ ...q, name: 'pin.public', description: 'Public', clientScoped: false, public: true, output: z.array(z.string()) })
    })
    assert.equal(boot, '')
    return Object.fromEntries([
      ...['pin.free', 'pin.scoped'].map((n) => [n, commandRevisionOf(n)]),
      ...['pin.plain', 'pin.full', 'pin.public'].map((n) => [n, queryRevisionOf(n)]),
    ])
  }
  // the scheme is r2 since 0.15 (P10). Behind it four of the five digests are the ones of 0.14: a contract no row of P10 is about is
  // written down as it always was
  const PINNED = {
    // P10 rows 5 and 6: roles are hashed in their own order, and the rule of 'pin' is not applied, because pin.free declares no transition
    'pin.free': 'r2:d95e6a3a260f3ef4ac1c0a767fc950845af10bfdde8d20350075fac0cba7349c',
    'pin.scoped': 'r2:66973f4403b6cd86bd34be88c0a39a4482769c453cf30af707a46c7f3a27b5ad',
    'pin.plain': 'r2:929df70509c4cc73aafb81cacf31125b1505821f5903571c46b049ff2061d08d',
    'pin.full': 'r2:3f536958f6183489bf33f9cee22f4081fe265afdc86681086f4b740001b798b6',
    'pin.public': 'r2:2f4e4ea2cd6b73a01e53edd836dc0e74f28469dba1ff6d72ceba35d513aeb6d3',
  }
  assert.equal(PROTOCOL_VERSION, '1.3.0')
  assert.deepEqual(build(), PINNED)
  assert.deepEqual(build({ scope: 'none' }), PINNED, "'none' written out is the same contract")
  const scoped = build({ scope: 'store', targetOf: () => 'T1' })
  assert.notEqual(scoped['pin.plain'], PINNED['pin.plain'], 'a scope is part of the contract')
  assert.deepEqual({ ...scoped, 'pin.plain': PINNED['pin.plain'] }, PINNED, 'and moves that query only')
})

test('13 — a delegation that was narrowed is judged by its new range on the next request', async () => {
  const f = await assemble()
  const expires = new Date(Date.now() + 3_600_000)
  f.storage.raw
    .prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
    .run('d13', f.boss.userId, 'bot', JSON.stringify(['read:*']), new Date().toISOString(), expires.toISOString())
  const ask = async (name: string, params = {}) => read(name, params, await loadIdentity(f.boss.userId, { delegationId: 'd13' }))
  assert.deepEqual([await ask('seats', { store: 'T2' }), await ask('notices')], ['ok', 'ok'])
  f.storage.raw.prepare('UPDATE delegations SET scopes = ? WHERE id = ?').run(JSON.stringify(['read:seats:T1']), 'd13')
  assert.deepEqual([await ask('seats', { store: 'T1' }), await ask('seats', { store: 'T2' }), await ask('notices')], ['ok', DENIED, DENIED], 'the row decides')
})
