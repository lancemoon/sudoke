/**
 * Translations (I3 · I4 · I9) — an event of an older version is handed out in the present shape, by every way out of the
 * ledger, and the stored row stays as it is. The scenes run on SQLite here and on Postgres in
 * infra-postgres/test/event-translations.test.ts; below them is what does not depend on the engine: the chain, what the seal
 * refuses, what a translation may not do, what happens when one fails, and the check over a whole ledger.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { runnableExamples, writeExamples } from './docs-examples.js'
import { eventTranslationScenes } from './event-translation-scenes.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { db, eventPayloadBefore, outsideLedger, readDomainEvent, readDomainEventsAfter, readLedger, rebuildProjections, storageOf, verifyEventTranslations } = kernel

eventTranslationScenes('SQLite', test, async () => {
  const port = sqliteOperationStorage()
  return { port, table: (name) => name, close: () => port.close() }
})

type Steps = Record<number, (payload: any) => unknown>
interface Options {
  contract?: z.ZodType
  version?: number
  steps?: Steps
  /** What the command `note.read` does in execute */
  execute?: () => Promise<unknown>
  extra?: () => void
}

/** One event type, `note.written`, with rows of any version put into the ledger directly */
async function notes(o: Options = {}) {
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  await db.exec('CREATE TABLE IF NOT EXISTS notes (seq INTEGER PRIMARY KEY, body TEXT); CREATE TABLE IF NOT EXISTS cache (id TEXT)')
  kernel.registerEventContracts({ 'note.written': o.contract ?? z.looseObject({}) })
  if (o.version) kernel.registerEventVersions({ 'note.written': o.version })
  if (o.steps) kernel.registerEventTranslations({ 'note.written': o.steps })
  const contexts: kernel.ProjectContext[] = []
  kernel.registerAppProjector({
    initTables: ['notes'],
    preservedTables: [],
    outsideTables: [{ table: 'cache', reason: 'a cache' }],
    rules: (on) =>
      on('note.written', async (p, ctx) => {
        contexts.push(ctx)
        await db.prepare('INSERT INTO notes VALUES (?, ?)').run(ctx.seq, JSON.stringify(p))
      }, { writes: ['notes'] }),
  })
  kernel.registerCommand({
    name: 'note.read', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({}), output: z.any(),
    execute: async () => ({ events: [], result: (await o.execute?.()) ?? null }),
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'note.written': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  o.extra?.()
  kernel.sealRegistries()
  /** Puts a row of `version` into the ledger, as an app of that time left it. Without a version the row has none on its envelope */
  const row = (payload: unknown, version?: number, type = 'note.written'): number => {
    const seq = storage.insertLegacyDomainRow(type, 'note', 'n1', typeof payload === 'string' ? payload : JSON.stringify(payload))
    if (version !== undefined) storage.raw.prepare('UPDATE events SET version = ?, meta = ? WHERE seq = ?').run(version, JSON.stringify({ operationId: `op-${seq}`, commandName: 'note.write', eventVersion: version }), seq)
    return seq
  }
  const read = async () => {
    const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
    return kernel.executeCommand('note.read', { contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('note.read')!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)
  }
  const bodies = async () => ((await db.prepare('SELECT body FROM notes ORDER BY seq').all()) as Array<{ body: string }>).map((r) => JSON.parse(r.body))
  return { storage, row, read, bodies, contexts, close: () => storage.close() }
}

/** The standard error of `run`, as its JSON lines */
async function errorLines(run: () => Promise<unknown>): Promise<any[]> {
  const { error } = console
  const lines: any[] = []
  console.error = (line: string) => void lines.push(JSON.parse(line))
  try {
    await run()
  } finally {
    console.error = error
  }
  return lines
}

// ——— the chain

test('the steps run in order, each row from its own version on; a row of the present version meets none of them', async () => {
  const calls: number[] = []
  const step = (n: number) => (p: any) => (calls.push(n), { ...p, path: [...(p.path ?? []), n] })
  const f = await notes({ version: 3, steps: { 1: step(1), 2: step(2) } })
  f.row({ id: 'l' }) // written before there were envelopes
  f.row({ id: 'a' }, 1)
  const [two, three] = [f.row({ id: 'b' }, 2), f.row({ id: 'c' }, 3)]
  await rebuildProjections()
  assert.deepEqual(await f.bodies(), [{ id: 'l', path: [1, 2] }, { id: 'a', path: [1, 2] }, { id: 'b', path: [2] }, { id: 'c' }])
  assert.deepEqual(calls, [1, 2, 1, 2, 2], 'nothing ran for the row of version 3')
  assert.deepEqual(f.contexts.map((c) => [c.eventVersion, c.recordedVersion]), [[3, 1], [3, 1], [3, 2], [3, undefined]])
  assert.ok(!('recordedVersion' in f.contexts[3]))
  calls.length = 0
  await readDomainEvent(three)
  assert.deepEqual(calls, [])
  await readDomainEvent(two)
  assert.deepEqual(calls, [2])
  f.close()
})

test('a row of the present version is parsed once and not copied, an old one is worked on in a copy of its own', async () => {
  const f = await notes({ version: 2, steps: { 1: (p) => ((p.list as number[]).push(9), (p.edited = true), p) } })
  const [old, present] = [f.row({ list: [1] }, 1), f.row({ list: [2] }, 2)]
  const { parse, stringify } = JSON
  const cost = async (seq: number) => {
    const calls: string[] = []
    JSON.parse = (t: string, ...rest: any[]) => (String(t).includes('list') && calls.push('parse'), parse(t, ...rest))
    JSON.stringify = ((v: any, ...rest: any[]) => (v?.list && calls.push('stringify'), (stringify as any)(v, ...rest))) as typeof stringify
    try {
      await readDomainEvent(seq)
    } finally {
      Object.assign(JSON, { parse, stringify })
    }
    return calls
  }
  assert.deepEqual(await cost(present), ['parse'])
  assert.ok((await cost(old)).length > 1)
  for (let i = 0; i < 2; i++) assert.deepEqual((await readDomainEvent(old))!.payload, { list: [1, 9], edited: true }, 'a step that edits what it gets edits a copy')
  assert.equal((await f.storage.domainEventRowBySeq(old))!.payload, '{"list":[1]}')
  f.close()
})

test('what a translation answers reaches the rule as a recorded payload would: plain JSON', async () => {
  const f = await notes({ version: 3, steps: { 1: () => ({ at: new Date(0), gone: undefined }), 2: (p) => ({ ...p, kind: typeof p.at }) } })
  f.row({}, 1)
  await rebuildProjections()
  assert.deepEqual(await f.bodies(), [{ at: '1970-01-01T00:00:00.000Z', kind: 'string' }], 'between two steps as well')
  f.close()
})

test('an event type without a contract has no present shape: its rows are read as recorded', async () => {
  const f = await notes()
  const seq = f.row({ id: 'x' }, 4, 'note.retired')
  const { payload, eventVersion, ...rest } = (await readDomainEvent(seq))!
  assert.deepEqual([payload, eventVersion, 'recordedVersion' in rest], [{ id: 'x' }, 4, false])
  f.close()
})

// ——— the registration and the seal

test('the seal refuses a chain that does not lead from version 1 to the present one, and says what to do', async () => {
  const identity = (p: any) => p
  const refused = async (o: Options, sentence: RegExp) => assert.rejects(() => notes(o), sentence)
  await refused({ version: 3 }, /'note\.written' is at version 3.*nothing translates version 1, 2.*registerEventTranslations/)
  await refused({ version: 3, steps: { 1: identity } }, /'note\.written' is at version 3.*nothing translates version 2 /)
  await refused({ version: 4, steps: { 1: identity, 3: identity } }, /nothing translates version 2 /)
  await refused({ version: 2, steps: { 1: identity, 2: identity } }, /'note\.written'.*step from version 2.*version 2 is the present one.*registerEventVersions\(\{ 'note\.written': 3 \}\).*remove/)
  await refused({ version: 2, steps: { 1: identity, 5: identity } }, /step from version 5/)
  await refused({ steps: { 1: identity } }, /'note\.written'.*no version is registered.*registerEventVersions\(\{ 'note\.written': 2 \}\)/)
  await refused({ extra: () => kernel.registerEventTranslations({ 'note.ghost': { 1: identity } }) }, /translations.*unregistered event type: note\.ghost.*remove/)
  ;(await notes()).close()
  ;(await notes({ version: 1 })).close()
  ;(await notes({ version: 3, steps: { 2: identity, 1: identity } })).close()
})

test('a registration that cannot be meant fails at once, and the registered steps are a copy', async () => {
  const register = (steps: unknown) => () => kernel.registerEventTranslations({ 'note.written': steps as Steps })
  kernel.resetKernelForTests()
  assert.throws(register({ 0: (p: any) => p }), /note\.written.*'0'/)
  assert.throws(register({ first: (p: any) => p }), /note\.written.*'first'/)
  assert.throws(register({ 1: 'x' }), /function/)
  assert.throws(register({ 1: async (p: any) => p }), /async/)
  assert.throws(register({}), /no step/)
  register({ 1: (p: any) => p })()
  assert.throws(register({ 2: (p: any) => p }), /registered twice: note\.written/)
  const steps: Steps = { 1: () => ({ by: 'the registered one' }) }
  const f = await notes({ version: 2, steps })
  steps[1] = () => ({ by: 'another' })
  assert.deepEqual((await readDomainEvent(f.row({}, 1)))!.payload, { by: 'the registered one' })
  assert.throws(register({ 1: (p: any) => p }), /sealed/)
  f.close()
})

// ——— what a translation may not do

test('a translation uses no handle: reads are refused like writes, also when it hides the refusal', async () => {
  let early: kernel.SqlStatement | undefined
  let outside: kernel.SqlStatement | undefined
  const uses: Record<string, () => unknown> = {
    'db.prepare': () => db.prepare('SELECT 1'),
    'db.exec': () => db.exec('SELECT 1'),
    'storageOf().sql': () => storageOf().sql.prepare('SELECT 1').get(),
    'outsideLedger': () => outsideLedger('cache').prepare('SELECT 1').all(),
    'a statement prepared before, get': () => early!.get(),
    'a statement prepared before, all': () => early!.all(),
    'a statement prepared before, run': () => early!.run(),
    'a statement prepared before, outside the ledger': () => outside!.get(),
    'in a try': () => {
      try {
        db.prepare('SELECT 1')
      } catch {
        /* it meant well */
      }
    },
  }
  for (const [what, use] of Object.entries(uses)) {
    const f = await notes({ version: 2, steps: { 1: (p) => (use(), p) } })
    early = db.prepare('SELECT 1')
    outside = outsideLedger('cache').prepare('SELECT 1')
    const seq = f.row({}, 1)
    await assert.rejects(() => readDomainEvent(seq), /note\.written.*version 1.*database/s, what)
    await assert.rejects(() => rebuildProjections(), /database/, what)
    assert.ok(await early.get(), 'the handle works again afterwards')
    await outside.get()
    f.close()
  }
})

test('a translation that answers a promise or nothing is a defect, not a payload', async () => {
  for (const [step, sentence] of [
    [() => Promise.resolve({}), /promise/],
    [() => Promise.reject(new Error('later')), /promise/],
    [() => undefined, /nothing/],
    [() => ({ n: 1n }), /note\.written/],
  ] as const) {
    const f = await notes({ version: 2, steps: { 1: step } })
    const seq = f.row({}, 1)
    await assert.rejects(() => readDomainEvent(seq), sentence)
    f.close()
  }
})

// ——— a translation that fails, a row that is ahead

test('a translation that throws stops the read: a replay throws, a command is refused with an incident, no value gets out', async () => {
  let seq = 0
  const f = await notes({
    version: 2,
    steps: { 1: function broken(p) { throw new Error(`cannot split ${p.secret}`) } },
    execute: () => readDomainEvent(seq),
  })
  seq = f.row({ secret: 'hunter2' }, 1)
  await db.prepare("INSERT INTO notes VALUES (99, '{}')").run()
  await assert.rejects(() => rebuildProjections(), (err: Error & { code?: string }) => {
    assert.match(err.message, new RegExp(`note\\.written.*seq ${seq}.*version 1`))
    assert.doesNotMatch(err.message, /hunter2/, 'the text of the app stays in the cause')
    assert.match((err.cause as Error).message, /hunter2/)
    return true
  })
  assert.equal((await f.bodies()).length, 1, 'the tables are as they were')
  await assert.rejects(() => eventPayloadBefore('note.written', 'n1', { seq: seq + 1, ts: '' }))
  await assert.rejects(() => readDomainEventsAfter(0))
  await assert.rejects(() => readLedger({ kind: 'domain' }))
  let answer: any
  const [line] = await errorLines(async () => (answer = await f.read()))
  assert.deepEqual([answer.ok, answer.code, answer.stage, answer.incident], [false, 'gate.execution_failed', 8, line.incident])
  assert.equal(line.errorCode, 'EVENT_TRANSLATION_FAILED')
  assert.match(line.at[0], /broken/, 'the line points into the translation')
  assert.doesNotMatch(JSON.stringify([answer, line]), /hunter2/)
  f.close()
})

test('a payload that is no JSON is never passed off as the present shape', async () => {
  const f = await notes({ version: 2, steps: { 1: (p) => ({ length: p.length }) } })
  const [old, present] = [f.row('not json', 1), f.row('not json', 2)]
  await assert.rejects(() => readDomainEvent(old), /note\.written/)
  assert.equal((await readDomainEvent(present))!.payload, 'not json', 'as before')
  f.close()
})

test('a row of a later version than the app knows is refused by every read, and by a type that never had a version', async () => {
  for (const o of [{}, { version: 2, steps: { 1: (p: any) => p } }] as Options[]) {
    let seq = 0
    const f = await notes({ ...o, execute: () => readDomainEvent(seq) })
    seq = f.row({ shape: 'of tomorrow' }, 3)
    const ahead = new RegExp(`note\\.written.*seq ${seq}.*version 3.*version ${o.version ?? 1}.*later version of the app`)
    await assert.rejects(() => readDomainEvent(seq), ahead)
    await assert.rejects(() => kernel.readLatestDomainEvent('note.written', 'n1'), ahead)
    await assert.rejects(() => readDomainEventsAfter(0), ahead)
    await assert.rejects(() => readLedger(), ahead)
    await assert.rejects(() => eventPayloadBefore('note.written', 'n1', { seq: seq + 1, ts: '' }), ahead)
    await assert.rejects(() => rebuildProjections(), ahead)
    const [line] = await errorLines(() => f.read())
    assert.equal(line.errorCode, 'EVENT_FROM_LATER_VERSION')
    f.close()
  }
})

test('eventPayloadBefore refuses the row of an engine that ignores the bound', async () => {
  const f = await notes()
  const [, second] = [f.row({ n: 1 }), f.row({ n: 2 })]
  assert.deepEqual(await eventPayloadBefore('note.written', 'n1', { seq: second, ts: '' }), { n: 1 })
  const { latestDomainEventRow } = f.storage
  f.storage.latestDomainEventRow = (type, id) => latestDomainEventRow(type, id)
  await assert.rejects(() => eventPayloadBefore('note.written', 'n1', { seq: second, ts: '' }), /latestDomainEventRow/)
  f.close()
})

// ——— the check over the ledger

test('verifyEventTranslations names what a translation got wrong, by place and without a value', async () => {
  const contract = z.strictObject({ id: z.string(), size: z.number(), tags: z.record(z.string(), z.number()), lines: z.array(z.strictObject({ sku: z.string() })), state: z.string().default('open') })
  const right = { id: 'x', size: 1, tags: {}, lines: [], state: 'open' }
  const f = await notes({ contract, version: 2, steps: { 1: (p) => { if (p.boom) throw new Error('SECRET-VALUE'); return p } } })
  f.row(right, 1)
  const wrong = f.row({ ...right, size: 'SECRET-VALUE', tags: { 'jane@secret.dev': 'SECRET-VALUE' }, lines: [{ sku: 1 }, { sku: 2 }] }, 1)
  const left = f.row({ ...right, 'SECRET-VALUE': 1 }, 1)
  const { state: _, ...without } = right
  const unfilled = f.row(without, 1)
  const thrown = f.row({ boom: true }, 1)
  f.row({ nothing: 'of this is judged' }, 2)
  const later = f.row({}, 3)
  const retired = f.row({}, 1, 'note.retired')
  const found = await verifyEventTranslations()
  assert.deepEqual(found, [
    { event: 'note.retired', recordedVersion: 1, problem: 'no_contract', times: 1, examples: [{ seq: retired }] },
    {
      event: 'note.written', recordedVersion: 1, problem: 'contract', times: 3, examples: [
        { seq: wrong, issues: [{ path: 'size', code: 'invalid_type' }, { path: 'tags.*', code: 'invalid_type' }, { path: 'lines[].sku', code: 'invalid_type' }] },
        { seq: left, issues: [{ path: '(root)', code: 'unrecognized_keys' }] },
        { seq: unfilled, issues: [{ path: 'state', code: 'missing_default' }] },
      ],
    },
    { event: 'note.written', recordedVersion: 1, problem: 'failed', times: 1, examples: [{ seq: thrown, step: 1 }] },
    { event: 'note.written', recordedVersion: 3, problem: 'later_version', times: 1, examples: [{ seq: later }] },
  ])
  assert.doesNotMatch(JSON.stringify(found), /secret/i)
  f.close()
})

test('verifyEventTranslations reads page by page to the end, and its answer stays small', async () => {
  const f = await notes({ contract: z.strictObject({ n: z.string() }), version: 2, steps: { 1: (p) => p } })
  await f.storage.immediate(async () => {
    for (let n = 0; n < 2500; n++) f.row({ n }, 1)
  })
  const [only, ...others] = await verifyEventTranslations()
  assert.deepEqual([only.times, only.examples.length, only.examples[0].seq, others.length], [2500, 10, 1, 0])
  f.close()
})

test('the example of the domain guide does what the guide says', async () => {
  const { load } = writeExamples(new Map([...runnableExamples()].filter(([name]) => name === 'event-translations.ts')))
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  ;(await load('event-translations.ts')).registerContactEvents()
  const seq = storage.insertLegacyDomainRow('contact.added', 'contact', 'c1', JSON.stringify({ contactId: 'c1', fullName: 'Ada King Lovelace' }))
  const { payload, eventVersion, recordedVersion } = (await readDomainEvent(seq))!
  assert.deepEqual([payload, eventVersion, recordedVersion], [{ contactId: 'c1', givenName: 'Ada', familyName: 'King Lovelace' }, 2, 1])
  assert.deepEqual(await verifyEventTranslations(), [])
  storage.close()
})

// ——— where it is published, and where not

test('the inventory lists the steps; no revision knows a translation', async () => {
  const revisions = async (o: Options) => {
    const f = await notes(o)
    const { events } = kernel.buildCatalogInventory()
    f.close()
    return { event: events[0], all: JSON.stringify([kernel.catalogRevisionOf(), kernel.commandRevisionOf('note.read')]) }
  }
  const one = await revisions({ version: 3, steps: { 1: (p) => p, 2: (p) => p } })
  const other = await revisions({ version: 3, steps: { 2: () => ({ another: 1 }), 1: () => ({ behaviour: 1 }) } })
  assert.deepEqual([one.event.version, one.event.translations], [3, [1, 2]])
  assert.equal(one.all, other.all)
  assert.deepEqual((await revisions({})).event.translations, [])
})
