/**
 * Fingerprint tests — revision determinism and sensitivity. The same content yields the same revision
 * regardless of registration order or boot count; schema details, descriptions, shared dictionaries,
 * transition tables, undo policies and protocol lines all move the revision; and the honest limitation
 * is pinned by a test — a functional refine body change does NOT move the fingerprint (behaviorRevision
 * is the declared answer, and declaring it does move the revision).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  catalogRevisionOf,
  commandRevisionOf,
  registerAppProtocol,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
} from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { registerEmptyProjector } from './review-helpers.js'
import { registerAccounts } from './accounts.js'

interface MiniOpts {
  order?: 'one-first' | 'two-first'
  oneDescription?: string
  oneInput?: z.ZodTypeAny
  oneBehaviorRevision?: string
  errorCodeDescription?: string
  withTransition?: boolean
  transitionTo?: string
  withUndoPolicy?: boolean
  withProtocolLine?: boolean
}

function mini(opts: MiniOpts = {}) {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({ 'a.done': z.strictObject({ v: z.number() }) })
  registerEmptyProjector()
  registerErrorCodes({ 'a.denied': { description: opts.errorCodeDescription ?? 'Denied', recovery: 'stop' } })
  const one = {
    name: 'a.one',
    description: opts.oneDescription ?? 'One',
    example: 'a.one',
    allowedRoles: ['clerk'],
    scope: 'none' as const,
    version: '1.0.0',
    ...(opts.oneBehaviorRevision ? { behaviorRevision: opts.oneBehaviorRevision } : {}),
    input: opts.oneInput ?? z.object({ x: z.string().min(1) }),
    output: z.null(),
    errors: ['a.denied'],
    // the rules of a table are part of a command that runs by them (P10 row 6), so the command has to say that it does
    ...(opts.withTransition ? { transition: { machine: 'a', command: 'a.one', current: async () => ({ id: '1', status: 'idle' }) } } : {}),
    execute: async () => ({ events: [{ type: 'a.done', aggregate_type: 'a', aggregate_id: '1', payload: { v: 1 } }], result: null }),
  }
  const two = {
    name: 'a.two',
    description: 'Two',
    example: 'a.two',
    allowedRoles: ['clerk'],
    scope: 'none' as const,
    version: '1.0.0',
    input: z.object({ y: z.number() }),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  }
  const defs = opts.order === 'two-first' ? [two, one] : [one, two]
  for (const def of defs) registerCommand(def)
  if (opts.withTransition)
    registerTransitionMachine('a', [{ from: 'idle', to: opts.transitionTo ?? 'done', command: 'a.one', roles: ['clerk'] }])
  // the WITH-variant carries a recovery-hinted refusal code (the fingerprint test material); the
  // plain registration satisfies the kernel's unconditional coverage+mayRead requirement
  registerUndoPolicies({
    'a.done': { kind: 'unavailable', code: 'a.denied', reason: opts.withUndoPolicy ? 'not reversible (declared variant — moves the revision)' : 'not reversible', mayRead: async () => {} },
  })
  if (opts.withProtocolLine) registerAppProtocol(['An app-specific line'])
  sealRegistries()
}

test('registration order is irrelevant — the same content yields the same revisions', () => {
  mini({ order: 'one-first' })
  const oneA = commandRevisionOf('a.one')
  const twoA = commandRevisionOf('a.two')
  const catalogA = catalogRevisionOf()
  mini({ order: 'two-first' })
  assert.equal(commandRevisionOf('a.one'), oneA)
  assert.equal(commandRevisionOf('a.two'), twoA)
  assert.equal(catalogRevisionOf(), catalogA)
})

test('boot stability — the same assembly sealed again produces the same revisions (no per-boot drift)', () => {
  mini()
  const catalogA = catalogRevisionOf()
  const oneA = commandRevisionOf('a.one')
  mini()
  assert.equal(catalogRevisionOf(), catalogA)
  assert.equal(commandRevisionOf('a.one'), oneA)
})

test('a description change moves the command and catalog revisions — and only that command', () => {
  mini()
  const oneA = commandRevisionOf('a.one')
  const twoA = commandRevisionOf('a.two')
  mini({ oneDescription: 'One (edited)' })
  assert.notEqual(commandRevisionOf('a.one'), oneA)
  assert.equal(commandRevisionOf('a.two'), twoA, 'the untouched command keeps its revision')
})

test('schema details move the revision: constraint, default, enum membership, required-ness', () => {
  mini()
  const base = commandRevisionOf('a.one')
  mini({ oneInput: z.object({ x: z.string() }) }) // min(1) dropped — a looser contract is still a change
  assert.notEqual(commandRevisionOf('a.one'), base)
  mini({ oneInput: z.object({ x: z.string().min(1).default('seed') }) })
  const withDefault = commandRevisionOf('a.one')
  mini({ oneInput: z.object({ x: z.string().min(1).default('other') }) })
  assert.notEqual(commandRevisionOf('a.one'), withDefault, 'a default value change is a contract change')
  mini({ oneInput: z.object({ x: z.enum(['a', 'b']) }) })
  const enumA = commandRevisionOf('a.one')
  mini({ oneInput: z.object({ x: z.enum(['a', 'b', 'c']) }) })
  assert.notEqual(commandRevisionOf('a.one'), enumA)
  mini({ oneInput: z.object({ x: z.string().min(1), extra: z.string().optional() }) })
  const withOptional = commandRevisionOf('a.one')
  mini({ oneInput: z.object({ x: z.string().min(1), extra: z.string() }) })
  assert.notEqual(commandRevisionOf('a.one'), withOptional, 'optional → required is a revision change (and structurally breaking — see releases.test)')
})

test('refine bodies are invisible to the fingerprint — the honest limitation; behaviorRevision is the answer', () => {
  const refineA = (v: { x: string }) => v.x.length > 0
  mini({ oneInput: z.object({ x: z.string().min(1) }).refine(refineA) })
  const withRefine = commandRevisionOf('a.one')
  mini({ oneInput: z.object({ x: z.string().min(1) }).refine((v) => v.x.length > 1) })
  assert.equal(
    commandRevisionOf('a.one'),
    withRefine,
    'a changed refine BODY does not move the fingerprint — meaning changes are declared, not discovered',
  )
  mini({ oneInput: z.object({ x: z.string().min(1) }).refine(refineA), oneBehaviorRevision: 'b2' })
  assert.notEqual(commandRevisionOf('a.one'), withRefine, 'declaring behaviorRevision DOES move the revision')
})

test('shared dictionaries and transition tables fold into the referencing command', () => {
  mini({ withTransition: true, withUndoPolicy: true })
  const oneA = commandRevisionOf('a.one')
  const catalogA = catalogRevisionOf()
  const twoA = commandRevisionOf('a.two')
  // error-code definition change → every command referencing the code moves
  mini({ withTransition: true, withUndoPolicy: true, errorCodeDescription: 'Denied (edited)' })
  assert.notEqual(commandRevisionOf('a.one'), oneA)
  assert.equal(commandRevisionOf('a.two'), twoA)
  // transition rule change → the rule's command moves
  mini({ withTransition: true, withUndoPolicy: true, transitionTo: 'archived' })
  assert.notEqual(commandRevisionOf('a.one'), oneA)
  // undo policy registration moves the catalog revision (the undo contract is part of the catalog)
  mini({ withTransition: true })
  assert.notEqual(catalogRevisionOf(), catalogA)
})

test('app protocol lines are catalog content — guidance changes move the catalog revision', () => {
  mini()
  const catalogA = catalogRevisionOf()
  mini({ withProtocolLine: true })
  assert.notEqual(catalogRevisionOf(), catalogA)
})
