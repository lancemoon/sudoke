/**
 * Contract checking — exact-revision writes, the replay-first ordering that protects
 * stored successes across schema changes, contract identity inside the idempotency hash, removed
 * commands answered from stored provenance, and batch-wide contract verification. Compat mode keeps
 * the historical behavior: contracts are stripped and never demanded, meta still rides responses.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  commandRevisionOf,
  executeBatch,
  executeCommand,
  registerStorage,
  resetKernelForTests,
} from '../src/index.js'
import type { Identity } from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'

const contractOf = (name: string) => ({
  commandVersion: '1.0.0',
  commandRevision: commandRevisionOf(name) ?? '',
  protocolVersion: PROTOCOL_VERSION,
})
const staleContract = (name: string) => ({ ...contractOf(name), commandRevision: 'r2:' + '0'.repeat(64) })

const domainCount = async (f: UndoFixture) => (await f.storage.domainRows()).length

test('the exact contract passes; missing·malformed·stale are refused BEFORE execution', async () => {
  const f = await assembleUndoDomain()
  const before = await domainCount(f)
  const ok = await executeCommand('item.create', { name: 'x', contract: contractOf('item.create') }, f.identity)
  assert.ok(ok.ok)
  assert.equal(ok.meta!.commandVersion, '1.0.0')

  const missing = await executeCommand('item.create', { name: 'x' }, f.identity)
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'gate.contract_required')

  const malformed = await executeCommand('item.create', { name: 'x', contract: { commandVersion: '1.0.0' } }, f.identity)
  assert.equal((malformed as { code?: string }).code, 'gate.contract_required')

  const stale = await executeCommand('item.create', { name: 'x', contract: staleContract('item.create') }, f.identity)
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 'gate.contract_changed')
  assert.equal(stale.recovery?.action, 'refresh')

  const wrongProtocol = await executeCommand('item.create', { name: 'x', contract: { ...contractOf('item.create'), protocolVersion: '0.0.9' } }, f.identity)
  assert.equal((wrongProtocol as { code?: string }).code, 'gate.contract_changed')

  assert.equal(await domainCount(f), before + 1, 'only the correctly contracted write executed')
  f.storage.close()
})

test('only the called command\'s revision matters — other commands changing never refuses', async () => {
  const f1 = await assembleUndoDomain()
  const renameRevision = commandRevisionOf('item.rename')
  f1.storage.close()
  // a different assembly omitting an unrelated command — item.rename's contract content is unchanged
  const f2 = await assembleUndoDomain({ omit: ['item.note'] })
  assert.equal(commandRevisionOf('item.rename'), renameRevision, 'an unrelated command disappearing does not move this revision')
  const res = await executeCommand('item.rename', { id: 'any', toName: 'B', contract: { ...contractOf('item.rename') } }, f2.identity)
  assert.notEqual((res as { code?: string }).code, 'gate.contract_changed') // refused later by the precondition (no such item) — the contract check passed
  assert.equal((res as { code?: string }).code, 'item.not_found')
  f2.storage.close()
})

test('replay-first ordering: a stored success returns even when the current schema broke, under the same contract', async () => {
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const sent = { name: 'kept', requestKey: 'replay-1', contract: contractOf('item.create') }
  const first = await executeCommand('item.create', sent, f1.identity)
  assert.ok(first.ok)

  // a BREAKING change: a required field is added — the old input no longer parses
  const f2 = await assembleUndoDomain({ storage, createInput: z.object({ name: z.string().min(1), code: z.string().min(1) }).strict() })
  const replay = await executeCommand('item.create', sent, f2.identity)
  assert.ok(replay.ok, 'the stored success returns — the current schema never re-judges a committed result')
  assert.equal(replay.replayed, true)
  assert.equal(replay.meta!.commandRevision, commandRevisionOf('item.create'), 'meta states what is CURRENT — not what produced the stored result')

  // the same key with a NEW contract is an input conflict, never a replay
  const conflict = await executeCommand('item.create', { ...sent, contract: contractOf('item.create') }, f2.identity)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'gate.idempotency_key_conflict')

  // the same key without any contract is contract_required — no bypass through omission
  const bare = await executeCommand('item.create', { name: 'kept', requestKey: 'replay-1' }, f2.identity)
  assert.equal((bare as { code?: string }).code, 'gate.contract_required')
  storage.close()
})

test('removed commands: a stored resend returns safely from provenance; anything less is the clear refusal', async () => {
  const storage = sqliteOperationStorage()
  const f1 = await assembleUndoDomain({ storage })
  const sent = { name: 'gone', requestKey: 'gone-1', contract: contractOf('item.create') }
  assert.ok((await executeCommand('item.create', sent, f1.identity)).ok)

  const f2 = await assembleUndoDomain({ storage, omit: ['item.create'] })
  const replay = await executeCommand('item.create', sent, f2.identity)
  assert.ok(replay.ok, 'same subject, same key, same hashed request — the stored result returns, never runs as new work')
  assert.equal(replay.replayed, true)

  const unknown = await executeCommand('item.create', { name: 'gone', requestKey: 'never-stored', contract: contractOf('item.create') }, f2.identity)
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'gate.unknown_command')
  storage.close()
})

test('batch: one stale item contract refuses the WHOLE batch before execution; the key hash covers contracts', async () => {
  const f = await assembleUndoDomain()
  const before = await domainCount(f)
  const staleBatch = await executeBatch(
    [
      { name: 'item.create', input: { name: 'a', contract: contractOf('item.create') } },
      { name: 'item.create', input: { name: 'b', contract: staleContract('item.create') } },
    ],
    f.identity,
    'batch-stale',
  )
  assert.equal(staleBatch.ok, false)
  assert.equal(staleBatch.code, 'gate.contract_changed')
  assert.equal(staleBatch.index, 1)
  assert.equal(await domainCount(f), before, 'the whole batch is unexecuted')

  const good = await executeBatch(
    [
      { name: 'item.create', input: { name: 'a', contract: contractOf('item.create') } },
      { name: 'item.create', input: { name: 'b', contract: contractOf('item.create') } },
    ],
    f.identity,
    'batch-good',
  )
  assert.ok(good.ok)
  assert.equal(good.meta!.catalogRevision, (good as { meta: { catalogRevision: string } }).meta.catalogRevision)

  // resend with one item's contract changed — the batch key hash covers the contracts as sent
  const conflict = await executeBatch(
    [
      { name: 'item.create', input: { name: 'a', contract: contractOf('item.create') } },
      { name: 'item.create', input: { name: 'b', contract: { ...contractOf('item.create'), commandRevision: 'r1:' + 'f'.repeat(64) } } },
    ],
    f.identity,
    'batch-good',
  )
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'gate.idempotency_key_conflict')
  f.storage.close()
})

