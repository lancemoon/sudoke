/**
 * Marks in a contract (I8 · I9 · I10) — `secret(schema)` and `personal(schema)`. A secret input is in no record of the
 * attempt, a secret output in no stored result, and a secret in an event contract does not boot: the ledger is never
 * rewritten. Both marks are published and part of the revision; a contract without them keeps the one it had.
 *
 * What is kept of a value that does not have the declared shape, and of what no contract knows, is in marks-records.test.ts.
 * What the name rule hides on its own (`secretFields`) is in ledger-display.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { fingerprintShape } from '../src/contract-shape.js'
import { markedPathsOf } from '../src/contract-marks.js'
import * as kernel from '../src/index.js'
import { contractFor, shapePair } from './review-helpers.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { describeShape, executeBatch, executeCommand, executeUndo, personal, previewUndo, readAttempts, secret } = kernel

const printed: Array<Record<string, unknown>> = []
console.error = (line: string) => void (line.startsWith('{') && printed.push(JSON.parse(line)))

/** Every secret of this file holds this text, so one search proves its absence */
const S = 's3cr3t'

const plain = { description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0' }
const addInput = z.strictObject({
  name: personal(z.string()),
  token: secret(z.string()).optional(),
  device: z.strictObject({ key: secret(z.string().nullable()), label: z.string() }).optional(),
  codes: z.array(secret(z.string())).optional(),
  cards: z.array(z.strictObject({ number: z.string().refine(() => true).pipe(secret(z.string())), kind: z.string() })).default([]),
  pinned: z.record(z.string(), secret(z.string())).optional(),
  fail: z.boolean().optional(),
})
const addOutput = z.strictObject({ id: z.string(), temporaryCode: secret(z.string()).optional(), sheets: z.array(z.strictObject({ code: secret(z.string()), page: z.number() })) })

async function assemble() {
  kernel.resetKernelForTests()
  printed.length = 0
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  kernel.registerErrorCodes({ 'member.no': { description: 'No', recovery: 'stop' } })
  kernel.registerEventContracts({ 'member.added': z.strictObject({ id: z.string(), name: personal(z.string()) }), 'lock.set': z.strictObject({ from: z.string(), to: z.string() }) })
  kernel.registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => ['member.added', 'lock.set'].forEach((t) => on(t, async () => {}, { writes: [] })) })
  kernel.registerCommand({
    ...plain, name: 'member.add', errors: ['member.no'], input: addInput, output: addOutput,
    execute: async (i) => {
      if (i.fail) throw new kernel.GateError(8, 'execute', 'No', { code: 'member.no' })
      return { events: [{ type: 'member.added', aggregate_type: 'member', aggregate_id: 'm1', payload: { id: 'm1', name: i.name } }], result: { id: 'm1', temporaryCode: S, sheets: [{ code: S, page: 1 }] } }
    },
  })
  kernel.registerCommand({ ...plain, name: 'member.find', input: z.strictObject({ token: z.string() }), output: z.strictObject({ temporaryCode: z.string() }), execute: async () => ({ events: [], result: { temporaryCode: 'shown' } }) })
  kernel.registerCommand({ ...plain, name: 'code.issue', input: z.strictObject({}), output: secret(z.string()), execute: async () => ({ events: [], result: S }) })
  kernel.registerCommand({ ...plain, name: 'vault.open', input: secret(z.strictObject({ word: z.string() })), output: z.null(), execute: async () => ({ events: [], result: null }) })
  let combination = 'none'
  kernel.registerCommand({
    ...plain, name: 'lock.set', input: z.strictObject({ combination: secret(z.string()), note: z.string() }), output: z.strictObject({ combination: secret(z.string()) }),
    execute: async (i) => {
      const from = combination
      combination = i.combination
      return { events: [{ type: 'lock.set', aggregate_type: 'lock', aggregate_id: 'l1', payload: { from, to: i.combination } }], result: { combination: i.combination } }
    },
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies({ 'member.added': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  kernel.registerFieldUndo({
    id: 'lock-undo', version: '1.0.0', command: 'lock.set',
    events: { 'lock.set': { fields: { combination: (p) => p.from }, input: (e) => ({ combination: e.payload.from, note: 'back' }) } },
    current: async () => ({ combination }),
  })
  const heard: kernel.ObservedRefusal[] = []
  kernel.registerRefusalObserver((r) => void heard.push(r))
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const rows = (sql: string) => storage.raw.prepare(sql).all() as Array<Record<string, string>>
  return {
    storage, me, heard,
    run: (name: string, input: Record<string, unknown>) => executeCommand(name, { ...input, contract: contractFor(name) }, me),
    item: (name: string, input: Record<string, unknown>) => ({ name, input: { ...input, contract: contractFor(name) } }),
    /** The inputs recorded so far: of the successes in the ledger, of the rest beside it */
    audits: () => rows("SELECT payload FROM events WHERE kind = 'audit' ORDER BY seq").map((r) => JSON.parse(r.payload).input),
    attempts: () => rows('SELECT payload FROM attempts ORDER BY seq').map((r) => JSON.parse(r.payload).input),
    stored: () => rows('SELECT result_json FROM idempotency ORDER BY created_at').map((r) => r.result_json),
  }
}
type Done = kernel.ExecutionSuccess
const done = (r: kernel.ExecutionResult): Done => (assert.ok(r.ok, JSON.stringify(r)), r)

const full = { name: 'Kim', token: S, device: { key: S, label: 'L' }, cards: [{ number: S, kind: 'k' }, { number: S, kind: 'j' }], pinned: { a: S }, codes: [S, S] }
const bare = { name: 'Kim', device: { label: 'L' }, cards: [{ kind: 'k' }, { kind: 'j' }], pinned: {}, codes: [null, null] }

test('a secret input is in no record of the attempt: success, dry run, redelivery, refusal, observer', async () => {
  const f = await assemble()
  const contract = contractFor('member.add')
  assert.equal(done(await f.run('member.add', { ...full, requestKey: 'k' })).replayed, undefined)
  assert.deepEqual(f.audits(), [{ ...bare, requestKey: 'k', contract }])
  await f.run('member.add', { ...full, dryRun: true })
  await f.run('member.add', { ...full, requestKey: 'k' })
  await f.run('member.add', { ...full, fail: true })
  assert.deepEqual(f.attempts(), [{ ...bare, dryRun: true, contract }, { ...bare, requestKey: 'k', contract }, { ...bare, fail: true, contract }])
  assert.deepEqual(f.heard.map((h) => h.input), [{ ...bare, fail: true, contract }])
  f.storage.close()
})

test('input that fails its schema loses the marked fields, what no longer has their shape, and what the contract does not know', async () => {
  const f = await assemble()
  const contract = contractFor('member.add')
  const wrong = { name: 7, token: { deep: S }, device: { key: [S], label: 1, extra: 'e', password: S }, cards: { number: 'no list' }, more: true }
  assert.equal((await f.run('member.add', wrong)).ok, false)
  assert.deepEqual(f.attempts(), [{ name: 7, device: { label: 1 }, contract }])
  // no contract to go by
  await executeCommand('nope', { token: S, password: S }, f.me)
  assert.deepEqual(f.attempts()[1], undefined)
  for (const odd of [undefined, null, 'text', [1]]) assert.equal((await executeCommand('member.add', odd, f.me)).ok, false)
  assert.deepEqual(f.attempts().slice(2), [undefined, null, undefined, undefined])
  f.storage.close()
})

test('a batch is masked item by item, each by the contract of its own command', async () => {
  const f = await assemble()
  const items = [f.item('member.add', full), f.item('member.find', { token: 'kept' })]
  done(await executeBatch(items, f.me, 'b'))
  assert.deepEqual(f.audits().map((i) => i.token), [undefined, 'kept'])
  done(await executeBatch(items, f.me, 'b'))
  assert.equal((await executeBatch([...items, f.item('member.add', { ...full, fail: true }), { name: 'nope', input: { token: S } }], f.me)).ok, false)
  const [replayed, refused] = f.attempts()
  assert.deepEqual(replayed, [{ name: 'member.add', input: { ...bare, contract: contractFor('member.add') } }, items[1]])
  assert.deepEqual(refused.map((i: any) => i.input?.token), [undefined, 'kept', undefined, undefined])
  assert.deepEqual(refused.at(-1), { name: 'nope', inputNotKept: 'no_contract' })
  assert.deepEqual(f.heard[0].input, refused)
  // not a list at all, and items that are none
  await executeBatch(f.item('member.add', full) as never, f.me)
  await executeBatch([null, 7, { input: full }] as never, f.me)
  assert.ok(!JSON.stringify(f.attempts()).includes(S))
  f.storage.close()
})

test('an undo: the preview hides the value of a marked field, the record of the compensation leaves it out', async () => {
  const f = await assemble()
  await f.run('lock.set', { combination: `${S}-1`, note: 'n' })
  const { operation } = done(await f.run('lock.set', { combination: `${S}-2`, note: 'n' }))
  const preview = (await previewUndo({ sourceSeq: operation!.seq }, f.me)) as kernel.UndoPreview
  assert.deepEqual(preview.changes, [{ target: 'lock:l1', field: 'combination', before: '[masked]', after: '[masked]' }])
  const request = { sourceSeq: operation!.seq, expectedPlanHash: preview.planHash!, requestKey: 'u' }
  assert.deepEqual(done(await executeUndo(request, f.me)).result, { combination: `${S}-1` }, 'it runs with the real value')
  assert.deepEqual(f.audits().at(-1), { note: 'back' })
  const again = done(await executeUndo(request, f.me))
  assert.deepEqual([again.replayed, again.result, again.omitted], [true, {}, ['combination']])
  f.storage.close()
})

test('a secret output is answered once: the stored result does not have it, and the redelivery says what is missing', async () => {
  const f = await assemble()
  const first = done(await f.run('member.add', { ...full, requestKey: 'k' }))
  assert.deepEqual([first.result, first.omitted], [{ id: 'm1', temporaryCode: S, sheets: [{ code: S, page: 1 }] }, undefined])
  assert.ok(!f.stored()[0].includes(S), f.stored()[0])
  const again = done(await f.run('member.add', { ...full, requestKey: 'k' }))
  assert.deepEqual([again.replayed, again.result, again.omitted], [true, { id: 'm1', sheets: [{ page: 1 }] }, ['sheets[].code', 'temporaryCode']])
  assert.deepEqual(again.operation, first.operation)

  // the whole result
  assert.equal(done(await f.run('code.issue', { requestKey: 'c' })).result, S)
  const issued = done(await f.run('code.issue', { requestKey: 'c' }))
  assert.deepEqual([issued.replayed, issued.result, issued.omitted], [true, undefined, ['(root)']])

  // two at once: one of them has the secret
  const both = (await Promise.all([1, 2].map(() => f.run('code.issue', { requestKey: 'c2' })))).map(done)
  assert.deepEqual(both.map((r) => r.result).sort(), [S, undefined])

  // a batch says it at the item
  const items = [f.item('member.find', { token: 't' }), f.item('code.issue', {})]
  assert.deepEqual(done(await executeBatch(items, f.me, 'b')).results!.map((r: any) => [r.result, r.omitted]), [[{ temporaryCode: 'shown' }, undefined], [S, undefined]])
  const batch = done(await executeBatch(items, f.me, 'b'))
  assert.deepEqual(batch.results!.map((r: any) => [r.result, r.omitted]), [[{ temporaryCode: 'shown' }, undefined], [undefined, ['(root)']]])
  assert.ok(f.stored().every((r) => !r.includes(S)))
  f.storage.close()
})

test('an unmarked output is stored and answered as it always was', async () => {
  const f = await assemble()
  await f.run('member.find', { token: 't', requestKey: 'k' })
  assert.match(f.stored()[0], /^\{"result":\{"temporaryCode":"shown"\},"events":\[\],"producer":\{[^]*\}$/)
  const again = done(await f.run('member.find', { token: 't', requestKey: 'k' }))
  assert.deepEqual([again.result, 'omitted' in again], [{ temporaryCode: 'shown' }, false])
  f.storage.close()
})

test('a mark on the whole input leaves the options of the request', async () => {
  const f = await assemble()
  done(await f.run('vault.open', { word: S, requestKey: 'k' }))
  assert.deepEqual(f.audits(), [{ requestKey: 'k', contract: contractFor('vault.open') }])
  assert.equal((await executeCommand('vault.open', S, f.me)).ok, false)
  assert.deepEqual(f.attempts(), [undefined])
  f.storage.close()
})

// ===== where a mark is read =====

test('the marked paths of a contract, by kind — on either side of a wrapper, and at every place a field can be', () => {
  const str = () => secret(z.string())
  const paths = (schema: z.ZodType) => markedPathsOf(schema)
  const at = (field: z.ZodType) => paths(z.object({ x: field })).secret
  for (const [what, field] of Object.entries({
    'the field': str(), optional: str().optional(), 'inside optional': secret(z.string().optional()), nullable: str().nullable(), nullish: str().nullish(), default: str().default('d'),
    prefault: str().prefault('d'), catch: str().catch('c'), readonly: str().readonly(), nonoptional: str().optional().nonoptional(), 'a check behind it': str().min(3), refine: str().refine(() => true),
    describe: str().describe('d'), transform: str().transform((v) => v.length), preprocess: z.preprocess((v) => v, str()), pipe: z.string().pipe(str()), 'one of a union': z.union([z.number(), str()]),
    'half of an intersection': z.intersection(z.string(), str()), lazy: z.lazy(str), 'an object': secret(z.object({ a: z.string() })), 'both marks': personal(str()),
  })) assert.deepEqual(at(field), ['x'], what)
  assert.deepEqual(paths(z.object({
    'list': z.array(str()), rows: z.array(z.object({ a: str() })).optional(), pair: z.tuple([z.string(), str()]).rest(z.object({ r: str() })), map: z.record(z.string(), z.object({ v: str() })),
    keys: z.record(secret(z.string()), z.string()), kind: z.discriminatedUnion('t', [z.object({ t: z.literal('a'), one: str() }), z.object({ t: z.literal('b'), two: personal(z.string()) })]),
  }).catchall(z.object({ c: str() }))), {
    secret: ['*.c', 'keys.*', 'kind.one', 'list[]', 'map.*.v', 'pair[1]', 'pair[].r', 'rows[].a'],
    personal: ['kind.two'],
  })
  assert.deepEqual(paths(secret(z.object({ a: personal(z.string()) }))), { secret: ['(root)'], personal: ['a'] })
  // a contract that contains itself names each place once, however it is written
  const node: z.ZodType = z.lazy(() => z.object({ a: str(), kids: z.array(node) }))
  const self = z.object({ a: str(), get kids() { return z.array(self) } }) as z.ZodType
  for (const recursive of [node, self]) assert.deepEqual(paths(recursive).secret, ['a'])
  const made = (): z.ZodType => z.object({ a: str(), kids: z.array(z.lazy(made)) })
  assert.ok(paths(made()).secret.includes('a'), 'a contract without end is read to a limit')
  // marking makes another schema: the one that was passed in is as it was
  const shared = z.string()
  secret(shared)
  assert.deepEqual(at(shared), [])
  // what zod derives without a link to the original is another schema, as it is for a description
  assert.deepEqual(paths(z.object({ x: secret(z.object({ a: z.string() })).strict(), y: secret(z.object({ a: z.string() }).strict()) })).secret, ['y'])
  assert.throws(() => secret('token' as never), /zod 4 schema/)
})

test('masking follows a recursive contract as deep as the value goes', async () => {
  const f = await assemble()
  f.storage.close()
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  const node = z.object({ word: secret(z.string()), n: z.number(), get kids() { return z.array(node).optional() } }) as z.ZodType<any>
  kernel.registerCommand({ ...plain, name: 'tree.put', input: node, output: z.null(), execute: async () => ({ events: [], result: null }) })
  kernel.sealRegistries()
  let deep: Record<string, unknown> = { word: S, n: 0 }
  for (let n = 1; n < 40; n++) deep = { word: S, n, kids: [deep] }
  await executeCommand('tree.put', { ...deep, contract: contractFor('tree.put') }, { ...f.me, userId: await ensureUser('c@t.dev', 'C', 'clerk') })
  const [{ payload }] = storage.raw.prepare("SELECT payload FROM events WHERE kind = 'audit'").all() as Array<{ payload: string }>
  assert.equal(payload.includes(S), false)
  assert.equal(payload.match(/"n":/g)!.length, 40)
  storage.close()
})

// ===== the published contract =====

test('a mark is published with the field it is on, and moves the revision of exactly that contract', () => {
  const shape = z.object({ a: secret(z.string().describe('A')).optional(), b: z.array(personal(z.string())), c: personal(secret(z.number())), d: z.string() })
  assert.deepEqual(describeShape(shape), {
    fields: {
      a: { shape: { optional: true, shape: 'string' }, desc: 'A', marks: ['secret'] },
      b: { arrayOf: { marks: ['personal'], shape: 'string' } },
      c: { shape: 'number', marks: ['personal', 'secret'] },
      d: 'string',
    },
  })
  assert.deepEqual(describeShape(secret(z.string())), { marks: ['secret'], shape: 'string' })
  const tree = fingerprintShape(shape as never) as any
  assert.deepEqual([tree.object.fields.a.marks, tree.object.fields.b.shape.array.shape.marks, tree.object.fields.c.marks, tree.object.fields.d.marks], [['secret'], ['personal'], ['personal', 'secret'], undefined])
  // the side of the wrapper is spelling, not contract
  const same = (a: z.ZodType, b: z.ZodType) => assert.deepEqual(fingerprintShape(z.object({ v: a }) as never), fingerprintShape(z.object({ v: b }) as never))
  same(secret(z.string()).optional(), secret(z.string().optional()))
  same(secret(z.string()).nullable(), secret(z.string().nullable()))
  same(z.array(secret(z.string().max(3))), z.array(secret(z.string()).max(3)))
  // a kind the tree cannot spell has its mark all the same
  assert.notDeepEqual(fingerprintShape(z.array(secret(z.file())) as never), fingerprintShape(z.array(z.file()) as never))

  const revisions = (mark: (s: z.ZodString) => z.ZodString, where: 'input' | 'output' | 'params') => {
    kernel.resetKernelForTests()
    kernel.registerStorage(sqliteOperationStorage())
    registerAccounts()
    kernel.registerRoles(['clerk'])
    const on = (here: string) => z.object({ v: here === where ? mark(z.string()) : z.string() })
    const execute = async () => ({ events: [], result: { v: '' } })
    kernel.registerCommand({ ...plain, name: 'a', input: on('input'), output: on('output'), execute })
    kernel.registerCommand({ ...plain, name: 'b', input: on(''), output: on(''), execute })
    kernel.registerQuery({ name: 'q', description: 'd', version: '1.0.0', clientScoped: false, params: { v: where === 'params' ? mark(z.string()) : z.string() }, output: z.any(), handler: async () => null })
    kernel.sealRegistries()
    return [kernel.commandRevisionOf('a'), kernel.commandRevisionOf('b'), kernel.queryRevisionOf('q')]
  }
  const none = revisions((s) => s, 'input')
  for (const [i, where] of [[0, 'input'], [0, 'output'], [2, 'params']] as const) {
    const [asSecret, asPersonal] = [revisions(secret, where), revisions(personal, where)]
    assert.equal(new Set([none[i], asSecret[i], asPersonal[i]]).size, 3, `${where}: unmarked, secret and personal are three contracts`)
    for (const other of [0, 1, 2].filter((n) => n !== i)) assert.deepEqual([asSecret[other], asPersonal[other]], [none[other], none[other]])
  }
})

test('the catalog tells which inputs are marked; a release may add a mark', async () => {
  const f = await assemble()
  const { commands } = kernel.buildCatalogDocument(f.me)
  const entry = (name: string) => commands.find((c) => c.name === name) as any
  assert.deepEqual(entry('member.add').inputMarks, { personal: ['name'], secret: ['cards[].number', 'codes[]', 'device.key', 'pinned.*', 'token'] })
  assert.deepEqual(entry('member.add').output.fields.temporaryCode, { shape: { optional: true, shape: 'string' }, marks: ['secret'] })
  assert.equal('inputMarks' in entry('member.find'), false)
  const event = kernel.buildCatalogInventory().events.find((e) => e.type === 'member.added')!
  assert.deepEqual((event.shape as any).fields.name, { shape: 'string', marks: ['personal'] })
  const [before, after] = shapePair(z.object({ v: z.string(), l: z.array(z.string()) }), z.object({ v: secret(z.string()), l: z.array(personal(z.string())) }))
  assert.deepEqual(kernel.structuralBreakingChanges(before, after), [])
  assert.deepEqual(kernel.structuralBreakingChanges(after, before), [])
  const broken = JSON.parse(JSON.stringify(after))
  broken.input.object.fields.v.marks = 'secret'
  assert.match(kernel.structuralBreakingChanges(before, broken)[0], /not a recognizable/)
  f.storage.close()
})

// ===== events =====

const eventErrors = (contracts: Record<string, z.ZodType>) => {
  kernel.resetKernelForTests()
  kernel.registerEventContracts(contracts)
  return kernel.catalogConsistencyErrors().filter((e) => /secret/.test(e))
}

test('a secret in an event contract does not boot, wherever it is; a personal mark does', () => {
  const s = secret(z.string())
  const [error, ...more] = eventErrors({
    'z.nested': z.strictObject({ a: z.strictObject({ b: s.optional() }), list: z.array(z.strictObject({ c: secret(z.string().optional()) })) }),
    'a.top': z.strictObject({ code: personal(s), name: personal(z.string()) }),
    'b.whole': secret(z.strictObject({ id: z.string() })),
    'c.fine': z.strictObject({ name: personal(z.string()), list: z.array(personal(z.string())) }),
  })
  assert.deepEqual(more, [])
  assert.match(error, /\[a\.top: code; b\.whole: \(root\); z\.nested: a\.b, list\[\]\.c\]/)
  assert.match(error, /every reader of the ledger.*outside the ledger.*reference/)
  assert.deepEqual(eventErrors({ 'c.fine': z.strictObject({ name: personal(z.string()) }) }), [])
})
