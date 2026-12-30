/**
 * Release manifest tests — the pure validator (change records, MAJOR discipline, structural breaking
 * detection over shape trees) and the runtime catalogChanges answers (upToDate, permission-filtered
 * change lists, fullRefreshRequired for unknown revisions, tombstones without hidden-command leaks).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  catalogChanges,
  catalogRevisionOf,
  registerCatalogRelease,
  registerCommand,
  registerErrorCodes,
  registerRoles,
  registerStorage,
  resetKernelForTests,
  sealRegistries,
  structuralBreakingChanges,
  validateReleaseManifest,
  type CatalogReleaseManifest,
} from '../src/index.js'
import type { Identity } from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

// ——— the pure validator ———

const shapeOfStringField = (required: boolean, checks: unknown[] = []) => ({
  object: { unknownKeys: 'strip', fields: { name: { required, shape: { string: { checks } } } } },
})

test('validator: a consistent release passes — additions, compatible changes, declared breaks with MAJOR+migration', () => {
  const prev: CatalogReleaseManifest = {
    catalogVersion: '1.0.0',
    commands: [{ name: 'item.rename', version: '1.0.0', revision: 'r1:aaa', shape: shapeOfStringField(true) }],
  }
  const curr: CatalogReleaseManifest = {
    catalogVersion: '2.0.0',
    changes: [
      { name: 'item.rename', fromVersion: '1.0.0', toVersion: '2.0.0', compatibility: 'breaking', summary: 'name is now required', migration: 'always send name' },
      { name: 'item.create', toVersion: '1.1.0', compatibility: 'compatible', summary: 'optional description added' },
    ],
    commands: [
      { name: 'item.rename', version: '2.0.0', revision: 'r1:bbb', shape: shapeOfStringField(true, [{ code: 'min', value: 1 }]) },
      { name: 'item.create', version: '1.1.0', revision: 'r1:ccc' },
    ],
  }
  assert.deepEqual(validateReleaseManifest(prev, curr), [])
})

test('validator: a changed contract without a change record fails; version movement without a record fails', () => {
  const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'item.rename', version: '1.0.0', revision: 'r1:aaa' }] }
  assert.ok(validateReleaseManifest(prev, { catalogVersion: '1.1.0', commands: [{ name: 'item.rename', version: '1.0.0', revision: 'r1:bbb' }] }).some((e) => /changed contract without a change record/.test(e)))
  assert.ok(validateReleaseManifest(prev, { catalogVersion: '1.1.0', commands: [{ name: 'item.rename', version: '1.1.0', revision: 'r1:aaa' }] }).some((e) => /version moved without a change record/.test(e)))
})

test('validator: structurally identifiable breaks without a MAJOR bump fail — and a record claiming compatibility while breaking fails', () => {
  const prev: CatalogReleaseManifest = {
    catalogVersion: '1.2.0',
    commands: [{ name: 'item.rename', version: '1.2.0', revision: 'r1:aaa', shape: shapeOfStringField(false) }],
  }
  const bumped = (record: unknown, toVersion: string, shape: unknown): CatalogReleaseManifest => ({
    catalogVersion: '1.3.0',
    changes: [record as never],
    commands: [{ name: 'item.rename', version: toVersion, revision: 'r1:bbb', shape }],
  })
  // optional → required is breaking; a MINOR bump cannot carry it
  const minor = bumped({ name: 'item.rename', fromVersion: '1.2.0', toVersion: '1.3.0', compatibility: 'breaking', summary: 'required now', migration: 'send name' }, '1.3.0', shapeOfStringField(true))
  assert.ok(validateReleaseManifest(prev, minor).some((e) => /without a MAJOR bump/.test(e)))
  // a record claiming compatibility while the structure broke
  const lying = bumped({ name: 'item.rename', fromVersion: '1.2.0', toVersion: '2.0.0', compatibility: 'compatible', summary: 'just a tweak' }, '2.0.0', shapeOfStringField(true))
  assert.ok(validateReleaseManifest(prev, lying).some((e) => /claims compatibility but the structure broke/.test(e)))
  // a field removed is breaking
  assert.ok(structuralBreakingChanges(shapeOfStringField(true), { object: { unknownKeys: 'strip', fields: {} } }).some((e) => /field removed/.test(e)))
  // an enum value removed is breaking
  const enumShape = { enum: ['a', 'b'] }
  assert.ok(structuralBreakingChanges(enumShape, { enum: ['a'] }).some((e) => /enum value removed/.test(e)))
})

test('validator: removals demand a breaking record with a replacement or migration; hygiene rules hold', () => {
  const prev: CatalogReleaseManifest = { catalogVersion: '1.0.0', commands: [{ name: 'item.old', version: '1.0.0', revision: 'r1:aaa' }] }
  assert.ok(validateReleaseManifest(prev, { catalogVersion: '2.0.0', commands: [] }).some((e) => /removed without a change record/.test(e)))
  assert.ok(
    validateReleaseManifest(prev, {
      catalogVersion: '2.0.0',
      changes: [{ name: 'item.old', fromVersion: '1.0.0', toVersion: '1.1.0', compatibility: 'compatible', summary: 'gone' }],
      commands: [],
    }).some((e) => /removal.*not marked breaking|not marked breaking/.test(e)),
  )
  // record hygiene: summary required, breaking requires migration, version must move forward
  assert.ok(validateReleaseManifest(null, { catalogVersion: '1.0.0', changes: [{ name: 'x' }] }).some((e) => /summary is required/.test(e)))
  assert.ok(
    validateReleaseManifest(null, {
      catalogVersion: '1.0.0',
      changes: [{ name: 'x', fromVersion: '1.0.0', toVersion: '2.0.0', compatibility: 'breaking', summary: 's' }],
    }).some((e) => /requires a migration note/.test(e)),
  )
  assert.ok(
    validateReleaseManifest({ catalogVersion: '2.0.0' }, { catalogVersion: '2.0.0' }).some((e) => /did not move forward/.test(e)),
  )
})

// ——— catalogChanges at runtime ———

async function assembleWithRelease() {
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerAccounts()
  registerRoles(['clerk', 'outsider'])
  registerErrorCodes({ 'a.denied': { description: 'Denied', recovery: 'stop' } })
  registerCommand({
    name: 'a.clerkOnly',
    description: 'Visible to clerks only',
    example: 'a.clerkOnly',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  registerCommand({
    name: 'a.everyone',
    description: 'Visible to everyone',
    example: 'a.everyone',
    allowedRoles: ['clerk', 'outsider'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({}),
    output: z.null(),
    execute: async () => ({ events: [], result: null }),
  })
  registerCatalogRelease({
    catalogVersion: '2.0.0',
    previousRevisions: ['r2:old-known'] /* of this scheme: one of r1 is always answered with a full refresh (fingerprint-repair) */,
    changes: [
      { name: 'a.everyone', fromVersion: '1.0.0', toVersion: '1.1.0', compatibility: 'compatible', summary: 'description clarified' },
      { name: 'a.clerkOnly', fromVersion: '1.0.0', toVersion: '2.0.0', compatibility: 'breaking', summary: 'input narrowed', migration: 'send the narrower input', roles: ['clerk'] },
      { name: 'a.removed', compatibility: 'breaking', summary: 'replaced by a.everyone', replacement: 'a.everyone' },
    ],
  })
  sealRegistries()
  const clerkId = await ensureUser('c@t.dev', 'C', 'clerk')
  const outsiderId = await ensureUser('o@t.dev', 'O', 'outsider')
  return {
    clerk: { userId: clerkId, name: 'C', role: 'clerk', scopes: ['*'] } as Identity,
    outsider: { userId: outsiderId, name: 'O', role: 'outsider', scopes: ['*'] } as Identity,
  }
}

test('catalogChanges: upToDate for the current revision; fullRefreshRequired for unknown ones; the diff is an optimization', async () => {
  const { clerk } = await assembleWithRelease()
  const current = catalogRevisionOf()
  assert.equal((catalogChanges({ since: current }, clerk) as { upToDate: true }).upToDate, true)
  const unknown = catalogChanges({ since: 'r2:never-seen' }, clerk) as { fullRefreshRequired: true }
  assert.equal(unknown.fullRefreshRequired, true)
})

test('catalogChanges: permission-filtered change lists — hidden commands never confirmed, tombstones pass, declared roles gate', async () => {
  const { clerk, outsider } = await assembleWithRelease()
  const forClerk = catalogChanges({ since: 'r2:old-known' }, clerk) as { changes: Array<{ name?: string }> }
  assert.deepEqual(
    forClerk.changes.map((c) => c.name).sort(),
    ['a.clerkOnly', 'a.everyone', 'a.removed'],
  )
  // the outsider neither sees the hidden command's record (its roles gate excludes them anyway) nor
  // gets any confirmation that a.clerkOnly exists — the record naming it is withheld entirely
  const forOutsider = catalogChanges({ since: 'r2:old-known' }, outsider) as { changes: Array<{ name?: string }> }
  assert.deepEqual(
    forOutsider.changes.map((c) => c.name).sort(),
    ['a.everyone', 'a.removed'],
  )
  assert.ok(!JSON.stringify(forOutsider).includes('a.clerkOnly'), 'a hidden command\'s existence is not confirmed through the change list')
  // unauthenticated callers get no change records at all
  const anonymous = catalogChanges({ since: 'r2:old-known' }, null) as { changes?: unknown[] }
  assert.deepEqual(anonymous.changes ?? [], [])
})
