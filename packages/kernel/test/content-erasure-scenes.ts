/**
 * Erasure scenes — an app that takes a person's data out of what it recorded, run on every shipped engine (the kernel's test
 * adapter over SQLite, and Postgres). What an erasure leaves is judged on the raw rows, before and after.
 *
 * The app is assembled twice on one ledger: the first generation kept the hash of a password in its account events, the second
 * one does not.
 */
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import type { SceneStore } from './undo-scenes.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, dropRetiredContent, erasePersonalContent, executeBatch, executeCommand, personal, PROTOCOL_VERSION, readAttempts, readDomainEvent, readDomainEventsAfter, readLatestDomainEvent, readLedger, rebuildProjections } = kernel

export const HASH = 'scrypt:9f8e7d6c5b4a'
const text = z.string()
const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
type Row = Record<string, any>
type Deed = () => Promise<{ events?: kernel.DomainEvent[]; result?: unknown } | void>

export async function assemblePeople({ port, table }: SceneStore, generation: 1 | 2 = 2, { check = false } = {}) {
  kernel.resetKernelForTests()
  if (check) kernel.enableTableCheck()
  kernel.registerStorage(port)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  kernel.registerErrorCodes({ 'person.no': { description: 'No', recovery: 'stop' } })
  const people = table('people')
  await db.exec(`CREATE TABLE IF NOT EXISTS ${people} (id TEXT PRIMARY KEY, name TEXT, email TEXT, plan TEXT NOT NULL, hash TEXT)`)
  const old = generation === 1
  const name = personal(text.min(1))
  const email = personal(text.min(3))

  kernel.registerEventContracts({
    'person.created': z.strictObject({ id: text, name, email, plan: text, ...(old ? { passwordHash: text } : {}) }),
    'person.renamed': z.strictObject({ id: text, from: name, to: name }),
    'person.moved': z.strictObject({ id: text, from: text, to: text, remark: personal(text).optional() }),
    'person.noted': z.strictObject({ id: text, calls: z.array(z.strictObject({ on: text, phone: personal(text) })), labels: z.record(text, personal(text)) }),
    'person.erased': z.strictObject({ id: text }),
  })
  if (!old) {
    kernel.registerEventVersions({ 'person.created': 2 })
    kernel.registerEventTranslations({ 'person.created': { 1: ({ passwordHash: _, ...rest }) => rest } })
  }
  kernel.registerAppProjector({
    initTables: ['people'],
    preservedTables: [],
    rules: (on) =>
      on.tables({ writes: ['people'] }, () => {
        on('person.created', async (p) => void (await db.prepare(`INSERT INTO ${people} VALUES (?,?,?,?,?)`).run(p.id, p.name, p.email, p.plan, p.passwordHash ?? null)))
        on('person.renamed', async (p) => void (await db.prepare(`UPDATE ${people} SET name=? WHERE id=?`).run(p.to, p.id)))
        on('person.moved', async (p) => void (await db.prepare(`UPDATE ${people} SET plan=? WHERE id=?`).run(p.to, p.id)))
        on('person.noted', async () => {})
        on('person.erased', async (p) => void (await db.prepare(`UPDATE ${people} SET name=NULL, email=NULL WHERE id=?`).run(p.id)))
      }),
  })
  const present = async (id: string) => (await db.prepare(`SELECT id, name, email, plan, hash FROM ${people} WHERE id=?`).get(id)) as Row
  const command = (name: string, input: z.ZodType<any>, output: z.ZodType<any>, execute: (i: any) => Promise<{ events: kernel.DomainEvent[]; result: unknown }>) =>
    kernel.registerCommand({ name, description: name, example: name, allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', errors: ['person.no'], input, output, execute })
  const event = (type: string, id: string, payload: object): kernel.DomainEvent => ({ type, aggregate_type: 'person', aggregate_id: id, payload: { id, ...payload } })
  // the first generation takes the hash as it comes, under a name nobody would take for a secret, and answers it
  const digest = old ? { digest: text } : {}
  command('person.create', z.strictObject({ id: text, name: text, email: text, ...digest }), z.strictObject({ id: text, name: personal(text), ...digest }), async (i) => ({
    events: [event('person.created', i.id, { name: i.name, email: i.email, plan: 'free', ...(old ? { passwordHash: i.digest } : {}) })],
    result: { id: i.id, name: i.name, ...(old ? { digest: i.digest } : {}) },
  }))
  command('person.rename', z.strictObject({ id: text, name: text }), z.strictObject({ id: text, now: personal(text) }), async (i) => ({
    events: [event('person.renamed', i.id, { from: (await present(i.id)).name, to: i.name })], result: { id: i.id, now: i.name },
  }))
  command('person.move', z.strictObject({ id: text, plan: text, remark: text.optional() }), z.null(), async (i) => ({
    events: [event('person.moved', i.id, { from: (await present(i.id)).plan, to: i.plan, ...(i.remark ? { remark: i.remark } : {}) })], result: null,
  }))
  command('person.note', z.strictObject({ id: text, calls: z.any(), labels: z.any() }), z.null(), async ({ id, ...rest }) => ({ events: [event('person.noted', id, rest)], result: null }))
  if (old) command('person.greet', z.strictObject({ id: text, greeting: text }), z.strictObject({ said: text }), async (i) => ({ events: [event('person.moved', i.id, { from: 'free', to: 'free' })], result: { said: i.greeting } }))
  command('person.erase', z.strictObject({ id: text }), z.any(), async ({ id }) => ({
    result: await erasePersonalContent({ aggregates: [{ aggregateType: 'person', aggregateId: id }] }),
    events: [event('person.erased', id, {})],
  }))
  let deed: Deed = async () => {}
  command('house.keep', z.strictObject({}), z.any(), async () => {
    const { events = [], result = null } = (await deed()) ?? {}
    return { events, result }
  })

  kernel.registerUndoReadGate(async () => {})
  const undoOf = (id: string, compensation: string, type: string, field: string, input: (e: any) => Record<string, unknown>) =>
    kernel.registerFieldUndo({ id, version: '1.0.0', command: compensation, current: async (aggregateId) => (await present(aggregateId)) ?? null, events: { [type]: { fields: { [field]: (p) => p.from }, input } } })
  undoOf('rename-undo', 'person.rename', 'person.renamed', 'name', (e) => ({ id: e.aggregateId, name: e.payload.from }))
  undoOf('move-undo', 'person.move', 'person.moved', 'plan', (e) => ({ id: e.aggregateId, plan: e.payload.from }))
  const never = { kind: 'unavailable' as const, code: 'person.no', reason: 'This is not undone' }
  kernel.registerUndoPolicies({ 'person.created': never, 'person.noted': never, 'person.erased': never })
  kernel.registerUndoTouches({ 'person.created': '*', 'person.noted': [], 'person.erased': ['email'] })
  kernel.sealRegistries()

  const me: kernel.Identity = { userId: await ensureUser('clerk@t.dev', 'Clerk', 'clerk'), name: 'Clerk', role: 'clerk', scopes: [] }
  const raw = async (name: string, order = 'seq') => ((await db.prepare(`SELECT * FROM ${table(name)} ORDER BY ${order}`).all()) as Row[]).map((r) => ({ ...r }))
  const parsed = (r: Row): Row => ({ ...r, seq: Number(r.seq), payload: JSON.parse(r.payload), ...('meta' in r ? { meta: typeof r.meta === 'string' ? JSON.parse(r.meta) : r.meta } : {}) })
  const run = (name: string, input: Record<string, unknown>) => executeCommand(name, { ...input, contract: contractOf(name) }, me)
  return {
    port, me, run,
    ok: async (name: string, input: Record<string, unknown>) => {
      const res = await run(name, input)
      assert.ok(res.ok, JSON.stringify(res))
      return res as kernel.ExecutionSuccess
    },
    item: (name: string, input: Record<string, unknown>) => ({ name, input: { ...input, contract: contractOf(name) } }),
    keep: (what: Deed) => ((deed = what), run('house.keep', {})),
    people: () => raw('people', 'id'),
    ledger: async () => (await raw('events')).map(parsed),
    attempts: async () => (await raw('attempts')).map(parsed),
    stored: async () => Object.fromEntries((await raw('idempotency', 'request_key')).map((r) => [r.request_key, JSON.parse(r.result_json)])) as Record<string, any>,
    /** The kernel's tables that hold a text anywhere */
    holding: async (literal: string) => {
      const found: string[] = []
      for (const [name, order] of [['events', 'seq'], ['attempts', 'seq'], ['idempotency', 'request_key'], ['users', 'id'], ['delegations', 'id']]) if (JSON.stringify(await raw(name, order)).includes(literal)) found.push(name)
      return found
    },
    /** A ledger written before 0.15 has no operation in its audit records */
    forgetOperations: async () => {
      for (const r of await raw('events'))
        if (r.kind === 'audit') {
          const { operationId: _, ...rest } = JSON.parse(r.payload)
          await db.prepare(`UPDATE ${table('events')} SET payload=? WHERE seq=?`).run(JSON.stringify(rest), r.seq)
        }
    },
    alter: (sql: (name: (t: string) => string) => string, ...args: unknown[]) => db.prepare(sql(table)).run(...args),
  }
}
/** An app whose event contract is open: what it does not declare is recorded. The second generation drops two fields of it, and its translation
 * only adds what is new */
async function assembleGuests({ port, table }: SceneStore, generation: 1 | 2) {
  kernel.resetKernelForTests()
  kernel.registerStorage(port)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  await db.exec(`CREATE TABLE IF NOT EXISTS ${table('guests')} (id TEXT)`)
  const old = generation === 1
  const party = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('person'), label: personal(text) }), z.strictObject({ kind: z.literal('company'), label: text })])
  const devices = z.array(z.looseObject({ on: text, ...(old ? { token: text } : {}) }))
  kernel.registerEventContracts({
    'guest.seen': z.looseObject({ id: text, name: personal(text), devices, ...(old ? { passwordHash: text } : { plan: text }) }),
    'guest.noted': z.strictObject({ id: text, text }),
    'guest.invited': z.strictObject({ id: text, parties: z.array(party) }),
    'guest.named': z.strictObject({ id: text, name: personal(text) }),
  })
  if (!old) {
    kernel.registerEventVersions({ 'guest.seen': 2 })
    kernel.registerEventTranslations({ 'guest.seen': { 1: (p) => ({ ...p, plan: 'free' }) } })
  }
  kernel.registerAppProjector({ initTables: ['guests'], preservedTables: [], rules: (on) => on.tables({ writes: ['guests'] }, () => { for (const type of ['guest.seen', 'guest.noted', 'guest.invited', 'guest.named']) on(type, async () => {}) }) })
  const event = (type: string, payload: Row): kernel.DomainEvent => ({ type, aggregate_type: 'guest', aggregate_id: payload.id, payload })
  const command = (name: string, input: z.ZodType<any>, output: z.ZodType<any>, execute: (i: any) => Promise<{ events: kernel.DomainEvent[]; result: unknown }>) =>
    kernel.registerCommand({ name, description: name, example: name, allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input, output, execute })
  if (old)
    command('guest.see', z.strictObject({ id: text, name: text, devices, passwordHash: text, nick: text }), z.looseObject({ id: text }), async (i) => ({
      events: [event('guest.seen', i)], result: { id: i.id, passwordHash: i.passwordHash, digest: i.passwordHash, nick: i.nick },
    }))
  else
    command('guest.see', z.strictObject({ id: text, name: text, devices, extra: z.any() }), z.looseObject({ id: text, said: text.optional() }), async ({ extra, ...i }) => ({
      events: [event('guest.seen', { ...i, ...extra, plan: 'free' })], result: { id: i.id, ...extra },
    }))
  command('guest.note', z.strictObject({ id: text, text }), z.null(), async (i) => ({ events: [event('guest.noted', i)], result: null }))
  command('guest.invite', z.strictObject({ id: text, parties: z.array(party) }), z.strictObject({ parties: z.array(party) }), async (i) => ({ events: [event('guest.invited', i)], result: { parties: i.parties } }))
  command('guest.import', z.strictObject({ guests: z.array(z.strictObject({ id: text, name: text })) }), z.strictObject({ names: z.array(personal(text)) }), async (i) => ({
    events: i.guests.map((g: Row) => event('guest.named', g)), result: { names: i.guests.map((g: Row) => g.name) },
  }))
  let deed: Deed = async () => {}
  command('house.keep', z.strictObject({}), z.any(), async () => {
    const { events = [], result = null } = (await deed()) ?? {}
    return { events, result }
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(kernel.allEventContractTypes().map((type) => [type, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('clerk@t.dev', 'Clerk', 'clerk'), name: 'Clerk', role: 'clerk', scopes: [] }
  const run = (name: string, input: Record<string, unknown>) => executeCommand(name, { ...input, contract: contractOf(name) }, me)
  const raw = async (name: string) => ((await db.prepare(`SELECT * FROM ${table(name)}`).all()) as Row[]).map((r) => ({ ...r }))
  return {
    ok: async (name: string, input: Record<string, unknown>) => {
      const res = await run(name, input)
      assert.ok(res.ok, JSON.stringify(res))
    },
    keep: (what: Deed) => ((deed = what), run('house.keep', {})),
    domain: async () =>
      (await raw('events')).filter((r) => r.kind === 'domain').sort((a, b) => Number(a.seq) - Number(b.seq))
        .map((r): Row => ({ ...r, seq: Number(r.seq), payload: JSON.parse(r.payload), meta: typeof r.meta === 'string' ? JSON.parse(r.meta) : r.meta })),
    stored: async () => Object.fromEntries((await raw('idempotency')).map((r) => [r.request_key, JSON.parse(r.result_json)])) as Record<string, any>,
    holding: async (literal: string) => {
      const found: string[] = []
      for (const name of ['events', 'attempts', 'idempotency', 'users', 'delegations']) if (JSON.stringify(await raw(name)).includes(literal)) found.push(name)
      return found
    },
  }
}
/** The refusal of a usage that cannot be meant is told to the caller; what is unexpected is only in the cause */
const causeOf = (res: kernel.ExecutionResult) => String((/^gate\.erasure_/.test((res as kernel.ExecutionRefusal).code ?? '') ? (res as kernel.ExecutionRefusal).reason : ((res as kernel.ExecutionRefusal).cause as Error)?.message))

type People = Awaited<ReturnType<typeof assemblePeople>>
const ada = (more: object = {}) => ({ id: 'a', name: 'Ada', email: 'ada@x.dev', ...more })
const bob = (more: object = {}) => ({ id: 'b', name: 'Bob', email: 'bob@x.dev', ...more })
const person = (id: string) => ({ aggregates: [{ aggregateType: 'person', aggregateId: id }] })
const NONE = { events: 0, audits: 0, attempts: 0, storedResults: 0, auditsNotFound: 0, eventsWithoutContract: 0, undeclaredLeft: 0 }
const NONE_ERASED = { ...NONE, fields: 0, wideOptionUnknown: 0, wideBehindFunction: 0, wideOtherKind: 0, sharedOperations: 0 }
const NONE_DROPPED = { ...NONE, declaredLeft: 0 }
const without = (row: Row, ...keys: string[]) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)))

export function contentErasureScenes(engine: string, test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<SceneStore>): void {
  const scene = (name: string, fn: (store: SceneStore) => Promise<void>) =>
    test(`${engine} erasure: ${name}`, async () => {
      const store = await open()
      try {
        await fn(store)
      } finally {
        await store.close()
      }
    })

  scene('a person is erased — marked fields, the input and the name in the audit, the stored result, and nothing else', async (store) => {
    const f = await assemblePeople(store)
    await f.ok('person.create', ada({ requestKey: 'k-a' }))
    await f.ok('person.create', bob({ requestKey: 'k-b' }))
    await f.ok('person.rename', { id: 'a', name: 'Ada King' })
    await f.ok('person.note', { id: 'a', calls: [{ on: 'mon', phone: '555-1' }, { on: 'tue', phone: '555-2' }], labels: { mother: 'Annabella' } })
    const before = await f.ledger()
    const res = await f.ok('person.erase', { id: 'a' })
    const after = await f.ledger()

    assert.deepEqual(res.result, { ...NONE_ERASED, events: 3, fields: 7, audits: 3, storedResults: 1 })
    const [created, , ofBob, , renamed, , noted] = after
    const note = (paths: string[]) => [{ operationId: res.operation!.id, at: created.meta.contentErased[0].at, paths }]
    assert.match(created.meta.contentErased[0].at, /^\d{4}-.*Z$/)
    assert.deepEqual([created.payload, created.meta.contentErased], [{ id: 'a', name: null, email: null, plan: 'free' }, note(['email', 'name'])])
    assert.deepEqual([renamed.payload, renamed.meta.contentErased], [{ id: 'a', from: null, to: null }, note(['from', 'to'])])
    assert.deepEqual([noted.payload, noted.meta.contentErased], [{ id: 'a', calls: [{ on: 'mon', phone: null }, { on: 'tue', phone: null }], labels: {} }, note(['calls[].phone', 'labels.*'])])
    for (const [i, was] of before.entries()) {
      const is = after[i]
      assert.deepEqual(without(is, 'payload', 'meta'), without(was, 'payload', 'meta'), 'number, time, kind, type, version and target')
      if (is.kind === 'domain') assert.deepEqual(without(is.meta, 'contentErased'), was.meta, 'the envelope')
      else if (i !== 3) {
        assert.deepEqual(is.payload.contentErased, note(['input', 'subject.name']))
        assert.deepEqual(without(is.payload, 'contentErased'), { ...was.payload, input: null, subject: { ...was.payload.subject, name: null } })
      }
    }
    assert.deepEqual([ofBob, after[3]], before.slice(2, 4), 'the other person is not touched')

    // counts and no values: the audit of the command that did it
    const audit = after.at(-1)!.payload
    assert.deepEqual(audit.kernelWork, [{ kind: 'content.personal_erased', ...NONE_ERASED, events: 3, fields: 7, audits: 3, storedResults: 1 }])
    assert.equal(audit.operationId, res.operation!.id, 'the note on a row leads here')
    for (const value of ['Ada', 'ada@x.dev', '555-', 'Annabella', 'mother']) assert.deepEqual(await f.holding(value), [], value)

    // the key still answers, and says what is missing
    const again = await f.ok('person.create', ada({ requestKey: 'k-a' }))
    assert.deepEqual([again.replayed, again.result, again.omitted], [true, { id: 'a' }, ['name']])
    assert.deepEqual((await f.ok('person.create', bob({ requestKey: 'k-b' }))).result, { id: 'b', name: 'Bob' })

    // what is erased already is not counted again, and gets no second note
    const second = await f.ok('person.erase', { id: 'a' })
    assert.deepEqual(second.result, { ...NONE_ERASED, audits: 1 }, 'only the record of the first erasure is new')
    assert.equal((await f.ledger())[0].meta.contentErased.length, 1)
  })

  scene('a replay after an erasure gives what the live tables hold, and every read tells an erased value', async (store) => {
    const f = await assemblePeople(store)
    const first = await f.ok('person.create', ada())
    await f.ok('person.create', bob())
    await f.ok('person.rename', { id: 'a', name: 'Ada King' })
    await f.ok('person.erase', { id: 'a' })
    const live = await f.people()
    assert.deepEqual(live, [{ id: 'a', name: null, email: null, plan: 'free', hash: null }, { id: 'b', name: 'Bob', email: 'bob@x.dev', plan: 'free', hash: null }])
    await rebuildProjections()
    assert.deepEqual(await f.people(), live)
    if (store.port.tableActivity) assert.deepEqual(await kernel.verifyProjectionTables(), [])
    assert.deepEqual(await kernel.verifyEventTranslations(), [])

    const { seq } = first.operation!
    const reads = [await readDomainEvent(seq), await readLatestDomainEvent('person.created', 'a'), (await readDomainEventsAfter(0))[0], (await readLedger({ limit: 1 }))[0], await kernel.domainEventBefore('person.created', 'a', { seq: 99, ts: '' })]
    for (const row of reads) {
      assert.deepEqual(row!.payload, { id: 'a', name: null, email: null, plan: 'free' })
      assert.deepEqual(row!.contentErased?.[0].paths, ['email', 'name'])
    }
    assert.equal((await kernel.eventPayloadBefore('person.created', 'a', { seq: 99, ts: '' })).name, null)
    assert.ok(!('contentErased' in (await readLatestDomainEvent('person.created', 'b'))!))
  })

  scene('audit records and attempts by their own numbers', async (store) => {
    const f = await assemblePeople(store)
    await f.ok('house.keep', {})
    await f.run('person.create', ada({ colour: 'red' }))
    await f.ok('person.create', ada({ dryRun: true }))
    await f.run('nope', { x: 1 })
    await executeBatch([f.item('person.create', ada()), f.item('nope', {})], f.me)
    const before = { ledger: await f.ledger(), attempts: await f.attempts() }
    const seqs = before.attempts.map((r) => r.seq)
    const res = (await f.keep(async () => ({ result: await erasePersonalContent({ audits: [before.ledger[0].seq], attempts: [...seqs, 9999] }) }))) as kernel.ExecutionSuccess
    assert.deepEqual(res.result, { ...NONE_ERASED, audits: 1, attempts: 4 })
    const after = await f.attempts()
    for (const [i, was] of before.attempts.entries()) {
      const { contentErased, ...is } = after[i].payload
      assert.deepEqual(contentErased.length, 1)
      assert.deepEqual(without(after[i], 'payload'), without(was, 'payload'))
      assert.deepEqual(is, { ...without(was.payload, 'undeclaredFields', 'inputNotKept'), input: null, subject: { ...was.payload.subject, name: null }, ...(was.payload.reason ? { reason: null } : {}) })
    }
    assert.deepEqual((await f.ledger())[0].payload.subject.name, null)
    assert.equal((await f.ledger()).at(-1)!.payload.operationId, contentErasedBy(after[0]), 'a command without an event is found from the note as well')
    assert.deepEqual(await f.holding('ada@x.dev'), [])
    assert.equal((await readAttempts()).length, 4)
  })

  scene('the sentence of a refusal goes too, and what kind of refusal it was stays', async (store) => {
    const f = await assemblePeople(store)
    const SENTENCE = 'Ada Lovelace is registered already'
    assert.equal(((await f.keep(async () => { throw new kernel.GateError(6, 'invariant', SENTENCE, { code: 'person.no', recovery: { query: 'people' } }) })) as kernel.ExecutionRefusal).reason, SENTENCE)
    // what a kernel before 0.15 wrote into the ledger: a refusal, a refused batch, a redelivery, and a refusal of which all but the sentence went before
    const subject = { userId: 'u-1', name: 'Old Clerk', role: 'clerk', act: null, del: null }
    const refused = { command: 'person.create', subject, result: 'refused', input: { id: 'a' }, stage: 6, stageName: 'invariant', reason: SENTENCE, code: 'person.gone', recovery: { action: 'stop' }, codeUnregistered: true, incident: 'i-1' }
    const earlier = { operationId: 'op-0', at: '2026-01-01T00:00:00.000Z', paths: ['input', 'subject.name'] }
    const olds: Row[] = [
      refused,
      { ...refused, command: 'batch', input: [], reason: `#1 person.create: ${SENTENCE}` },
      { command: 'person.create', subject, result: 'replay', input: { id: 'a' } },
      { ...refused, subject: { ...subject, name: null }, input: null, contentErased: [earlier] },
    ]
    for (const old of olds) await f.alter((t) => `INSERT INTO ${t('events')} (ts, kind, type, payload) VALUES ('2025-01-01T00:00:00.000Z','audit','audit.command',?)`, JSON.stringify(old))
    const [attempt] = await f.attempts()
    const before = await f.ledger()
    const selection = { audits: before.map((r) => r.seq), attempts: [attempt.seq] }

    // a retired field is not about a person: this request leaves the sentence
    assert.ok((await f.keep(async () => void (await dropRetiredContent(selection)))).ok)
    assert.equal((await f.attempts())[0].payload.reason, SENTENCE)
    assert.deepEqual((await f.ledger()).slice(0, 4).map((r) => r.payload.reason), olds.map((o) => o.reason))

    const erase = async () => (await f.keep(async () => ({ result: await erasePersonalContent(selection) }))) as kernel.ExecutionSuccess
    const done = await erase()
    assert.deepEqual(done.result, { ...NONE_ERASED, audits: 4, attempts: 1 }, 'the sentence alone is a change as well')
    assert.deepEqual((await f.ledger()).at(-1)!.payload.kernelWork, [{ kind: 'content.personal_erased', ...NONE_ERASED, audits: 4, attempts: 1 }])
    assert.deepEqual(await f.holding('Lovelace'), [])

    // the reads a surface has: the note names what went
    const shown = (await readLedger({ limit: 4 })).map((r) => r.payload as Row)
    const paths = (payload: Row) => payload.contentErased.at(-1).paths
    assert.deepEqual(shown.map(paths), [['input', 'subject.name', 'reason'], ['input', 'subject.name', 'reason'], ['input', 'subject.name'], ['reason']])
    for (const [i, is] of shown.entries())
      assert.deepEqual(without(is, 'contentErased'), { ...without(olds[i], 'contentErased'), input: null, subject: { ...subject, name: null }, ...(olds[i].reason ? { reason: null } : {}) })
    assert.deepEqual(shown[3].contentErased.map((n: Row) => n.operationId), ['op-0', shown[0].contentErased.at(-1).operationId])
    const [read] = await readAttempts()
    const payload = read.payload as Row
    assert.deepEqual([payload.reason, payload.code, payload.stage, payload.stageName, payload.recovery, payload.result, read.command], [null, 'person.no', 6, 'invariant', { action: 'stop', query: 'people' }, 'refused', 'house.keep'])
    assert.deepEqual([payload.subject.userId, payload.subject.name, paths(payload)], [f.me.userId, null, ['input', 'subject.name', 'reason']])

    assert.deepEqual((await erase()).result, NONE_ERASED)
  })
  const contentErasedBy = (row: Row) => row.payload.contentErased[0].operationId

  scene('an erasure that is refused after it leaves no trace, and nothing erased comes back', async (store) => {
    const f = await assemblePeople(store)
    await f.ok('person.create', ada({ requestKey: 'k' }))
    await f.run('person.create', ada({ colour: 'red' }))
    const all = async () => [await f.ledger(), await f.stored(), await f.people()]
    const before = await all()
    const [attempt] = await f.attempts()
    const no = () => { throw new kernel.GateError(8, 'execute', 'No', { code: 'person.no' }) }
    // the inner refusal is recorded in the same transaction on an engine with one writer, and written again after the rollback
    const inner = async () => void (await f.run('person.create', { id: 'zed' }))
    const refused = await f.keep(async () => (await inner(), await erasePersonalContent({ ...person('a'), attempts: [attempt.seq] }), no()))
    assert.equal((refused as kernel.ExecutionRefusal).code, 'person.no')
    assert.deepEqual(await all(), before)
    assert.deepEqual((await f.attempts())[0], attempt)
    assert.equal((await f.attempts()).filter((r) => JSON.stringify(r.payload.input ?? null).includes('zed')).length, 1)

    // the same with success: what was erased stays erased, and the inner refusal is there once
    assert.ok((await f.keep(async () => (await inner(), await erasePersonalContent({ ...person('a'), attempts: [attempt.seq] }), {}))).ok)
    assert.deepEqual(await f.holding('ada@x.dev'), [])
    assert.equal((await f.attempts()).filter((r) => JSON.stringify(r.payload.input ?? null).includes('zed')).length, 2)
  })

  scene('a batch: only the items of the selected operations lose something', async (store) => {
    const f = await assemblePeople(store)
    const res = await executeBatch([f.item('person.create', ada()), f.item('person.create', bob())], f.me, 'k')
    assert.ok(res.ok, JSON.stringify(res))
    const out = (await f.ok('person.erase', { id: 'a' })).result as Row
    assert.deepEqual([out.events, out.audits, out.storedResults], [1, 1, 1])
    const again = (await executeBatch([f.item('person.create', ada()), f.item('person.create', bob())], f.me, 'k')) as kernel.ExecutionSuccess
    assert.equal(again.replayed, true)
    assert.deepEqual((again.results as Row[]).map((r) => [r.result, r.omitted]), [[{ id: 'a' }, ['name']], [{ id: 'b', name: 'Bob' }, undefined]])
  })

  scene('undo: a value that was erased is not restored, and one that was not still is', async (store) => {
    const f = await assemblePeople(store)
    await f.ok('person.create', ada())
    const renamed = (await f.ok('person.rename', { id: 'a', name: 'Ada King' })).operation!.seq
    const moved = (await f.ok('person.move', { id: 'a', plan: 'paid', remark: 'asked for by Ada' })).operation!.seq
    const preview = async (sourceSeq: number) => (await kernel.previewUndo({ sourceSeq }, f.me)) as kernel.UndoPreview
    const planned = await preview(renamed)
    assert.equal(planned.status, 'available')
    await f.ok('person.erase', { id: 'a' })
    const p = await preview(renamed)
    assert.deepEqual([p.status, p.blockers[0]?.code, p.changes], ['blocked', 'undo.content_erased', []])
    assert.match(p.blockers[0].reason, new RegExp(`seq ${renamed}`))
    const refused = (await kernel.executeUndo({ sourceSeq: renamed, expectedPlanHash: planned.planHash! }, f.me)) as kernel.ExecutionRefusal
    assert.equal(refused.code, 'undo.content_erased')
    assert.equal((await f.people())[0].name, null)
    // the erased remark is not part of what this undo restores
    const q = await preview(moved)
    assert.deepEqual([q.status, q.changes], ['available', [{ target: 'person:a', field: 'plan', before: 'paid', after: 'free' }]])
    assert.ok((await kernel.executeUndo({ sourceSeq: moved, expectedPlanHash: q.planHash! }, f.me)).ok)
    assert.equal((await f.people())[0].plan, 'free')
  })

  scene('the stored result and the record of an undo go like those of any operation', async (store) => {
    const f = await assemblePeople(store)
    await f.ok('person.create', ada())
    const sourceSeq = (await f.ok('person.rename', { id: 'a', name: 'Ada King' })).operation!.seq
    const { planHash } = (await kernel.previewUndo({ sourceSeq }, f.me)) as kernel.UndoPreview
    const undo = () => kernel.executeUndo({ sourceSeq, expectedPlanHash: planHash!, requestKey: 'u' }, f.me) as Promise<kernel.ExecutionSuccess>
    assert.deepEqual((await undo()).result, { id: 'a', now: 'Ada' })
    await f.ok('person.erase', { id: 'a' })
    assert.deepEqual(await f.holding('Ada'), [])
    const again = await undo()
    assert.deepEqual([again.replayed, again.result, again.omitted], [true, { id: 'a' }, ['now']])
  })

  scene('an old event is erased through the present shape', async (store) => {
    const f1 = await assemblePeople(store, 1)
    await f1.ok('person.create', ada({ digest: HASH }))
    const f = await assemblePeople(store, 2)
    const out = (await f.ok('person.erase', { id: 'a' })).result as Row
    assert.deepEqual([out.events, out.fields], [1, 2])
    const [row] = await f.ledger()
    assert.deepEqual([row.version, row.meta.eventVersion, row.payload], [2, 2, { id: 'a', name: null, email: null, plan: 'free' }])
    assert.deepEqual([row.meta.contentErased[0].fromVersion, row.meta.contentErased[0].paths], [1, ['email', 'name']])
    const read = (await readDomainEvent(row.seq))!
    assert.deepEqual([read.eventVersion, 'recordedVersion' in read], [2, false])
  })

  scene('a retired field goes for good — no kernel table holds the old hash, and names and addresses stay', async (store) => {
    const f1 = await assemblePeople(store, 1)
    await f1.ok('person.create', ada({ digest: HASH, requestKey: 'k-a' }))
    await f1.ok('person.create', bob({ digest: HASH, requestKey: 'k-b' }))
    assert.ok((await executeBatch([f1.item('person.create', { id: 'c', name: 'Cleo', email: 'c@x.dev', digest: HASH })], f1.me, 'k-c')).ok)
    await f1.ok('person.rename', { id: 'a', name: 'Ada King' })
    await f1.ok('person.greet', { id: 'a', greeting: HASH, requestKey: 'k-g' }) // a command the next generation does not have
    await f1.run('person.create', ada({ digest: HASH, dryRun: true }))
    await executeBatch([f1.item('person.create', bob({ digest: HASH })), f1.item('nope', {})], f1.me)
    await f1.forgetOperations()
    // a row from before envelopes, one from before input was masked, and a stored result without its operation
    await f1.alter((t) => `INSERT INTO ${t('events')} (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES ('2025-01-01T00:00:00.000Z','domain','person.created','person','d',?)`, JSON.stringify({ id: 'd', name: 'Dan', email: 'd@x.dev', plan: 'free', passwordHash: HASH }))
    await f1.alter((t) => `INSERT INTO ${t('events')} (ts, kind, type, payload) VALUES ('2025-01-01T00:00:00.000Z','audit','audit.command',?)`, JSON.stringify({ command: 'person.create', subject: { userId: 'u', name: 'Old Clerk' }, result: 'ok', input: { id: 'd', name: 'Dan', email: 'd@x.dev', passwordHash: HASH } }))
    const { operation: _, ...pointless } = (await f1.stored())['k-b']
    await f1.alter((t) => `UPDATE ${t('idempotency')} SET result_json=? WHERE request_key='k-b'`, JSON.stringify(pointless))
    assert.deepEqual(await f1.holding(HASH), ['events', 'attempts', 'idempotency'])

    const f = await assemblePeople(store, 2)
    await rebuildProjections()
    const live = await f.people()
    const before = await f.ledger()
    const domain = before.filter((r) => r.type === 'person.created')
    const audits = before.filter((r) => r.kind === 'audit').map((r) => r.seq)
    const res = (await f.keep(async () => ({
      result: await dropRetiredContent({
        aggregates: ['a', 'b', 'c', 'd'].map((id) => ({ aggregateType: 'person', aggregateId: id })),
        audits, attempts: (await f.attempts()).map((r) => r.seq),
        requests: [{ userId: f.me.userId, command: 'person.create', requestKey: 'k-b' }],
      }),
    }))) as kernel.ExecutionSuccess
    assert.ok(res.ok, JSON.stringify(res))
    assert.deepEqual(await f.holding(HASH), [], 'the literal is nowhere')
    assert.deepEqual(res.result, { ...NONE_DROPPED, events: 4, audits: 5, attempts: 2, storedResults: 4, auditsNotFound: 6 })

    const after = await f.ledger()
    for (const was of domain) {
      const is = after.find((r) => r.seq === was.seq)!
      const { passwordHash: _hash, ...rest } = was.payload
      assert.deepEqual([is.payload, is.version], [rest, 2])
      assert.deepEqual(without(is, 'payload', 'meta', 'version'), without(was, 'payload', 'meta', 'version'))
      assert.deepEqual(is.meta.contentErased.map((n: Row) => [n.paths, n.fromVersion]), [[[], 1]])
      assert.deepEqual(without(is.meta, 'contentErased'), { ...was.meta, eventVersion: 2 })
    }
    assert.deepEqual(after.find((r) => r.type === 'person.renamed'), before.find((r) => r.type === 'person.renamed'), 'an event of the present version is left alone')
    const inputs = after.filter((r) => r.kind === 'audit' && r.payload.command === 'person.create').map((r) => r.payload)
    assert.deepEqual(inputs.map((p) => [p.input.name, p.input.email]), [['Ada', 'ada@x.dev'], ['Bob', 'bob@x.dev'], ['Cleo', 'c@x.dev'], ['Dan', 'd@x.dev']])
    assert.deepEqual([inputs[0].undeclaredFields, inputs[0].subject.name], [['digest'], 'Clerk'])
    const stored = await f.stored()
    assert.deepEqual([stored['k-a'].result, stored['k-a'].omitted], [{ id: 'a', name: 'Ada' }, ['digest']])
    assert.deepEqual([stored['k-b'].result, stored['k-c'].result.results[0].result], [{ id: 'b', name: 'Bob' }, { id: 'c', name: 'Cleo' }])
    assert.deepEqual(['result' in stored['k-g'], stored['k-g'].omitted], [false, ['(root)']])

    assert.deepEqual((await f.people()), live)
    await rebuildProjections()
    assert.deepEqual(await f.people(), live, 'and the replay agrees')
    // nothing is left to do
    const again = (await f.keep(async () => ({ result: await dropRetiredContent({ ...person('a'), audits, attempts: [1, 2] }) }))) as kernel.ExecutionSuccess
    assert.deepEqual(again.result, { ...NONE_DROPPED, auditsNotFound: 3 })
  })

  // ===== contracts that are open, choices between shapes, operations about several people =====

  const guests = (id: string) => ({ aggregates: [{ aggregateType: 'guest', aggregateId: id }] })
  const HOW = { fields: { 'guest.seen': ['passwordHash', 'devices[].token'] } }

  scene('an open contract — nothing is dropped until the app names it, and then it is nowhere', async (store) => {
    const f1 = await assembleGuests(store, 1)
    const seen = (id: string, more: object = {}) => ({ id, name: 'Ada', passwordHash: HASH, devices: [{ on: 'mon', token: HASH }], nick: 'Addie', ...more })
    await f1.ok('guest.see', seen('a', { requestKey: 'k-a' }))
    await f1.ok('guest.see', seen('b', { dryRun: true }))
    await f1.ok('guest.note', { id: 'a', text: 'hello' })
    const f = await assembleGuests(store, 2)
    await f.ok('guest.see', { id: 'c', name: 'Cleo', devices: [], extra: { passwordHash: HASH } }) // in the present version, and it holds one as well
    assert.deepEqual(await f.holding(HASH), ['events', 'attempts', 'idempotency'])
    const all = async () => [await f.domain(), await f.stored()]
    const before = await all()
    const both = { aggregates: [...guests('a').aggregates, ...guests('c').aggregates], attempts: [1] }

    // the translation carries the old fields along, and an event of the present version has them too: neither is told as done
    for (const [selection, named, why] of [
      [guests('a'), undefined, /the contract of event 'guest\.seen' lets fields through at '\(root\)' that it does not declare/],
      [guests('c'), {}, /name the paths to drop/],
      [guests('a'), { fields: { 'guest.seen': [] } }, /a list of one or more paths/],
      [guests('a'), { fields: { 'guest.seen': ['devices[]'] } }, /An element of a list has no path of its own/],
      [guests('a'), { fields: { 'guest.seen': ['passwordHash', 'devices[].on'] } }, /names 'devices\[\]\.on', which its present contract declares/],
      [guests('a'), { fields: { 'guest.sene': ['passwordHash'] } }, /names 'guest\.sene', and there is no event type/],
      [guests('a'), { field: { 'guest.seen': ['passwordHash'] } }, /there is no 'field'/],
      [guests('a'), { ...HOW, resultFields: { 'guest.see': ['id'] } }, /`resultFields` of 'guest\.see' names 'id'/],
    ] as Array<[kernel.ContentSelection, any, RegExp]>) {
      const res = await f.keep(async () => void (await dropRetiredContent(selection, named)))
      assert.match(causeOf(res), why)
      assert.equal((res as kernel.ExecutionRefusal).code, 'gate.erasure_fields_invalid')
      assert.deepEqual(await all(), before)
    }

    const drop = async () => ((await f.keep(async () => ({ result: await dropRetiredContent(both, { ...HOW, resultFields: { 'guest.see': ['digest'] } }) }))) as kernel.ExecutionSuccess).result
    assert.deepEqual(await drop(), { ...NONE_DROPPED, events: 2, audits: 1, attempts: 1, storedResults: 1, undeclaredLeft: 2 }, 'the nickname is not declared either, and it was not named')
    assert.deepEqual(await f.holding(HASH), [])
    const rows = await f.domain()
    assert.deepEqual(rows.map((r) => [r.payload, r.version]), [
      [{ id: 'a', name: 'Ada', devices: [{ on: 'mon' }], nick: 'Addie', plan: 'free' }, 2],
      [{ id: 'a', text: 'hello' }, 1],
      [{ id: 'c', name: 'Cleo', devices: [], plan: 'free' }, 2],
    ])
    assert.deepEqual(rows[0].meta.contentErased.map((n: Row) => [n.paths, n.fromVersion]), [[['passwordHash', 'devices[].token'], 1]])
    assert.deepEqual(rows[2].meta.contentErased.map((n: Row) => [n.paths, n.fromVersion]), [[['passwordHash'], undefined]])
    assert.deepEqual([(await f.stored())['k-a'].result, (await f.stored())['k-a'].omitted], [{ id: 'a', nick: 'Addie' }, ['digest', 'passwordHash']])
    // only what changed is counted
    assert.deepEqual(await drop(), { ...NONE_DROPPED, undeclaredLeft: 2 })
  })

  scene('what a command declares today is in use — a stored result keeps it, and the answer says so', async (store) => {
    const f = await assembleGuests(store, 2)
    await f.ok('guest.see', { id: 'c', name: 'Cleo', devices: [], extra: { said: 'hi' }, requestKey: 'k' })
    const [stored] = Object.values(await f.stored())
    assert.deepEqual(stored.result, { id: 'c', said: 'hi' })
    const res = (await f.keep(async () => ({ result: await dropRetiredContent(guests('c'), { fields: { 'guest.seen': ['said'] } }) }))) as kernel.ExecutionSuccess
    assert.deepEqual(res.result, { ...NONE_DROPPED, events: 1, declaredLeft: 1 })
    assert.deepEqual(Object.values(await f.stored()), [stored])
    // and a result that is stored today is what it would be stored as: an undeclared field that is let through stays
    await f.ok('guest.see', { id: 'd', name: 'Dan', devices: [], extra: { more: 1 }, requestKey: 'l' })
    const before = await f.stored()
    assert.equal(before['l'].result.more, 1)
    assert.ok((await f.keep(async () => void (await dropRetiredContent(guests('d'), HOW)))).ok)
    assert.deepEqual(await f.stored(), before)
  })

  scene('in a choice of shapes only the marks of the own shape are blanked, in the event and in the stored result', async (store) => {
    const f = await assembleGuests(store, 2)
    const parties = [{ kind: 'company', label: 'ACME Corp' }, { kind: 'person', label: 'Ada' }]
    await f.ok('guest.invite', { id: 'a', parties, requestKey: 'k' })
    const erase = async () => ((await f.keep(async () => ({ result: await erasePersonalContent(guests('a')) }))) as kernel.ExecutionSuccess).result
    assert.deepEqual(await erase(), { ...NONE_ERASED, events: 1, fields: 1, audits: 1, storedResults: 1 })
    assert.deepEqual((await f.domain())[0].payload.parties, [parties[0], { kind: 'person', label: null }])
    assert.deepEqual((await f.stored())['k'].result, { parties: [parties[0], { kind: 'person' }] })
    assert.deepEqual(await erase(), NONE_ERASED)
  })

  scene('an operation about several people is one record, and the answer counts it', async (store) => {
    const f = await assembleGuests(store, 2)
    await f.ok('guest.import', { guests: [{ id: 'a', name: 'Ada' }, { id: 'b', name: 'Bob' }], requestKey: 'k' })
    await f.ok('guest.import', { guests: [{ id: 'a', name: 'Ada' }, { id: 'a', name: 'Ada' }] })
    const erase = async (selection: kernel.ContentSelection) => ((await f.keep(async () => ({ result: await erasePersonalContent(selection) }))) as kernel.ExecutionSuccess).result
    assert.deepEqual(await erase(guests('a')), { ...NONE_ERASED, events: 3, fields: 3, audits: 2, storedResults: 1, sharedOperations: 1 })
    assert.equal((await f.domain()).find((r) => r.aggregate_id === 'b')!.payload.name, 'Bob')
    assert.deepEqual((await f.stored())['k'].result, { names: [null, null] })
    assert.deepEqual(await erase(guests('b')), { ...NONE_ERASED, events: 1, fields: 1 }, 'its record went before')
    await f.ok('guest.import', { guests: [{ id: 'a', name: 'Ada' }, { id: 'b', name: 'Bob' }] })
    assert.equal((await erase({ aggregates: [...guests('a').aggregates, ...guests('b').aggregates] }) as Row).sharedOperations, 0, 'both are selected')
  })

  scene('a target without an event, and an error the command caught: the command fails, and nothing is changed', async (store) => {
    const f = await assemblePeople(store)
    await f.ok('person.create', ada())
    const before = await f.ledger()
    for (const erase of [erasePersonalContent, dropRetiredContent]) {
      const selection = { aggregates: [...person('a').aggregates, ...person('ada').aggregates] }
      assert.match(causeOf(await f.keep(async () => void (await erase(selection)))), /1 of the selected targets have no event — nothing was changed/)
      const caught = await f.keep(async () => ({ result: await erase(selection).then(() => 'erased', () => 'caught') }))
      assert.match(causeOf(caught), /1 of the selected targets have no event/)
    }
    assert.deepEqual(await f.ledger(), before)
  })

  scene('an engine that says it replaced the content and did not is found out', async (store) => {
    const real = store.port.contentRewrite!
    for (const member of ['replaceEvents', 'replaceAudits', 'replaceStoredResults', 'replaceAttempts'] as const) {
      const port = new Proxy(store.port, { get: (on, key) => (key === 'contentRewrite' ? { ...real, [member]: async () => {} } : Reflect.get(on, key)) })
      const f = await assemblePeople({ ...store, port })
      const id = member.toLowerCase()
      await f.ok('person.create', { ...ada(), id, requestKey: member })
      await f.run('person.create', ada({ colour: 'red' }))
      const before = [await f.ledger(), await f.stored()]
      assert.match(causeOf(await f.keep(async () => void (await erasePersonalContent({ ...person(id), attempts: [(await f.attempts())[0].seq] })))), /the old content is still there/, member)
      assert.deepEqual([await f.ledger(), await f.stored()], before)
    }
  })

  scene('the table check does not take what the kernel erases for a write of the app', async (store) => {
    if (!store.port.tableActivity) return
    const f = await assemblePeople(store, 2, { check: true })
    await f.ok('person.create', ada({ requestKey: 'k' }))
    await f.run('person.create', ada({ colour: 'red' }))
    const [attempt] = await f.attempts()
    const res = await f.keep(async () => ({ result: await erasePersonalContent({ ...person('a'), attempts: [attempt.seq] }) }))
    assert.ok(res.ok, JSON.stringify(res))
    assert.deepEqual(res.result, { ...NONE_ERASED, events: 1, fields: 2, audits: 1, attempts: 1, storedResults: 1 })
  })
}
