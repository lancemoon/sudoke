/**
 * Release-compatibility regressions — the walker's direction rules and the manifest validator:
 * input tightenings break, loosenings pass, silent shrinks of omission acceptance are caught, and
 * the strict contract regime refuses stale writes before schema noise. Migrated from
 * review-regressions.test.ts (review rounds P1–REX1); titles keep their review IDs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  commandRevisionOf,
  commandContractShape,
  executeBatch,
  executeCommand,
  queryContractShape,
  registerQuery,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  structuralBreakingChanges,
  validateReleaseManifest,
} from '../src/index.js'
import type { CatalogReleaseManifest, CommandDefinition } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'
import { defOf, lastDomainSeq, contractFor, run, makeRenamed, queryContractShapeOf } from './review-helpers.js'

test('P1-2 wrapper traversal: a real commandContractShape input type change IS a structural break', () => {
  const oldShape = commandContractShape(defOf(z.object({ a: z.string() })))
  const newShape = commandContractShape(defOf(z.object({ a: z.number() })))
  const breaking = structuralBreakingChanges(oldShape, newShape)
  assert.ok(breaking.length > 0, `the wrapper must descend into input/output — got: ${JSON.stringify(breaking)}`)
  assert.ok(breaking.some((b) => /type changed/.test(b)))
})

test('P1-2 validator: a real breaking change cannot pass as a patch + compatible record anymore', () => {
  const prev: CatalogReleaseManifest = {
    catalogVersion: '1.0.0',
    commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape: commandContractShape(defOf(z.object({ a: z.string() }))) }],
  }
  const curr: CatalogReleaseManifest = {
    catalogVersion: '1.0.1',
    changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.0.1', compatibility: 'compatible', summary: 'just a tweak' }],
    commands: [{ name: 'demo.go', version: '1.0.1', revision: 'r1:b', shape: commandContractShape(defOf(z.object({ a: z.number() }))) }],
  }
  const errors = validateReleaseManifest(prev, curr)
  assert.ok(errors.some((e) => /claims compatibility but the structure broke/.test(e)), errors.join(' / '))
  assert.ok(errors.some((e) => /non-MAJOR catalogVersion/.test(e)), 'the aggregate version must carry the break')
})

test('P1-2 validator: query contracts are diffed — a revision change without a record fails', () => {
  const qShape = () => ({
    kind: 'query', name: 'demo.list', version: '1.0.0', revision: 'r1:q',
    params: [['id', { string: { checks: [] } }]], output: { object: { unknownKeys: 'strip', fields: {} } },
  }) as unknown
  const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', queries: [{ name: 'demo.list', version: '1.0.0', revision: 'r1:q', shape: qShape() }] }
  const curr: CatalogReleaseManifest = { catalogVersion: '1.1.0', queries: [{ name: 'demo.list', version: '1.0.0', revision: 'r1:q2', shape: qShape() }] }
  const errors = validateReleaseManifest(prev, curr)
  assert.ok(errors.some((e) => /query demo.list.*change record|change record.*query demo.list/.test(e)), errors.join(' / '))
})

test('P1-2 validator: record versions must match the manifests — a fabricated MAJOR on paper fails', () => {
  const shape = commandContractShape(defOf(z.object({ a: z.string() })))
  const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape }] }
  const curr: CatalogReleaseManifest = {
    catalogVersion: '2.0.0',
    changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '2.0.0', compatibility: 'breaking', summary: 's', migration: 'm' }],
    commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape }],
  }
  const errors = validateReleaseManifest(prev, curr)
  assert.ok(errors.some((e) => /toVersion .* does not match the current manifest/.test(e)), errors.join(' / '))
})

test('R2-3 validator recursion: array element·nullable inner·new required field are all breaks a PATCH cannot carry', () => {
  const cases: Array<[z.ZodTypeAny, z.ZodTypeAny, string]> = [
    [z.object({ xs: z.array(z.string()) }), z.object({ xs: z.array(z.number()) }), 'array element type'],
    [z.object({ x: z.string().nullable() }), z.object({ x: z.number().nullable() }), 'nullable inner type'],
    [z.object({}), z.object({ req: z.string() }), 'new required input field'],
  ]
  for (const [oldInput, newInput, label] of cases) {
    const oldShape = commandContractShape(defOf(oldInput))
    const newShape = commandContractShape(defOf(newInput))
    const breaking = structuralBreakingChanges(oldShape, newShape)
    assert.ok(breaking.length > 0, `${label} must be a structural break — got []`)
    const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape: oldShape }] }
    const curr: CatalogReleaseManifest = {
      catalogVersion: '1.0.1', // a PATCH claiming compatibility
      changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.0.1', compatibility: 'compatible', summary: 'tweak' }],
      commands: [{ name: 'demo.go', version: '1.0.1', revision: 'r1:b', shape: newShape }],
    }
    const errors = validateReleaseManifest(prev, curr)
    assert.ok(errors.length > 0, `${label}: the validator must refuse the PATCH — got []`)
  }
})

test('R2-4 end-to-end: a catchall change refuses an old-contract write with gate.contract_changed', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage, createInput: z.object({ name: z.string().min(1) }).strict() })
  const old = { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.create'), protocolVersion: PROTOCOL_VERSION }
  assert.ok((await executeCommand('item.create', { name: 'x', contract: old, requestKey: 'r2-4' }, f1.identity)).ok)
  // the contract moves: the strict() input gains a catchall — same field, different declaration
  const f2 = await assembleUndoDomain({ storage, createInput: z.object({ name: z.string().min(1) }).strict().catchall(z.string()) })
  void f2
  assert.notEqual(commandRevisionOf('item.create'), old.commandRevision, 'the catchall declaration moved the revision')
  const res = await executeCommand('item.create', { name: 'x', contract: old }, f1.identity)
  assert.equal(res.ok, false)
  assert.equal(res.code, 'gate.contract_changed')
  storage.close()
})

// ——— Round 3 (2026-11-13 third review) ———

test('R3-2 constraint table: tightenings break, loosenings and equals do not — set comparison both ways', () => {
  // [old, new, expectBreaking(≥1) | null(=compatible), expectValidatorError]
  const table: Array<[z.ZodTypeAny, z.ZodTypeAny, boolean, boolean]> = [
    [z.object({ s: z.string() }), z.object({ s: z.string().min(10) }), true, true], // new string min
    [z.object({ s: z.string().min(10) }), z.object({ s: z.string() }), false, false], // constraint removed = loosening — a record is present, nothing breaks
    [z.object({ xs: z.array(z.string()) }), z.object({ xs: z.array(z.string()).min(10) }), true, true], // new array min (none → 10)
    [z.object({ n: z.number().gte(1) }), z.object({ n: z.number().gt(1) }), true, true], // inclusive → exclusive at the bound
    [z.object({ n: z.number().gt(1) }), z.object({ n: z.number().gte(1) }), false, false], // exclusive → inclusive = widening — a record is present, nothing breaks
    [z.object({ n: z.coerce.number() }), z.object({ n: z.number() }), true, true], // coercion removed
    [z.object({ n: z.number() }), z.object({ n: z.coerce.number() }), false, false], // coercion added = widening — a record is present, nothing breaks
    [z.object({ s: z.string() }), z.object({ s: z.string().max(5) }), true, true], // new max
    [z.object({ s: z.string() }), z.object({ s: z.string().regex(/^a/) }), true, true], // new pattern
    [z.object({ s: z.string().min(1) }), z.object({ s: z.string().min(1) }), false, false], // equal constraint — identical shape
  ]
  for (const [oldInput, newInput, expectBreaking, expectError] of table) {
    const oldShape = commandContractShape(defOf(oldInput))
    const newShape = commandContractShape(defOf(newInput))
    const breaking = structuralBreakingChanges(oldShape, newShape)
    assert.equal(breaking.length > 0, expectBreaking, `${JSON.stringify([oldInput, newInput])} → breaking=${JSON.stringify(breaking)}`)
    const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape: oldShape }] }
    const curr: CatalogReleaseManifest = {
      catalogVersion: '1.0.1',
      changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.0.1', compatibility: 'compatible', summary: 'tweak' }],
      commands: [{ name: 'demo.go', version: '1.0.1', revision: 'r1:b', shape: newShape }],
    }
    const errors = validateReleaseManifest(prev, curr)
    assert.equal(errors.length > 0, expectError, `${JSON.stringify([oldInput, newInput])} → errors=${JSON.stringify(errors)}`)
  }
})

test('R4-3 input/output direction table and compound constraints — a PATCH + compatible record cannot pass', async () => {
  const cases: Array<[z.ZodTypeAny, z.ZodTypeAny, boolean]> = [
    [z.object({ s: z.string().min(10) }), z.object({ s: z.string() }), false], // INPUT-side min dropped = loosening (the same drop on the OUTPUT side breaks — asserted below)
    [z.object({}), z.object({ xs: z.array(z.string()).length(2) }), true], // exact length appears (null → 2)
    [z.object({ s: z.string().length(10) }), z.object({ s: z.string().length(5) }), true], // exact length moved
    [z.object({ s: z.string().regex(/^a/).regex(/z$/) }), z.object({ s: z.string().regex(/^b/).regex(/z$/) }), true], // one of a regex conjunction changed
  ]
  for (const [oldInput, newInput, expectBreaking] of cases) {
    const oldShape = commandContractShape(defOf(oldInput))
    const newShape = commandContractShape(defOf(newInput))
    const breaking = structuralBreakingChanges(oldShape, newShape)
    assert.equal(breaking.length > 0, expectBreaking, `${JSON.stringify([oldInput, newInput])} → ${JSON.stringify(breaking)}`)
  }
  // output-side: a dropped min guarantee and an enum extension break the RESULT guarantee
  {
    const out = (field: z.ZodTypeAny) => ({
      name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0',
      input: z.object({}), output: field, errors: [],
      execute: async () => ({ events: [], result: null }),
    })
    const minDropped = structuralBreakingChanges(commandContractShape(out(z.object({ s: z.string().min(10) }))), commandContractShape(out(z.object({ s: z.string() }))))
    assert.ok(minDropped.some((b) => /guaranteed constraint set changed/.test(b)), JSON.stringify(minDropped))
    const enumExtended = structuralBreakingChanges(commandContractShape(out(z.object({ s: z.enum(['a']) }))), commandContractShape(out(z.object({ s: z.enum(['a', 'b']) }))))
    assert.ok(enumExtended.some((b) => /guaranteed enum set changed/.test(b)), JSON.stringify(enumExtended))
  }
  // a new required query param breaks — prev keys alone no longer drive the walk
  {
    const params = (p: Record<string, z.ZodTypeAny>) => p
    const prev = await queryContractShapeOf(params({}))
    const curr = await queryContractShapeOf(params({ id: z.string() }))
    const breaking = structuralBreakingChanges(prev, curr)
    assert.ok(breaking.some((b) => /required param added/.test(b)), JSON.stringify(breaking))
  }
})

test('R4-3 release policy: a removal with a PATCH catalogVersion and a change without a version bump both fail', () => {
  const shape = commandContractShape(defOf(z.object({ a: z.string() })))
  // removal + full record, but the aggregate version only PATCHes
  {
    const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape }] }
    const curr: CatalogReleaseManifest = {
      catalogVersion: '1.0.1',
      changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '2.0.0', compatibility: 'breaking', summary: 'gone', migration: 'm' }],
      commands: [],
    }
    const errors = validateReleaseManifest(prev, curr)
    assert.ok(errors.some((e) => /non-MAJOR catalogVersion/.test(e)), errors.join(' / '))
  }
  // changed contract + compatible record, but the command's OWN version never moved
  {
    const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape }] }
    const curr: CatalogReleaseManifest = {
      catalogVersion: '1.0.1',
      changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.0.1', compatibility: 'compatible', summary: 'desc tweak' }],
      commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:b', shape }], // version unchanged
    }
    const errors = validateReleaseManifest(prev, curr)
    assert.ok(errors.some((e) => /without a version bump/.test(e)), errors.join(' / '))
  }
})

// ——— Round 5 (2026-11-13 comprehensive review) — Group 1: entry ordering ——

test('C-F02 a batch judges the CONTRACT before the schema — a stale-contract new request gets gate.contract_changed, not schema noise', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const stale = { commandVersion: '0.9.0', commandRevision: 'x', protocolVersion: PROTOCOL_VERSION }
  const res = await executeBatch(
    [{ name: 'item.rename', input: { id: 'nope', toName: 'B', contract: stale } }],
    f.identity,
  )
  assert.equal(res.ok, false)
  assert.equal(res.code, 'gate.contract_changed', 'the contract is judged first — same order as single commands')
  storage.close()
})

test('C-N3 a known input LOOSENING is compatible — required→optional with a PATCH release passes the validator', () => {
  const prevShape = commandContractShape({
    name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0',
    input: z.object({ value: z.string() }), output: z.null(), errors: [],
    execute: async () => ({ events: [], result: null }),
  } as CommandDefinition<any>)
  const currShape = commandContractShape({
    name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.1.0',
    input: z.object({ value: z.string().optional() }), output: z.null(), errors: [],
    execute: async () => ({ events: [], result: null }),
  } as CommandDefinition<any>)
  // the old input stays valid on both — a content change (the revision moves) that accepts MORE
  const witness = (s: z.ZodTypeAny) => (s as z.ZodObject<any>).safeParse({ value: 'A' }).success
  assert.ok(witness(z.object({ value: z.string() })) && witness(z.object({ value: z.string().optional() })))
  assert.notEqual(JSON.stringify(prevShape), JSON.stringify(currShape), 'the fingerprint still records the loosening')
  const errors = validateReleaseManifest(
    { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape: prevShape }] },
    {
      catalogVersion: '1.1.0',
      changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.1.0', compatibility: 'compatible', summary: 'value is now optional' }],
      commands: [{ name: 'demo.go', version: '1.1.0', revision: 'r1:b', shape: currShape }],
    },
  )
  assert.deepEqual(errors, [], `a pure input loosening with a PATCH + compatible record must pass (${errors.join(' / ')})`)
  // the tightening direction still breaks — optional→required demands MAJOR
  const tightened = structuralBreakingChanges(currShape, prevShape)
  assert.ok(tightened.some((x) => /optional → required/.test(x)), JSON.stringify(tightened))
  // and an input default REMOVED still breaks (omitted values the old contract accepted)
  const withDefault = commandContractShape({
    name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0',
    input: z.object({ value: z.string().default('seed') }), output: z.null(), errors: [],
    execute: async () => ({ events: [], result: null }),
  } as CommandDefinition<any>)
  const withoutDefault = commandContractShape({
    name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0',
    input: z.object({ value: z.string() }), output: z.null(), errors: [],
    execute: async () => ({ events: [], result: null }),
  } as CommandDefinition<any>)
  const removal = structuralBreakingChanges(withDefault, withoutDefault)
  assert.ok(removal.some((x) => /default wrapper removed/.test(x)), JSON.stringify(removal))
})

// ——— Round 8 (2026-11-13 re-review of c20475e) — V1 ——

test('C-V1 wrapper ORDER or default VALUES that shrink omission acceptance are breaking — not a silent compatible release', () => {
  const shapeOf = (input: z.ZodTypeAny, version: string) =>
    commandContractShape({
      name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none' as const, version,
      input, output: z.null(), errors: [],
      execute: async () => ({ events: [], result: null }),
    } as CommandDefinition<any>)
  // both defects share one shape: every wrapper KIND stays balanced, yet `{}` — an input the old
  // contract accepted — stops parsing. (1) optional↔prefault reordered: the outer optional used to
  // admit omission, the outer prefault now feeds '' into min(1). (2) the prefault value changed to
  // one its own constraint rejects: 'AA' passed min(2), 'A' does not. (zod 4: .prefault parses its
  // value through the inner schema; a .default short-circuits and can never reject omission.)
  const cases: Array<[z.ZodTypeAny, z.ZodTypeAny, string]> = [
    [z.object({ v: z.string().min(1).prefault('').optional() }), z.object({ v: z.string().min(1).optional().prefault('') }), 'wrapper order flip'],
    [z.object({ v: z.string().min(2).prefault('AA') }), z.object({ v: z.string().min(2).prefault('A') }), 'self-violating default'],
  ]
  for (const [prevInput, currInput, label] of cases) {
    assert.equal((prevInput as z.ZodObject<any>).safeParse({}).success, true, `${label}: {} parsed before`)
    assert.equal((currInput as z.ZodObject<any>).safeParse({}).success, false, `${label}: {} is rejected after — an old input is lost`)
    const prevShape = shapeOf(prevInput, '1.0.0')
    const currShape = shapeOf(currInput, '1.1.0')
    assert.notEqual(JSON.stringify(prevShape), JSON.stringify(currShape), `${label}: the fingerprint records the change`)
    const breaking = structuralBreakingChanges(prevShape, currShape)
    assert.ok(
      breaking.some((x) => /omitted values no longer accepted/.test(x)),
      `${label}: the walker must flag the silent input shrink (${JSON.stringify(breaking)})`,
    )
    const errors = validateReleaseManifest(
      { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape: prevShape }] },
      {
        catalogVersion: '1.1.0',
        changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.1.0', compatibility: 'compatible', summary: 'tightened the default' }],
        commands: [{ name: 'demo.go', version: '1.1.0', revision: 'r1:b', shape: currShape }],
      },
    )
    assert.ok(
      errors.some((e) => /omitted values no longer accepted/.test(e)),
      `${label}: a compatible record on a MINOR bump must be refused (${errors.join(' / ')})`,
    )
  }
  // benign mirrors stay compatible — the rule grows acceptance or leaves it alone:
  // a default GAINED over the same constraint admits {} where it used to fail (omits false→true)
  const gainDefault = structuralBreakingChanges(shapeOf(z.object({ v: z.string().min(2) }), '1.0.0'), shapeOf(z.object({ v: z.string().min(2).default('AA') }), '1.1.0'))
  assert.ok(!gainDefault.some((x) => /omitted/.test(x)), JSON.stringify(gainDefault))
  // and the C-R2 reorder pair (omission accepted on BOTH sides) does not fire the new rule
  const cr2Pair = structuralBreakingChanges(shapeOf(z.object({ v: z.string().optional().default('A') }), '1.0.0'), shapeOf(z.object({ v: z.string().default('A').optional() }), '1.1.0'))
  assert.ok(!cr2Pair.some((x) => /omitted/.test(x)), JSON.stringify(cr2Pair))
})

// ——— Round 9 (2026-11-13 re-review of 32b00e2) — D1 ——

// ——— Refactor review F2 — the comparator's input boundary ———

test('C-F2 unrecognizable external shapes are refused outright — compatibility is never guessed from a cast', () => {
  const valid = { object: { unknownKeys: 'strip', fields: { name: { required: true, shape: { string: { checks: [] } } } } } }
  // junk the old truthiness-casts would have silently walked as "no bounds"/"no fields"/"no rules fired"
  const malformed: unknown[] = [
    42,                                                       // not a shape at all
    { array: 'not-an-object' },                               // a node member with the wrong shape
    { object: { fields: { x: { wrap: 'not-an-array' } } } },  // a field whose wrapper chain is junk
    { string: { checks: [7] } },                              // check entries must be objects
    { kind: 'command', input: {}, output: {}, evil: true },   // a wrapper carrying an unknown key
    { kind: 'command', input: 42, output: {} },               // a wrapper whose walked child is junk
  ]
  for (const m of malformed) {
    for (const [a, b] of [[m, valid], [valid, m]] as Array<[unknown, unknown]>) {
      const breaking = structuralBreakingChanges(a, b)
      assert.ok(breaking.some((x) => /not a recognizable contract shape/.test(x)), `must refuse ${JSON.stringify(m)}`)
    }
  }
  // hand-built PARTIAL trees stay first-class — recognition is about shape, not completeness
  assert.deepEqual(structuralBreakingChanges(valid, { object: { unknownKeys: 'strip', fields: {} } }).filter((b) => /recognizable/.test(b)), [])
})

// ——— Refactor re-review F2 residual — array members validate without checks ———

test('C-F2b an array contract without checks still validates shape·min·max·exact — a junk bound never reads as unbounded', () => {
  const valid = commandContractShape(defOf(z.object({ tags: z.array(z.string()).min(1).max(9) })))
  // checks omitted (legal partial tree) with a NON-NUMBER bound — recognition must refuse it;
  // the walker would otherwise read the junk min as "no bound" and pass the release as compatible
  const junkBound = { array: { shape: { string: { checks: [] } }, min: 'not-a-number', max: null, exact: null } }
  const junkShape = { array: { shape: 42, min: 'not-a-number' } }
  for (const m of [junkBound, junkShape]) {
    for (const [a, b] of [[m, valid], [valid, m]] as Array<[unknown, unknown]>) {
      const breaking = structuralBreakingChanges(a, b)
      assert.ok(breaking.some((x) => /not a recognizable contract shape/.test(x)), JSON.stringify(m))
    }
  }
  // the release gate inherits the boundary: a compatible record cannot carry the junk bound through
  const manifest = (shape: unknown): CatalogReleaseManifest => ({
    catalogVersion: '1.1.0',
    changes: [{ name: 'demo.go', fromVersion: '1.0.0', toVersion: '1.1.0', compatibility: 'compatible', summary: 'loosened' }],
    commands: [{ name: 'demo.go', version: '1.1.0', revision: 'r1:b', shape }],
  })
  const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'demo.go', version: '1.0.0', revision: 'r1:a', shape: valid }] }
  const errors = validateReleaseManifest(prev, manifest(junkBound))
  assert.ok(errors.some((e) => /not a recognizable contract shape/.test(e)), errors.join(' / '))
  // checks omitted with VALID members stays a first-class partial contract — recognized, walked, judged
  assert.deepEqual(
    structuralBreakingChanges(valid, { array: { shape: { string: { checks: [] } }, min: 1, max: 9, exact: null } }).filter((x) => /recognizable/.test(x)),
    [],
  )
})
