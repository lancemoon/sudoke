/**
 * Contract-fingerprint regressions — distinct declarations fingerprint apart, revisions move with
 * declared content, and nothing (domain code, RegExp state, execution state) leaks into the
 * fingerprint. Migrated from review-regressions.test.ts (review rounds P1–REX1); titles keep
 * their review IDs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  catalogRevisionOf,
  commandRevisionOf,
  commandContractShape,
  registerCommand,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  sealRegistries,
  structuralBreakingChanges,
} from '../src/index.js'
import type { CommandDefinition } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { shapePair, defOf, run } from './review-helpers.js'
import { registerAccounts } from './accounts.js'

test('P1-1 fingerprint fidelity: email↔uuid, regex flags, array bounds, gt↔gte, literal types all differ', () => {
  const pairs: Array<[z.ZodTypeAny, z.ZodTypeAny, string]> = [
    [z.object({ x: z.string().email() }), z.object({ x: z.string().uuid() }), 'email vs uuid'],
    [z.object({ x: z.string().regex(/abc/) }), z.object({ x: z.string().regex(/abc/i) }), 'regex flags'],
    [z.object({ x: z.array(z.string()).min(1) }), z.object({ x: z.array(z.string()).min(9) }), 'array min bound'],
    [z.object({ x: z.number().gt(1) }), z.object({ x: z.number().gte(1) }), 'gt vs gte (inclusiveness)'],
    [z.object({ x: z.literal(1) }), z.object({ x: z.literal('1') }), 'literal type'],
  ]
  for (const [a, b, label] of pairs) {
    const [sa, sb] = shapePair(a, b)
    assert.notEqual(JSON.stringify(sa), JSON.stringify(sb), `${label} must produce distinct contract shapes`)
  }
})

test('P1-1 end-to-end: a schema check REPLACED (not removed) moves the command revision', () => {
  const revisions: string[] = []
  for (const input of [z.object({ v: z.string().email() }), z.object({ v: z.string().uuid() })]) {
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerAccounts()
    registerRoles(['clerk'])
    registerCommand({
      name: 'p.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input, output: z.null(), execute: async () => ({ events: [], result: null }),
    })
    sealRegistries()
    revisions.push(commandRevisionOf('p.go')!)
  }
  assert.notEqual(revisions[0], revisions[1])
})

test('R2-4 fingerprint: exactLength·coerce·catchall declarations move revisions', () => {
  const pairs: Array<[z.ZodTypeAny, z.ZodTypeAny, string]> = [
    [z.object({ xs: z.array(z.string()).length(2) }), z.object({ xs: z.array(z.string()).length(5) }), 'array exact length'],
    [z.object({ n: z.number() }), z.object({ n: z.coerce.number() }), 'coerce'],
    [z.object({}).catchall(z.string()), z.object({}).catchall(z.number()), 'catchall schema'],
  ]
  for (const [a, b, label] of pairs) {
    const [sa, sb] = shapePair(a, b)
    assert.notEqual(JSON.stringify(sa), JSON.stringify(sb), `${label} must produce distinct contract shapes`)
  }
})

test('R3-3 an optional field\'s PUBLIC description (attached to the wrapper) moves the revisions', async () => {
  const [shapeOld, shapeNew] = [
    commandContractShape(defOf(z.object({ v: z.string().optional().describe('Old instructions') }))),
    commandContractShape(defOf(z.object({ v: z.string().optional().describe('New instructions') }))),
  ]
  assert.notEqual(JSON.stringify(shapeOld), JSON.stringify(shapeNew))
  // end-to-end: the command revision and the catalog revision (what catalogStatus exposes) both move
  const revisions: Array<{ command: string; catalog: string }> = []
  for (const input of [z.object({ v: z.string().optional().describe('Old instructions') }), z.object({ v: z.string().optional().describe('New instructions') })]) {
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerAccounts()
    registerRoles(['clerk'])
    registerCommand({
      name: 'p.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input, output: z.null(), execute: async () => ({ events: [], result: null }),
    })
    sealRegistries()
    revisions.push({ command: commandRevisionOf('p.go')!, catalog: catalogRevisionOf() })
  }
  assert.notEqual(revisions[0].command, revisions[1].command)
  assert.notEqual(revisions[0].catalog, revisions[1].catalog, 'catalogStatus comparison discovers the field-description change')
})

// ——— Round 4 (2026-11-13 fourth review) ———

test('R4-2 declared defaults, catch fallbacks and tuple rests move the fingerprint — witnessed by parse results', async () => {
  const pairs: Array<[z.ZodTypeAny, z.ZodTypeAny, (s: z.ZodTypeAny) => unknown, string]> = [
    [z.object({ v: z.string().optional().default('a') }), z.object({ v: z.string().optional().default('b') }), (s) => (s as z.ZodObject<any>).parse({}), 'default value'],
    [z.object({ v: z.string().catch('a') }), z.object({ v: z.string().catch('b') }), (s) => (s as z.ZodObject<any>).parse({ v: 1 }), 'catch fallback'],
    [z.object({ v: z.tuple([]).rest(z.string()) }), z.object({ v: z.tuple([]).rest(z.number()) }), (s) => (s as z.ZodObject<any>).safeParse({ v: ['a'] }).success, 'tuple rest'],
  ]
  for (const [a, b, witness, label] of pairs) {
    const [sa, sb] = shapePair(a, b)
    assert.notEqual(JSON.stringify(sa), JSON.stringify(sb), `${label} must fingerprint differently`)
    // the WITNESS: the two declarations are distinguished by what they actually parse — the fingerprint
    // tracks real parsing contract, not schema trivia
    assert.notDeepEqual(witness(a), witness(b), `${label}: the witness input must parse differently`)
  }
})

test('C-R2 wrapper ORDER and MULTIPLICITY fingerprint the same — witnessed by what {} actually parses to', async () => {
  const pairs: Array<[z.ZodTypeAny, z.ZodTypeAny, (s: z.ZodTypeAny) => unknown, string]> = [
    [
      // zod 4: a default short-circuits to its value, so its position relative to a transform decides
      // whether the transform ever sees it ('A' vs 'A!')
      z.object({ v: z.string().transform((x) => `${x}!`).default('A') }),
      z.object({ v: z.string().default('A').transform((x) => `${x}!`) }),
      (s) => (s as z.ZodObject<any>).parse({}),
      'transform↔default order',
    ],
    [
      z.object({ v: z.string().default('inner').default('C') }),
      z.object({ v: z.string().default('inner').default('D') }),
      (s) => (s as z.ZodObject<any>).parse({}),
      'nested defaults resolve the OUTER value',
    ],
  ]
  for (const [a, b, witness, label] of pairs) {
    const [sa, sb] = shapePair(a, b)
    assert.notEqual(JSON.stringify(sa), JSON.stringify(sb), `${label} must fingerprint differently (order and multiplicity are contract)`)
    assert.notEqual(JSON.stringify(witness(a)), JSON.stringify(witness(b)), `${label}: the witness input must parse differently`)
    // content change ≠ compatibility: on the INPUT side both pairs still accept every old input, so
    // the release walker must NOT classify them breaking — the OUTPUT side guarantees moved, it breaks
    assert.deepEqual(structuralBreakingChanges(sa, sb), [], `${label}: input-side chain differences that keep old inputs accepted are compatible`)
    const out = (field: z.ZodTypeAny) => commandContractShape({
      name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'] as const, scope: 'none' as const, version: '1.0.0',
      input: z.object({}), output: field, errors: [],
      execute: async () => ({ events: [], result: null }),
    } as CommandDefinition<any>)
    const outputSide = structuralBreakingChanges(out(a), out(b))
    assert.ok(outputSide.some((x) => /wrapper chain changed/.test(x)), `${label}: the output-side walker flags the chain difference (${JSON.stringify(outputSide)})`)
  }
})

test('C-D1 omission detection never EXECUTES domain code — execution state cannot move a published contract or a sealed revision', () => {
  const runtime = { allowOmission: true }
  let refineCalls = 0
  const def = {
    name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'] as const, scope: 'none' as const, version: '1.0.0',
    input: z.object({
      // zod 4: an absent key feeds the prefault value THROUGH the chain — whether `{}` passes is
      // decided by the refine body (an absent *optional* key would be accepted without asking it)
      value: z.string().prefault('seed').refine((v) => {
        refineCalls++
        return v !== 'seed' || runtime.allowOmission
      }),
    }),
    output: z.null(), errors: [],
    execute: async () => ({ events: [], result: null }),
  } as CommandDefinition<any>
  const before = commandContractShape(def) as { input: { object: { fields: Record<string, { omits: unknown }> } } }
  assert.equal(refineCalls, 0, 'catalog generation must not run domain validation callbacks')
  assert.equal(
    before.input.object.fields.value.omits, 'unknown',
    'a refine over the chain is function semantics — recorded as undeterminable, never sampled into a definite boolean',
  )
  // the execution state flips; the SAME schema object, version and behaviorRevision must publish the SAME contract
  runtime.allowOmission = false
  const after = commandContractShape(def)
  assert.deepEqual(after, before, 'execution state must not leak into the published contract')
  assert.equal(refineCalls, 0)
  // and assemblies sealed under OPPOSITE states must seal the SAME revision — content-derived, not state-derived
  const revisions: string[] = []
  for (const allow of [true, false]) {
    runtime.allowOmission = allow
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerAccounts()
    registerRoles(['clerk'])
    registerCommand(def)
    sealRegistries()
    revisions.push(commandRevisionOf('demo.go')!)
  }
  assert.equal(revisions[0], revisions[1], 'same code·schema·behaviorRevision seals the same revision whatever the runtime state')
  assert.equal(refineCalls, 0, 'sealing computes revisions without executing the refine either')
})

// ——— Round 10 (2026-11-13 re-review of f594cc4) — REX1 ———

test('C-REX1 regex acceptance never touches RegExp STATE — a g-flagged pattern yields identical verdicts on every derivation', () => {
  const shapeOf = (input: z.ZodTypeAny) =>
    commandContractShape({
      name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'] as const, scope: 'none' as const, version: '1.0.0',
      input, output: z.null(), errors: [],
      execute: async () => ({ events: [], result: null }),
    } as CommandDefinition<any>)
  const omitsOfShape = (s: unknown) =>
    ((s as { input: { object: { fields: Record<string, { omits: unknown }> } } }).input.object.fields.value.omits)
  // the domain's OWN RegExp object, shared and stateful — /g makes .test read and write lastIndex
  const regex = /^A$/g
  const accepting = z.object({ value: z.string().regex(regex).prefault('A') })
  // contract derivations FIRST, on a pristine regex — they must neither read nor write lastIndex
  const shapes = [shapeOf(accepting), shapeOf(accepting), shapeOf(accepting)]
  assert.deepEqual(shapes[1], shapes[0], 'the second derivation must equal the first')
  assert.deepEqual(shapes[2], shapes[0], 'and the third — no alternation, whatever lastIndex was left at')
  assert.equal(omitsOfShape(shapes[0]), true, 'prefault A satisfies /^A$/ — omission accepted')
  assert.equal(regex.lastIndex, 0, 'the caller-owned RegExp keeps its state — derivation never mutates it')
  // the real parser accepts {} repeatedly (zod resets before each test) — the structural verdict
  // must not drift from the parser's; zod's own parse may advance lastIndex, the contract path may not
  for (const _ of [1, 2, 3]) assert.equal((accepting as z.ZodObject<any>).safeParse({}).success, true)
  // the rejecting direction is equally stable: a prefault the pattern refuses (a zod 4 .default
  // would short-circuit to its value unparsed — only .prefault feeds it through the pattern)
  const refusing = z.object({ value: z.string().regex(/^A$/g).prefault('B') })
  const r1 = shapeOf(refusing)
  const r2 = shapeOf(refusing)
  assert.deepEqual(r2, r1)
  assert.equal(omitsOfShape(r1), false, 'prefault B fails /^A$/ — omission rejected, on every derivation')
  // sticky (/y) patterns read lastIndex too — same clone rule holds
  const sticky = z.object({ value: z.string().regex(/^A$/y).prefault('A') })
  assert.equal(omitsOfShape(shapeOf(sticky)), true)
  assert.equal(omitsOfShape(shapeOf(sticky)), true, 'sticky verdict is also position-independent here')
})
