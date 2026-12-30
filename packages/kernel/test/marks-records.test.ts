/**
 * What a record keeps of an input (I8), found by an independent review of the marks. Two rules:
 *  - a mark was declared on a shape. Where a value has another shape, or a function makes the marked shape out of it, the
 *    secret is somewhere else in it, so the value is left out whole;
 *  - only what a contract knows is recorded. A key it does not know is named, and a command without a contract leaves no input.
 * And what else says something about a marked value: the paths of a stored result, the sentence of a refusal, an undo preview.
 *
 * What a mark does to a value of the right shape is in marks.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { markedPathsOf, secretFieldTest } from '../src/contract-marks.js'
import * as kernel from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { contractFor } from './review-helpers.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { executeBatch, executeCommand, executeQuery, executeUndo, readAttempts, secret } = kernel
type Schema = z.ZodType

console.error = () => {}
const S = 's3cr3t'
const clerk: kernel.Identity = { userId: 'u', name: 'n', role: 'clerk', scopes: [] }
const heard: kernel.ObservedRefusal[] = []

function seal(inputs: Record<string, Schema>, { params, output = z.null(), result = null }: { params?: Record<string, Schema>; output?: Schema; result?: unknown } = {}) {
  kernel.resetKernelForTests()
  heard.length = 0
  kernel.registerStorage(memoryStorage())
  registerAccounts()
  kernel.registerRoles(['clerk'])
  for (const [name, input] of Object.entries(inputs))
    kernel.registerCommand({ name, description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input, output, execute: async () => ({ events: [], result }) })
  if (params) kernel.registerQuery({ name: 'q', description: 'd', version: '1.0.0', clientScoped: false, params, output: z.any(), handler: async () => null })
  kernel.registerRefusalObserver((r) => void heard.push(r))
  kernel.sealRegistries()
}
type Record_ = { input?: any; undeclaredFields?: string[]; inputNotKept?: string; reason?: string }
const last = async (): Promise<Record_> => (await readAttempts({ ascending: false, limit: 1 }))[0].payload as Record_
/** What the record of one attempt says was sent, without the contract that rides along */
async function sent(input: Schema, value: unknown): Promise<Pick<Record_, 'input' | 'undeclaredFields'> & { reason?: string }> {
  seal({ 'a.do': input })
  const isObject = !!value && typeof value === 'object' && !Array.isArray(value)
  await executeCommand('a.do', isObject ? { ...value, contract: contractFor('a.do') } : value, clerk)
  const { input: kept, undeclaredFields, reason } = await last()
  if (kept && typeof kept === 'object') delete kept.contract
  return { input: kept, ...(undeclaredFields ? { undeclaredFields } : {}), reason }
}
const s = () => secret(z.string())
const keyed = () => z.strictObject({ key: s(), label: z.string().optional() })
const tree: Schema = z.lazy(() => z.strictObject({ key: s(), n: z.number().optional(), kids: z.array(tree).optional() }))

// ===== 1 =====

const WHOLE: Array<[what: string, field: Schema, value: unknown]> = [
  ['a text instead of a list of secrets', z.array(s()), S],
  ['an object instead of a list of secrets', z.array(s()), { 0: S }],
  ['one object instead of a list of them', z.array(keyed()), { key: S }],
  ['a list instead of an object', keyed(), [{ key: S }]],
  ['a text instead of an object', keyed(), S],
  ['a number instead of an object', keyed(), 123456],
  ['the same behind wrappers', keyed().nullable().default(null).optional(), S],
  ['a text instead of a record', z.record(z.string(), s()), S],
  ['a list instead of a record of objects', z.record(z.string(), keyed()), [S]],
  ['an object instead of a tuple', z.tuple([z.string(), s()]), { 1: S }],
  ['a union: a text, and no option takes one', z.union([keyed(), z.number()]), S],
  ['a union: a text that is not the literal of the other option', z.union([keyed(), z.literal('none')]), S],
  ['a union: a text that is not the format of the other option', z.union([keyed(), z.email()]), S],
  ['a union: a text the app’s own function refuses', z.union([keyed(), z.string().refine((v) => v.startsWith('ref:'))]), S],
  ['a discriminated union', z.discriminatedUnion('k', [z.strictObject({ k: z.literal('a'), key: s() }), z.strictObject({ k: z.literal('b') })]), [S]],
  ['an intersection', z.intersection(z.looseObject({ a: z.string() }), z.looseObject({ key: s() })), S],
  ['a preprocess that makes the object of a text', z.preprocess((v) => (typeof v === 'string' ? { key: v } : v), keyed()), S],
  ['a preprocess that is given an object: which field becomes the secret is its matter', z.preprocess((v: any) => ({ key: v.label }), keyed()), { label: S }],
  ['a transform into the marked shape', z.string().transform((v) => ({ key: v })).pipe(keyed()), S],
  ['a pipe between two objects', z.object({ label: z.string() }).transform((v) => ({ key: v.label })).pipe(keyed()), { label: S }],
  ['a codec', z.codec(z.string(), keyed(), { decode: (key) => ({ key }), encode: (v) => v.key }), S],
  ['a catch, with which the request succeeds', keyed().catch({ key: 'x' }), S],
  ['a coerced option beside it does not take an object for a text', z.union([z.array(s()), z.coerce.number()]), { a: S }],
]
for (const [what, field, value] of WHOLE)
  test(`1 — another shape than the marks were declared on is left out whole: ${what}`, async () => {
    const { input, undeclaredFields } = await sent(z.strictObject({ note: z.string(), f: field }), { note: 'n', f: value })
    assert.deepEqual([input, undeclaredFields], [{ note: 'n' }, undefined])
    // at any depth
    const nested = await sent(z.strictObject({ rows: z.array(z.strictObject({ f: field })) }), { rows: [{ f: value }] })
    assert.deepEqual([nested.input, nested.undeclaredFields], [{ rows: [{}] }, undefined])
  })

test('1 — a value of the declared shape is kept as before: null, absent, the unmarked option of a union, a recursive contract', async () => {
  const kept: Array<[field: Schema, value: unknown, record: unknown]> = [
    [keyed().nullable(), null, null],
    [z.array(s()).optional(), undefined, undefined],
    [z.union([keyed(), z.literal('none')]), 'none', 'none'],
    [z.union([keyed(), z.email()]), 'a@b.co', 'a@b.co'],
    [z.union([keyed(), z.string()]), 'plain', 'plain'],
    [z.union([keyed(), z.string()]), { key: S, label: 'l' }, { label: 'l' }],
    [z.tuple([z.string(), s()]), ['a', S], ['a', null]],
    [z.strictObject({ key: s(), label: z.string() }).transform((v) => v), { key: S, label: 'l' }, { label: 'l' }],
    [tree, { key: S, n: 1, kids: [{ key: S, n: 2, kids: { key: S } }] }, { n: 1, kids: [{ n: 2 }] }],
    [z.any(), { a: [1] }, { a: [1] }],
    [z.preprocess((v) => v, z.strictObject({ label: z.string() })), { label: 'l' }, { label: 'l' }],
    [z.date(), new Date(0), '1970-01-01T00:00:00.000Z'],
    // code in the same process may hand over objects that write themselves as JSON: what is judged is what would be recorded
    [z.any().or(keyed()), { toJSON: () => ({ key: S, label: 'l' }) }, { label: 'l' }],
    [z.union([z.date(), keyed()]), new Date(0), '1970-01-01T00:00:00.000Z'],
  ]
  for (const [field, value, record] of kept) assert.deepEqual((await sent(z.object({ f: field.optional() }), { f: value })).input, record === undefined ? {} : { f: record }, JSON.stringify(value))
})

test('1 — the whole input: another kind, or behind a preprocess, leaves only the options of the request', async () => {
  for (const odd of [S, [S], 7]) assert.equal((await sent(keyed(), odd)).input, undefined)
  seal({ 'a.do': z.preprocess((v: any) => ({ key: v.k }), keyed()) as never })
  await executeCommand('a.do', { k: S, requestKey: 'r' }, clerk)
  assert.deepEqual((await last()).input, { requestKey: 'r' })
})

// ===== 2 =====

test('2 — a key the contract does not know is named and its value is not kept', async () => {
  const cases: Array<[contract: Schema, value: unknown, record: unknown, named: string[]]> = [
    [z.strictObject({ device: keyed().optional() }), { devcie: { key: S } }, {}, ['devcie']],
    [z.object({ a: z.string() }), { a: 'x', b: S, c: [S] }, { a: 'x' }, ['b', 'c']], // succeeds: what is dropped is dropped here too
    [z.looseObject({ a: z.string() }), { a: 'x', b: S }, { a: 'x' }, ['b']],
    [z.object({ a: z.string() }).catchall(z.string()), { a: 'x', b: 'declared' }, { a: 'x', b: 'declared' }, []],
    [z.object({ rows: z.array(z.object({ a: z.string() })) }), { rows: [{ a: 'x', b: S }, { b: S }] }, { rows: [{ a: 'x' }, {}] }, ['rows[].b']],
    // a value of another kind: text is shown, what has keys of its own is not
    [z.object({ a: z.string(), b: z.number() }), { a: { token: S }, b: 'seven' }, { b: 'seven' }, ['a']],
    [z.object({ pair: z.tuple([z.string()]) }), { pair: ['x', S] }, { pair: ['x', null] }, ['pair[1]']],
    // where a key may be a value itself it is not named
    [z.object({ device: keyed() }), { device: { [S]: 1, label: 'l' } }, { device: { label: 'l' } }, ['device.*']],
    [z.object({ m: z.record(z.string(), z.object({ v: z.string() })) }), { m: { x: { v: '1', [S]: 1 } } }, { m: { x: { v: '1' } } }, ['m.*.*']],
    [z.object({ m: z.partialRecord(z.enum(['a', 'b']), z.string()) }), { m: { a: '1', [S]: '2' } }, { m: { a: '1' } }, ['m.*']],
    [z.object({ m: z.record(z.number(), z.string()) }), { m: { 7: 'x' } }, { m: { 7: 'x' } }, []],
  ]
  for (const [contract, value, record, named] of cases) {
    const got = await sent(contract, value)
    assert.deepEqual([got.input, got.undeclaredFields ?? []], [record, named], JSON.stringify(value))
  }
})

test('2 — the list of names is bounded, and so is a name', async () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, S]))
  const { undeclaredFields } = await sent(z.object({}), { ['x'.repeat(500)]: S, ...many })
  assert.equal(undeclaredFields!.length, 21)
  assert.equal(undeclaredFields![0], `${'x'.repeat(100)}…`)
  assert.equal(undeclaredFields!.at(-1), '… 11 more')
})

test('2 — without a contract no input is kept: a mistyped command, items of a batch, what is no batch at all', async () => {
  seal({ 'a.do': z.strictObject({ token: s(), n: z.number() }) })
  await executeCommand('a.od', { token: S, requestKey: 'k' }, clerk)
  const { input, inputNotKept, reason, ...rest } = await last()
  assert.deepEqual([input, inputNotKept, reason, (rest as any).command], [undefined, 'no_contract', 'Unknown command: a.od', 'a.od'])
  assert.deepEqual([heard[0].command, heard[0].input, heard[0].inputNotKept], ['a.od', undefined, 'no_contract'])

  const contract = contractFor('a.do')
  const batch = async (items: unknown) => {
    await executeBatch(items as never, clerk)
    const record = await last()
    assert.deepEqual(heard.at(-1)!.input, record.input)
    return record.input
  }
  assert.deepEqual(await batch([{ name: 'a.do', input: { token: S, n: 1, tokne: S, contract } }, { name: 'a.gone', input: { token: S } }, { command: 'a.do', params: { token: S } }, S, null]), [
    { name: 'a.do', input: { n: 1, contract }, undeclaredFields: ['input.tokne'] },
    { name: 'a.gone', inputNotKept: 'no_contract' },
    { inputNotKept: 'no_contract', undeclaredFields: ['command', 'params'] },
    { inputNotKept: 'no_contract' },
    { inputNotKept: 'no_contract' },
  ])
  assert.deepEqual(await batch({ token: S }), { inputNotKept: 'no_contract', undeclaredFields: ['token'] })
  assert.deepEqual(await batch(S), { inputNotKept: 'no_contract' })
  assert.deepEqual(await batch([{ name: { token: S }, input: 1 }]), [{ inputNotKept: 'no_contract', undeclaredFields: ['name'] }])
})

test('2 — an undo request is recorded by its own members', async () => {
  seal({})
  await executeUndo({ sourceSeq: 'x', expectedPlanHash: { token: S }, note: S, requestKey: 'k' } as never, clerk)
  const { input, undeclaredFields } = await last()
  assert.deepEqual([input, undeclaredFields], [{ sourceSeq: 'x', requestKey: 'k' }, ['expectedPlanHash', 'note']])
  assert.deepEqual(heard[0].undeclaredFields, undeclaredFields)
})

test('2 — a command that is gone answers its stored result, and the record of the resend has no input', async () => {
  const storage = memoryStorage()
  const assemble = (withLogin: boolean) => {
    kernel.resetKernelForTests()
    kernel.registerStorage(storage)
    registerAccounts()
    kernel.registerRoles(['clerk'])
    if (withLogin) kernel.registerCommand({ name: 'auth.login', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.strictObject({ token: s() }), output: z.null(), execute: async () => ({ events: [], result: null }) })
    kernel.sealRegistries()
  }
  assemble(true)
  const me = { ...clerk, userId: await ensureUser('c@t.dev', 'C', 'clerk') }
  const body = { token: S, requestKey: 'k', contract: contractFor('auth.login') }
  assert.ok((await executeCommand('auth.login', body, me)).ok)
  assemble(false)
  assert.equal(((await executeCommand('auth.login', body, me)) as { replayed?: boolean }).replayed, true)
  const [{ result, payload }] = await readAttempts()
  assert.deepEqual([result, (payload as Record_).input, (payload as Record_).inputNotKept], ['replay', undefined, 'no_contract'])
})

// ===== 3 =====

test('3 — a stored result names the field that is missing, whatever the option around it says about other keys', async () => {
  const a = { kind: z.literal('a') }
  const b = { kind: z.literal('b'), token: s() }
  const value = { kind: 'b', token: S }
  const outputs: Record<string, Schema> = {
    'strict options': z.union([z.strictObject(a), z.strictObject(b)]),
    'loose options': z.union([z.looseObject(a), z.looseObject(b)]),
    'plain options': z.union([z.object(a), z.object(b)]),
    'a discriminated union': z.discriminatedUnion('kind', [z.strictObject(a), z.strictObject(b)]),
    'an intersection': z.intersection(z.looseObject({ kind: z.string() }), z.looseObject({ token: s() })),
  }
  for (const [what, output] of Object.entries(outputs))
    for (const [inside, make, wrap] of [['', output, (v: unknown) => v], ['r.', z.strictObject({ r: output }), (r: unknown) => ({ r })]] as const) {
      seal({ 'a.do': z.strictObject({}) }, { output: make, result: wrap(value) })
      const me = { ...clerk, userId: await ensureUser('c@t.dev', 'C', 'clerk') }
      const send = () => executeCommand('a.do', { requestKey: 'k', contract: contractFor('a.do') }, me) as Promise<kernel.ExecutionSuccess>
      assert.deepEqual((await send()).result, wrap(value))
      const again = await send()
      assert.deepEqual([again.result, again.omitted], [wrap({ kind: 'b' }), [`${inside}token`]], `${what} ${inside}`)
      assert.deepEqual(again.omitted, markedPathsOf(make).secret)
    }
})

test('3 — a date beside a marked option is in the stored result, as text', async () => {
  const output = z.strictObject({ at: z.union([z.date(), keyed()]) })
  seal({ 'a.do': z.strictObject({}) }, { output, result: { at: new Date(0) } })
  const me = { ...clerk, userId: await ensureUser('c@t.dev', 'C', 'clerk') }
  const send = () => executeCommand('a.do', { requestKey: 'k', contract: contractFor('a.do') }, me) as Promise<kernel.ExecutionSuccess>
  await send()
  const again = await send()
  assert.deepEqual([again.replayed, again.result, again.omitted], [true, { at: '1970-01-01T00:00:00.000Z' }, undefined])
})

// ===== 4 =====

test('4 — a change that names a field inside of a marked value is masked, by path or by name', () => {
  const isSecret = secretFieldTest(z.object({
    creds: secret(z.object({ user: z.string(), key: z.object({ part: z.string() }) })), list: z.array(z.object({ code: s(), page: z.number() })), codes: z.array(s()), labels: z.record(z.string(), s()), plain: z.object({ a: z.string() }), tree,
  }))
  for (const field of ['creds', 'creds.key', 'creds.key.part', 'key', 'part', 'code', 'list[].code', 'list[2].code', 'list.2.code', 'list.code', 'codes', 'codes[0]', 'labels', 'labels.env', 'tree.key', 'tree.kids[0].kids[1].key', 'list', 'list[]', 'list[2]', 'tree', 'tree.kids', 'tree.kids[0]', 'kids']) assert.ok(isSecret(field), field)
  for (const field of ['list[].page', 'plain', 'plain.a', 'a', 'page', 'tree.kids[0].n', 'elsewhere']) assert.ok(!isSecret(field), field)
  assert.ok(secretFieldTest(secret(z.object({ a: z.string() })))('anything'))
})

test('4 — so is a group with something marked inside, at any depth, whichever kind of schema is between', () => {
  const at = z.strictObject({
    site: z.object({ rooms: z.record(z.string(), z.object({ lock: z.object({ code: s(), kind: z.string() }).optional(), size: z.number() })), name: z.string() }),
    way: z.discriminatedUnion('by', [z.object({ by: z.literal('card'), card: z.object({ number: s() }) }), z.object({ by: z.literal('cash'), note: z.object({ text: z.string() }) })]),
    made: z.preprocess((v) => v, z.object({ inner: z.object({ key: s() }) })), pair: z.tuple([z.object({ a: z.string() }), z.object({ b: s() })]),
    old: z.object({ device: z.object({ key: s() }) }), device: z.object({ label: z.string() }), open: z.looseObject({ a: z.string() }), any: z.any(),
  })
  const isSecret = secretFieldTest(at)
  for (const field of ['site', 'site.rooms', 'site.rooms.hall', 'site.rooms.hall.lock', 'rooms', 'lock', 'way', 'way.card', 'card', 'made', 'made.inner', 'inner', 'pair', 'old', 'old.device']) assert.ok(isSecret(field), field)
  for (const field of ['site.name', 'site.rooms.hall.size', 'site.rooms.hall.lock.kind', 'size', 'way.by', 'way.note', 'note', 'open', 'open.b', 'any', 'elsewhere']) assert.ok(!isSecret(field), field)
  // a name alone does not say which of the two is meant: hidden, because the other one holds a secret
  assert.ok(isSecret('device'))
})

test('4 — the name rule goes by the same places: the field, what is inside of it, and every group around it', () => {
  kernel.resetKernelForTests()
  kernel.registerKernelOptions({ secretFields: ['pin'] })
  const isSecret = secretFieldTest(z.object({ user: z.object({ login: z.object({ password: z.string(), hint: z.string() }), name: z.string() }), doors: z.array(z.object({ pin: z.object({ digits: z.string() }), n: z.number() })) }))
  for (const field of ['password', 'user', 'user.login', 'login', 'doors', 'doors[0]', 'doors[].pin', 'doors[0].pin.digits', 'pin', 'digits', 'passwordHash', 'other.pin']) assert.ok(isSecret(field), field)
  for (const field of ['user.name', 'user.login.hint', 'hint', 'doors[].n', 'name', 'n']) assert.ok(!isSecret(field), field)
})

test('4 — a preview hides a group that holds a marked value, in a declared undo and in a hand-written one', async () => {
  for (const planner of ['declared', 'hand-written'] as const) {
    kernel.resetKernelForTests()
    const storage = sqliteOperationStorage()
    kernel.registerStorage(storage)
    registerAccounts()
    kernel.registerRoles(['clerk'])
    // the shown value of a group is a text the app makes of it, the secret included
    const now: Record<string, unknown> = { device: `L / ${S}-1`, slots: [`1 / ${S}-1`], site: `Hall / ${S}-1`, tag: 'red / 1', note: 'n1' }
    const group = z.string()
    kernel.registerEventContracts({ 'door.set': z.strictObject({ before: z.record(z.string(), z.any()) }) })
    kernel.registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => on('door.set', async () => {}, { writes: [] }) })
    kernel.registerCommand({
      name: 'door.set', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', output: z.null(),
      input: z.strictObject({
        device: z.strictObject({ key: s(), label: group }), slots: z.array(z.strictObject({ code: s(), n: z.number() })), site: z.strictObject({ room: z.strictObject({ lock: z.strictObject({ code: s() }) }) }),
        tag: z.strictObject({ colour: group, size: z.number() }), note: group,
      }).partial(),
      execute: async () => ({ events: [{ type: 'door.set', aggregate_type: 'door', aggregate_id: 'd1', payload: { before: { ...now, note: 'n0', tag: 'blue / 2' } } }], result: null }),
    })
    kernel.registerUndoReadGate(async () => {})
    const fields = Object.keys(now).sort()
    if (planner === 'declared')
      kernel.registerFieldUndo({ id: 'u', version: '1.0.0', command: 'door.set', current: async () => now as never, events: { 'door.set': { fields: Object.fromEntries(fields.map((f) => [f, (p: any) => p.before[f]])), input: () => ({ note: 'n0' }) } } })
    else {
      kernel.registerUndoPolicies({ 'door.set': { kind: 'supported', handlerId: 'u' } })
      kernel.registerUndoHandler({ id: 'u', version: '1.0.0', compensationCommand: 'door.set', plan: async (source) => ({ command: 'door.set', input: { note: 'n0' }, changes: [...fields, 'site.room', 'slots[0]'].map((field) => ({ target: 'door:d1', field, before: now[field] ?? S, after: (source.events[0].payload as any).before[field] ?? S })) }) })
    }
    kernel.sealRegistries()
    const me = { ...clerk, userId: await ensureUser('c@t.dev', 'C', 'clerk') }
    const { operation } = (await executeCommand('door.set', { note: 'n1', contract: contractFor('door.set') }, me)) as kernel.ExecutionSuccess
    const preview = (await kernel.previewUndo({ sourceSeq: operation!.seq }, me)) as kernel.UndoPreview
    assert.equal(preview.status, 'available', JSON.stringify(preview))
    assert.ok(!JSON.stringify(preview).includes(S), planner)
    const hidden = { before: '[masked]', after: '[masked]' }
    const shown: Record<string, object> = { note: { before: 'n1', after: 'n0' }, tag: { before: 'red / 1', after: 'blue / 2' } }
    assert.deepEqual(preview.changes, [...fields, ...(planner === 'declared' ? [] : ['site.room', 'slots[0]'])].map((field) => ({ target: 'door:d1', field, ...(shown[field] ?? hidden) })))
    // only the display: the plan is the same, and it runs
    assert.ok(((await executeUndo({ sourceSeq: operation!.seq, expectedPlanHash: preview.planHash! }, me)) as kernel.ExecutionResult).ok)
    storage.close()
  }
})

// ===== 5 =====

test('5 — a refusal says where, up to the mark, and no key that is a part of the secret', async () => {
  const reason = async (input: Schema, value: unknown) => (await sent(input, value)).reason!
  const labels = z.strictObject({ labels: z.record(secret(z.string()), z.string().min(3)), names: z.record(z.string(), z.number()).optional() })
  assert.match(await reason(labels, { labels: { [S]: 'x' } }), /^labels\.\*: Too small/)
  assert.match(await reason(labels, { labels: {}, names: { Kim: 'x' } }), /^names\.Kim: Invalid input/)
  const vault = z.strictObject({ vault: secret(z.strictObject({ rows: z.record(z.string(), z.number()) })) })
  assert.match(await reason(vault, { vault: { rows: { [S]: 'x' } } }), /^vault\.\*: Invalid input: expected number/)
  // a list of undeclared keys is a list of keys as well
  assert.equal(await reason(vault, { vault: { rows: {}, [S]: 1 } }), 'vault: Unrecognized keys')
  assert.equal(await reason(z.strictObject({ d: keyed() }), { d: { key: S, [S]: 1 } }), 'd: Unrecognized keys')
  assert.equal(await reason(z.strictObject({ d: keyed() }), { d: { key: S }, more: 1 }), ': Unrecognized key: "more"')
  assert.match(await reason(z.strictObject({ codes: z.array(s()) }), { codes: ['a', 5] }), /^codes\.1: Invalid input/)
  assert.match(await reason(z.strictObject({ d: keyed() }), { d: { key: 5 } }), /^d\.key: Invalid input/)
})

test('5 — the same for the parameters of a query and the output of a command', async () => {
  const schema = z.record(secret(z.string()), z.string())
  seal({ 'a.do': z.strictObject({}) }, { params: { labels: schema }, output: z.strictObject({ labels: schema }), result: { labels: { [S]: 7 } } })
  const refused = (await executeQuery('q', { labels: { [S]: 7 } } as never, clerk)) as { code: string; reason: string }
  assert.equal(refused.code, 'query.params_invalid')
  assert.match(refused.reason, /— labels\.\*: Invalid input/)
  const me = { ...clerk, userId: await ensureUser('c@t.dev', 'C', 'clerk') }
  const violation = (await executeCommand('a.do', { contract: contractFor('a.do') }, me)) as { code?: string; reason: string }
  assert.equal(violation.code, 'gate.output_contract_violation')
  assert.match(violation.reason, /— labels\.\*: Invalid input/)
})

// ===== 6 =====

test('6 — which methods of zod carry a mark on, and which lose it', () => {
  const object = () => secret(z.object({ a: z.string(), b: z.string().optional() })) as any
  const choice = () => secret(z.enum(['a', 'b', 'c']))
  const table: Array<[carries: boolean, method: string, schema: Schema]> = [
    [false, 'object.strict', object().strict()], [false, 'object.strip', object().strip()], [false, 'object.passthrough', object().passthrough()], [false, 'object.loose', object().loose()], [false, 'object.catchall', object().catchall(z.string())],
    [false, 'object.extend', object().extend({ c: z.string() })], [false, 'object.safeExtend', object().safeExtend({ c: z.string() })], [false, 'object.merge', object().merge(z.object({ c: z.string() }))],
    [false, 'object.pick', object().pick({ a: true })], [false, 'object.omit', object().omit({ b: true })], [false, 'object.partial', object().partial()], [false, 'object.required', object().required()],
    [false, 'enum.exclude', choice().exclude(['a'])], [false, 'enum.extract', choice().extract(['a'])],
    [false, 'unwrap', secret(z.string().optional()).unwrap()], [false, 'unwrap of nullable', secret(z.string().nullable()).unwrap()], [false, 'unwrap of a default', secret(z.string().default('d')).unwrap()], [false, 'removeDefault', secret(z.string().default('d')).removeDefault()], [false, 'element', secret(z.array(z.string())).element],
    [true, 'object.refine', object().refine(() => true)], [true, 'list.min', secret(z.array(z.string())).min(1)], [true, 'list.nonempty', secret(z.array(z.string())).nonempty()],
  ]
  for (const [carries, method, schema] of table) assert.deepEqual(markedPathsOf(z.object({ f: schema })).secret, carries ? ['f'] : [], method)

  // a mark on a leaf stays, whatever is done to the leaf …
  const leaf: Record<string, Schema> = {
    min: s().min(1), regex: s().regex(/a/), trim: s().trim(), describe: s().describe('d'), meta: s().meta({ title: 't' }), refine: s().refine(() => true), superRefine: s().superRefine(() => {}), check: s().check(z.minLength(1)), optional: s().optional(), nullable: s().nullable(),
    nullish: s().nullish(), default: s().default('d'), prefault: s().prefault('d'), catch: s().catch('c'), transform: s().transform((v) => v), pipe: s().pipe(z.string()), or: s().or(z.number()), and: s().and(z.string()), brand: s().brand('b'), readonly: s().readonly(), int: secret(z.number()).int(), clone: (s() as any).clone(),
    'optional, unwrapped': s().optional().unwrap(),
  }
  for (const [method, schema] of Object.entries(leaf)) assert.deepEqual(markedPathsOf(z.object({ f: schema })).secret, ['f'], method)
  assert.deepEqual(markedPathsOf(z.object({ f: s().array() })).secret, ['f[]'])
  // … and to the object around it
  const around = z.object({ f: s(), g: z.string() }) as any
  for (const make of ['strict', 'strip', 'passthrough', 'loose', 'partial', 'required']) assert.deepEqual(markedPathsOf(around[make]()).secret, ['f'], make)
  for (const made of [around.extend({ h: z.string() }), around.safeExtend({ h: z.string() }), around.merge(z.object({ h: z.string() })), around.pick({ f: true }), around.omit({ g: true }), around.catchall(z.string()), z.object({ ...around.shape })]) assert.deepEqual(markedPathsOf(made).secret, ['f'])
})
