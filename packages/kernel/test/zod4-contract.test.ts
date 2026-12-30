/**
 * zod 4 contract reading — the canonical tree is produced from zod 4's internal structure
 * (`_zod.def`), in the SAME vocabulary the release walker has always compared. What these tests pin:
 *  - the check vocabulary (min·max·length·regex·int·format names·trim…) and array bounds
 *  - refine / transform / preprocess as `effects` layers (zod 4 has no effects wrapper)
 *  - zod 4 wrapper semantics: `.default` short-circuits (omission always accepted), `.prefault`
 *    parses its value, `.nonoptional` refuses undefined
 *  - enum · object-enum · multi-value literal · unknown-key modes
 *  - descriptions are found under wrappers (zod 4 wrappers do not inherit them)
 *  - a zod 3 schema is refused at registration — never registered into a meaningless contract
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { z as z3 } from 'zod/v3'
import {
  catalogMeta,
  commandContractShape,
  describeShape,
  inputShapeOf,
  registerCommand,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  structuralBreakingChanges,
} from '../src/index.js'
import type { CommandDefinition } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'

const defOf = (input: z.ZodType, output: z.ZodType = z.null()): CommandDefinition<any> => ({
  name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
  input, output, execute: async () => ({ events: [], result: null }),
})
const inputOf = (input: z.ZodType) => (commandContractShape(defOf(input)) as { input: any }).input
const fieldOf = (field: z.ZodType) => inputOf(z.object({ v: field })).object.fields.v

test('Z4 an ordinary command input reads into a complete tree — no unsupported marker anywhere', () => {
  const tree = inputOf(
    z.object({
      ticker: z.string().regex(/^[0-9A-Z]{6}$/).describe('ticker'),
      enabled: z.boolean().default(true),
      mode: z.enum(['standard', 'custom']).optional(),
      note: z.string().max(500).nullable().optional(),
    }),
  )
  assert.equal(JSON.stringify(tree).includes('unsupported'), false, JSON.stringify(tree))
  assert.deepEqual(Object.keys(tree.object.fields), ['ticker', 'enabled', 'mode', 'note'])
  assert.deepEqual(tree.object.fields.ticker.shape.string.checks, [{ kind: 'regex', regex: { source: '^[0-9A-Z]{6}$', flags: '' } }])
  assert.deepEqual(tree.object.fields.enabled.wrap, [['default', true]])
  assert.deepEqual(tree.object.fields.mode.shape, { enum: ['standard', 'custom'] })
  assert.deepEqual(tree.object.fields.note.shape, { nullable: { string: { checks: [{ kind: 'max', value: 500 }] } } })
})

test('Z4 check vocabulary — string·number·array constraints keep the canonical kinds the walker compares', () => {
  assert.deepEqual(fieldOf(z.string().min(2).max(9).length(5)).shape.string.checks, [
    { kind: 'length', value: 5 },
    { kind: 'max', value: 9 },
    { kind: 'min', value: 2 },
  ])
  // method formats and top-level format schemas read the same
  assert.deepEqual(fieldOf(z.string().email()).shape, fieldOf(z.email()).shape)
  assert.deepEqual(fieldOf(z.uuid()).shape.string.checks, [{ kind: 'uuid' }])
  assert.deepEqual(fieldOf(z.string().startsWith('ab')).shape.string.checks, [{ kind: 'startsWith', value: 'ab' }])
  assert.deepEqual(
    fieldOf(z.string().trim().toLowerCase()).shape.string.checks.map((c: { kind: string }) => c.kind).sort(),
    ['toLowerCase', 'trim'],
    'built-in rewrites are named — trim and toLowerCase must not collide',
  )
  assert.deepEqual(fieldOf(z.number().int().min(1).lt(10).multipleOf(2)).shape.number.checks, [
    { kind: 'max', value: 10, inclusive: false },
    { kind: 'min', value: 1, inclusive: true },
    { kind: 'int' },
    { kind: 'multipleOf', value: 2 },
  ])
  assert.deepEqual(fieldOf(z.int()).shape, fieldOf(z.number().int()).shape)
  const arr = fieldOf(z.array(z.string()).min(1).max(4)).shape.array
  assert.deepEqual([arr.min, arr.max, arr.exact, arr.checks], [1, 4, null, []])
  assert.equal(fieldOf(z.array(z.string()).length(3)).shape.array.exact, 3)
  // constraint order carries no meaning; a different constraint does
  assert.deepEqual(fieldOf(z.string().min(1).max(5)).shape, fieldOf(z.string().max(5).min(1)).shape)
  assert.notDeepEqual(fieldOf(z.string().email()).shape, fieldOf(z.string().url()).shape)
  assert.notDeepEqual(fieldOf(z.number().gt(1)).shape, fieldOf(z.number().gte(1)).shape)
  assert.notDeepEqual(fieldOf(z.string().regex(/abc/)).shape, fieldOf(z.string().regex(/abc/i)).shape)
  assert.equal(fieldOf(z.coerce.number()).shape.coerce, true)
})

test('Z4 the walker judges zod-4-read trees exactly as before — tightening breaks, loosening does not', () => {
  const pair = (a: z.ZodType, b: z.ZodType) => structuralBreakingChanges(commandContractShape(defOf(z.object({ v: a }))), commandContractShape(defOf(z.object({ v: b }))))
  assert.ok(pair(z.string().min(1), z.string().min(3)).some((x) => /min tightened/.test(x)))
  assert.deepEqual(pair(z.string().min(3), z.string().min(1)), [])
  assert.ok(pair(z.string(), z.string().email()).some((x) => /constraint added \(email\)/.test(x)))
  assert.ok(pair(z.number().gte(1), z.number().gt(1)).some((x) => /made exclusive/.test(x)))
  assert.ok(pair(z.array(z.string()), z.array(z.string()).min(1)).some((x) => /array min raised/.test(x)))
  assert.ok(pair(z.enum(['a', 'b']), z.enum(['a'])).some((x) => /enum value removed \(b\)/.test(x)))
  assert.ok(pair(z.string(), z.string().refine(() => true)).some((x) => /refine wrapper added/.test(x)))
  assert.ok(pair(z.string().prefault('a'), z.string()).some((x) => /prefault wrapper removed/.test(x)))
  assert.ok(pair(z.string(), z.number()).some((x) => /type changed/.test(x)))
})

test('Z4 refine·superRefine·transform·preprocess are effects layers — bodies never read, count and position recorded', () => {
  // field position: one chain step per function, at the layer it was declared on
  assert.deepEqual(fieldOf(z.string().refine(() => true)).wrap, [['effects', 1]])
  assert.deepEqual(fieldOf(z.string().refine(() => true).superRefine(() => {})).wrap, [['effects', 1], ['effects', 1]])
  assert.deepEqual(fieldOf(z.string().refine(() => true).optional()).wrap, ['optional', ['effects', 1]])
  assert.deepEqual(fieldOf(z.string().optional().refine(() => true)).wrap, [['effects', 1], 'optional'])
  // P10 row 2: a function that converts is another contract than one that judges, so the three are told apart
  assert.deepEqual(fieldOf(z.string().transform((s) => s.length)).wrap, [['effects', 'transform']])
  assert.deepEqual(fieldOf(z.preprocess((x) => x, z.string())).wrap, [['effects', 'preprocess']])
  for (const f of [z.string().refine(() => true), z.string().transform((s) => s.length), z.preprocess((x) => x, z.string())])
    assert.deepEqual(fieldOf(f).shape, { string: { checks: [] } }, 'the schema side stays the declared shape')
  // node position (a whole input object refined, an array element transformed)
  const refined = inputOf(z.object({ a: z.string() }).refine(() => true))
  assert.equal(refined.effects.count, 1)
  assert.deepEqual(Object.keys(refined.effects.shape.object.fields), ['a'])
  assert.deepEqual(fieldOf(z.array(z.string().transform((s) => s.length))).shape.array.shape, { effects: { count: 1, kind: 'transform', shape: { string: { checks: [] } } } })
  // a schema↔schema pipe keeps both sides; a function-only schema is any behind one layer
  assert.deepEqual(fieldOf(z.string().pipe(z.string().min(1))).shape, { pipe: { in: { string: { checks: [] } }, out: { string: { checks: [{ kind: 'min', value: 1 }] } } } })
  assert.deepEqual(fieldOf(z.custom<string>(() => true)).shape, { effects: { count: 1, shape: { any: true } } })
  // the input field map is still reachable through the layers (tool schemas, catalog field docs)
  assert.deepEqual(Object.keys(inputShapeOf(z.object({ a: z.string() }).refine(() => true))), ['a'])
  assert.deepEqual(Object.keys(inputShapeOf(z.object({ a: z.string() }).transform((o) => o))), ['a'])
  assert.deepEqual(Object.keys(inputShapeOf(z.preprocess((x) => x, z.object({ a: z.string() })))), ['a'])
})

test('Z4 wrapper semantics — default short-circuits, prefault parses, nonoptional refuses undefined; omits agrees with the parser', () => {
  const cases: Array<[z.ZodType, boolean | 'unknown', string]> = [
    [z.string(), false, 'a bare required field'],
    [z.string().optional(), true, 'optional'],
    [z.string().min(2).default('A'), true, 'a default is returned unparsed — even one its own constraint would reject'],
    [z.string().min(2).prefault('A'), false, 'a prefault is parsed — a self-violating one rejects omission'],
    [z.string().min(2).prefault('AA'), true, 'a valid prefault'],
    [z.string().min(1).prefault('').optional(), true, 'an outer optional admits omission whatever the inner prefault does'],
    [z.string().optional().nonoptional(), false, 'nonoptional refuses the undefined an optional hands through'],
    [z.string().default('A').nonoptional(), false, 'nonoptional makes the KEY required — the default never gets to answer an absent key'],
    [z.string().catch('x'), true, 'a catch never rejects'],
    [z.string().nullable(), false, 'nullable admits null, not omission'],
    [z.string().optional().refine(() => false), true, 'an absent optional key is accepted without consulting a refine on it'],
    [z.string().prefault('a').refine(() => true), 'unknown', 'a refine the prefault value must pass — never guessed'],
  ]
  for (const [field, expected, label] of cases) {
    const f = fieldOf(field)
    assert.equal(f.omits, expected, label)
    // the structural verdict never contradicts what zod actually does with {}
    if (expected !== 'unknown') assert.equal(z.object({ v: field }).safeParse({}).success, expected, `parser witness: ${label}`)
  }
  assert.equal(fieldOf(z.string().optional()).required, false)
  assert.equal(fieldOf(z.string().optional().nonoptional()).required, true)
  assert.deepEqual(fieldOf(z.string().optional().nonoptional()).wrap, ['nonoptional', 'optional'])
  assert.deepEqual(fieldOf(z.string().default('a')).wrap, [['default', 'a']])
  assert.deepEqual(fieldOf(z.string().prefault('a')).wrap, [['prefault', 'a']])
  assert.notDeepEqual(fieldOf(z.string().default('a')), fieldOf(z.string().prefault('a')), 'default and prefault are different contracts')
})

test('Z4 enum · object enum · literal · unknown-key modes', () => {
  assert.deepEqual(fieldOf(z.enum(['b', 'a'])).shape, { enum: ['b', 'a'] })
  assert.deepEqual(fieldOf(z.enum({ Up: 'UP', Down: 'DOWN' })).shape, { nativeEnum: [['Down', 'DOWN'], ['Up', 'UP']] })
  enum Level { Low, High }
  assert.deepEqual(fieldOf(z.enum(Level)).shape, { nativeEnum: [['High', 1], ['Low', 0]] }, 'reverse-mapped numeric keys are not members; P10 row 2: 1 is not the text 1')
  assert.deepEqual(fieldOf(z.literal('x')).shape, { literal: { t: 'string', v: 'x' } })
  assert.notDeepEqual(fieldOf(z.literal(1)).shape, fieldOf(z.literal('1')).shape)
  assert.deepEqual(fieldOf(z.literal(['x', 1])).shape, { union: [{ literal: { t: 'string', v: 'x' } }, { literal: { t: 'number', v: '1' } }] })
  assert.equal(inputOf(z.object({ a: z.string() })).object.unknownKeys, 'strip')
  assert.equal(inputOf(z.object({ a: z.string() }).strict()).object.unknownKeys, 'strict')
  assert.equal(inputOf(z.strictObject({ a: z.string() })).object.unknownKeys, 'strict')
  assert.equal(inputOf(z.looseObject({ a: z.string() })).object.unknownKeys, 'passthrough')
  assert.equal(inputOf(z.object({ a: z.string() })).object.catchall, undefined)
  assert.deepEqual(inputOf(z.object({ a: z.string() }).catchall(z.number())).object.catchall, { number: { checks: [] } })
  assert.ok(
    structuralBreakingChanges(commandContractShape(defOf(z.object({ a: z.string() }))), commandContractShape(defOf(z.object({ a: z.string() }).strict()))).some((x) =>
      /strip → strict/.test(x),
    ),
  )
  // containers
  assert.deepEqual(fieldOf(z.record(z.string(), z.number())).shape, { record: { key: { string: { checks: [] } }, value: { number: { checks: [] } } } })
  assert.deepEqual(fieldOf(z.tuple([z.string()]).rest(z.number())).shape, { tuple: { items: [{ string: { checks: [] } }], rest: { number: { checks: [] } } } })
  // P10 row 2: a map is read with its key and its value; what cannot be read degrades LOUDLY, and the seal refuses it
  assert.deepEqual(fieldOf(z.map(z.string(), z.string())).shape, { map: { key: { string: { checks: [] } }, value: { string: { checks: [] } } } })
  assert.equal(fieldOf(z.symbol()).shape, 'unsupported(symbol)')
})

test('Z4 descriptions are found under wrappers — zod 4 wrappers do not inherit them', () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerRoles(['clerk'])
  registerCommand(
    defOf(
      z.object({
        inner: z.string().describe('described before the wrapper').optional(),
        outer: z.string().optional().describe('described on the wrapper'),
        deep: z.string().describe('two layers down').nullable().default(null),
        bare: z.string(),
      }),
    ),
  )
  const fields = (catalogMeta()[0] as unknown as { fields: Record<string, string | null> }).fields
  assert.deepEqual(fields, {
    inner: 'described before the wrapper',
    outer: 'described on the wrapper',
    deep: 'two layers down',
    bare: null, // an undocumented field still appears — the catalog lists EVERY input field
  })
  assert.equal(fieldOf(z.string().describe('d').optional()).desc, 'd')
  assert.notDeepEqual(fieldOf(z.string().describe('d').optional()), fieldOf(z.string().describe('e').optional()), 'a description change moves the fingerprint')
  assert.deepEqual(describeShape(z.object({ a: z.string().describe('A').optional() })), { fields: { a: { shape: { optional: true, shape: 'string' }, desc: 'A' } } })
})

test('Z4 a zod 3 schema is refused at registration — it would otherwise fingerprint as an unsupported marker', () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerRoles(['clerk'])
  const v3 = z3.object({ a: z3.string() }) as unknown as z.ZodType
  assert.throws(() => registerCommand(defOf(v3)), /Command input contract: demo\.go must be a zod 4 schema/)
  assert.throws(() => registerCommand(defOf(z.object({}), v3)), /Command output contract: demo\.go must be a zod 4 schema/)
  assert.throws(() => registerEventContracts({ 'demo.done': v3 }), /Event contract: demo\.done must be a zod 4 schema/)
  assert.throws(
    () => registerQuery({ name: 'demo.list', description: 'x', callerScoped: false, version: '1.0.0', params: { q: v3 }, output: z.null(), handler: async () => null }),
    /Query param contract: demo\.list\.q must be a zod 4 schema/,
  )
  assert.equal(inputOf(v3), 'unsupported(not-a-zod4-schema)', 'the reader itself names the cause when handed one directly')
})
