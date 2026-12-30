/**
 * Registry integrity (I10) — what the app registered is what the kernel serves: nothing handed out can be
 * edited after the seal, nothing registered is silently replaced by a second call, and the published
 * shapes say what the contract accepts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  allTransitionMachines,
  catalogConsistencyErrors,
  catalogRevisionOf,
  describeShape,
  registerAppPolicy,
  registerAppProjector,
  registerAppProtocol,
  registerCatalogRelease,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  transitionRulesOf,
  viewRevisionOf,
} from '../src/index.js'
import { defaultKernelState } from '../src/state.js'
import { memoryStorage } from './memory-storage.js'
import { registerAccounts } from './accounts.js'

test('a transition table cannot grow or shrink after registration — the list is frozen, not only its rules', () => {
  resetKernelForTests()
  registerRoles(['clerk'])
  const rules = [{ from: 'open', to: 'closed', command: 'item.close', roles: ['clerk'] }]
  registerTransitionMachine('item', rules)
  const served = transitionRulesOf('item') as unknown as unknown[]
  assert.throws(() => served.push({ from: 'closed', to: 'open', command: 'item.close', roles: ['clerk'] }), TypeError)
  assert.throws(() => (allTransitionMachines().item as unknown as unknown[]).pop(), TypeError)
  rules.push({ from: 'x', to: 'y', command: 'z', roles: ['clerk'] }) // the registrant's own array stays theirs
  assert.equal(transitionRulesOf('item').length, 1)
})

test('the projector keeps its own copy of the table declarations', () => {
  resetKernelForTests()
  const initTables = ['items']
  const preservedTables = [{ table: 'settings', reason: 'set by hand' }]
  registerAppProjector({ initTables, preservedTables, rules: () => {} })
  initTables.push('events')
  preservedTables[0].table = 'items'
  assert.deepEqual(defaultKernelState.projector?.initTables, ['items'])
  assert.deepEqual(defaultKernelState.projector?.preservedTables, [{ table: 'settings', reason: 'set by hand' }])
})

test('a second registration of a one-per-assembly contract fails instead of replacing the first', () => {
  const policy = { scopesFor: async () => [], authorize: async () => null, delegationCovers: async () => true }
  const projector = { initTables: [], preservedTables: [], rules: () => {} }
  const twice: Array<[string, () => void]> = [
    ['registerStorage', () => registerStorage(memoryStorage())],
    ['registerAppPolicy', () => registerAppPolicy(policy)],
    ['registerAppProjector', () => registerAppProjector(projector)],
    ['registerAppProtocol', () => registerAppProtocol(['a line'])],
    ['registerCatalogRelease', () => registerCatalogRelease({ catalogVersion: '1.0.0' })],
  ]
  for (const [name, register] of twice) {
    resetKernelForTests()
    register()
    assert.throws(register, /twice/, `${name} — the first registration must not vanish`)
  }
})

test('an event type without a projection rule fails the boot — not the first command that emits it', () => {
  const assemble = (ruled: readonly string[]) => {
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerAccounts()
    registerEventContracts({ 'item.created': z.strictObject({ id: z.string() }), 'item.noted': z.strictObject({ id: z.string() }) })
    registerErrorCodes({ 'item.no_undo': { description: 'd', recovery: 'stop' } })
    const unavailable = { kind: 'unavailable', code: 'item.no_undo', reason: 'a demo' } as const
    registerUndoPolicies({ 'item.created': unavailable, 'item.noted': unavailable })
    registerUndoReadGate(async () => {})
    // an app may ask for the errors while it is still assembling: no projector yet is not an error yet
    assert.deepEqual(catalogConsistencyErrors(), [])
    registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => ruled.forEach((type) => on(type, async () => {}, { writes: [] })) })
  }
  assemble(['item.created'])
  assert.throws(sealRegistries, /needs a projection rule .* missing: \[item\.noted\]/)
  assemble(['item.created', 'item.noted', 'item.retired']) // a rule for a retired type stays legal: replay still needs it
  assert.doesNotThrow(sealRegistries)

  // … and the same when nobody registered a projector at all: the seal is the last moment it could have come
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerEventContracts({ 'item.created': z.strictObject({ id: z.string() }) })
  registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'a demo' } })
  registerUndoReadGate(async () => {})
  assert.deepEqual(catalogConsistencyErrors(), [])
  assert.throws(sealRegistries, /no projector \(registerAppProjector\)/)
})

test('the catalog shape names every kind a contract can carry — "unsupported" is for what JSON cannot express', () => {
  const Node = z.object({ name: z.string(), get children() { return z.array(Node).optional() } })
  const cases: Array<[string, z.ZodType, unknown]> = [
    ['null (the documented "nothing to return")', z.null(), 'null'],
    ['bigint', z.bigint(), 'bigint'],
    ['undefined', z.undefined(), 'undefined'],
    ['never', z.never(), 'never'],
    ['tuple', z.tuple([z.string(), z.number()]), { tuple: ['string', 'number'] }],
    ['tuple with a rest', z.tuple([z.string()]).rest(z.boolean()), { tuple: ['string'], rest: 'boolean' }],
    ['intersection', z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })), { allOf: [{ fields: { a: 'string' } }, { fields: { b: 'number' } }] }],
    ['lazy', z.lazy(() => z.string()), 'string'],
    ['template literal', z.templateLiteral(['id-', z.number()]), 'string'],
    ['optional null', z.object({ a: z.null().optional() }), { fields: { a: { optional: true, shape: 'null' } } }],
    ['map', z.map(z.string(), z.string()), 'unsupported(map)'],
  ]
  for (const [label, schema, expected] of cases) assert.deepEqual(describeShape(schema), expected, label)
  assert.ok(JSON.stringify(describeShape(Node)).length < 2000, 'a recursive schema ends')
})

test('a query under the name of before 0.16 does not boot, and is told the new one', () => {
  resetKernelForTests()
  const old = { name: 'items', description: 'd', clientScoped: true, version: '1.0.0', output: z.null(), handler: async () => null }
  assert.throws(() => registerQuery(old as never), /^Error: Query items declares clientScoped — since kernel 0\.16 the field is called callerScoped/)
})

test('no revision depends on the registration order — the personal view included', () => {
  const me = { userId: 'u', name: 'n', role: 'clerk', scopes: [] }
  const revisionsFor = (reverse: boolean) => {
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerAccounts()
    registerRoles(['clerk'])
    const inOrder = <T>(list: T[]) => (reverse ? [...list].reverse() : list)
    for (const name of inOrder(['item.archive', 'item.create', 'item.rename', 'order.place']))
      registerCommand({ name, description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', input: z.object({}), output: z.null(), execute: async () => ({ events: [], result: null }) })
    for (const name of inOrder(['items', 'itemCounts', 'orders']))
      registerQuery({ name, description: 'd', callerScoped: false, version: '1.0.0', output: z.null(), handler: async () => null })
    for (const machine of inOrder(['item', 'invoice'])) registerTransitionMachine(machine, [{ from: 'a', to: 'b', command: 'item.create', roles: ['clerk'] }])
    sealRegistries()
    return { catalog: catalogRevisionOf(), view: viewRevisionOf(me) }
  }
  assert.deepEqual(revisionsFor(true), revisionsFor(false))
})
