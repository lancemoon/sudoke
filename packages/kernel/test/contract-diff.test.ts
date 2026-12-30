/**
 * The structural comparator and the version rules behind the release check — a table of "does this change
 * break a caller built against the previous contract?". Two failure directions matter equally: a break
 * the check misses ships as a patch, and a compatible change it calls breaking forces a MAJOR nobody
 * needed (and teaches authors to ignore the check).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { commandContractShape, structuralBreakingChanges, validateReleaseManifest, type CommandDefinition } from '../src/index.js'
import { queryContractShapeOf, shapePair } from './review-helpers.js'

type Case = [label: string, before: z.ZodType, after: z.ZodType, breaks: boolean]
const f = (s: z.ZodType) => z.object({ v: s })
const outputShape = (output: z.ZodType) =>
  commandContractShape({ name: 'p.q', description: 'x', example: 'x', allowedRoles: ['c'], scope: 'none', version: '1.0.0', input: z.object({}), output, execute: async () => ({ events: [], result: null }) } as CommandDefinition)
type Pair = (before: z.ZodType, after: z.ZodType) => [unknown, unknown]
const asInput: Pair = (a, b) => shapePair(a, b) as [unknown, unknown]
const asOutput: Pair = (a, b) => [outputShape(a), outputShape(b)]
const judge = (pair: Pair, cases: Case[]) => {
  for (const [label, before, after, breaks] of cases) {
    const found = structuralBreakingChanges(...pair(before, after))
    assert.equal(found.length > 0, breaks, `${label}: ${breaks ? 'must be reported' : 'must pass'} — got ${JSON.stringify(found)}`)
  }
}

test('input side — every constraint kind is compared, not only min·max·length·regex', () => {
  judge(asInput, [
    ['startsWith changed', f(z.string().startsWith('a')), f(z.string().startsWith('b')), true],
    ['endsWith changed', f(z.string().endsWith('a')), f(z.string().endsWith('b')), true],
    ['includes changed', f(z.string().includes('a')), f(z.string().includes('b')), true],
    ['datetime options changed', f(z.iso.datetime({ offset: true })), f(z.iso.datetime()), true],
    ['multipleOf 5 → 10 refuses 5', f(z.number().multipleOf(5)), f(z.number().multipleOf(10)), true],
    ['multipleOf 10 → 5 accepts every old value', f(z.number().multipleOf(10)), f(z.number().multipleOf(5)), false],
    ['the same constraints', f(z.string().startsWith('a').endsWith('b')), f(z.string().endsWith('b').startsWith('a')), false],
    ['a constraint dropped', f(z.string().startsWith('a')), f(z.string()), false],
    ['a second pattern added', f(z.string().regex(/a/)), f(z.string().regex(/a/).regex(/b/)), true],
    ['one of two patterns dropped', f(z.string().regex(/a/).regex(/b/)), f(z.string().regex(/a/)), false],
    ['a pattern changed', f(z.string().regex(/a/)), f(z.string().regex(/b/)), true],
    ['trim dropped in front of a bound — " ab " passed before', f(z.string().trim().max(2)), f(z.string().max(2)), true],
    ['a complete record becomes partial — fewer keys demanded', f(z.record(z.enum(['a', 'b']), z.string())), f(z.partialRecord(z.enum(['a', 'b']), z.string())), false],
    ['a partial record becomes complete — {} is refused now', f(z.partialRecord(z.enum(['a', 'b']), z.string())), f(z.record(z.enum(['a', 'b']), z.string())), true],
    ['a preprocess removed — what it converted is refused now', f(z.preprocess((x) => String(x), z.string())), f(z.string()), true],
  ])
})

test('a field callers may leave out never breaks the ones that do', () => {
  const a = { a: z.string() }
  judge(asInput, [
    ['new optional field', z.object(a), z.object({ ...a, b: z.string().optional() }), false],
    ['new field with a default', z.object(a), z.object({ ...a, b: z.string().default('x') }), false],
    ['new field with a prefault', z.object(a), z.object({ ...a, b: z.string().prefault('x') }), false],
    ['new field whose default its own rule rejects', z.object(a), z.object({ ...a, b: z.string().min(3).prefault('x') }), true],
    ['new required field', z.object(a), z.object({ ...a, b: z.string() }), true],
    ['optional → a default', f(z.string().optional()), f(z.string().default('x')), false],
    ['a default → optional', f(z.string().default('x')), f(z.string().optional()), false],
    ['a default → required', f(z.string().default('x')), f(z.string()), true],
    ['a catch dropped', f(z.string().catch('x')), f(z.string().optional()), true],
    ['optional → required', f(z.string().optional()), f(z.string()), true],
  ])
})

test('array bounds follow the side — an acceptance set on input, a guarantee on output', () => {
  const list = z.array(z.string())
  judge(asInput, [['min dropped', f(list.min(1)), f(list), false], ['max dropped', f(list.max(9)), f(list), false], ['min raised', f(list.min(1)), f(list.min(2)), true], ['max added', f(list), f(list.max(9)), true]])
  judge(asOutput, [['min dropped', f(list.min(1)), f(list), true], ['max dropped', f(list.max(9)), f(list), true], ['unchanged', f(list.min(1).max(9)), f(list.min(1).max(9)), false]])
})

test('output side — a record that becomes partial no longer guarantees its keys', () => {
  const [complete, partial] = [z.record(z.enum(['a', 'b']), z.string()), z.partialRecord(z.enum(['a', 'b']), z.string())]
  judge(asOutput, [['became partial', f(complete), f(partial), true], ['became complete', f(partial), f(complete), true], ['unchanged', f(partial), f(partial), false]])
})

test('a part that only one side carries cannot be compared — and is never called compatible', () => {
  const [command] = asInput(f(z.string()), f(z.string())) as [Record<string, unknown>, unknown]
  const { input: _i, ...withoutInput } = command
  const { output: _o, ...withoutOutput } = command
  for (const [label, part] of [['input', withoutInput], ['output', withoutOutput]] as const) {
    assert.match(structuralBreakingChanges(command, part).join(), new RegExp(label), `${label} missing in the new manifest`)
    assert.match(structuralBreakingChanges(part, command).join(), new RegExp(label), `${label} missing in the old manifest`)
    assert.deepEqual(structuralBreakingChanges(part, part), [], 'missing on both sides says nothing')
  }
  const string = { string: { checks: [] } }
  assert.equal(structuralBreakingChanges({ intersection: { left: string, right: string } }, { intersection: { left: string } }).length, 1)
})

test('input side — repeated bounds are a conjunction: the tightest one decides', () => {
  judge(asInput, [
    ['a second, tighter min', f(z.number().min(1)), f(z.number().min(1).min(5)), true],
    ['a second, looser min', f(z.number().min(5)), f(z.number().min(1).min(5)), false],
    ['a second, tighter max', f(z.string().max(9)), f(z.string().max(9).max(3)), true],
    ['the tighter of two dropped', f(z.string().max(9).max(3)), f(z.string().max(9)), false],
    ['inclusive → exclusive at the same value', f(z.number().min(1)), f(z.number().gt(1)), true],
    ['bigint bounds past 2^53', f(z.bigint().min(9007199254740993n)), f(z.bigint().min(9007199254740994n)), true],
  ])
})

test('input side — how unknown keys are treated is part of what is accepted', () => {
  const o = { a: z.string() }
  judge(asInput, [
    ['passthrough → strict', z.looseObject(o), z.strictObject(o), true],
    ['strip → strict', z.object(o), z.strictObject(o), true],
    ['passthrough → strip', z.looseObject(o), z.object(o), false],
    ['strict → passthrough', z.strictObject(o), z.looseObject(o), false],
    ['strip → a typed catchall', z.object(o), z.object(o).catchall(z.number()), true],
    ['passthrough → a typed catchall', z.looseObject(o), z.object(o).catchall(z.number()), true],
    ['strict → a typed catchall', z.strictObject(o), z.object(o).catchall(z.number()), false],
    ['a typed catchall → strip', z.object(o).catchall(z.number()), z.object(o), false],
    ['a typed catchall → strict', z.object(o).catchall(z.number()), z.strictObject(o), true],
  ])
})

test('a union option added is compatible on input and a surprise on output — like an enum value', () => {
  const two = f(z.union([z.literal('a'), z.literal('b')]))
  const three = f(z.union([z.literal('a'), z.literal('b'), z.literal('c')]))
  judge(asInput, [['option added', two, three, false], ['option removed', three, two, true], ['literal list extended', f(z.literal(['a', 'b'])), f(z.literal(['a', 'b', 'c'])), false]])
  judge(asOutput, [['option added', two, three, true], ['option removed', three, two, true], ['literal list extended', f(z.literal(['a', 'b'])), f(z.literal(['a', 'b', 'c'])), true]])
})

test('a description is not a constraint — editing one breaks nothing, whatever the field kind', () => {
  for (const pair of [asInput, asOutput])
    judge(pair, [
      ['unknown', f(z.unknown().describe('x')), f(z.unknown().describe('y')), false],
      ['any', f(z.any().describe('x')), f(z.any().describe('y')), false],
      ['string', f(z.string().describe('x')), f(z.string().describe('y')), false],
    ])
})

test('query params are judged like input fields — only a param old callers do not send can break them', async () => {
  const cases: Array<[string, Record<string, z.ZodType>, Record<string, z.ZodType>, boolean]> = [
    ['optional param added', { a: z.string() }, { a: z.string(), b: z.string().optional() }, false],
    ['optional (described) param added', {}, { b: z.string().optional().describe('b') }, false],
    ['param with a default added', {}, { b: z.coerce.number().default(1) }, false],
    ['required param added', {}, { b: z.string() }, true],
    ['required → optional', { a: z.string() }, { a: z.string().optional() }, false],
    ['required → default', { a: z.string() }, { a: z.string().default('x') }, false],
    ['optional → required', { a: z.string().optional() }, { a: z.string() }, true],
    ['tightened inside an optional param', { a: z.string().max(9).optional() }, { a: z.string().max(3).optional() }, true],
    ['type changed', { a: z.string().optional() }, { a: z.number().optional() }, true],
    ['param removed', { a: z.string() }, {}, true],
    ['unchanged', { a: z.enum(['x', 'y']).optional() }, { a: z.enum(['x', 'y']).optional() }, false],
  ]
  for (const [label, before, after, breaks] of cases) {
    const found = structuralBreakingChanges(await queryContractShapeOf(before), await queryContractShapeOf(after))
    assert.equal(found.length > 0, breaks, `${label}: ${JSON.stringify(found)}`)
  }
})

test('catalog versions move forward by semver precedence — prereleases included, build metadata ignored', () => {
  const forward = (from: string, to: string) => validateReleaseManifest({ catalogVersion: from }, { catalogVersion: to }).length === 0
  const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1-rc.1', '1.0.1', '1.1.0', '2.0.0-beta.1', '2.0.0']
  for (let i = 1; i < ordered.length; i++) {
    assert.ok(forward(ordered[i - 1], ordered[i]), `${ordered[i - 1]} → ${ordered[i]} moves forward`)
    assert.ok(!forward(ordered[i], ordered[i - 1]), `${ordered[i]} → ${ordered[i - 1]} does not`)
  }
  assert.ok(!forward('1.0.0', '1.0.0'))
  assert.ok(!forward('1.0.0+a', '1.0.0+b'), 'build metadata is not a release')
})

test('one run reports everything about an unrecorded removal — the missing record and the missing MAJOR', () => {
  const errors = validateReleaseManifest({ catalogVersion: '1.0.0', commands: [{ name: 'a.b', version: '1.0.0' }] }, { catalogVersion: '1.1.0', commands: [] })
  assert.ok(errors.some((e) => /removed without a change record/.test(e)), errors.join('\n'))
  assert.ok(errors.some((e) => /non-MAJOR catalogVersion/.test(e)), errors.join('\n'))
})
