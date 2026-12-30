/**
 * Kernel tables in their own schema, projection tables in the app's — and the adapter without
 * runtime DDL.
 *
 *  - `schema: <kernel>` + `initTables: ['<app>.items']`: commands project into the app schema,
 *    rebuildProjections empties and replays the qualified table, and no kernel table appears in
 *    the app schema (the reason for the split: an app schema served by an auto-generated data API
 *    must not expose the ledger, the delegations or the stored idempotency results);
 *  - the adapter refuses to clear its own ledger / idempotency under any spelling;
 *  - `ensureSchema: false` on a schema created from the shipped SQL script: the whole flow
 *    (write · replay · undo lookups) runs and the adapter issues NO DDL statement;
 *  - `ensureSchema: false` without the tables fails at first use, by name, and creates nothing.
 *
 * Same gating as the other suites (pg-env.ts); its own advisory-lock key keeps it off their lane.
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
  PROTOCOL_VERSION,
  rebuildProjections,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerIdentitySource,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
} from '@sudoke/kernel'
import type { Identity } from '@sudoke/kernel'
import { kernelSchemaSql, KERNEL_TABLES, postgresStorage } from '../src/index.js'
import type { PostgresStorageOptions } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL as URL } from './pg-env.js'

const LOCK_KEY = 0x53555343 // 'SUSC' — this file's own write lane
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

const freshSchema = (tag: string) => {
  const S = `${BASE_SCHEMA}_sep_${tag}_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(S)
  return S
}
const tablesIn = async (schema: string) =>
  ((await admin!.unsafe(`SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`, [schema])) as unknown as Array<{ tablename: string }>).map((r) => r.tablename)

/** Signs in elsewhere: neither schema has a table of accounts */
const CLERK: Identity = { userId: 'idp|clerk', name: 'Clerk', role: 'clerk', scopes: ['*'] }
const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
const run = (name: string, input: Record<string, unknown>, identity: Identity) => executeCommand(name, { ...input, contract: contractOf(name) }, identity)

/** The item domain with the kernel in `kernelSchema` and its read table in `appSchema` (created here,
 * by the test's admin connection — the app's own migration step) */
async function assemble(kernelSchema: string, appSchema: string, extra: Partial<PostgresStorageOptions> = {}) {
  await admin!.unsafe(`CREATE SCHEMA IF NOT EXISTS ${appSchema}`)
  await admin!.unsafe(`CREATE TABLE IF NOT EXISTS ${appSchema}.items (id TEXT PRIMARY KEY, name TEXT NOT NULL)`)
  resetKernelForTests()
  const port = postgresStorage({ url: URL!, schema: kernelSchema, jwtSecret: 'pg-test-secret', lockKey: LOCK_KEY, ...extra })
  registerStorage(port)
  registerIdentitySource({ accountById: async (id) => (id === CLERK.userId ? { id, name: CLERK.name, role: CLERK.role, active: true } : undefined) })
  registerRoles(['clerk'])
  registerEventContracts({ 'item.created': z.strictObject({ id: z.string(), name: z.string() }) })
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async () => false })
  registerErrorCodes({ 'pg.undo_unavailable': { description: 'Not undone in this suite', recovery: 'stop' } })
  registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'pg.undo_unavailable', reason: 'not undone in this suite', mayRead: async () => {} } })
  registerAppProjector({
    initTables: [`${appSchema}.items`], // schema-qualified — the read table is NOT in the kernel schema
    preservedTables: [],
    rules: (on) => on.tables({ writes: [`${appSchema}.items`] }, () => {
      on('item.created', async (p) => {
        await db.prepare(`INSERT INTO ${appSchema}.items (id, name) VALUES (?, ?)`).run(p.id, p.name)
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
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id } }
    },
  })
  sealRegistries()
  return { port, itemsOf: async () => (await admin!.unsafe(`SELECT id, name FROM ${appSchema}.items ORDER BY name`)) as unknown as Array<{ id: string; name: string }> }
}

maybe('kernel tables in their own schema, the projection table in the app schema — commands project and replay rebuilds the qualified table', async () => {
  const K = freshSchema('k')
  const A = freshSchema('app')
  const { port, itemsOf } = await assemble(K, A)
  try {
    assert.equal((await run('item.create', { name: 'alpha' }, CLERK)).ok, true)
    assert.equal((await run('item.create', { name: 'beta' }, CLERK)).ok, true)
    const before = await itemsOf()
    assert.deepEqual(before.map((r) => r.name), ['alpha', 'beta'])
    // the split itself: every kernel table is in K, none leaked into the app schema
    assert.deepEqual(await tablesIn(K), [...KERNEL_TABLES].sort())
    assert.deepEqual(await tablesIn(A), ['items'])
    // a stray row proves the replay really EMPTIES the qualified table before rebuilding it
    await admin!.unsafe(`INSERT INTO ${A}.items (id, name) VALUES ('stray', 'zzz-not-from-the-ledger')`)
    await rebuildProjections()
    assert.deepEqual(await itemsOf(), before)
    assert.equal(port.kernelSchema, K, 'the port declares where the kernel tables live')
  } finally {
    port.close?.()
  }
})

maybe('the adapter never clears its own ledger or idempotency records — bare or qualified, any case; other schemas are the app\'s', async () => {
  const K = freshSchema('k')
  const A = freshSchema('app')
  const { port } = await assemble(K, A)
  try {
    assert.equal((await run('item.create', { name: 'kept', requestKey: 'r1' }, CLERK)).ok, true)
    const counts = async () =>
      ((await admin!.unsafe(`SELECT (SELECT COUNT(*) FROM ${K}.events) AS e, (SELECT COUNT(*) FROM ${K}.idempotency) AS i`)) as unknown as Array<{ e: string; i: string }>)[0]
    const before = await counts()
    for (const name of ['events', 'idempotency', 'attempts', `${K}.events`, `${K}.attempts`, `${K.toUpperCase()}.Idempotency`])
      await assert.rejects(async () => port.rebuild([name], async () => {}), /cannot be a replay-init target/, name)
    for (const name of ['a.b.c', '.items', `${A}.`])
      await assert.rejects(async () => port.rebuild([name], async () => {}), /Invalid replay-init table name/, name)
    assert.deepEqual(await counts(), before, 'nothing was cleared')
    // an app table that merely shares the name lives in ANOTHER schema — it is an ordinary init target
    await admin!.unsafe(`CREATE TABLE ${A}.events (id TEXT PRIMARY KEY)`)
    await admin!.unsafe(`INSERT INTO ${A}.events (id) VALUES ('app-row')`)
    await port.rebuild([`${A}.events`], async () => {})
    assert.equal(Number(((await admin!.unsafe(`SELECT COUNT(*) AS c FROM ${A}.events`)) as unknown as Array<{ c: string }>)[0].c), 0)
    assert.deepEqual(await counts(), before, 'the kernel ledger is untouched by the app-schema clear')
  } finally {
    port.close?.()
  }
})

maybe('ensureSchema: false on a schema created from the shipped SQL — the whole flow runs and the adapter issues no DDL', async () => {
  const K = freshSchema('k')
  const A = freshSchema('app')
  // the app's migration step: the kernel DDL as a script (sql/kernel-schema.sql is this text for "sudoke")
  await admin!.unsafe(kernelSchemaSql(K))
  await admin!.unsafe(kernelSchemaSql(K)) // idempotent — applying it twice changes nothing
  assert.deepEqual(await tablesIn(K), [...KERNEL_TABLES].sort())
  const statements: string[] = []
  const { port, itemsOf } = await assemble(K, A, { ensureSchema: false, options: { debug: (_connection, query) => void statements.push(String(query)) } })
  try {
    const created = await run('item.create', { name: 'alpha', requestKey: 'k1' }, CLERK)
    assert.equal(created.ok, true, JSON.stringify(created))
    const replayed = await run('item.create', { name: 'alpha', requestKey: 'k1' }, CLERK)
    assert.equal(replayed.ok && replayed.replayed, true)
    await rebuildProjections()
    assert.deepEqual((await itemsOf()).map((r) => r.name), ['alpha'])
    // envelope lookups work on the migrated schema too
    const row = (await port.domainRows())[0]
    assert.equal((await port.operationLedger!.eventsOfOperation(JSON.parse(row.meta!).operationId)).length, 1)
    assert.ok(statements.length > 10, 'the debug hook saw the adapter\'s statements')
    const ddl = statements.filter((q) => /^\s*(CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COMMENT)\b/i.test(q))
    assert.deepEqual(ddl, [], 'ensureSchema: false must issue no DDL')
    assert.equal(statements.some((q) => /jsonb_typeof\(meta\) = 'string'/.test(q)), false, 'the boot-time envelope repair is part of the script, not of this boot')
  } finally {
    port.close?.()
  }
})

maybe('ensureSchema: false without the tables fails at first use, by name — and creates nothing', async () => {
  const K = freshSchema('missing')
  const port = postgresStorage({ url: URL!, schema: K, jwtSecret: 'pg-test-secret', lockKey: LOCK_KEY, ensureSchema: false })
  try {
    await assert.rejects(() => port.domainRows(), new RegExp(`ensureSchema: false.*kernel tables are missing in schema "${K}" — \\[events, delegations, idempotency, attempts\\]`))
    await assert.rejects(() => port.delegationById('x'), /kernel tables are missing/, 'every later call reports the same cause')
    const exists = (await admin!.unsafe(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [K])) as unknown as unknown[]
    assert.equal(exists.length, 0, 'the schema was not created')
    // a partially migrated schema names exactly what is missing
    await admin!.unsafe(`CREATE SCHEMA ${K}`)
    await admin!.unsafe(`CREATE TABLE ${K}.events (seq INTEGER PRIMARY KEY)`)
    const partial = postgresStorage({ url: URL!, schema: K, jwtSecret: 'pg-test-secret', lockKey: LOCK_KEY, ensureSchema: false })
    try {
      await assert.rejects(() => partial.domainRows(), /— \[delegations, idempotency, attempts\]/)
    } finally {
      partial.close?.()
    }
  } finally {
    port.close?.()
  }
})

if (!URL) console.log('ℹ️ PG schema-separation suite SKIPPED — set PG_TEST_URL to run it against a real Postgres')
