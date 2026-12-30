/**
 * Operation-ledger capability tests — the port's optional extension, proven against the real engine.
 * The kernel's own undo tests drive the full flow on this engine too; here what needs
 * proving is THIS engine's side of the contract: the envelope persists beside the payload, the
 * event-format version lands in its column, exact lookups (by sequence, by operation, by undo link)
 * answer, legacy databases migrate open-in-place, and read snapshots join the serialized lane
 * (never a nested BEGIN inside a caller's transaction). The domain-ledger read lane (the base
 * port's seq·latest·after lookups behind the kernel's domain ledger read path) is proven here too.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sqliteStorage } from '../src/index.js'
import type { EventOperationMeta } from '@sudoke/kernel'

const event = (type: string, id: string) => ({ type, aggregate_type: 'item', aggregate_id: id, payload: { id } })
const envelope = (operationId: string, extra: Partial<EventOperationMeta> = {}): EventOperationMeta => ({
  operationId,
  commandName: 'item.create',
  ...extra,
})

test('the capability is present and the envelope round-trips beside the payload', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-op-'))
  const port = sqliteStorage({ dataDir })
  try {
    assert.ok(port.operationLedger, 'the shipped engine serves the operation-ledger capability')
    const meta: EventOperationMeta = {
      operationId: 'op-1',
      commandName: 'item.create',
      commandVersion: '1.0.0',
      eventVersion: 2,
    }
    const seq = await port.operationLedger.appendDomainRowWithMeta(event('item.created', 'x1'), '2026-01-01T00:00:00Z', meta)
    const row = await port.domainEventRowBySeq(seq)
    assert.ok(row, 'the exact row is found by sequence')
    assert.equal(row!.meta && JSON.parse(row!.meta).operationId, 'op-1')
    assert.equal(row!.version, 2, 'the event format version is persisted in its column, not only in the envelope')
    // the legacy append path stays meta-free — pre-envelope rows must remain distinguishable
    const legacySeq = await port.appendDomainRow(event('item.created', 'x2'), '2026-01-01T00:00:01Z')
    const legacy = await port.domainEventRowBySeq(legacySeq)
    assert.equal(legacy!.meta, undefined)
    assert.equal(legacy!.version, 1)
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('eventsOfOperation returns the atomic grouping in order; compensationsOf finds undo links', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-op-'))
  const port = sqliteStorage({ dataDir })
  try {
    const op = port.operationLedger!
    await op.appendDomainRowWithMeta(event('item.created', 'a'), '2026-01-01T00:00:00Z', envelope('op-A'))
    await op.appendDomainRowWithMeta(event('item.noted', 'a'), '2026-01-01T00:00:01Z', envelope('op-A'))
    await op.appendDomainRowWithMeta(event('item.created', 'b'), '2026-01-01T00:00:02Z', envelope('op-B'))
    const groupA = await op.eventsOfOperation('op-A')
    assert.deepEqual(groupA.map((r) => r.type), ['item.created', 'item.noted'], 'one operation = its events in sequence order')
    assert.equal((await op.eventsOfOperation('op-B')).length, 1)
    await op.appendDomainRowWithMeta(event('item.undone', 'a'), '2026-01-01T00:00:03Z', {
      ...envelope('op-C'),
      undoOfOperationId: 'op-A',
    })
    const comps = await op.compensationsOf('op-A')
    assert.equal(comps.length, 1, 'the compensation link is queryable — the duplicate-compensation guard')
    assert.deepEqual(await op.compensationsOf('op-B'), [], 'no compensation, no hit')
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a legacy database migrates open-in-place — the meta column and its indexes are added, old rows intact', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-op-'))
  // hand-build the PRE-envelope schema, exactly as an older deployment's file looks
  const legacy = new DatabaseSync(join(dataDir, 'pm.sqlite'))
  legacy.exec(`
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      kind TEXT NOT NULL,
      type TEXT NOT NULL,
      aggregate_type TEXT,
      aggregate_id TEXT,
      payload TEXT NOT NULL
    );
  `)
  legacy
    .prepare(`INSERT INTO events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES (?, 'domain', 'item.created', 'item', 'old-1', '{}')`)
    .run('2025-12-31T00:00:00Z')
  legacy.close()

  const port = sqliteStorage({ dataDir })
  try {
    const rows = await port.domainRows()
    assert.equal(rows.length, 1, 'the legacy row survives the migration untouched')
    assert.equal(rows[0].meta, undefined)
    const op = port.operationLedger!
    const seq = await op.appendDomainRowWithMeta(event('item.created', 'new-1'), '2026-01-01T00:00:00Z', envelope('op-N'))
    const row = await port.domainEventRowBySeq(seq)
    assert.equal(row!.meta && JSON.parse(row!.meta).operationId, 'op-N', 'new envelope rows work on the migrated file')
    assert.deepEqual(await op.eventsOfOperation('op-N'), [row!])
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('readSnapshot returns the closure value and nests cleanly inside a caller transaction', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-op-'))
  const port = sqliteStorage({ dataDir })
  try {
    const seen = await port.operationLedger!.readSnapshot(async () => {
      await port.appendDomainRow(event('item.created', 's1'), '2026-01-01T00:00:00Z')
      return (await port.domainRows()).length
    })
    assert.equal(seen, 1, 'the snapshot observes the writes committed inside it')
    // inside the caller's write transaction the snapshot defers to it — never a nested BEGIN
    const nested = await port.immediate(async () => port.operationLedger!.readSnapshot(async () => 42))
    assert.equal(nested, 42)
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the domain-ledger read lane serves the three domain lookups (seq·latest·after with filters)', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-op-'))
  const port = sqliteStorage({ dataDir })
  try {
    const op = port.operationLedger!
    const s1 = await op.appendDomainRowWithMeta(event('item.created', 'a'), '2026-01-01T00:00:00Z', envelope('op-A'))
    const s2 = await op.appendDomainRowWithMeta(event('item.renamed', 'b'), '2026-01-01T00:00:01Z', envelope('op-B'))
    const s3 = await op.appendDomainRowWithMeta(event('item.created', 'b'), '2026-01-01T00:00:02Z', envelope('op-B'))
    await port.appendAuditRow('{}') // an audit row shares the sequence space — never a domain event
    // by sequence — domain rows only; the audit row's seq answers undefined
    const bySeq = await port.domainEventRowBySeq(s3)
    assert.equal(bySeq!.type, 'item.created')
    const auditSeq = (await port.ledgerRows(0, 1, false))[0].seq
    assert.equal(await port.domainEventRowBySeq(auditSeq), undefined, 'audit rows are never domain events')
    assert.equal(await port.domainEventRowBySeq(99999), undefined)
    // latest of one type on one aggregate — unbounded, newest wins
    const latest = await port.latestDomainEventRow('item.created', 'b')
    assert.equal(latest!.seq, s3)
    assert.equal(await port.latestDomainEventRow('item.created', 'no-such-aggregate'), undefined)
    // strictly after, filtered by exact type list AND aggregate id list, ascending
    assert.deepEqual(
      (await port.domainEventRowsAfter(s1, { aggregateIds: ['b'] })).map((r) => r.seq),
      [s2, s3],
      "only b's rows answer; the anchor seq itself is excluded (strictly after)",
    )
    assert.deepEqual(
      (await port.domainEventRowsAfter(0, { types: ['item.renamed'] })).map((r) => r.type),
      ['item.renamed'],
    )
    assert.deepEqual((await port.domainEventRowsAfter(0, {})).map((r) => r.seq), [s1, s2, s3], 'no filter = every domain row, audit excluded')
    assert.deepEqual((await port.domainEventRowsAfter(0, { limit: 2 })).map((r) => r.seq), [s1, s2], 'an explicit limit pages; there is no default')
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('the domain-ledger read lane sees the caller point in time — own uncommitted writes in a transaction, one snapshot in readSnapshot', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-infra-op-'))
  const port = sqliteStorage({ dataDir })
  try {
    await port.appendDomainRow(event('item.created', 'a'), '2026-01-01T00:00:00Z') // the committed state: one row
    // inside a write transaction the lane reads the caller own uncommitted append; the rollback proves
    // it was never visible anywhere else
    await assert.rejects(
      () =>
        port.immediate(async () => {
          await port.appendDomainRow(event('item.created', 'b'), '2026-01-01T00:00:01Z') // uncommitted
          const during = (await port.domainEventRowsAfter(0, {})).length
          throw new Error(`saw-${during}`)
        }),
      /saw-2/,
      'the transaction observes its own write through the read lane',
    )
    assert.equal((await port.domainEventRowsAfter(0, {})).length, 1, 'the rolled-back write is gone outside the transaction')
    // a read snapshot serves one point in time for the whole closure
    const snap = await port.operationLedger!.readSnapshot(async () => {
      const first = (await port.domainEventRowsAfter(0, {})).length
      await port.appendDomainRow(event('item.created', 'c'), '2026-01-01T00:00:02Z') // committed inside the snapshot
      return { first, second: (await port.domainEventRowsAfter(0, {})).length }
    })
    assert.deepEqual(snap, { first: 1, second: 2 }, 'writes committed inside the snapshot become visible to later reads in the SAME closure')
  } finally {
    port.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
