/**
 * Catalog inventory tests — the development-only, UNFILTERED listing of everything an assembly
 * registered (buildCatalogInventory): commands and queries regardless of role, typed inputs, event
 * contracts with versions·undo policies·field-touch declarations, deterministic plain JSON.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  CATALOG_INVENTORY_FORMAT,
  PROTOCOL_VERSION,
  buildCatalogDocument,
  buildCatalogInventory,
  catalogRevisionOf,
  commandRevisionOf,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerEventTranslations,
  registerEventVersions,
  registerQuery,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
} from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { registerEmptyProjector } from './review-helpers.js'
import { assembleUndoDomain } from './undo-fixture.js'
import { registerAccounts } from './accounts.js'

const command = (name: string, roles: string[], input: z.ZodTypeAny = z.object({})) => ({
  name,
  description: `Does ${name}`,
  example: name,
  allowedRoles: roles,
  scope: 'none' as const,
  version: '1.0.0',
  input,
  output: z.null(),
  execute: async () => ({ events: [], result: null }),
})

/** Registers the small domain; `order` flips the registration order (the determinism test) */
function register(order: 'forward' | 'reverse' = 'forward', seal = true) {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(order === 'forward' ? ['clerk', 'boss'] : ['boss', 'clerk'])
  registerErrorCodes({ 'a.denied': { description: 'Denied', recovery: 'stop' } })
  const contracts: [string, z.ZodTypeAny][] = [
    ['a.done', z.strictObject({ id: z.string(), amount: z.number().optional() })],
    ['b.done', z.strictObject({})],
  ]
  registerEventContracts(Object.fromEntries(order === 'forward' ? contracts : [...contracts].reverse()))
  registerEmptyProjector()
  registerEventVersions({ 'a.done': 3 })
  registerEventTranslations({ 'a.done': { 1: (p) => p, 2: (p) => p } })
  registerUndoPolicies({
    'a.done': { kind: 'unavailable', code: 'a.denied', reason: 'not reversible', category: 'record', mayRead: async () => {} },
    'b.done': { kind: 'unavailable', code: 'a.denied', reason: 'not reversible', mayRead: async () => {} },
  })
  const commands = [
    command(
      'a.clerkOnly',
      ['clerk'],
      z.object({
        title: z.string().describe('The title'),
        note: z.string().nullable().optional(),
        kind: z.enum(['x', 'y']),
        tags: z.array(z.string()),
      }),
    ),
    command('a.bossOnly', ['boss']),
    { ...command('b.shared', ['clerk', 'boss']), errors: ['a.denied'] },
  ]
  for (const c of order === 'forward' ? commands : [...commands].reverse()) registerCommand(c)
  registerTransitionMachine('a', [{ from: 'open', to: 'closed', command: 'a.bossOnly', roles: ['boss'] }])
  const queries = [
    { name: 'a.secret', description: 'Boss list', callerScoped: false, allowedRoles: ['boss'], version: '1.0.0', output: z.array(z.object({ id: z.string() })), handler: async () => [] },
    { name: 'a.open', description: 'Public list', callerScoped: false, public: true, version: '1.0.0', output: z.array(z.string()), handler: async () => [] },
  ]
  for (const q of order === 'forward' ? queries : [...queries].reverse()) registerQuery(q)
  if (seal) sealRegistries()
}

test('inventory: lists every command and query whoever may use them — the catalog document for no identity shows none', () => {
  register()
  const inv = buildCatalogInventory()
  assert.equal(inv.format, CATALOG_INVENTORY_FORMAT)
  assert.equal(inv.protocolVersion, PROTOCOL_VERSION)
  assert.equal(inv.catalogRevision, catalogRevisionOf())
  assert.deepEqual(inv.roles, ['boss', 'clerk'])
  assert.deepEqual(inv.commands.map((c) => c.name), ['a.bossOnly', 'a.clerkOnly', 'b.shared'])
  assert.deepEqual(inv.queries.map((q) => q.name), ['a.open', 'a.secret'])
  // the personal document, same assembly, anonymous caller: commands hidden, only the public query
  const doc = buildCatalogDocument(null)
  assert.deepEqual(doc.commands, [])
  assert.deepEqual(doc.queries.map((q) => q.name), ['a.open'])
})

test('inventory: a command entry carries the catalog entry plus the TYPED input and its transitions', () => {
  register()
  const inv = buildCatalogInventory()
  const c = inv.commands.find((x) => x.name === 'a.clerkOnly')!
  assert.deepEqual(c.allowedRoles, ['clerk'])
  assert.equal(c.version, '1.0.0')
  assert.equal(c.revision, commandRevisionOf('a.clerkOnly'))
  assert.deepEqual(c.fields, { title: 'The title', note: null, kind: null, tags: null })
  assert.deepEqual(c.input, {
    fields: {
      title: { shape: 'string', desc: 'The title' },
      note: { optional: true, shape: { nullable: true, shape: 'string' } },
      kind: { enum: ['x', 'y'] },
      tags: { arrayOf: 'string' },
    },
  })
  assert.deepEqual(c.transitions, [])
  assert.deepEqual(inv.commands.find((x) => x.name === 'a.bossOnly')!.transitions, [{ machine: 'a', from: 'open', to: 'closed', roles: ['boss'] }])
  assert.deepEqual(inv.commands.find((x) => x.name === 'b.shared')!.errors, [{ code: 'a.denied', description: 'Denied', recovery: 'stop' }])
  assert.deepEqual(inv.transitions, { a: [{ from: 'open', to: 'closed', command: 'a.bossOnly', roles: ['boss'] }] })
  assert.ok('a.denied' in inv.errorCodes && 'gate.unknown_command' in inv.errorCodes)
})

test('inventory: events carry contract shape, format version and the published undo policy — never the read hook', () => {
  register()
  const inv = buildCatalogInventory()
  assert.deepEqual(inv.events, [
    {
      type: 'a.done',
      version: 3,
      translations: [1, 2],
      shape: { fields: { id: 'string', amount: { optional: true, shape: 'number' } } },
      undo: { kind: 'unavailable', code: 'a.denied', reason: 'not reversible', category: 'record' },
    },
    { type: 'b.done', version: 1, translations: [], shape: { fields: {} }, undo: { kind: 'unavailable', code: 'a.denied', reason: 'not reversible' } },
  ])
})

test('inventory: plain JSON, and the same whatever the registration order', () => {
  register('forward')
  const forward = buildCatalogInventory()
  assert.deepEqual(JSON.parse(JSON.stringify(forward)), forward)
  const text = JSON.stringify(forward)
  register('reverse')
  assert.equal(JSON.stringify(buildCatalogInventory()), text)
})

test('inventory: refuses before the seal, and building it changes nothing', () => {
  register('forward', false)
  assert.throws(() => buildCatalogInventory(), /not sealed/)
  sealRegistries()
  const before = catalogRevisionOf()
  buildCatalogInventory()
  buildCatalogInventory()
  assert.equal(catalogRevisionOf(), before)
})

test('inventory: declared field undo shows as a supported policy with its compensation command, and the touch map as declared', async () => {
  await assembleUndoDomain({ fieldUndo: true })
  const inv = buildCatalogInventory()
  const ev = Object.fromEntries(inv.events.map((e) => [e.type, e]))
  assert.deepEqual(ev['item.renamed'].undo, { kind: 'supported', handlerId: 'item-rename-field-undo', handlerVersion: '1.0.0', compensationCommand: 'item.rename' })
  assert.deepEqual(ev['item.renamed'].touches, ['name'])
  assert.equal((ev['item.created'].undo as { compensationCommand: string }).compensationCommand, 'item.delete')
  assert.equal(ev['item.created'].touches, '*')
  assert.deepEqual(ev['item.tagged'].touches, ['tags'])
  assert.deepEqual(ev['item.noted'].touches, [])
  assert.equal(ev['item.noted'].version, 2)
  assert.equal((ev['item.tagged'].undo as { category?: string }).category, 'irreversible')
})

test('inventory: an event type with no touch declaration has no `touches` key (the planner then assumes every field)', async () => {
  await assembleUndoDomain({ fieldUndo: true, fieldUndoTouches: { 'item.deleted': '*', 'item.restored': '*', 'item.noted': [] } })
  const tagged = buildCatalogInventory().events.find((e) => e.type === 'item.tagged')!
  assert.equal('touches' in tagged, false)
})
