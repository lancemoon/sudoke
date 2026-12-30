/**
 * Domain ledger read path — the kernel's sanctioned lane for command·undo handlers reading past
 * domain events (readDomainEvent·readLatestDomainEvent·readDomainEventsAfter). What needs proving
 * at the KERNEL level (engine-side routing is proven in the infra suites): the exact-row lookup with
 * the loud type check, the unbounded latest lookup, strict-after with exact filters and NO default
 * truncation, the payload standard (raw for domain logic — the exact opposite of readLedger's masked
 * display lane), and the eventVersion precedence the row shape shares with replay and the undo source.
 * The undo fixture's planner reads "related changes after the original" through this same lane
 * (undo-fixture.ts countLater), so every undo test already exercises it inside preview read
 * snapshots and execution transactions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  commandRevisionOf,
  executeCommand,
  previewUndo,
  PROTOCOL_VERSION,
  readDomainEvent,
  readDomainEventsAfter,
  readLatestDomainEvent,
  readLedger,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { assembleUndoDomain, type UndoFixture } from './undo-fixture.js'

/** The fixture commands declare version 1.0.0 — build the contract meta the gate demands */
const run = (f: UndoFixture, name: string, input: Record<string, unknown>) =>
  executeCommand(
    name,
    { ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION } },
    f.identity,
  )

test('readDomainEvent — exact row, parsed payload, loud type check, audit rows never answer', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  try {
    const created = (await run(f, 'item.create', { name: 'Alpha' })) as { result: { id: string } }
    const id = created.result.id
    const renamed = await run(f, 'item.rename', { id, toName: 'Beta' })
    void renamed
    const rows = await readDomainEventsAfter(0, { aggregateIds: [id], types: ['item.renamed'] })
    assert.equal(rows.length, 1)
    const seq = rows[0].seq
    // the exact row — payload parsed, aggregate fields in the public shape
    const row = (await readDomainEvent(seq))!
    assert.equal(row.type, 'item.renamed')
    assert.equal(row.aggregateType, 'item')
    assert.equal(row.aggregateId, id)
    assert.deepEqual(row.payload, { id, fromName: 'Alpha', toName: 'Beta' })
    // the type check: a matching expectation passes, a wrong one is a LOUD defect
    assert.equal((await readDomainEvent(seq, 'item.renamed'))!.seq, seq)
    await assert.rejects(() => readDomainEvent(seq, 'item.created'), /holds 'item\.renamed', not the expected 'item\.created'/)
    // audit rows and missing sequences answer undefined — never an error, never a substitute
    const auditSeq = (await readLedger({ limit: 5, ascending: false })).find((r) => r.kind === 'audit')!.seq
    assert.equal(await readDomainEvent(auditSeq), undefined, 'an audit row is not a domain event')
    assert.equal(await readDomainEvent(999999), undefined)
  } finally {
    storage.close()
  }
})

test('readLatestDomainEvent — the newest of one type on one aggregate, unbounded', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  try {
    const created = (await run(f, 'item.create', { name: 'Alpha' })) as { result: { id: string } }
    const id = created.result.id
    await run(f, 'item.rename', { id, toName: 'Beta' })
    await run(f, 'item.rename', { id, toName: 'Gamma' })
    const latest = (await readLatestDomainEvent('item.renamed', id))!
    assert.deepEqual(latest.payload, { id, fromName: 'Beta', toName: 'Gamma' })
    assert.equal(await readLatestDomainEvent('item.renamed', 'no-such-aggregate'), undefined)
    // a seq-BOUNDED read is a different contract — that one stays with eventPayloadBefore (projectors)
  } finally {
    storage.close()
  }
})

test('readDomainEventsAfter — strictly after, exact filters, no default truncation', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  try {
    const a = ((await run(f, 'item.create', { name: 'A' })) as { result: { id: string } }).result.id
    const b = ((await run(f, 'item.create', { name: 'B' })) as { result: { id: string } }).result.id
    const seqA = (await readDomainEventsAfter(0, { aggregateIds: [a] }))[0].seq
    await run(f, 'item.rename', { id: a, toName: 'A2' })
    await run(f, 'item.rename', { id: b, toName: 'B2' })
    // aggregate filter — only a's later events, the anchor itself excluded
    assert.deepEqual(
      (await readDomainEventsAfter(seqA, { aggregateIds: [a] })).map((r) => r.type),
      ['item.renamed'],
    )
    // type filter across aggregates
    assert.deepEqual(
      (await readDomainEventsAfter(seqA, { types: ['item.renamed'], aggregateIds: [a, b] })).map((r) => r.aggregateId).sort(),
      [a, b].sort(),
    )
    // unfiltered — every domain row after the anchor, ascending, audit rows excluded
    const all = await readDomainEventsAfter(seqA, {})
    assert.deepEqual(all.map((r) => r.seq), [...all.map((r) => r.seq)].sort((x, y) => x - y))
    assert.ok(all.every((r) => r.seq > seqA))
    assert.equal(all.length, 3, "b's create sits after the anchor too — b's create, both renames; no default limit truncated the set")
    assert.equal((await readDomainEventsAfter(seqA, {})).length, all.length, 'no silent truncation between calls')
    // an explicit limit pages (an incremental consumer's tool, never a judgment bound)
    assert.equal((await readDomainEventsAfter(seqA, { limit: 1 })).length, 1)
    // an empty filter list means no filter on that dimension — documented, normalized kernel-side
    assert.deepEqual(
      (await readDomainEventsAfter(seqA, { types: [] })).map((r) => r.type),
      (await readDomainEventsAfter(seqA, {})).map((r) => r.type),
    )
  } finally {
    storage.close()
  }
})

test('payload standard — the domain lane returns payloads RAW; readLedger stays the masked display lane', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  try {
    // a hand-inserted legacy row carrying a password-named key — the two lanes must disagree on masking
    const seq = storage.insertLegacyDomainRow('item.legacy', 'item', 'x-1', JSON.stringify({ id: 'x-1', password: 'RAW-TEST-SECRET' }))
    const domain = (await readDomainEvent(seq))!
    assert.deepEqual(domain.payload, { id: 'x-1', password: 'RAW-TEST-SECRET' }, 'domain logic sees the payload as recorded — same standard as eventPayloadBefore')
    const display = (await readLedger({ after: seq - 1, limit: 1 }))[0]
    assert.equal(display.kind, 'domain')
    assert.deepEqual(display.payload, { id: 'x-1' }, 'the display lane masks the same row — surfaces read through readLedger, never the domain lane')
  } finally {
    storage.close()
  }
})

test('eventVersion precedence on the read rows — envelope first, then the version column (same rule as replay and the undo source)', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  try {
    const created = (await run(f, 'item.create', { name: 'A' })) as { result: { id: string } }
    await run(f, 'item.note', { id: created.result.id, note: 'n1' }) // item.noted is registered as event format version 2
    const noted = (await readLatestDomainEvent('item.noted', created.result.id))!
    assert.equal(noted.eventVersion, 2, 'the envelope value wins')
    // strip the envelope — the row's own version column answers (the legacy fallback)
    storage.raw.prepare('UPDATE events SET meta = NULL WHERE seq = ?').run(noted.seq)
    const fallback = (await readDomainEvent(noted.seq))!
    assert.equal(fallback.eventVersion, 2, 'the version column answers when the envelope is absent')
    // a legacy row (no envelope, column at its default) resolves to format version 1 — engines carry
    // the column NOT NULL DEFAULT 1, so "neither source" materializes as the default, never a guess
    storage.raw.prepare('UPDATE events SET version = 1, meta = NULL WHERE seq = ?').run(noted.seq)
    const legacy = (await readDomainEvent(noted.seq))!
    assert.deepEqual([legacy.recordedVersion, legacy.eventVersion], [1, 2], 'a legacy row resolves to format version 1, and is read in the present one')
  } finally {
    storage.close()
  }
})

test('the undo planner reads related changes through the domain lane — inside the preview snapshot and the execution transaction', async () => {
  const storage = sqliteOperationStorage()
  const f = await assembleUndoDomain({ storage })
  try {
    const created = (await run(f, 'item.create', { name: 'Alpha' })) as { result: { id: string } }
    const id = created.result.id
    const first = await run(f, 'item.rename', { id, toName: 'Beta' })
    void first
    const seq = (await readDomainEventsAfter(0, { aggregateIds: [id], types: ['item.renamed'] }))[0].seq
    // preview plans through the lane (readSnapshot) — the source is compensable
    const preview = await previewUndo({ sourceSeq: seq }, f.identity)
    assert.equal((preview as { status?: string }).status, 'available')
    // a later rename exists → the lane must inform the planner → blocked (sequence decides, not the value)
    await run(f, 'item.rename', { id, toName: 'Gamma' })
    const blocked = await previewUndo({ sourceSeq: seq }, f.identity)
    assert.equal((blocked as { status?: string }).status, 'blocked')
    assert.equal((blocked as { blockers: Array<{ code?: string }> }).blockers[0]?.code, 'item.later_rename')
  } finally {
    storage.close()
  }
})
