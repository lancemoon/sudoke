/**
 * Content erasure (I3 · I4 · I8) — the row stays, its content goes, and only by a command that is recorded itself. The scenes run on
 * SQLite here and on Postgres in infra-postgres/test/content-erasure.test.ts; below them is what does not depend on the engine:
 * where the two functions work, what a selection has to be, how a mark is blanked, and what an erased event means for the checks.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { assemblePeople, contentErasureScenes, HASH } from './content-erasure-scenes.js'
import { runnableExamples, writeExamples } from './docs-examples.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { dropRetiredContent, erasePersonalContent, personal, storageOf } = kernel
const printed: Array<Record<string, unknown>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line)))

const store = () => {
  const port = sqliteOperationStorage()
  return { port, table: (name: string) => name, close: () => port.close() }
}
contentErasureScenes('SQLite', test, async () => store())

/** The refusal of a usage that cannot be meant is told to the caller; what is unexpected is only in the cause */
const causeOf = (res: kernel.ExecutionResult) => String((/^gate\.erasure_/.test((res as kernel.ExecutionRefusal).code ?? '') ? (res as kernel.ExecutionRefusal).reason : ((res as kernel.ExecutionRefusal).cause as Error)?.message))
const person = (id: string) => ({ aggregates: [{ aggregateType: 'person', aggregateId: id }] })
const ada = { id: 'a', name: 'Ada', email: 'ada@x.dev' }

test('neither works outside an execute, and the port an app gets does not do it either', async () => {
  const s = store()
  const f = await assemblePeople(s)
  await f.ok('person.create', ada)
  const before = await f.ledger()
  for (const erase of [erasePersonalContent, dropRetiredContent]) await assert.rejects(async () => erase(person('a')), /works only inside a command's execute/)
  const port = storageOf().contentRewrite!
  const row = { seq: 1, payload: '{}', version: 1, meta: '{}' }
  for (const call of [() => port.replaceEvents([row]), () => port.replaceAudits([row]), () => port.replaceAttempts([row]), () => port.replaceStoredResults([]), () => port.storedResultsOf(['x'])])
    await assert.rejects(() => storageOf().immediate(call as () => Promise<unknown>), /only by erasePersonalContent and dropRetiredContent/)
  const res = await f.keep(async () => void (await storageOf().contentRewrite!.replaceEvents([row])))
  assert.match(causeOf(res), /only by erasePersonalContent/)
  assert.deepEqual(await f.ledger(), before)
  s.close()
})

test('a selection that is empty, misspelled, too large or wrong is refused, and changes nothing', async () => {
  const s = store()
  const f = await assemblePeople(s)
  await f.ok('person.create', ada)
  const before = await f.ledger()
  const cases: Array<[unknown, RegExp]> = [
    [undefined, /needs a selection/], [{}, /the selection is empty/], [{ aggregates: [], events: [] }, /the selection is empty/],
    [{ aggregate: [{ aggregateType: 'person', aggregateId: 'a' }] }, /has no 'aggregate'/],
    [{ aggregates: [{ aggregateType: 'person' }] }, /`aggregates` must be a list of/], [{ aggregates: [{ aggregateType: 'person', aggregateId: '' }] }, /`aggregates` must be/],
    [{ events: ['1'] }, /`events` must be a list of sequences/], [{ events: 1 }, /`events` must be/], [{ events: [undefined] }, /`events` must be/],
    [{ requests: [{ userId: 'u', command: 'c' }] }, /`requests` must be/],
    [{ attempts: Array.from({ length: 1001 }, (_, i) => i + 1) }, /1001 entries, and one call takes 1000/],
    [{ aggregates: [{ aggregateType: 'robot', aggregateId: 'a' }] }, /1 of the selected targets have no event/], [{ events: [1, 2] }, /1 of the selected sequences have no domain event/], [{ audits: [1] }, /1 of the selected sequences have no audit record/],
  ]
  for (const [selection, why] of cases)
    for (const erase of [erasePersonalContent, dropRetiredContent]) {
      const res = await f.keep(async () => void (await erase(selection as kernel.ContentSelection)))
      assert.equal(res.ok, false, JSON.stringify(selection))
      assert.match(causeOf(res), why)
      const { code, stage, recovery, incident } = res as kernel.ExecutionRefusal
      assert.deepEqual([code, stage, recovery, incident], ['gate.erasure_selection_invalid', 8, { action: 'fix_input' }, undefined], 'a refusal, not an incident')
    }
  assert.deepEqual(await f.ledger(), before)
  // the command may answer it in its own words
  const own = await f.keep(async () => {
    await erasePersonalContent(person('nobody')).catch((err) => { throw err.code === 'gate.erasure_selection_invalid' ? new kernel.GateError(8, 'execute', 'No such person', { code: 'person.no' }) : err })
  })
  assert.deepEqual([(own as kernel.ExecutionRefusal).code, (own as kernel.ExecutionRefusal).reason], ['person.no', 'No such person'])
  s.close()
})

test('single events by their sequence, far apart in a long ledger', async () => {
  const s = store()
  const f = await assemblePeople(s)
  await f.ok('person.create', ada)
  const insert = s.port.raw.prepare("INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES ('2026-01-01T00:00:00.000Z','domain','person.renamed','person',?,?)")
  for (let i = 0; i < 1300; i++) insert.run(i % 2 ? 'a' : 'b', JSON.stringify({ id: 'x', from: 'F', to: 'T' }))
  const last = Number((s.port.raw.prepare('SELECT max(seq) AS n FROM events').get() as { n: number }).n)
  const some = await f.keep(async () => ({ result: await erasePersonalContent({ events: [last, 5, 1, 5, 700] }) }))
  assert.ok(some.ok, causeOf(some))
  assert.deepEqual([(some.result as kernel.ContentCounts).events, (some.result as kernel.ContentCounts).auditsNotFound], [4, 3])
  // more events of one target than one page holds; another target type with the same id is somebody else
  insert.run('a', JSON.stringify({ id: 'x', from: 'F', to: 'T' }))
  s.port.raw.prepare('UPDATE events SET aggregate_type=? WHERE seq=(SELECT max(seq) FROM events)').run('robot')
  const all = await f.keep(async () => ({ result: await erasePersonalContent(person('a')) }))
  const left = s.port.raw.prepare(`SELECT aggregate_type, count(*) AS n FROM events WHERE aggregate_id='a' AND payload LIKE '%"T"%' GROUP BY 1`).all()
  assert.deepEqual(left.map((r) => ({ ...r })), [{ aggregate_type: 'robot', n: 1 }])
  assert.ok(((all as kernel.ExecutionSuccess).result as kernel.ContentCounts).events > 600)
  s.close()
})

test('two erasures asked for at the same time do not undo each other', async () => {
  const s = store()
  await (await assemblePeople(s, 1)).ok('person.create', { ...ada, digest: HASH })
  const f = await assemblePeople(s)
  const res = await f.keep(async () => void (await Promise.all([dropRetiredContent(person('a')), erasePersonalContent(person('a'))])))
  assert.ok(res.ok, causeOf(res))
  assert.deepEqual(await f.holding(HASH), [])
  assert.deepEqual(await f.holding('Ada'), [])
  assert.deepEqual((await f.ledger())[0].meta.contentErased.map((n: any) => [n.paths, n.fromVersion]), [[[], 1], [['email', 'name'], undefined]])
  s.close()
})

test('an engine that cannot replace content is told so, and works otherwise', async () => {
  const s = store()
  const { contentRewrite: _, ...port } = s.port
  const f = await assemblePeople({ ...s, port: port as kernel.StoragePort })
  await f.ok('person.create', ada)
  const res = await f.keep(async () => void (await erasePersonalContent(person('a'))))
  assert.match(causeOf(res), /cannot erase content.*0\.12/)
  s.close()
})

/** One event type of any shape on a ledger with one event in it */
async function assembleOne(contract: z.ZodType, options: { version?: number; steps?: Record<number, (p: any) => unknown>; port?: ReturnType<typeof sqliteOperationStorage>; payload?: object } = {}) {
  kernel.resetKernelForTests()
  const port = options.port ?? sqliteOperationStorage()
  kernel.registerStorage(port)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts({ 'thing.said': contract })
  if (options.version) kernel.registerEventVersions({ 'thing.said': options.version })
  if (options.steps) kernel.registerEventTranslations({ 'thing.said': options.steps })
  await kernel.db.exec('CREATE TABLE IF NOT EXISTS things (id TEXT)')
  kernel.registerAppProjector({ initTables: ['things'], preservedTables: [], rules: (on) => on('thing.said', async () => {}, { writes: ['things'] }) })
  let deed: () => Promise<unknown> = async () => null
  kernel.registerCommand({ name: 'do', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.strictObject({}), output: z.any(), execute: async () => ({ events: [], result: await deed() }) })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'thing.said': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.sealRegistries()
  if (options.payload) port.insertLegacyDomainRow('thing.said', 'thing', 't', JSON.stringify(options.payload))
  const me = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  return {
    port,
    keep: (doing: () => Promise<unknown>) => ((deed = doing), kernel.executeCommand('do', { contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('do')!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)),
    payload: () => JSON.parse((port.raw.prepare("SELECT payload FROM events WHERE kind='domain'").get() as { payload: string }).payload),
  }
}

test('what a blank is: null in the place of a value, an entry of a record with its key, {} for a whole payload', async () => {
  const text = z.string()
  const cases: Array<[string, z.ZodType, object, object, string[], number]> = [
    ['null and absent stay as they are', z.strictObject({ a: personal(text).nullable(), b: personal(text).optional(), c: text }), { a: null, c: 'c' }, { a: null, c: 'c' }, [], 0],
    ['an object goes whole', z.strictObject({ who: personal(z.strictObject({ name: text })), n: z.number() }), { who: { name: 'A' }, n: 1 }, { who: null, n: 1 }, ['who'], 1],
    ['elements keep their positions', z.strictObject({ names: z.array(personal(text)), pair: z.tuple([text, personal(text)]) }), { names: ['A', 'B'], pair: ['x', 'A'] }, { names: [null, null], pair: ['x', null] }, ['names[]', 'pair[1]'], 3],
    ['inside a record the keys stay', z.strictObject({ by: z.record(text, z.strictObject({ phone: personal(text) })) }), { by: { home: { phone: '5' } } }, { by: { home: { phone: null } } }, ['by.*.phone'], 1],
    ['a choice of shapes', z.strictObject({ to: z.union([z.strictObject({ phone: personal(text) }), z.strictObject({ room: text })]) }), { to: { phone: '5' } }, { to: { phone: null } }, ['to.phone'], 1],
    ['the whole payload', personal(z.strictObject({ name: text })), { name: 'A' }, {}, ['(root)'], 1],
  ]
  for (const [what, contract, payload, expected, paths, fields] of cases) {
    const f = await assembleOne(contract, { payload })
    const erase = () => f.keep(() => erasePersonalContent({ events: [1] }))
    const res = await erase()
    assert.ok(res.ok, causeOf(res))
    assert.deepEqual(f.payload(), expected, what)
    assert.equal((res.result as { fields: number }).fields, fields, what)
    const row = (await kernel.readDomainEvent(1))!
    assert.deepEqual(row.contentErased?.[0].paths ?? [], paths, what)
    assert.ok(!('meta' in (await kernel.readLedger({ limit: 1 }))[0]) || paths.length > 0)
    const second = (await erase()) as kernel.ExecutionSuccess
    assert.equal((second.result as kernel.ContentCounts).events, 0, `${what}: once is enough`)
    f.port.close()
  }
})

test('in a choice of shapes the own shape decides what is blanked, and where nothing tells which it is, every mark counts and is counted', async () => {
  const text = z.string()
  const label = [z.strictObject({ label: personal(text), born: text }), z.strictObject({ label: text, vat: text })] as const
  const kinds = [z.strictObject({ kind: z.literal('person'), label: personal(text) }), z.strictObject({ kind: z.literal('company'), label: text })] as const
  const one = (party: z.ZodType) => z.strictObject({ party })
  type Wide = { option?: number; behind?: number; other?: number }
  const cases: Array<[string, z.ZodType, object, object, Wide]> = [
    ['a discriminator', one(z.discriminatedUnion('kind', [...kinds])), { party: { kind: 'company', label: 'ACME' } }, { party: { kind: 'company', label: 'ACME' } }, {}],
    ['a discriminator, though the rest does not fit', one(z.discriminatedUnion('kind', [...kinds])), { party: { kind: 'company', label: 'ACME', more: 1 } }, { party: { kind: 'company', label: 'ACME', more: 1 } }, {}],
    ['the whole payload', z.discriminatedUnion('kind', [...kinds]), { kind: 'person', label: 'Ada' }, { kind: 'person', label: null }, {}],
    ['a discriminated choice in a choice', one(z.union([z.discriminatedUnion('kind', [...kinds]), text])), { party: { kind: 'company', label: 'ACME' } }, { party: { kind: 'company', label: 'ACME' } }, {}],
    ['a discriminator nobody declares', one(z.discriminatedUnion('kind', [...kinds])), { party: { kind: 'robot', label: 'R2' } }, { party: { kind: 'robot', label: null } }, { option: 1 }],
    ['the shape that accepts it', one(z.union(label)), { party: { label: 'ACME', vat: '1' } }, { party: { label: 'ACME', vat: '1' } }, {}],
    ['and the other one', one(z.union(label)), { party: { label: 'Ada', born: 'may' } }, { party: { label: null, born: 'may' } }, {}],
    ['none accepts it', one(z.union(label)), { party: { label: 'ACME', tax: '1' } }, { party: { label: null, tax: '1' } }, { option: 1 }],
    ['several do', one(z.union([z.looseObject({ label: personal(text) }), z.looseObject({ label: text })])), { party: { label: 'ACME' } }, { party: { label: null } }, { option: 1 }],
    ['several do, and the mark is around them', one(personal(z.union([z.looseObject({ a: text }), z.looseObject({ a: text })]))), { party: { a: 'x' } }, { party: null }, {}],
    ['a text or a number', one(z.union([personal(text), z.number()])), { party: 42 }, { party: 42 }, {}],
    ['a text or a number, the text', one(z.union([personal(text), z.number()])), { party: 'Ada' }, { party: null }, {}],
    ['a shape that records something else than it accepts may be the one', one(z.union([personal(text).transform((t) => t.length), z.number()])), { party: 3 }, { party: null }, { option: 1 }],
    ['further down', one(z.union([z.looseObject({ who: z.array(z.strictObject({ name: personal(text) })) }), z.looseObject({ who: z.array(z.strictObject({ name: text })) })])), { party: { who: [{ name: 'A' }, { name: 'B' }] } }, { party: { who: [{ name: null }, { name: null }] } }, { option: 2 }],
    ['behind a function', one(z.preprocess((v) => v, z.strictObject({ label: personal(text), dept: text }))), { party: { label: 'Ada', dept: 'R&D' } }, { party: null }, { behind: 1 }],
    ['of another kind than declared', one(z.array(z.strictObject({ label: personal(text), on: text }))), { party: { label: 'Ada', on: 'mon' } }, { party: null }, { other: 1 }],
  ]
  for (const [what, contract, payload, expected, { option = 0, behind = 0, other = 0 }] of cases) {
    const f = await assembleOne(contract, { payload })
    const erase = async () => {
      const res = await f.keep(() => erasePersonalContent({ events: [1] }))
      assert.ok(res.ok, causeOf(res))
      return res.result as kernel.PersonalContentCounts
    }
    const counts = await erase()
    assert.deepEqual(f.payload(), expected, what)
    assert.deepEqual([counts.wideOptionUnknown, counts.wideBehindFunction, counts.wideOtherKind], [option, behind, other], what)
    assert.equal(counts.events, JSON.stringify(payload) === JSON.stringify(expected) ? 0 : 1, what)
    assert.deepEqual([(await erase()).events, f.payload()], [0, expected], `${what}: a blank does not change which shape it is`)
    f.port.close()
  }
})

test('dropping retired fields: a strict contract decides alone, one that cannot tell is refused, and what is left over fails', async () => {
  const text = z.string()
  const strict = z.strictObject({ id: text, lines: z.array(z.strictObject({ code: text })).optional() })
  const kinds = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('a'), a: text }), z.strictObject({ kind: z.literal('b'), b: text })])
  const named = (...paths: string[]): kernel.RetiredFields => ({ fields: { 'thing.said': paths } })
  const cases: Array<[string, z.ZodType, object, kernel.RetiredFields | undefined, object | RegExp]> = [
    ['nothing to drop', strict, { id: 'x' }, undefined, { id: 'x' }],
    ['a row of the present version', strict, { id: 'x', hash: HASH, lines: [{ code: 'c', hash: HASH }] }, undefined, { id: 'x', lines: [{ code: 'c' }] }],
    ['a field of another shape', z.strictObject({ to: kinds }), { to: { kind: 'a', a: 'x', b: HASH } }, undefined, { to: { kind: 'a', a: 'x' } }],
    ['a value that fits no shape', z.strictObject({ to: z.union([z.strictObject({ a: text }), z.strictObject({ b: text })]) }), { to: { a: 'x', b: HASH } }, undefined, /would still hold what was to go/],
    ['a shape that is gone', z.strictObject({ to: kinds }), { to: { kind: 'c', c: HASH } }, undefined, /would still hold what was to go|does not declare/],
    ['a value that is not what the field is now', strict, { id: 'x', lines: HASH }, undefined, /lets fields through at 'lines'/],
    ['a catchall', z.strictObject({ id: text }).catchall(text), { id: 'x', hash: HASH }, undefined, /at '\(root\)'/],
    ['a catchall, named', z.strictObject({ id: text }).catchall(text), { id: 'x', hash: HASH }, named('hash'), { id: 'x' }],
    ['any', z.strictObject({ id: text, data: z.any() }), { id: 'x', data: { hash: HASH, n: 1 } }, undefined, /at 'data'/],
    ['any, named', z.strictObject({ id: text, data: z.any() }), { id: 'x', data: { hash: HASH, n: 1 }, hash: HASH }, named('data.hash'), { id: 'x', data: { n: 1 } }],
    ['what a function makes of an object', z.strictObject({ id: text }).transform((v) => ({ ...v, hash: HASH })), { id: 'x', hash: HASH }, undefined, /at '\(root\)'/],
    ['a function around a text is no open place', z.strictObject({ id: text.transform((t) => t.trim()) }), { id: 'x' }, undefined, { id: 'x' }],
    ['a record: its entries are declared', z.strictObject({ tags: z.record(text, text) }), { tags: { hash: HASH } }, named('tags.hash'), /names 'tags\.hash', which its present contract declares/],
    ['any key of a list of open objects', z.strictObject({ rows: z.array(z.looseObject({ id: text })) }), { rows: [{ id: 'x', at: { hash: HASH, n: 1 } }, { id: 'y' }] }, named('rows[].*.hash'), { rows: [{ id: 'x', at: { n: 1 } }, { id: 'y' }] }],
  ]
  for (const [what, contract, payload, fields, expected] of cases) {
    const f = await assembleOne(contract, { payload })
    const drop = () => f.keep(() => dropRetiredContent({ events: [1] }, fields))
    const res = await drop()
    if (expected instanceof RegExp) {
      assert.match(causeOf(res), expected, what)
      assert.deepEqual([(res as kernel.ExecutionRefusal).code, (res as kernel.ExecutionRefusal).recovery?.action], ['gate.erasure_fields_invalid', 'stop'], what)
      assert.deepEqual(f.payload(), payload, what)
    } else {
      assert.ok(res.ok, `${what}: ${causeOf(res)}`)
      assert.deepEqual(f.payload(), expected, what)
      assert.equal((res.result as kernel.ContentCounts).events, JSON.stringify(payload) === JSON.stringify(expected) ? 0 : 1, what)
      assert.equal(((await drop()) as any).result.events, 0, what)
    }
    f.port.close()
  }
})

test('a translation that changes nothing of a row leaves it as it is, uncounted', async () => {
  const f = await assembleOne(z.strictObject({ id: z.string(), more: z.string().optional() }), { version: 2, steps: { 1: (p) => ({ ...p }) }, payload: { id: 'x' } })
  for (const erase of [dropRetiredContent, erasePersonalContent]) {
    const res = (await f.keep(() => erase({ events: [1] }))) as kernel.ExecutionSuccess
    assert.equal((res.result as kernel.ContentCounts).events, 0)
  }
  assert.deepEqual({ ...f.port.raw.prepare('SELECT version, meta FROM events WHERE seq=1').get() }, { version: 1, meta: null })
  f.port.close()
})

test('a named field may be what a translation carried along under a strict contract', async () => {
  const f = await assembleOne(z.strictObject({ id: z.string() }), { version: 2, steps: { 1: (p) => p }, payload: { id: 'x', hash: HASH } })
  const res = await f.keep(() => dropRetiredContent({ events: [1] }, { fields: { 'thing.said': ['hash'] } }))
  assert.ok(res.ok, causeOf(res))
  assert.deepEqual(f.payload(), { id: 'x' })
  f.port.close()
})

test('a translation whose answer does not fit is not recorded for good', async () => {
  const text = z.string()
  const next = z.strictObject({ id: text, name: personal(text) })
  for (const [step, why] of [
    [(p: any) => p, /\(root\): unrecognized_keys/], // the retired field would have stayed
    [({ id }: any) => ({ id }), /name: invalid_type/], // and here a name would have been lost
    [() => { throw new Error('Ada is odd') }, /could not be translated from version 1 to 2/],
  ] as const) {
    const f = await assembleOne(next, { version: 2, steps: { 1: step }, payload: { id: 'x', name: 'Ada', passwordHash: HASH } })
    for (const erase of [dropRetiredContent, erasePersonalContent]) {
      const res = await f.keep(() => erase({ events: [1] }))
      assert.match(causeOf(res), why)
      assert.deepEqual(f.payload(), { id: 'x', name: 'Ada', passwordHash: HASH })
    }
    f.port.close()
  }
})

test('the checks after an erasure: a blank in a personal field is no problem of a later version, anything else is', async () => {
  const text = z.string().min(1)
  const f1 = await assembleOne(z.strictObject({ id: text, name: personal(text), size: z.number() }), { payload: { id: 'x', name: 'Ada', size: 1 } })
  assert.ok((await f1.keep(() => erasePersonalContent({ events: [1] }))).ok)
  const { port } = f1
  const shape = z.strictObject({ id: text, who: z.union([z.strictObject({ fullName: personal(text) }), text]), size: z.number() })
  const renaming = ({ name, ...rest }: any) => ({ ...rest, who: { fullName: name } })
  await assembleOne(shape, { port, version: 2, steps: { 1: renaming } })
  assert.deepEqual(await kernel.verifyEventTranslations(), [])
  await assembleOne(shape, { port, version: 2, steps: { 1: (p) => ({ ...renaming(p), size: 'large' }) } })
  assert.deepEqual((await kernel.verifyEventTranslations()).map((p) => p.examples[0].issues), [[{ path: 'size', code: 'invalid_type' }]])
  // recorded again in version 2, with the blank in it, and with both notes
  const f2 = await assembleOne(shape, { port, version: 2, steps: { 1: renaming } })
  const res = await f2.keep(() => dropRetiredContent({ events: [1] }))
  assert.ok(res.ok, causeOf(res))
  assert.deepEqual(f2.payload(), { id: 'x', who: { fullName: null }, size: 1 })
  assert.deepEqual((await kernel.readDomainEvent(1))!.contentErased!.map((n) => [n.paths, n.fromVersion]), [[['name'], undefined], [[], 1]])
  port.close()
})

test('a planner written by hand gets the note with the event', async () => {
  const s = store()
  const f = await assemblePeople(s)
  const { seq } = (await f.ok('person.create', ada)).operation!
  await f.ok('person.erase', { id: 'a' })
  const { resolveSource } = await import('../src/undo-plan.js')
  const { source } = (await resolveSource(s.port.operationLedger!, seq))!
  assert.deepEqual([source.events[0].payload, source.events[0].contentErased?.[0].paths], [{ id: 'a', name: null, email: null, plan: 'free' }, ['email', 'name']])
  s.close()
})

test('the declared undo knows an erased value inside a list, a record, a whole payload and under its present name', async () => {
  const text = z.string()
  const contracts = {
    'box.set': z.strictObject({ id: text, was: z.array(z.strictObject({ label: personal(text).nullable() })), tags: z.record(text, personal(text)), size: z.number(), hint: text.nullable() }),
    'box.wiped': personal(z.strictObject({ was: text })),
  }
  const assembled = async (port: ReturnType<typeof sqliteOperationStorage>, prior: (p: any) => unknown, translated = false) => {
    kernel.resetKernelForTests()
    kernel.registerStorage(port)
    registerAccounts()
    kernel.registerRoles(['clerk'])
    kernel.registerEventContracts(translated ? { ...contracts, 'box.set': z.strictObject({ id: text, first: personal(text) }) } : contracts)
    if (translated) {
      kernel.registerEventVersions({ 'box.set': 2 })
      kernel.registerEventTranslations({ 'box.set': { 1: (p) => ({ id: p.id, first: p.was[0].label }) } })
    }
    await kernel.db.exec('CREATE TABLE IF NOT EXISTS boxes (id TEXT)')
    kernel.registerAppProjector({ initTables: ['boxes'], preservedTables: [], rules: (on) => on.tables({ writes: ['boxes'] }, () => (on('box.set', async () => {}), on('box.wiped', async () => {}))) })
    let deed: () => Promise<unknown> = async () => null
    kernel.registerCommand({ name: 'box.do', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.any(), output: z.any(), execute: async () => (await deed(), { events: [], result: null }) })
    const fields = { it: (p: any) => prior(p) ?? null }
    kernel.registerFieldUndo({ id: 'box-undo', version: '1', command: 'box.do', current: async () => ({ it: 'now' }), events: { 'box.set': { fields, input: () => ({}) }, 'box.wiped': { fields, input: () => ({}) } } })
    kernel.registerUndoReadGate(async () => {})
    kernel.sealRegistries()
    const me = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
    return {
      keep: (doing: () => Promise<unknown>) => ((deed = doing), kernel.executeCommand('box.do', { contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('box.do')!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)),
      preview: async (sourceSeq: number) => (await kernel.previewUndo({ sourceSeq }, me)) as kernel.UndoPreview,
    }
  }
  const port = sqliteOperationStorage()
  const append = (type: string, payload: Record<string, unknown>, id: string) => port.operationLedger!.appendDomainRowWithMeta({ type, aggregate_type: 'box', aggregate_id: id, payload }, '2026-01-01T00:00:00.000Z', { operationId: `op-${id}`, commandName: 'box.do', eventVersion: 1 })
  const set = await append('box.set', { id: 'x', was: [{ label: 'Ada' }, { label: null }], tags: { mother: 'Eve' }, size: 3, hint: null }, 'x')
  const wiped = await append('box.wiped', { was: 'Ada' }, 'w')
  const f = await assembled(port, () => null)
  assert.ok((await f.keep(() => erasePersonalContent({ events: [set, wiped] }))).ok)

  const verdictOf = async (prior: (p: any) => unknown, seq = set, translated = false) => {
    const p = await (await assembled(port, prior, translated)).preview(seq)
    return p.blockers[0]?.code ?? p.status
  }
  assert.equal(await verdictOf((p) => p.size), 'available')
  assert.equal(await verdictOf((p) => p.hint), 'available', 'a null that was always there')
  assert.equal(await verdictOf((p) => p.was.length), 'available')
  assert.equal(await verdictOf((p) => p.was[0].label), 'undo.content_erased')
  assert.equal(await verdictOf((p) => p.was.map((w: any) => w.label)), 'undo.content_erased')
  assert.equal(await verdictOf((p) => p.tags.mother), 'undo.content_erased', 'the entry is not there any more')
  assert.equal(await verdictOf((p) => ({ ...p }).size), 'undo.content_erased', 'who takes everything needs everything')
  assert.equal(await verdictOf((p) => p.was, wiped), 'undo.content_erased')
  assert.equal(await verdictOf((p) => p.first, set, true), 'undo.content_erased', 'under the name it has today')
  assert.equal(await verdictOf((p) => p.id, set, true), 'available')
  port.close()
})

test('an event of a type without a contract is left as it is, and counted', async () => {
  const f = await assembleOne(z.strictObject({ id: z.string() }), { payload: { id: 'x' } })
  f.port.insertLegacyDomainRow('thing.forgotten', 'thing', 't', JSON.stringify({ name: 'Ada' }))
  for (const erase of [erasePersonalContent, dropRetiredContent]) {
    const res = (await f.keep(() => erase({ aggregates: [{ aggregateType: 'thing', aggregateId: 't' }] }))) as kernel.ExecutionSuccess
    assert.equal((res.result as kernel.ContentCounts).eventsWithoutContract, 1)
  }
  assert.equal(JSON.parse((f.port.raw.prepare("SELECT payload FROM events WHERE type='thing.forgotten'").get() as { payload: string }).payload).name, 'Ada')
  f.port.close()
})

test('the two examples of the guide do what it says', async () => {
  const { load } = writeExamples(new Map([...runnableExamples()].filter(([name]) => ['erase-contact.ts', 'drop-retired.ts'].includes(name))))
  const { contactContracts, contactRules, eraseContact } = await load('erase-contact.ts')
  const { dropRetired } = await load('drop-retired.ts')
  kernel.resetKernelForTests()
  const port = sqliteOperationStorage()
  kernel.registerStorage(port)
  registerAccounts()
  kernel.registerRoles(['manager'])
  await kernel.db.exec('CREATE TABLE contacts (id TEXT PRIMARY KEY, name TEXT, email TEXT, plan TEXT NOT NULL)')
  kernel.registerEventContracts(contactContracts)
  kernel.registerEventVersions({ 'contact.registered': 2 })
  kernel.registerEventTranslations({ 'contact.registered': { 1: ({ passwordHash: _, ...rest }) => rest } })
  kernel.registerAppProjector({ initTables: ['contacts'], preservedTables: [], rules: contactRules })
  for (const def of [eraseContact, dropRetired]) kernel.registerCommand(def)
  kernel.registerUndoReadGate(async () => {})
  const never = { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }
  kernel.registerUndoPolicies({ 'contact.registered': never, 'contact.erased': never })
  kernel.sealRegistries()
  for (let i = 0; i < 1100; i++) port.insertLegacyDomainRow('contact.registered', 'contact', `c${i}`, JSON.stringify({ contactId: `c${i}`, name: 'Ada', email: 'ada@x.dev', plan: 'free', passwordHash: HASH }))
  port.raw.prepare("INSERT INTO events (ts, kind, type, payload) VALUES ('2025-01-01T00:00:00.000Z','audit','audit.command',?)").run(JSON.stringify({ command: 'contact.register', subject: { userId: 'u', name: 'M' }, result: 'ok', input: { digest: HASH } }))
  await kernel.rebuildProjections()
  const me = { userId: await ensureUser('m@t.dev', 'M', 'manager'), name: 'M', role: 'manager', scopes: [] }
  const run = async (name: string, input: object) => {
    const res = await kernel.executeCommand(name, { ...input, contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf(name)!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)
    assert.ok(res.ok, causeOf(res))
    return res.result as any
  }
  const total = { events: 0, audits: 0, calls: 0 }
  for (let next: number | null = 0; next !== null; ) {
    const page: any = await run('ledger.dropRetired', { after: next })
    total.events += page.events
    total.audits += page.audits
    total.calls++
    next = page.next
  }
  assert.deepEqual(total, { events: 1100, audits: 1, calls: 2 })
  assert.ok(!JSON.stringify(port.raw.prepare('SELECT * FROM events').all()).includes(HASH))
  assert.deepEqual(await run('contact.erase', { contactId: 'c7' }), { events: 1, fields: 2 })
  const contacts = () => port.raw.prepare('SELECT * FROM contacts ORDER BY id').all().map((r) => ({ ...r }))
  const live = contacts()
  assert.deepEqual(live.filter((r) => r.name === null), [{ id: 'c7', name: null, email: null, plan: 'free' }])
  await kernel.rebuildProjections()
  assert.deepEqual(contacts(), live)
  port.close()
})
