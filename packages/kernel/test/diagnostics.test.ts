/**
 * The assembly's diagnostics (I10) — what the boot says about an assembly it accepts. The line on the standard error is
 * for the operator; the same findings are data for a tool, before the seal and after it, and the two never disagree.
 *
 * The findings here are fields that are named like secrets: in an event contract, and unmarked in a command. (The others:
 * a table check that is on, in table-check.test.ts, and dynamic defaults, in fingerprint-repair.test.ts.)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

const { assemblyDiagnostics, secret } = kernel
const IN_EVENT = 'assembly.secret_name_in_event'
const id = z.strictObject({ id: z.string() })
const named = z.strictObject({ id: z.string(), password: z.string() })
const CONTRACTS = { 'b.second': named, 'a.first': z.strictObject({ z: z.array(named).optional(), passHash: kernel.personal(z.string()) }), 'c.fine': id }
const FOUND = { 'a.first': ['passHash', 'z[].password'], 'b.second': ['password'] }

/** A complete assembly around the event contracts, not sealed yet */
function assemble(contracts: Record<string, z.ZodType>) {
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts(contracts)
  const types = Object.keys(contracts)
  kernel.registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => types.forEach((type) => on(type, async () => {}, { writes: [] })) })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(types.map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  return storage
}

/** What `run` writes to the standard error, one parsed JSON line each */
function errorLinesOf(run: () => void): Array<Record<string, unknown>> {
  const lines: string[] = []
  const { error } = console
  console.error = (line: string) => void lines.push(line)
  try {
    run()
  } finally {
    console.error = error
  }
  return lines.map((l) => JSON.parse(l))
}

test('the list answers the same before the seal and after it', () => {
  const storage = assemble(CONTRACTS)
  let before: unknown
  assert.deepEqual(errorLinesOf(() => (before = assemblyDiagnostics())), [], 'asking prints nothing')
  assert.equal(kernel.registriesSealed(), false, 'and seals nothing')
  errorLinesOf(kernel.sealRegistries)
  const after = assemblyDiagnostics()
  assert.deepEqual(after, before)
  const [{ hint, ...finding }, ...more] = after
  assert.deepEqual(more, [])
  assert.deepEqual(finding, { code: IN_EVENT, severity: 'warning', detail: { contracts: FOUND } })
  assert.match(hint, /\[a\.first: passHash, z\[\]\.password; b\.second: password\].*for good.*outside the ledger/)
  storage.close()
})

test('the boot prints each diagnostic once, with the fields the line always had', () => {
  const storage = assemble(CONTRACTS)
  assemblyDiagnostics()
  const [line, ...more] = errorLinesOf(() => {
    kernel.sealRegistries()
    kernel.sealRegistries()
    assemblyDiagnostics()
  })
  assert.deepEqual(more, [])
  const [{ code, hint, detail }] = assemblyDiagnostics()
  assert.deepEqual(Object.keys(line), ['code', 'hint', 'contracts', 'ts'])
  assert.deepEqual({ ...line, ts: undefined }, { code, hint, ...detail, ts: undefined })
  assert.match(String(line.ts), /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  storage.close()
})

test('the same contracts give the same list, in whatever order they were registered', () => {
  const printed = [CONTRACTS, Object.fromEntries(Object.entries(CONTRACTS).reverse())].map((contracts) => {
    const storage = assemble(contracts)
    errorLinesOf(kernel.sealRegistries)
    storage.close()
    return JSON.stringify(assemblyDiagnostics())
  })
  assert.equal(printed[0], printed[1])
})

test('what the list hands out cannot be changed', () => {
  const storage = assemble(CONTRACTS)
  for (const seal of [() => {}, () => void errorLinesOf(kernel.sealRegistries)]) {
    seal()
    const list = assemblyDiagnostics() as any
    assert.throws(() => list.push({}), TypeError)
    assert.throws(() => (list[0].hint = 'x'), TypeError)
    assert.throws(() => list[0].detail.contracts['a.first'].push('x'), TypeError)
  }
  storage.close()
})

test('an assembly with nothing to say has an empty list, and a reset forgets the last one', () => {
  const storage = assemble(CONTRACTS)
  errorLinesOf(kernel.sealRegistries)
  assert.equal(assemblyDiagnostics().length, 1)
  kernel.resetKernelForTests()
  assert.deepEqual(assemblyDiagnostics(), [])
  storage.close()
  const quiet = assemble({ 'c.fine': id })
  assert.deepEqual(errorLinesOf(kernel.sealRegistries), [])
  assert.deepEqual(assemblyDiagnostics(), [])
  quiet.close()
})

test('before the seal the list follows the registrations, and a contradiction does not hide it', () => {
  kernel.resetKernelForTests()
  assert.deepEqual(assemblyDiagnostics(), [])
  kernel.registerEventContracts({ 'a.first': named })
  assert.ok(kernel.catalogConsistencyErrors().length > 0)
  assert.deepEqual(assemblyDiagnostics()[0].detail, { contracts: { 'a.first': ['password'] } })
  assert.deepEqual(errorLinesOf(() => assert.throws(kernel.sealRegistries, /assembly defect/)), [], 'a boot that fails prints no diagnostic')
})

test('a result field that is named like a secret and not marked is named; an input is not, no record holds it anyway', () => {
  const storage = assemble({})
  kernel.registerKernelOptions({ secretFields: ['pin'] })
  const command = { description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0', execute: async () => ({ events: [], result: null }) }
  kernel.registerCommand({ ...command, name: 'b.issue', input: z.strictObject({ password: z.string() }), output: z.strictObject({ newPassword: z.string(), door: z.strictObject({ PIN: z.string() }) }) })
  kernel.registerCommand({ ...command, name: 'a.open', input: z.null(), output: z.strictObject({ pin: z.string(), password: secret(z.string()) }) })
  // marked itself, or inside of what is
  kernel.registerCommand({ ...command, name: 'c.fine', input: z.null(), output: z.strictObject({ password: secret(z.string()).optional(), login: secret(z.strictObject({ pin: z.string() })) }) })
  const [{ hint, ...finding }, ...more] = assemblyDiagnostics()
  assert.deepEqual(more, [])
  assert.deepEqual(finding, { code: 'assembly.secret_name_in_output', severity: 'warning', detail: { commands: { 'a.open': ['pin'], 'b.issue': ['door.PIN', 'newPassword'] } } })
  assert.match(hint, /\[a\.open: pin; b\.issue: door\.PIN, newPassword\].*secret\(…\)/)
  storage.close()
})

test('a field that can hold nothing but a flag or one of the texts in its contract is no secret, whatever its name', () => {
  const flags = z.strictObject({
    mustChangePassword: z.literal(true), hasPassword: z.boolean(), password: z.null(), passwordState: z.enum(['set', 'temporary']),
    wrapped: z.strictObject({ password: z.boolean().optional().default(false).nullable(), token: z.literal(['none', 'sent']).readonly().optional() }),
    list: z.array(z.strictObject({ secret: z.union([z.boolean(), z.literal('unknown'), z.null()]).optional() })),
    lazy: z.strictObject({ password: z.lazy(() => z.boolean()) }),
  })
  // one part that takes any text is enough, and what a function makes of a flag may be anything
  const values = z.strictObject({
    password: z.union([z.literal('none'), z.string()]), wrapped: z.strictObject({ password: z.string().nullable().default(null), token: z.number() }), either: z.strictObject({ secret: z.boolean().or(z.object({ on: z.boolean() })) }),
    made: z.strictObject({ password: z.boolean().transform((on) => (on ? 'hunter2' : null)) }), any: z.strictObject({ password: z.unknown() }), check: z.strictObject({ secret: z.custom<boolean>(() => true) }),
    both: z.strictObject({ password: z.intersection(z.string(), z.literal('x')) }), many: z.strictObject({ token: z.array(z.boolean()) }),
  })
  const storage = assemble({ 'a.flags': flags, 'b.values': values })
  kernel.registerKernelOptions({ secretFields: ['secret', 'token'] })
  const command = { description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0', input: z.null(), execute: async () => ({ events: [], result: null as never }) }
  kernel.registerCommand({ ...command, name: 'a.flags', output: flags })
  kernel.registerCommand({ ...command, name: 'b.values', output: values })
  const paths = ['any.password', 'both.password', 'check.secret', 'either.secret', 'made.password', 'many.token', 'password', 'wrapped.password', 'wrapped.token']
  assert.deepEqual(assemblyDiagnostics().map((d) => [d.code, d.detail]), [
    [IN_EVENT, { contracts: { 'b.values': paths } }],
    ['assembly.secret_name_in_output', { commands: { 'b.values': paths } }],
  ])
  storage.close()
})

test('what takes part in the assembly and is not the kernel adds findings of its own: listed, printed and frozen like the others', () => {
  const storage = assemble(CONTRACTS)
  const detail = { names: ['a'] }
  kernel.registerAssemblyDiagnostic({ code: 'shop.b', severity: 'warning', hint: 'Second', detail })
  kernel.registerAssemblyDiagnostic({ code: 'shop.a', severity: 'warning', hint: 'First' })
  detail.names.push('later')
  const list = assemblyDiagnostics()
  assert.deepEqual(list.map((d) => d.code), [IN_EVENT, 'shop.a', 'shop.b'], "after the kernel's, by code")
  assert.deepEqual(list[2], { code: 'shop.b', severity: 'warning', hint: 'Second', detail: { names: ['a'] } })
  assert.throws(() => (list[2].detail!.names as string[]).push('x'), TypeError)
  assert.deepEqual(errorLinesOf(kernel.sealRegistries).map(({ ts: _, ...line }) => line).slice(1), [{ code: 'shop.a', hint: 'First' }, { code: 'shop.b', hint: 'Second', names: ['a'] }])
  assert.deepEqual(assemblyDiagnostics(), list)
  assert.throws(() => kernel.registerAssemblyDiagnostic({ code: 'shop.c', severity: 'warning', hint: 'Late' }), /sealed/)
  storage.close()

  kernel.resetKernelForTests()
  assert.deepEqual(assemblyDiagnostics(), [])
  const good = { code: 'shop.a', severity: 'warning' as const, hint: 'h' }
  for (const [bad, why] of [
    [undefined, /no code/], [{ ...good, code: 'assembly.mine' }, /the kernel's/], [{ ...good, code: 'shop' }, /namespace\.name/], [{ ...good, code: 'Shop.A' }, /lower case/],
    [{ ...good, hint: '' }, /a sentence as hint/], [{ ...good, severity: 'error' }, /severity: 'warning'/], [{ ...good, extra: 1 }, /must be \{/],
    [{ ...good, detail: { ts: 1 } }, /without a member named code, hint, ts/], [{ ...good, detail: ['a'] }, /must be an object/],
  ] as const)
    assert.throws(() => kernel.registerAssemblyDiagnostic(bad as never), why)
  kernel.registerAssemblyDiagnostic(good)
  assert.throws(() => kernel.registerAssemblyDiagnostic(good), /there already/)
})
