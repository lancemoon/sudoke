/**
 * Visibility contract tests — the per-identity catalog derivation (visibility.ts) against a minimal
 * multi-role test domain, with NO app imports. Proves: the shared role·delegation predicates, the
 * restriction annotations (target-policy · delegation-targets), query allowedRoles enforcement in
 * executeQuery (more of it in query-scope.test.ts), registration validation, and that deriving a catalog for any identity writes nothing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  executeCommand,
  executeQuery,
  loadIdentity,
  readLedger,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  sealRegistries,
  commandRevisionOf,
  PROTOCOL_VERSION,
  registerUndoPolicies,
  registerQuery,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  resetKernelForTests,
  allCommands,
  commandAccessOf,
  delegationGrantOf,
  delegationScopeEntries,
  queryAccessOf,
  queryAccessRefusalOf,
  roleAllowsCommand,
  visibleCatalogMeta,
  visibleQueriesFor,
  visibleTransitionMachinesFor,
  type Identity,
} from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

/** The minimal multi-role domain: boss · clerk · guest, one scoped command, role-differentiated transitions */
async function assemble() {
  resetKernelForTests()
  const storage = memoryStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['boss', 'clerk', 'guest'])
  registerEventContracts({
    'box.made': z.strictObject({ id: z.string() }),
    'box.painted': z.strictObject({ id: z.string(), color: z.string() }),
  })
  registerUndoPolicies({
    'box.made': { kind: 'unavailable', code: 'undo.unavailable', reason: 'undo not exercised here', mayRead: async () => {} },
    'box.painted': { kind: 'unavailable', code: 'undo.unavailable', reason: 'undo not exercised here', mayRead: async () => {} },
  })
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerAppProjector({
    initTables: [],
    preservedTables: [],
    rules: (on) => {
      on('box.made', async () => {}, { writes: [] })
      on('box.painted', async () => {}, { writes: [] })
    },
  })
  registerCommand({
    name: 'box.make',
    description: 'Make a box (boss only)',
    example: 'POST /api/commands/box.make {"id":"…"}',
    allowedRoles: ['boss'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string() }).strict(),
    output: z.object({ id: z.string() }),
    execute: async (i) => ({ events: [{ type: 'box.made', aggregate_type: 'box', aggregate_id: i.id, payload: { id: i.id } }], result: { id: i.id } }),
  })
  registerCommand({
    name: 'box.paint',
    description: 'Paint a box (boss·clerk, per-target policy)',
    example: 'POST /api/commands/box.paint {"boxId":"…","color":"red"}',
    allowedRoles: ['boss', 'clerk'],
    scope: 'box',
    version: '1.0.0',
    targetOf: (i) => i.boxId,
    input: z.object({ boxId: z.string().describe('Box to paint'), color: z.string().describe('Paint color') }).strict(),
    output: z.object({ id: z.string() }),
    execute: async (i) => ({ events: [{ type: 'box.painted', aggregate_type: 'box', aggregate_id: i.boxId, payload: { id: i.boxId, color: i.color } }], result: { id: i.boxId } }),
  })
  registerCommand({
    name: 'token.share',
    description: 'Share a token (every role)',
    example: 'POST /api/commands/token.share {}',
    allowedRoles: ['boss', 'clerk', 'guest'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}).strict(),
    output: z.object({ ok: z.boolean() }),
    execute: async () => ({ events: [], result: { ok: true } }),
  })
  registerTransitionMachine('box', [
    { from: 'new', to: 'painted', command: 'box.paint', roles: ['boss', 'clerk'] },
    { from: 'painted', to: 'sealed', command: 'box.make', roles: ['boss'] },
  ])
  registerQuery({ name: 'boxes', description: 'All boxes (open to every role)', callerScoped: false, version: '1.0.0', output: z.array(z.object({ id: z.string() })), handler: async () => [] })
  registerQuery({ name: 'keys', description: 'Keys (boss only)', callerScoped: false, version: '1.0.0', allowedRoles: ['boss'], output: z.array(z.string()), handler: async () => [] })
  registerQuery({ name: 'ping', description: 'Ping (public)', callerScoped: false, version: '1.0.0', public: true, output: z.literal('pong'), handler: async () => 'pong' })
  await ensureUser('boss@t.dev', 'Boss', 'boss')
  await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  await ensureUser('guest@t.dev', 'Guest', 'guest')
  sealRegistries()
  return storage
}

const identityOf = async (email: string, role: 'boss' | 'clerk' | 'guest'): Promise<Identity> =>
  (await loadIdentity(await ensureUser(email, role, role)))!

const delegated = (base: Identity, scopes: string[]): Identity => ({
  ...base,
  act: 'bot',
  delegation: { id: 'd-1', name: 'bot', scopes },
})

test('shared predicates — role check and delegation entry selection (the gate\'s own logic)', async () => {
  await assemble()
  const boss = await identityOf('boss@t.dev', 'boss')
  const paint = allCommands().find((c) => c.name === 'box.paint')!
  assert.ok(roleAllowsCommand(paint, 'boss'))
  assert.ok(!roleAllowsCommand(paint, 'guest'))
  // G-05: entries of other commands never mix in — only '*' or the exact command name match
  assert.deepEqual(delegationScopeEntries(['box.paint:B1', 'box.make:B2', 'other', '*'], 'box.paint'), ['box.paint:B1', '*'])
  assert.deepEqual(delegationScopeEntries(['box.make:B2'], 'box.paint'), [])
  assert.equal(boss.role, 'boss')
})

test('delegationGrantOf — one entry read the way the gate and executeQuery read it', () => {
  const both = { commands: true, queries: true }
  const write = { commands: true, queries: false }
  const read = { commands: false, queries: true }
  const cases: Array<[entry: string, grant: ReturnType<typeof delegationGrantOf>]> = [
    ['*', { ...both, name: '*' }],
    ['*:T1', { ...both, name: '*', target: 'T1' }],
    ['box.paint', { ...write, name: 'box.paint' }],
    ['box.paint:B1', { ...write, name: 'box.paint', target: 'B1' }],
    ['read:*', { ...read, name: '*' }], // not "read, limited to the target *"
    ['read:*:T1', { ...read, name: '*', target: 'T1' }],
    ['read:boxes', { ...read, name: 'boxes' }],
    ['read:boxes:T1', { ...read, name: 'boxes', target: 'T1' }],
    // a target may hold colons, and look like an entry itself
    ['box.paint:region:north', { ...write, name: 'box.paint', target: 'region:north' }],
    ['read:boxes:region:north', { ...read, name: 'boxes', target: 'region:north' }],
    ['*:read:boxes', { ...both, name: '*', target: 'read:boxes' }],
    ['box.paint:*', { ...write, name: 'box.paint', target: '*' }], // a target like any other: what it means is the policy's
    // written wrong: it names nothing there is, and a limit stays one when nothing stands behind the colon
    ['box.paint:', { ...write, name: 'box.paint', target: '' }],
    ['read:', { ...read, name: '' }],
    ['read', { ...write, name: 'read' }],
    ['Read:boxes', { ...write, name: 'Read', target: 'boxes' }],
    [':T1', { ...write, name: '', target: 'T1' }],
    ['', { ...write, name: '' }],
  ]
  for (const [entry, grant] of cases) assert.deepEqual(delegationGrantOf(entry), grant, JSON.stringify(entry))
})

test('commandAccessOf — role ∩ delegation scope, with restriction annotations', async () => {
  await assemble()
  const boss = await identityOf('boss@t.dev', 'boss')
  const clerk = await identityOf('clerk@t.dev', 'clerk')
  const guest = await identityOf('guest@t.dev', 'guest')
  const make = allCommands().find((c) => c.name === 'box.make')!
  const paint = allCommands().find((c) => c.name === 'box.paint')!
  const share = allCommands().find((c) => c.name === 'token.share')!

  assert.equal(commandAccessOf(make, null).visible, false)                                  // no identity
  assert.equal(commandAccessOf(make, guest).visible, false)                                 // wrong role
  assert.deepEqual(commandAccessOf(make, boss), { visible: true })                          // right role, unscoped
  assert.deepEqual(commandAccessOf(paint, clerk), { visible: true, restriction: { type: 'target-policy' } }) // scoped command

  // delegation: whole command (bare entry or '*') → visible, restriction only from the scope kind
  assert.deepEqual(commandAccessOf(paint, delegated(boss, ['box.paint'])), { visible: true, restriction: { type: 'target-policy' } })
  assert.deepEqual(commandAccessOf(share, delegated(boss, ['*'])), { visible: true })
  // delegation: target-restricted entries only → the raw target suffixes are announced
  assert.deepEqual(commandAccessOf(paint, delegated(boss, ['box.paint:B7'])), { visible: true, restriction: { type: 'delegation-targets', targets: ['B7'] } })
  // delegation: nothing attached to this command → hidden
  assert.equal(commandAccessOf(make, delegated(boss, ['box.paint:B7'])).visible, false)
  // role gate still applies under delegation (delegator permissions ∩ scopes)
  assert.equal(commandAccessOf(make, delegated(guest, ['*'])).visible, false)

  // ── scope:'none' + target-restricted delegation: the gate extracts no target from a scope:'none'
  //    command (no targetOf), so the delegation check can never pass — the catalog must not show it.
  //    This is the delegation.issue:DAEHYUN bug: visible in the catalog, 403 at run time. ──
  // scope:'none' + target-restricted delegation only → hidden (the gate would always refuse)
  assert.equal(commandAccessOf(share, delegated(boss, ['token.share:X'])).visible, false)
  // scope:'none' + whole-command delegation → visible (the gate passes — no target needed)
  assert.deepEqual(commandAccessOf(share, delegated(boss, ['token.share'])), { visible: true })
  // scope:'none' + '*' → visible (same: bare '*' passes without a target)
  assert.deepEqual(commandAccessOf(share, delegated(boss, ['*'])), { visible: true })
  // scoped command + target-restricted delegation → still visible with the restriction (unchanged)
  assert.deepEqual(commandAccessOf(paint, delegated(boss, ['box.paint:B7'])), { visible: true, restriction: { type: 'delegation-targets', targets: ['B7'] } })
  // mixed: another command's whole-entry delegation does NOT unlock this scope:'none' command
  assert.equal(commandAccessOf(share, delegated(boss, ['box.make', 'token.share:X'])).visible, false)
  // mixed: a bare '*' alongside a target-restricted entry → visible ('*' passes without a target)
  assert.deepEqual(commandAccessOf(share, delegated(boss, ['*', 'token.share:X'])), { visible: true })
})

test('visibleCatalogMeta — personal command entries with fields·output·restriction', async () => {
  await assemble()
  const clerk = await identityOf('clerk@t.dev', 'clerk')
  const guest = await identityOf('guest@t.dev', 'guest')
  const clerkCat = visibleCatalogMeta(clerk)
  assert.deepEqual(clerkCat.map((c) => c.name), ['box.paint', 'token.share'])
  assert.equal(clerkCat[0].restriction!.type, 'target-policy')
  assert.ok(Object.keys(clerkCat[0].fields).includes('color')) // full guidance shape survives filtering
  assert.ok(clerkCat[0].output && clerkCat[0].allowedRoles)
  assert.deepEqual(visibleCatalogMeta(guest).map((c) => c.name), ['token.share'])
  assert.deepEqual(visibleCatalogMeta(null), [])
})

test('visibleQueriesFor and queryAccessOf — declared roles gate execution and catalog alike', async () => {
  await assemble()
  const boss = await identityOf('boss@t.dev', 'boss')
  const clerk = await identityOf('clerk@t.dev', 'clerk')
  assert.deepEqual(visibleQueriesFor(boss).map((q) => q.name), ['boxes', 'keys', 'ping'])
  assert.deepEqual(visibleQueriesFor(clerk).map((q) => q.name), ['boxes', 'ping']) // declared roles filter
  assert.deepEqual(visibleQueriesFor(null).map((q) => q.name), ['ping'])           // anonymous sees public only
  const keys = visibleQueriesFor(boss).find((q) => q.name === 'keys')!
  // the yes-or-no answer has the shape of commandAccessOf
  assert.deepEqual(queryAccessOf(keys, null), { visible: false })
  assert.deepEqual(queryAccessOf(keys, boss), { visible: true })
  assert.deepEqual(queryAccessOf(keys, clerk), { visible: false })
  // a delegation narrows it by its read entries; a public query stays
  assert.deepEqual(visibleQueriesFor(delegated(boss, ['box.paint'])).map((q) => q.name), ['ping'])
  assert.deepEqual(visibleQueriesFor(delegated(boss, ['read:keys'])).map((q) => q.name), ['keys', 'ping'])
  assert.deepEqual(visibleQueriesFor(delegated(clerk, ['read:*'])).map((q) => q.name), ['boxes', 'ping'])
  // and the refusal behind a no is what executeQuery answers
  assert.equal(queryAccessRefusalOf(keys, boss), null)
  const refused = queryAccessRefusalOf(keys, clerk)!
  assert.deepEqual(refused, await executeQuery('keys', {}, clerk))
  assert.equal(refused.ok, false)
  assert.equal(refused.stage, 3)
  assert.equal(refused.code, 'query.role_denied')
  assert.equal(refused.recovery!.action, 'stop')
})

test('visibleTransitionMachinesFor — rule roles × command visibility, empty machines dropped', async () => {
  await assemble()
  const boss = await identityOf('boss@t.dev', 'boss')
  const clerk = await identityOf('clerk@t.dev', 'clerk')
  const guest = await identityOf('guest@t.dev', 'guest')
  // boss: every rule; clerk: paint rule only (box.make hidden by role); guest: machine dropped entirely
  assert.equal(visibleTransitionMachinesFor(boss).box.length, 2)
  assert.deepEqual(visibleTransitionMachinesFor(clerk).box.map((r) => r.command), ['box.paint'])
  assert.deepEqual(visibleTransitionMachinesFor(guest), {})
  // delegation narrowed to box.paint keeps only the paint rule (the delegator's role admits it)
  assert.deepEqual(visibleTransitionMachinesFor(delegated(boss, ['box.paint:B1'])).box.map((r) => r.command), ['box.paint'])
  assert.deepEqual(visibleTransitionMachinesFor(null), {})
})

test('executeQuery — role denial is a stage-3 refusal with the registered code; open·public unchanged', async () => {
  await assemble()
  const boss = await identityOf('boss@t.dev', 'boss')
  const clerk = await identityOf('clerk@t.dev', 'clerk')
  const denied = (await executeQuery('keys', {}, clerk)) as any
  assert.equal(denied.ok, false)
  assert.equal(denied.stage, 3)
  assert.equal(denied.code, 'query.role_denied')
  assert.equal(denied.recovery.action, 'stop')
  assert.equal((await executeQuery('keys', {}, boss)).ok, true)      // declared role passes
  assert.equal((await executeQuery('boxes', {}, clerk)).ok, true)    // open declaration passes for every role
  assert.equal((await executeQuery('ping', {}, null)).ok, true)      // public allowlist unchanged
})

test('registerQuery validation — public×allowedRoles contradiction and unregistered roles fail the assembly', async () => {
  await assemble()
  // registration validation fires at registration time (the assembly above already sealed) — reset and register fresh
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['boss'])
  assert.throws(
    () => registerQuery({ name: 'bad1', description: 'x', callerScoped: false, public: true, allowedRoles: ['boss'], output: z.null(), handler: async () => null }),
    /contradict/,
  )
  assert.throws(
    () => registerQuery({ name: 'bad2', description: 'x', callerScoped: false, allowedRoles: ['sailor'], output: z.null(), handler: async () => null }),
    /unregistered role/,
  )
})

test('derivation purity — catalogs for several identities leave the registry and the ledger untouched', async () => {
  await assemble()
  const boss = await identityOf('boss@t.dev', 'boss')
  const clerk = await identityOf('clerk@t.dev', 'clerk')
  const guest = await identityOf('guest@t.dev', 'guest')
  const made = await executeCommand('box.make', { id: 'B1', contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('box.make') ?? '', protocolVersion: PROTOCOL_VERSION } }, boss)
  assert.equal(made.ok, true) // one domain event + one audit row
  const commandCount = allCommands().length
  const before = await readLedger({ limit: 500 })
  assert.ok(before.length >= 2)
  for (const id of [boss, clerk, guest, delegated(boss, ['box.paint:B1']), null]) {
    visibleCatalogMeta(id)
    visibleQueriesFor(id)
    visibleTransitionMachinesFor(id)
  }
  assert.equal(allCommands().length, commandCount)                                   // registry unchanged
  const after = await readLedger({ limit: 500 })
  assert.deepEqual(after, before)                                                    // ledger·audit unchanged
})
