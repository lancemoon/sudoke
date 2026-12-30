/**
 * Published-contract regressions — the catalog document, the machine-readable contract, viewRevision and protocol
 * sealing. Those of the MCP transport layer (normalization exactly once, replay through the SDK) are in packages/mcp.
 * Migrated from review-regressions.test.ts (review rounds P1–REX1); titles keep their review IDs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  registerCommand,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
  viewRevisionOf,
} from '../src/index.js'
import type { Identity } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { assembleUndoDomain } from './undo-fixture.js'
import { ensureUser, registerAccounts } from './accounts.js'

test('P2-6: viewRevision moves with the assignment scopes (same role)', async () => {
  const f = await assembleUndoDomain()
  const base: Identity = { ...f.identity, scopes: ['client:1'] }
  assert.equal(viewRevisionOf(base), viewRevisionOf({ ...f.identity, scopes: ['client:1'] }), 'same perspective ⇒ same revision')
  assert.notEqual(viewRevisionOf(base), viewRevisionOf({ ...f.identity, scopes: ['client:2'] }), 'a scope change re-decides target-policy commands — the view moved')
  assert.notEqual(viewRevisionOf(base), viewRevisionOf({ ...f.identity, scopes: ['client:2', 'client:3'] }))
  f.storage.close()
})

test('C-F11 strict: a malformed query version fails the assembly', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  resetKernelForTests()
  registerStorage(sqliteOperationStorage())
  registerAccounts()
  const k = await import('../src/index.js')
  registerRoles(['clerk'])
  registerEventContracts({ 'x.done': z.strictObject({}) })
  k.registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerCommand({
    name: 'x.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.null(),
    execute: async () => ({ events: [{ type: 'x.done', aggregate_type: 'x', aggregate_id: '1', payload: {} }], result: null }),
  })
  registerUndoPolicies({ 'x.done': { kind: 'unavailable', code: 'x.no', reason: 'never', mayRead: async () => {} } })
  registerQuery({ name: 'x.list', description: 'x', callerScoped: false, version: 'not-semver', output: z.null(), handler: async () => null })
  await assert.rejects(async () => sealRegistries(), /valid semver query versions/)
})

test('C-F10 mutating the protocol array AFTER registration changes nothing — the preamble is sealed', async () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  const k = await import('../src/index.js')
  registerRoles(['clerk'])
  const mine: string[] = ['APP-LINE-ORIGINAL']
  const { registerAppProtocol } = await import('../src/protocol.js')
  registerAppProtocol(mine)
  k.completeAssembly()
  mine.push('APP-LINE-INJECTED-AFTER-SEAL')
  const { protocolPreamble: preamble } = await import('../src/protocol.js')
  assert.ok(preamble().includes('APP-LINE-ORIGINAL'))
  assert.ok(!preamble().includes('APP-LINE-INJECTED-AFTER-SEAL'), 'the caller array never stays aliased')
})

test('C-S02 success meta carries viewRevision, and the catalog document names the release field catalogVersion', async () => {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  const k = await import('../src/index.js')
  registerRoles(['clerk'])
  registerCommand({
    name: 'y.go', description: 'y', example: 'y', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({}).strict(), output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  k.registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  k.registerCatalogRelease({ catalogVersion: '2.3.0' })
  k.completeAssembly()
  const { executeCommand, commandRevisionOf, PROTOCOL_VERSION, buildCatalogDocument: doc2 } = await import('../src/index.js')
  const userId = await ensureUser('y@t.dev', 'Y', 'clerk')
  const res = await executeCommand('y.go', { contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('y.go') ?? '', protocolVersion: PROTOCOL_VERSION } }, { userId, name: 'Y', role: 'clerk', scopes: ['*'] })
  assert.equal(res.ok, true)
  assert.ok((res as { meta?: { viewRevision?: string } }).meta?.viewRevision, 'the protocol promises viewRevision on success meta')
  const doc = doc2({ userId, name: 'Y', role: 'clerk', scopes: ['*'] }) as { catalogVersion?: string; version?: string }
  assert.equal(doc.catalogVersion, '2.3.0')
  assert.equal(doc.version, undefined, 'the legacy alias is gone — one name everywhere')
})

test('C-F09 the catalog lists EVERY input field (null when undocumented) and the machine shape spells it', async () => {
  const { sqliteOperationStorage } = await import('./sqlite-operation-storage.js')
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  const { buildCatalogDocument } = await import('../src/index.js')
  const doc = buildCatalogDocument(f.identity) as { commands: Array<{ name: string; fields: Record<string, string | null> }> }
  const create = doc.commands.find((c) => c.name === 'item.create')!
  assert.ok('name' in create.fields, 'an undocumented field is still listed — it does not vanish from the catalog')
  assert.equal(create.fields.name, null)
  // the machine shape is what a surface publishes for one command — the same source as the fingerprint
  const { commandContractShape, lookupCommand } = await import('../src/index.js')
  const shape = commandContractShape(lookupCommand('item.create')!) as { input: { object?: { fields?: Record<string, unknown> } } }
  assert.ok(shape.input.object?.fields?.name, 'the machine shape spells the name field (type, required-ness, checks)')
  storage.close()
})

// ——— Round 6 (2026-11-13 re-review) — residual gaps of the same guarantees —
