/**
 * Operation-ledger capability on Postgres — the envelope column and everything that reads it.
 *
 * Regression suite for the double-encoded envelope (adapters up to 0.6.3 stored `meta` as a JSONB
 * string scalar): every `meta->>'…'` lookup matched nothing, so a multi-event operation was undone
 * PARTIALLY (only the anchor event) and the one-compensation guard never fired. What is pinned here:
 *  - port level: the stored envelope is a JSONB OBJECT; eventsOfOperation·compensationsOf answer
 *  - repair: rows written by an older adapter are unwrapped in place at boot
 *  - through the gate: undoing a two-event operation restores BOTH values, and the same source is
 *    `already_undone` afterwards
 *
 * Beside it, one more thing that has to hold in the stored rows of this engine: a field marked secret is in none of them.
 *
 * Same gating as the storage suite (pg-env.ts). This file uses its own advisory-lock key, so it
 * never queues behind the storage suite's lane-timing tests when the runner executes files in
 * parallel against one database.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeCommand,
  executeUndo,
  previewUndo,
  PROTOCOL_VERSION,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerFieldUndo,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
  secret,
} from '@sudoke/kernel'
import type { EventOperationMeta, Identity, UndoPreview } from '@sudoke/kernel'
import { postgresStorage } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL as URL } from './pg-env.js'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'

const LOCK_KEY = 0x53554f50 // 'SUOP' — this file's own write lane
const schemas: string[] = []
const admin = URL ? postgres(URL, { prepare: false, max: 2, onnotice: () => {} }) : null

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  if (!admin) return
  for (const s of schemas) await admin.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await admin.end({ timeout: 5 })
})

const freshSchema = () => {
  const S = `${BASE_SCHEMA}_op_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(S)
  return S
}
const portOn = (S: string) => postgresStorage({ url: URL!, schema: S, jwtSecret: 'pg-test-secret', lockKey: LOCK_KEY })

const event = (type: string, id: string) => ({ type, aggregate_type: 'item', aggregate_id: id, payload: { id } })
const envelope = (operationId: string, extra: Partial<EventOperationMeta> = {}): EventOperationMeta => ({
  operationId,
  commandName: 'item.create',
  ...extra,
})

maybe('the envelope is stored as a JSONB object — never a string scalar — and round-trips', async () => {
  const S = freshSchema()
  const port = portOn(S)
  try {
    const seq = await port.operationLedger!.appendDomainRowWithMeta(event('item.created', 'x1'), '2026-01-01T00:00:00Z', {
      operationId: 'op-1',
      commandName: 'item.create',
      commandVersion: '1.0.0',
      eventVersion: 2,
    })
    const stored = (await admin!.unsafe(`SELECT jsonb_typeof(meta) AS t, meta->>'operationId' AS op, version FROM ${S}.events WHERE seq = $1`, [seq])) as Array<{
      t: string
      op: string | null
      version: number
    }>
    assert.equal(stored[0].t, 'object', 'a string scalar here means the envelope was encoded twice')
    assert.equal(stored[0].op, 'op-1', 'the JSON path operators reach the envelope fields')
    assert.equal(Number(stored[0].version), 2)
    const row = await port.domainEventRowBySeq(seq)
    assert.equal(JSON.parse(row!.meta!).operationId, 'op-1', 'the port still hands the envelope back as a JSON string')
    // the legacy append path stays meta-free — pre-envelope rows must remain distinguishable
    const legacySeq = await port.appendDomainRow(event('item.created', 'x2'), '2026-01-01T00:00:01Z')
    assert.equal((await port.domainEventRowBySeq(legacySeq))!.meta, undefined)
  } finally {
    port.close?.()
  }
})

maybe('eventsOfOperation returns the atomic grouping in order; compensationsOf finds undo links', async () => {
  const S = freshSchema()
  const port = portOn(S)
  try {
    const op = port.operationLedger!
    await op.appendDomainRowWithMeta(event('item.created', 'a'), '2026-01-01T00:00:00Z', envelope('op-A'))
    await op.appendDomainRowWithMeta(event('item.noted', 'a'), '2026-01-01T00:00:01Z', envelope('op-A'))
    await op.appendDomainRowWithMeta(event('item.created', 'b'), '2026-01-01T00:00:02Z', envelope('op-B'))
    const groupA = await op.eventsOfOperation('op-A')
    assert.deepEqual(groupA.map((r) => r.type), ['item.created', 'item.noted'], 'one operation = its events in sequence order')
    assert.equal((await op.eventsOfOperation('op-B')).length, 1)
    assert.deepEqual(await op.eventsOfOperation('op-none'), [])
    const undoSeq = await op.appendDomainRowWithMeta(event('item.undone', 'a'), '2026-01-01T00:00:03Z', {
      ...envelope('op-C'),
      undoOfOperationId: 'op-A',
    })
    assert.deepEqual(await op.compensationsOf('op-A'), [undoSeq], 'the compensation link is queryable — the duplicate-compensation guard')
    assert.deepEqual(await op.compensationsOf('op-B'), [], 'no compensation, no hit')
  } finally {
    port.close?.()
  }
})

maybe('boot repairs envelopes an older adapter double-encoded — string scalars become objects in place', async () => {
  const S = freshSchema()
  const first = portOn(S)
  let second: ReturnType<typeof postgresStorage> | undefined
  try {
    const op = first.operationLedger!
    const good = await op.appendDomainRowWithMeta(event('item.created', 'ok'), '2026-01-01T00:00:00Z', envelope('op-good'))
    // exactly what adapters up to 0.6.3 wrote: the serialized envelope stored as a JSONB string scalar
    const broken = ((await admin!.unsafe(
      `INSERT INTO ${S}.events (ts, kind, type, aggregate_type, aggregate_id, payload, meta) VALUES ('2026-01-01T00:00:01Z', 'domain', 'item.created', 'item', 'old', '{}', to_jsonb($1::text)) RETURNING seq`,
      [JSON.stringify(envelope('op-old'))],
    )) as Array<{ seq: number }>)[0].seq
    const typeOf = async (seq: number) =>
      String(((await admin!.unsafe(`SELECT jsonb_typeof(meta) AS t FROM ${S}.events WHERE seq = $1`, [seq])) as Array<{ t: string }>)[0].t)
    assert.equal(await typeOf(broken), 'string', 'the fixture reproduces the old on-disk shape')
    assert.deepEqual(await op.eventsOfOperation('op-old'), [], 'unrepaired, the lookup misses the row — the original defect')
    first.close?.()
    // …and what their databases look like: none of them recorded a generation of the DDL
    await admin!.unsafe(`COMMENT ON TABLE ${S}.events IS NULL`)
    // the next boot on the same schema runs the repair
    second = portOn(S)
    const repaired = await second.operationLedger!.eventsOfOperation('op-old')
    assert.deepEqual(repaired.map((r) => r.seq), [Number(broken)])
    assert.equal(await typeOf(broken), 'object')
    assert.equal(await typeOf(good), 'object', 'rows that were already objects are untouched')
    assert.equal((await second.operationLedger!.eventsOfOperation('op-good')).length, 1)
  } finally {
    first.close?.()
    second?.close?.()
  }
})

// ===== through the gate: a two-event operation and its undo =====

const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
const run = (name: string, input: Record<string, unknown>, identity: Identity) => executeCommand(name, { ...input, contract: contractOf(name) }, identity)

/** A domain whose item.update writes one event PER changed field — name and status together make a
 * two-event operation; the declared field undo compensates through item.update itself. */
async function assembleUndoDomain() {
  const S = freshSchema()
  resetKernelForTests()
  const port = portOn(S)
  registerStorage(port)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({
    'item.created': z.strictObject({ id: z.string(), name: z.string(), status: z.string() }),
    'item.name_changed': z.strictObject({ id: z.string(), from: z.string(), to: z.string() }),
    'item.status_changed': z.strictObject({ id: z.string(), from: z.string(), to: z.string() }),
  })
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerErrorCodes({
    'pg.undo_unavailable': { description: 'Creation is not undone in this suite', recovery: 'stop' },
    'pg.item_missing': { description: 'The item does not exist', recovery: 'stop' },
  })
  await db.exec(`CREATE TABLE ${S}.items (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL)`)
  const readItem = async (id: string) =>
    (await db.prepare(`SELECT id, name, status FROM ${S}.items WHERE id = ?`).get(id)) as { id: string; name: string; status: string } | null
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        await db.prepare(`INSERT INTO ${S}.items (id, name, status) VALUES (?,?,?)`).run(p.id, p.name, p.status)
      })
      on('item.name_changed', async (p) => {
        await db.prepare(`UPDATE ${S}.items SET name = ? WHERE id = ?`).run(p.to, p.id)
      })
      on('item.status_changed', async (p) => {
        await db.prepare(`UPDATE ${S}.items SET status = ? WHERE id = ?`).run(p.to, p.id)
      })
    }),
  })
  registerCommand({
    name: 'item.create',
    description: 'Create an item',
    example: 'item.create {"name":"a"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ id: z.string() }),
    execute: async (i: { name: string }) => {
      const id = randomUUID()
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name, status: 'open' } }], result: { id } }
    },
  })
  registerCommand({
    name: 'item.update',
    description: 'Change the name and/or the status — one event per changed field',
    example: 'item.update {"id":"…","name":"b","status":"done"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string(), name: z.string().min(1).optional(), status: z.string().min(1).optional() }).strict(),
    output: z.object({ id: z.string() }),
    execute: async (i: { id: string; name?: string; status?: string }) => {
      const cur = await readItem(i.id)
      if (!cur) throw new Error('item missing')
      const events = []
      if (i.name !== undefined && i.name !== cur.name)
        events.push({ type: 'item.name_changed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, from: cur.name, to: i.name } })
      if (i.status !== undefined && i.status !== cur.status)
        events.push({ type: 'item.status_changed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, from: cur.status, to: i.status } })
      return { events, result: { id: i.id } }
    },
  })
  registerUndoPolicies({
    'item.created': { kind: 'unavailable', code: 'pg.undo_unavailable', reason: 'creation is not undone in this suite', mayRead: async () => {} },
  })
  registerFieldUndo({
    id: 'item-update-field-undo',
    version: '1.0.0',
    command: 'item.update',
    events: {
      'item.name_changed': { fields: { name: (p: { from: string }) => p.from }, input: (e) => ({ id: e.aggregateId, name: (e.payload as { from: string }).from }) },
      'item.status_changed': { fields: { status: (p: { from: string }) => p.from }, input: (e) => ({ id: e.aggregateId, status: (e.payload as { from: string }).from }) },
    },
    current: async (id) => {
      const it = await readItem(id)
      return it ? { name: it.name, status: it.status } : null
    },
    mayRead: async () => {},
  })
  sealRegistries()
  const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const identity: Identity = { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] }
  return { port, identity, schema: S, readItem }
}

maybe('undo of a two-event operation previews BOTH changes and restores BOTH values; the source is then already_undone', async () => {
  const { port, identity, schema: S, readItem } = await assembleUndoDomain()
  try {
    const created = await run('item.create', { name: 'alpha' }, identity)
    assert.equal(created.ok, true, JSON.stringify(created))
    const id = (created as { result: { id: string } }).result.id
    const updated = await run('item.update', { id, name: 'beta', status: 'done' }, identity)
    assert.equal(updated.ok, true, JSON.stringify(updated))
    assert.deepEqual(await readItem(id), { id, name: 'beta', status: 'done' })

    // the operation wrote two event rows sharing one operation id, each with an OBJECT envelope
    const rows = (await admin!.unsafe(
      `SELECT seq, type, jsonb_typeof(meta) AS t, meta->>'operationId' AS op FROM ${S}.events WHERE kind='domain' AND aggregate_id = $1 AND type <> 'item.created' ORDER BY seq`,
      [id],
    )) as Array<{ seq: number; type: string; t: string; op: string }>
    assert.deepEqual(rows.map((r) => r.type), ['item.name_changed', 'item.status_changed'])
    assert.deepEqual(rows.map((r) => r.t), ['object', 'object'])
    assert.equal(rows[0].op, rows[1].op)
    assert.equal((await port.operationLedger!.eventsOfOperation(rows[0].op)).length, 2)

    // ANY event of the operation resolves the whole operation — anchor on the first one
    const sourceSeq = Number(rows[0].seq)
    const preview = (await previewUndo({ sourceSeq }, identity)) as UndoPreview
    assert.equal(preview.status, 'available', JSON.stringify(preview))
    assert.deepEqual(
      preview.changes,
      [
        { target: `item:${id}`, field: 'name', before: 'beta', after: 'alpha' },
        { target: `item:${id}`, field: 'status', before: 'done', after: 'open' },
      ],
      'a partial plan here means eventsOfOperation lost the second event',
    )
    const done = await executeUndo({ sourceSeq, expectedPlanHash: preview.planHash! }, identity)
    assert.equal(done.ok, true, JSON.stringify(done))
    assert.deepEqual(await readItem(id), { id, name: 'alpha', status: 'open' }, 'both values restored — never a partial undo')

    // the one-compensation guard: the link is found through compensationsOf
    assert.equal((await port.operationLedger!.compensationsOf(rows[0].op)).length > 0, true)
    for (const seq of rows.map((r) => Number(r.seq)))
      assert.equal(((await previewUndo({ sourceSeq: seq }, identity)) as UndoPreview).status, 'already_undone')
    const again = await executeUndo({ sourceSeq, expectedPlanHash: preview.planHash! }, identity)
    assert.equal(again.ok, false, 'a second compensation of the same source never executes')
    assert.deepEqual(await readItem(id), { id, name: 'alpha', status: 'open' })
  } finally {
    port.close?.()
  }
})

maybe('a field marked secret is in no row: not in the audit, not in an attempt, not in a stored result, also when two requests race', async () => {
  const S = freshSchema()
  resetKernelForTests()
  const port = portOn(S)
  registerStorage(port)
  registerAccounts()
  registerRoles(['clerk'])
  registerCommand({
    name: 'code.issue', description: 'Issues a code', example: 'code.issue {"token":"t"}', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({ token: secret(z.string()), label: z.string() }), output: z.strictObject({ label: z.string(), code: secret(z.string()) }),
    execute: async (i: { label: string }) => ({ events: [], result: { label: i.label, code: 's3cr3t-out' } }),
  })
  sealRegistries()
  try {
    const identity: Identity = { userId: await ensureUser('clerk@t.dev', 'Clerk', 'clerk'), name: 'Clerk', role: 'clerk', scopes: [] }
    const issue = (more = {}) => run('code.issue', { token: 's3cr3t-in', label: 'L', ...more }, identity)
    const answers = (await Promise.all([issue({ requestKey: 'k' }), issue({ requestKey: 'k' })])) as Array<{ ok: boolean; replayed?: boolean; result: unknown; omitted?: string[] }>
    const [first, again] = answers.sort((a, b) => Number(!!a.replayed) - Number(!!b.replayed))
    assert.deepEqual([first.replayed, first.result, first.omitted], [undefined, { label: 'L', code: 's3cr3t-out' }, undefined])
    assert.deepEqual([again.replayed, again.result, again.omitted], [true, { label: 'L' }, ['code']])
    assert.equal((await issue({ label: 7 })).ok, false)
    for (const [table, count] of [['events', 1], ['attempts', 2], ['idempotency', 1]] as const) {
      const rows = (await admin!.unsafe(`SELECT t::text AS row FROM ${S}.${table} t`)) as unknown as Array<{ row: string }>
      assert.equal(rows.length, count, table)
      for (const { row } of rows) assert.doesNotMatch(row, /s3cr3t/, table)
    }
  } finally {
    port.close?.()
  }
})

if (!URL) console.log('ℹ️ PG operation-ledger suite SKIPPED — set PG_TEST_URL to run it against a real Postgres')
