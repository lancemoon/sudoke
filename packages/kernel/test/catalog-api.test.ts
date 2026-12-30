/**
 * Catalog API tests — the single manifest builder, per-identity filtering, viewRevision semantics
 * (identity-free hashing: same view ⇒ same revision), status shape, and the builder being the one
 * source behind the catalog document (visibleCatalogMeta content, versions·revisions·undo policies).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  buildCatalogDocument,
  catalogRevisionOf,
  catalogStatus,
  commandRevisionOf,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
  viewRevisionOf,
  visibleCatalogMeta,
  queryRevisionOf,
} from '../src/index.js'
import type { Identity } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { registerEmptyProjector } from './review-helpers.js'
import { ensureUser, registerAccounts } from './accounts.js'

async function assemble() {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk', 'boss'])
  registerErrorCodes({ 'a.denied': { description: 'Denied', recovery: 'stop' } })
  registerEventContracts({ 'a.done': z.strictObject({}), 'a.other': z.strictObject({}) })
  registerEmptyProjector()
  registerUndoPolicies({
    'a.done': { kind: 'unavailable', code: 'a.denied', reason: 'not reversible', mayRead: async () => {} },
    'a.other': { kind: 'unavailable', code: 'a.denied', reason: 'not reversible', mayRead: async () => {} },
  })
  registerCommand({
    name: 'a.shared',
    description: 'Shared',
    example: 'a.shared',
    allowedRoles: ['clerk', 'boss'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ v: z.string() }),
    output: z.null(),
    errors: ['a.denied'],
    execute: async () => ({ events: [], result: null }),
  })
  registerCommand({
    name: 'a.clerkOnly',
    description: 'Clerk only',
    example: 'a.clerkOnly',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.1.0',
    input: z.object({}),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  registerCommand({
    name: 'a.bossOnly',
    description: 'Boss only',
    example: 'a.bossOnly',
    allowedRoles: ['boss'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  registerQuery({
    name: 'a.list',
    description: 'List',
    callerScoped: false,
    version: '1.2.0',
    output: z.array(z.object({ id: z.string() })),
    handler: async () => [],
  })
  sealRegistries()
  const clerkId = await ensureUser('c1@t.dev', 'C1', 'clerk')
  const clerk2Id = await ensureUser('c2@t.dev', 'C2', 'clerk')
  const bossId = await ensureUser('b@t.dev', 'B', 'boss')
  return {
    clerk: { userId: clerkId, name: 'C1', role: 'clerk', scopes: ['*'] } as Identity,
    clerk2: { userId: clerk2Id, name: 'C2', role: 'clerk', scopes: ['*'] } as Identity,
    boss: { userId: bossId, name: 'B', role: 'boss', scopes: ['*'] } as Identity,
  }
}

test('buildCatalogDocument: personal by the same predicates the gate enforces — hidden names never appear', async () => {
  const { clerk, boss } = await assemble()
  const clerkDoc = buildCatalogDocument(clerk)
  assert.deepEqual(
    clerkDoc.commands.map((c: { name: string }) => c.name).sort(),
    ['a.clerkOnly', 'a.shared'],
  )
  const bossDoc = buildCatalogDocument(boss)
  assert.deepEqual(
    bossDoc.commands.map((c: { name: string }) => c.name).sort(),
    ['a.bossOnly', 'a.shared'],
  )
  assert.ok(!JSON.stringify(clerkDoc).includes('a.bossOnly'), 'a hidden command\'s name appears nowhere in the other view')
  // versions and revisions ride the entries — consumers detect drift without re-reading everything
  const shared = clerkDoc.commands.find((c: { name: string }) => c.name === 'a.shared') as { version?: string; revision?: string }
  assert.equal(shared.version, '1.0.0')
  assert.equal(shared.revision, commandRevisionOf('a.shared'))
  const query = clerkDoc.queries[0] as { name: string; version?: string; revision?: string }
  assert.equal(query.name, 'a.list')
  assert.equal(query.version, '1.2.0')
  assert.equal(query.revision, queryRevisionOf('a.list'))
  // a delegation sees the queries it has a read entry for, like its commands
  const agent = (scopes: string[]): Identity => ({ ...clerk, act: 'bot', delegation: { id: 'd', name: 'bot', scopes } })
  assert.deepEqual(buildCatalogDocument(agent(['a.shared'])).queries, [])
  assert.deepEqual(buildCatalogDocument(agent(['read:a.list'])).queries, clerkDoc.queries)
  // undo policies and the protocol are part of the one document
  assert.equal(clerkDoc.undoPolicies['a.done'].kind, 'unavailable')
  assert.ok(clerkDoc.protocol.length > 0)
  assert.equal(clerkDoc.protocolVersion, PROTOCOL_VERSION)
})

test('the builder is the single source — its command entries ARE visibleCatalogMeta content', async () => {
  const { clerk } = await assemble()
  const doc = buildCatalogDocument(clerk)
  assert.deepEqual(doc.commands, visibleCatalogMeta(clerk))
})

test('viewRevision: same view ⇒ same revision (identity not hashed); different permissions ⇒ different', async () => {
  const { clerk, clerk2, boss } = await assemble()
  assert.equal(viewRevisionOf(clerk), viewRevisionOf(clerk2), 'two clerks share the view revision — the identity itself is not hashed')
  assert.notEqual(viewRevisionOf(clerk), viewRevisionOf(boss))
  assert.notEqual(viewRevisionOf(clerk), viewRevisionOf(null))
  // every document consumer sees the same value through the builder
  assert.equal(buildCatalogDocument(clerk).viewRevision, viewRevisionOf(clerk))
})

test('catalogStatus: the cheap reconnect comparison — versions, both revisions, no content', async () => {
  const { clerk } = await assemble()
  const status = catalogStatus(clerk)
  assert.equal(status.protocolVersion, PROTOCOL_VERSION)
  assert.equal(status.catalogRevision, catalogRevisionOf())
  assert.equal(status.viewRevision, viewRevisionOf(clerk))
  assert.equal((status as { version?: string }).version, undefined, 'no release registered — the app-declared version stays absent rather than invented')
})
