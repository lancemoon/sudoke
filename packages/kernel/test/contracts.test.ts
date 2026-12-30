/**
 * Kernel contract tests — gate behavior·audit·idempotency·sealing against a minimal test domain,
 * with NO app imports (no app-specific commands·schema·seed·server). Each test assembles on the
 * process kernel state, reset in place by resetKernelForTests (node --test already isolates files as
 * separate processes; the in-place reset isolates tests within a file, keeping the `db`-style
 * long-lived bindings valid).
 *
 * What is deliberately NOT proven here: transaction atomicity·durability·locking·serialization — the
 * in-memory storage fixture has no rollback and no lock. Those guarantees are proven against real
 * SQLite in packages/infra-sqlite/test/storage.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  executeBatch,
  executeCommand,
  PROTOCOL_VERSION,
  completeAssembly,
  registerErrorCodes,
  registerUndoPolicies,
  commandRevisionOf,
  loadIdentity,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  resetKernelForTests,
  sealRegistries,
  catalogConsistencyErrors,
  lookupCommand,
  allCommands,
  transitionRulesOf,
  errorCodeOf,
  allQueries,
  lookupQuery,
  executeQuery,
  readLedger,
  type ExecutionResult,
} from '../src/index.js'
import { GateError, type Identity } from '../src/types.js'
import { memoryStorage } from './memory-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

/** Every write carries the current contract — the kernel's single regime (helper mirrors review-helpers.contractFor) */
const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
const write = async (name: string, input: Record<string, unknown>, identity: Identity) => {
  // seal first so commandRevisionOf answers (an async body turns the seal's sync throw into the
  // rejection assert.rejects expects); the bare-executeCommand auto-seal path stays covered by the
  // contradiction tests
  completeAssembly()
  return executeCommand(name, { ...input, contract: contractOf(name) }, identity)
}

/** The minimal test domain: item.create · item.rename · item.close (one transition machine, strict inputs) */
async function assemble(fail?: { attemptRow?: Error }) {
  resetKernelForTests()
  const storage = memoryStorage()
  Object.assign(storage.fail, fail ?? {})
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({
    'item.created': z.strictObject({ id: z.string(), name: z.string() }),
    'item.renamed': z.strictObject({ id: z.string(), newName: z.string() }),
    'item.closed': z.strictObject({ id: z.string() }),
    'item.secretput': z.strictObject({ id: z.string(), name: z.string(), password: z.string() }),
  })
  registerErrorCodes({ 'item.not_reversible': { description: 'This fixture declares no undo support for the event', recovery: 'stop' } })
  registerUndoPolicies({
    'item.created': { kind: 'unavailable', code: 'item.not_reversible', reason: 'fixture domain — undo not exercised here', mayRead: async () => {} },
    'item.renamed': { kind: 'unavailable', code: 'item.not_reversible', reason: 'fixture domain — undo not exercised here', mayRead: async () => {} },
    'item.closed': { kind: 'unavailable', code: 'item.not_reversible', reason: 'fixture domain — undo not exercised here', mayRead: async () => {} },
    'item.secretput': { kind: 'unavailable', code: 'item.not_reversible', reason: 'fixture domain — undo not exercised here', mayRead: async () => {} },
  })
  registerAppPolicy({
    scopesFor: async () => ['*'],
    authorize: async () => null,
    delegationCovers: async () => false,
  })
  const items = new Map<string, { id: string; name: string; status: string }>()
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        items.set(p.id, { id: p.id, name: p.name, status: 'open' })
      })
      on('item.renamed', async (p) => {
        items.get(p.id)!.name = p.newName
      })
      on('item.closed', async (p) => {
        items.get(p.id)!.status = 'closed'
      })
      on('item.secretput', async (p) => {
        items.set(p.id, { id: p.id, name: p.name, status: 'open' })
      })
    }),
  })
  const requireItem = (id: string) => {
    if (!items.has(id)) throw new GateError(5, 'precondition', 'No such item', { code: 'item.not_found' })
  }
  registerCommand({
    name: 'item.create',
    description: 'Create an item',
    example: 'POST /api/commands/item.create {"name":"x"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i) => {
      const id = randomUUID()
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
    },
  })
  registerCommand({
    name: 'item.rename',
    description: 'Rename an item',
    example: 'POST /api/commands/item.rename {"id":"…","newName":"y"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string(), newName: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    precondition: async (i) => requireItem(i.id),
    execute: async (i) => {
      const e = { type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, newName: i.newName } }
      return { events: [e], result: { id: i.id, name: i.newName } }
    },
  })
  registerCommand({
    name: 'item.close',
    description: 'Close an open item',
    example: 'POST /api/commands/item.close {"id":"…"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string() }).strict(),
    output: z.object({ id: z.string(), status: z.literal('closed') }),
    precondition: async (i) => requireItem(i.id),
    transition: { machine: 'items', command: 'item.close', current: async (i) => ({ id: i.id, status: items.get(i.id)?.status ?? '(missing)' }) },
    execute: async (i) => ({ events: [{ type: 'item.closed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id } }], result: { id: i.id, status: 'closed' } }),
  })
  registerCommand({
    name: 'item.codelessRefusal',
    description: 'Throws a GateError without a code — the gate must stamp a fallback (machine-usable contract)',
    example: 'item.codelessRefusal',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.null(),
    invariants: async () => {
      throw new GateError(6, 'invariant', 'codeless refusal on purpose')
    },
    execute: async () => ({ events: [], result: null }),
  })
  registerCommand({
    name: 'item.putSecret',
    description: 'Stores an item carrying a password-like field — masking fixture (the ledger keeps it; reads must not return it)',
    example: 'item.putSecret',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1), password: z.string() }).strict(),
    output: z.object({ id: z.string() }),
    execute: async (i) => {
      const id = randomUUID()
      const e = { type: 'item.secretput', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name, password: i.password } }
      return { events: [e], result: { id } }
    },
  })
  registerQuery({
    name: 'item.list',
    version: '1.0.0',
    description: 'List items (private — never public)',
    callerScoped: false,
    output: z.array(z.object({ id: z.string(), name: z.string(), status: z.string() })),
    handler: async () => [...items.values()].map((i) => ({ id: i.id, name: i.name, status: i.status })),
  })
  registerTransitionMachine('items', [{ from: 'open', to: 'closed', command: 'item.close', roles: ['clerk'] }])
  const inconsistencies = catalogConsistencyErrors()
  if (inconsistencies.length > 0) throw new Error(`test domain is inconsistent: ${inconsistencies.join(' / ')}`)
  sealRegistries()
  const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const identity: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] }
  return { storage, items, identity }
}

test('success path: event·projection·audit·idempotency land together', async () => {
  const { storage, items, identity } = await assemble()
  const res = await write('item.create', { name: 'first', requestKey: 'k1' }, identity)
  assert.equal(res.ok, true)
  assert.equal(items.size, 1)
  assert.equal(storage.eventRows.length, 1)
  assert.equal(storage.eventRows[0].type, 'item.created')
  const audits = storage.auditRows.map((a) => JSON.parse(a))
  assert.equal(audits.at(-1).result, 'ok')
  // resend with the same key — stored result replayed, a 'replay' attempt is recorded (I8)
  const again = await write('item.create', { name: 'first', requestKey: 'k1' }, identity)
  assert.equal(again.ok, true)
  assert.equal(again.replayed, true)
  assert.equal(items.size, 1)
  assert.deepEqual(storage.attemptRows.map((a) => JSON.parse(a).result), ['replay'])
  assert.equal(storage.auditRows.length, 1, 'and none in the ledger')
})

test('refusals carry stage·code and leave exactly one record each', async () => {
  const { storage, items, identity } = await assemble()
  const cases: [unknown, unknown, number, string][] = [
    ['item.create', { name: '' }, 4, 'gate.schema_invalid'],
    ['item.create', { name: 'x', extra: 1 }, 4, 'gate.schema_invalid'], // strict input — unknown business field refused
    ['no.such.command', {}, 0, 'gate.unknown_command'],
    ['item.rename', { id: 'missing', newName: 'y' }, 5, 'item.not_found'],
  ]
  for (const [name, input, stage, code] of cases) {
    const res = await write(name as string, input as Record<string, unknown>, identity)
    assert.equal(res.ok, false, `${name} ${JSON.stringify(input)}`)
    assert.equal(res.stage, stage)
    assert.equal(res.code, code)
    assert.equal(JSON.parse(storage.attemptRows.at(-1)!).result, 'refused')
  }
  assert.equal(storage.attemptRows.length, cases.length)
  const wrongRole: Identity = { userId: identity.userId, name: 'Clerk', role: 'stranger', scopes: ['*'] }
  assert.equal(((await write('item.create', { name: 'x' }, wrongRole)) as { code?: string }).code, 'gate.role_denied')
  assert.equal(items.size, 0)
  assert.deepEqual([storage.eventRows.length, storage.auditRows.length], [0, 0])
})

test('transition machine: closing twice is a stage-7 refusal with distinct codes', async () => {
  const { items, identity } = await assemble()
  const created = await write('item.create', { name: 't' }, identity)
  assert.ok(created.ok && !!(created as { result?: { id?: string } }).result?.id)
  const id = (created as { result: { id: string } }).result.id
  assert.equal((await write('item.close', { id }, identity)).ok, true)
  assert.equal(items.get(id)!.status, 'closed')
  const second = await write('item.close', { id }, identity)
  assert.equal(second.ok, false)
  assert.equal(second.stage, 7)
  assert.equal(second.code, 'gate.transition_denied')
})

test('protocol options are separated from a strict business schema', async () => {
  const { storage, identity } = await assemble()
  // requestKey·dryRun ride beside the input; the strict schema never sees them
  const dry = await write('item.create', { name: 'dry', dryRun: true }, identity)
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(storage.eventRows.length, 0) // dry-run writes nothing
  assert.deepEqual(storage.attemptRows.map((a) => JSON.parse(a).result), ['dry-run'])
})

test('batch: item-level dryRun is a clear refusal, never silent execution', async () => {
  const { items, identity } = await assemble()
  const withOption = await executeBatch([{ name: 'item.create', input: { name: 'x', dryRun: true } }], identity)
  assert.equal(withOption.ok, false)
  assert.equal(withOption.code, 'gate.option_not_supported')
  const batchDry = await executeBatch([{ name: 'item.create', input: { name: 'x' } }], identity, undefined, true)
  assert.equal(batchDry.ok, false)
  assert.equal(batchDry.code, 'gate.option_not_supported')
  assert.equal(items.size, 0)
})

test('idempotency: same key·same input replays; field order does not matter; different input conflicts', async () => {
  const { identity } = await assemble()
  assert.equal((await write('item.create', { name: 'a', requestKey: 'same' }, identity)).ok, true)
  const reordered = await write('item.create', { requestKey: 'same', name: 'a' }, identity)
  assert.equal(reordered.ok && reordered.replayed, true)
  const conflict = await write('item.create', { name: 'DIFFERENT', requestKey: 'same' }, identity)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.stage, 6)
  assert.equal(conflict.code, 'gate.idempotency_key_conflict')
})

/** Captures console.error lines during fn — the audit-failure diagnosis channel (stderr, one JSON line) */
async function captureStderr(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = []
  const orig = console.error
  console.error = (...a: unknown[]) => {
    lines.push(a.map(String).join(' '))
  }
  try {
    await fn()
  } finally {
    console.error = orig
  }
  return lines
}

test('audit write failure (refusal path): the refusal stands, one stderr diagnosis line, no input leaks', async () => {
  const { identity } = await assemble({ attemptRow: new Error('disk full') })
  let res: ExecutionResult | undefined
  const lines = await captureStderr(async () => {
    res = await write('item.rename', { id: 'missing', newName: 'secret-name' }, identity)
  })
  assert.equal(res!.ok, false)
  assert.equal(res!.code, 'item.not_found')
  assert.equal(lines.length, 1)
  const diag = JSON.parse(lines[0])
  assert.equal(diag.code, 'audit.write_failed')
  assert.equal(diag.auditKind, 'refused')
  assert.equal(diag.command, 'item.rename')
  assert.equal(diag.stage, 5)
  assert.equal(diag.errorClass, 'Error')
  // the diagnosis carries no raw input and no error text — masking discipline
  assert.ok(!lines[0].includes('secret-name'))
  assert.ok(!lines[0].includes('disk full'))
})

test('audit write failure (replay path): the stored result stands, the loss is diagnosed on stderr', async () => {
  const { storage, identity } = await assemble()
  assert.equal((await write('item.create', { name: 'r', requestKey: 'rk' }, identity)).ok, true)
  storage.fail.attemptRow = new Error('busy')
  let res: ExecutionResult | undefined
  const lines = await captureStderr(async () => {
    res = await write('item.create', { name: 'r', requestKey: 'rk' }, identity)
  })
  assert.equal(res!.ok && res!.replayed, true) // never re-executed
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).auditKind, 'replay')
})

test('audit write failure (dry-run path): the dry-run result stands — a failed record never turns it into a refusal', async () => {
  const { identity } = await assemble({ attemptRow: new Error('lock') })
  let res: ExecutionResult | undefined
  const lines = await captureStderr(async () => {
    res = await write('item.create', { name: 'dry', dryRun: true }, identity)
  })
  assert.equal(res!.ok, true) // validation passed and wrote nothing — the result is kept
  assert.equal(res!.dryRun, true)
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).auditKind, 'dry-run')
})

/** Assembles the domain where the first audit insert fails once — for the success-path test */
async function assembleWithOneShotAuditFailure() {
  const ctx = await assemble()
  let shots = 1
  const { appendAuditRow } = ctx.storage
  ctx.storage.appendAuditRow = async (json: string) => {
    if (shots > 0) {
      shots--
      throw new Error('audit insert failed')
    }
    return appendAuditRow(json)
  }
  return ctx
}

test('success-audit failure inside the transaction becomes a refusal (rollback, no lost-audit diagnosis)', async () => {
  const { identity } = await assembleWithOneShotAuditFailure()
  let res: ExecutionResult | undefined
  const lines = await captureStderr(async () => {
    res = await write('item.create', { name: 'x' }, identity)
  })
  assert.equal(res!.ok, false) // the business op does not commit without its audit
  assert.equal(res!.stage, 8)
  // the success audit is in-transaction: no audit was lost (audit.write_failed) — the refusal speaks, and its cause is
  // an unexpected error like any other
  assert.deepEqual(lines.map((l) => JSON.parse(l).code), ['error.unclassified'])
  // full rollback of event·projection·idempotency is proven against real SQLite (infra test)
})

test('sealed registries refuse late registration (including the instance seal)', async () => {
  await assemble()
  assert.throws(() => registerRoles(['late-role']), /sealed/)
  assert.throws(() => registerCommand({ ...lookupCommand('item.create')!, name: 'late.command' }), /sealed/)
  assert.throws(() => registerEventContracts({ 'late.event': z.strictObject({}) }), /sealed/)
})

test('registry entries are frozen — tampering with a derived catalog entry throws immediately', async () => {
  await assemble()
  const copy = allCommands().find((c) => c.name === 'item.close')!
  assert.throws(() => copy.allowedRoles.push('forged-role'), TypeError)
  assert.throws(() => ((copy.transition as { machine: string }).machine = 'forged-machine'), TypeError)
  // the frozen original behind the catalog is untouched by construction — nothing was mutated
  assert.deepEqual(lookupCommand('item.close')!.allowedRoles, ['clerk'])
  assert.equal(lookupCommand('item.close')!.transition!.machine, 'items')
})

test('a GateError without a code still gets the stage fallback (no code-less refusals)', async () => {
  const { identity } = await assemble()
  const res = await write('item.codelessRefusal', { name: 'x' }, identity)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 6)
  assert.equal(res.code, 'gate.invariant_error')
})

test('idempotency hashes are h2-only — pre-h2 rows (h1·legacy·empty) refuse the key instead of replaying', async () => {
  const { storage, identity } = await assemble()
  const raw = { name: 'compat', requestKey: 'gen-1' }
  assert.equal((await write('item.create', raw, identity)).ok, true) // stored as h2
  const row = storage.idempotencyRows.get(`${identity.userId}||item.create|gen-1`)!
  assert.ok(row.inputHash.startsWith('h2:'))
  // an h2 resend still replays (field order and all — the canonical hash)
  assert.equal(((await write('item.create', { requestKey: 'gen-1', name: 'compat' }, identity)) as { replayed?: boolean }).replayed, true)

  // h1-generation row → key conflict (fail safe: never an accidental replay across generations)
  row.inputHash = 'h1:' + 'a'.repeat(64)
  assert.equal(((await write('item.create', raw, identity)) as { code?: string }).code, 'gate.idempotency_key_conflict')
  // legacy bare-digest row → same
  row.inputHash = 'b'.repeat(64)
  assert.equal(((await write('item.create', raw, identity)) as { code?: string }).code, 'gate.idempotency_key_conflict')
  // empty hash (the oldest rows — once replayed ANY input) → now refused
  row.inputHash = ''
  assert.equal(((await write('item.create', raw, identity)) as { code?: string }).code, 'gate.idempotency_key_conflict')
})

test('query definitions are frozen — flipping public on a returned definition throws', async () => {
  await assemble()
  assert.throws(() => (allQueries().find((q) => q.name === 'item.list')!.public = true), TypeError)
  assert.throws(() => (lookupQuery('item.list')!.public = true), TypeError)
  const res = await executeQuery('item.list', {}, null)
  assert.equal(res.ok, false) // the registered definition is untamperable — still unauthenticated
  assert.equal(res.code, 'auth.token_invalid')
})

test('definitions leave the registry frozen — every tamper attempt throws instead of silently vanishing', async () => {
  const { identity } = await assemble()
  // command: widening allowedRoles through a returned definition is a TypeError, not a silent no-op
  assert.throws(() => lookupCommand('item.create')!.allowedRoles.push('intruder'), TypeError)
  const intruder: Identity = { userId: identity.userId, name: 'Intruder', role: 'intruder', scopes: ['*'] }
  assert.equal(((await write('item.create', { name: 'x' }, intruder)) as { code?: string }).code, 'gate.role_denied')
  // transition table: what stage 7 enforces cannot be rewritten through the returned rules
  assert.throws(() => ((transitionRulesOf('items')[0] as unknown as { from: string }).from = 'nowhere'), TypeError)
  const created = await write('item.create', { name: 't' }, identity)
  const id = (created as { result: { id: string } }).result.id
  assert.equal((await write('item.close', { id }, identity)).ok, true) // still open→closed
  assert.equal(((await write('item.close', { id }, identity)) as { code?: string }).code, 'gate.transition_denied')
  // error code dictionary: the catalog's recovery guidance cannot be rewritten
  assert.throws(() => (errorCodeOf('gate.unknown_command')!.recovery = 'retry'), TypeError)
  assert.equal(errorCodeOf('gate.unknown_command')!.recovery, 'stop')
})

test('registration never touches the registrant object — plain parts are deep-copied, references shared where safe', () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  const def = {
    name: 'item.owned',
    description: 'x',
    example: 'x',
    allowedRoles: ['clerk'],
    scope: 'none' as const,
    version: '1.0.0',
    input: z.object({ name: z.string() }),
    output: z.null(),
    meta: { tag: 'a' }, // an extra plain object — must be deep-copied, never frozen in place
    execute: async () => ({ events: [], result: null }),
  }
  registerCommand(def)
  def.allowedRoles.push('extra') // the registrant mutates their own object — no TypeError, no reach
  def.meta.tag = 'b'
  const stored = lookupCommand('item.owned')!
  assert.equal((stored.allowedRoles as string[]).length, 1) // the registry kept its own copy…
  assert.equal((stored as unknown as { meta: { tag: string } }).meta.tag, 'a') // …including nested plain objects
  assert.notEqual((stored as unknown as { meta: object }).meta, def.meta) // detached, not the caller's object
  assert.throws(() => (stored.allowedRoles as string[]).push('x'), TypeError) // retrieved stays frozen
  assert.equal(stored.input, def.input) // zod schema shared by reference (never copied, never frozen)
  assert.equal(stored.execute, def.execute) // handlers too
})

test('registration copies — the registrant mutating their own object after registering changes nothing', async () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  const def = {
    name: 'item.selfMutate',
    description: 'x',
    example: 'x',
    allowedRoles: ['clerk'],
    scope: 'none' as const,
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }),
    output: z.object({ id: z.string() }),
    execute: async () => ({ events: [], result: { id: 'fixed' } }),
  }
  registerCommand(def)
  def.allowedRoles.push('intruder') // the registrant mutates their own object post-registration
  const clerkId = await ensureUser('c@t.dev', 'C', 'clerk')
  const clerk: Identity = { userId: clerkId, name: 'C', role: 'clerk', scopes: ['*'] }
  const res = await write('item.selfMutate', { name: 'x' }, clerk)
  assert.equal(res.ok, true) // the registry kept its own copy — clerk still runs it…
  const intruder: Identity = { userId: clerkId, name: 'I', role: 'intruder', scopes: ['*'] }
  assert.equal(((await write('item.selfMutate', { name: 'x' }, intruder)) as { code?: string }).code, 'gate.role_denied') // …and the push never landed
})

test('stageName is derived from the stage number — a wrong name at a throw site never reaches the response', async () => {
  // the table is the I6 contract: names cannot drift from numbers
  assert.equal(new GateError(5, 'bogus-name', 'x').stageName, 'precondition')
  assert.equal(new GateError(0, 'bogus-name', 'x').stageName, 'registry')
  assert.equal(new GateError(8, 'bogus-name', 'x').stageName, 'execute')
  assert.equal(new GateError(99, 'odd-stage-fallback', 'x').stageName, 'odd-stage-fallback') // unknown number keeps the passed name
  // through the gate end to end: a domain throwing a misnamed GateError is answered with the table name
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  registerCommand({
    name: 'item.misnamedRefusal',
    description: 'Throws a GateError with a wrong stageName on purpose',
    example: 'item.misnamedRefusal',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}).strict(),
    output: z.null(),
    precondition: async () => {
      throw new GateError(5, 'definitely-not-precondition', 'misnamed refusal', { code: 'item.not_found' })
    },
    execute: async () => ({ events: [], result: null }),
  })
  const clerkId = await ensureUser('misnamed@t.dev', 'Clerk', 'clerk')
  const clerk: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: [] }
  const res = await write('item.misnamedRefusal', {}, clerk)
  assert.equal(res.ok, false)
  assert.equal(res.stage, 5)
  assert.equal(res.stageName, 'precondition') // the table value — not what the throw site passed
})

test('the explicit seal runs the consistency check too — a contradiction blocks the seal and stays open', () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  registerCommand({
    name: 'item.badSeal',
    description: '', // empty description — a catalog contradiction
    example: 'x',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}).strict(),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  assert.throws(() => sealRegistries(), /Catalog inconsistencies/) // the explicit seal refuses
  registerCommand({
    // the registry is still open — the defect blocked the seal, execution stays impossible either way
    name: 'item.afterBadSeal',
    description: 'Proves the blocked seal left registration open',
    example: 'x',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}).strict(),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
})

test('sealing a consistent assembly is idempotent — twice is harmless and late registration still refuses', () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  registerCommand({
    name: 'item.goodSeal',
    description: 'Proves the explicit seal on a consistent assembly',
    example: 'x',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}).strict(),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  sealRegistries()
  sealRegistries() // idempotent — no error, no double-check pain
  assert.throws(() => registerRoles(['late']), /sealed/)
})

test('assembly completion is automatic — the first execution runs the consistency check and seals', async () => {
  // no explicit catalogConsistencyErrors·sealRegistries call: the entry point completes the assembly
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  registerCommand({
    name: 'item.autoSealed',
    description: 'Proves the first execution completes the assembly',
    example: 'item.autoSealed',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  const clerkId = await ensureUser('autoseal@t.dev', 'Clerk', 'clerk')
  const clerk: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: [] }
  assert.equal((await write('item.autoSealed', { name: 'x' }, clerk)).ok, true)
  assert.throws(() => registerRoles(['late-role']), /sealed/) // sealed by the first execution itself
})

test('a contradictory assembly fails at the first execution as a process error, not a refusal', async () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk'])
  registerCommand({
    name: 'item.contradictory',
    description: '', // empty description — a catalog contradiction the check must catch
    example: 'item.contradictory',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}).strict(),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  const clerkId = await ensureUser('contra@t.dev', 'Clerk', 'clerk')
  const clerk: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: [] }
  await assert.rejects(() => write('item.contradictory', {}, clerk), /Catalog inconsistencies/)
})

test('the policy is required only by scope — scope-free assemblies run with no policy, scoped ones fail the check without it', async () => {
  const mini = () => {
    resetKernelForTests()
    registerStorage(memoryStorage())
    registerAccounts()
    registerRoles(['clerk'])
  }
  const cmd = (scope: 'none' | (string & {})) => ({
    name: scope === 'none' ? 'item.free' : 'item.guarded',
    description: 'Proves the policy-registration rule',
    example: 'x',
    allowedRoles: ['clerk'],
    scope,
    version: '1.0.0',
    ...(scope === 'none' ? {} : { targetOf: (i: { id: string }) => i.id }),
    input: z.object({ id: z.string() }).strict(),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  // no policy registered — every command scope:'none' → executes normally
  mini()
  registerCommand(cmd('none'))
  const freeClerk: Identity = { userId: await ensureUser('free@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  assert.equal((await write('item.free', { id: 'x' }, freeClerk)).ok, true)
  // no policy registered — one scoped command → the assembly cannot pass the consistency check
  mini()
  registerCommand(cmd('client'))
  const gClerk: Identity = { userId: await ensureUser('g@t.dev', 'G', 'clerk'), name: 'G', role: 'clerk', scopes: [] }
  await assert.rejects(() => write('item.guarded', { id: 'x' }, gClerk), /require a registered app policy/)
})

test('readLedger masks secret fields in domain and audit rows alike; cursor·limit·direction hold', async () => {
  const { storage, identity } = await assemble()
  assert.equal((await write('item.putSecret', { name: 'a', password: 'hunter2' }, identity)).ok, true)
  assert.equal((await write('item.putSecret', { name: 'b', password: 'hunter3' }, identity)).ok, true)
  assert.equal((await write('item.rename', { id: 'missing', newName: 'x' }, identity)).ok, false) // recorded beside the ledger

  // the raw ledger keeps the secret (domain event payloads are stored as the domain wrote them)…
  assert.ok(storage.eventRows.find((r) => r.type === 'item.secretput')!.payload.includes('hunter2'))
  // …the kernel read path never returns it — domain rows masked, sibling fields intact
  const rows = await readLedger({ ascending: true })
  const secretPut = rows.find((r) => r.type === 'item.secretput')!
  assert.ok(!('password' in (secretPut.payload as Record<string, unknown>)))
  assert.ok('name' in (secretPut.payload as Record<string, unknown>))
  // audit rows (success inputs masked at write time) — nothing leaks anywhere
  assert.deepEqual(rows.filter((r) => r.kind === 'audit').map((r) => (r.payload as Record<string, unknown>).result), ['ok', 'ok'])
  assert.ok(!JSON.stringify(rows).includes('hunter'))

  // cursor + limit + direction
  const first = rows[0].seq
  assert.deepEqual((await readLedger({ after: first, limit: 1 })).map((r) => r.seq), [first + 1])
  assert.deepEqual((await readLedger({ limit: 2, ascending: false })).map((r) => r.seq), [rows.at(-1)!.seq, rows.at(-2)!.seq])
  // audit input masking shares the same rule (maskSecrets) — the stored audit row already lacks the key
  assert.ok(!('password' in JSON.parse(storage.auditRows.find((a) => a.includes('item.putSecret'))!).input))
})

test('the ledger-append API is not public — appends live inside the gate only', async () => {
  const kernel = await import('../src/index.js')
  assert.ok(!('appendEvent' in kernel))
  for (const name of ['appendAudit', 'recordSuccess', 'recordAttempt', 'appendAttempt', 'kernelWork']) assert.ok(!(name in kernel), name)
  assert.ok(!('inGateExecution' in kernel))
  // writes still reach the ledger through the gate
  const { storage, identity } = await assemble()
  assert.equal((await write('item.create', { name: 'via-gate' }, identity)).ok, true)
  assert.equal(storage.eventRows.length, 1)
})

test('an account is active only when the source says so in as many words — anything else refuses everywhere', async () => {
  const { storage } = await assemble()
  for (const active of [false, undefined, null, 'active', 1]) {
    storage.accounts.set('weird', { id: 'weird', name: 'Weird', role: 'clerk', active: active as never })
    assert.equal(await loadIdentity('weird'), null, String(active)) // identification refuses
    const res = await write('item.create', { name: 'x' }, { userId: 'weird', name: 'Weird', role: 'clerk', scopes: [] })
    assert.equal(res.ok, false) // execution-time recheck refuses
    assert.equal(res.code, 'auth.relogin_required')
  }
})
