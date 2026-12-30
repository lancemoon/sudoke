/**
 * A database that was not prepared for this version (I6) — code deployed before the schema step. The adapter finds out at the
 * first use, and its error used to end as an unexpected one: every request failed with an incident number, and neither the
 * caller nor the standard error said why. Now the caller gets a code of its own, the operator the whole diagnosis, and the
 * same process goes on once the script was applied.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { z } from 'zod'
import * as kernel from '../../kernel/src/index.js'
import { kernelSchemaSql, postgresStorage, type PostgresStorageOptions } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'
import { lookingOnly } from '../../kernel/test/storage-conformance.js'

const LOCK_KEY = 0x5355554e // 'SUUN' — this file's own write lane
const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
const schemas: string[] = []
test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  if (!admin) return
  for (const s of schemas) await admin.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await admin.end({ timeout: 5 })
})
const freshSchema = () => {
  const s = `${BASE_SCHEMA}_unprep_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(s)
  return s
}
/** What infra 0.11 left: the tables of today without `attempts`, marked as generation 2 */
const asGenerationTwo = async (schema: string) => {
  await admin!.unsafe(kernelSchemaSql(schema))
  await admin!.unsafe(`DROP TABLE ${schema}.attempts; COMMENT ON TABLE ${schema}.events IS 'sudoke kernel schema, generation 2'`)
}

const CODE = 'gate.storage_not_prepared'
const printed: Array<Record<string, any>> = []
const { error } = console
test.beforeEach(() => {
  printed.length = 0
  console.error = (line: string) => void (typeof line === 'string' && line.startsWith('{') ? printed.push(JSON.parse(line)) : error(line))
})
test.afterEach(() => {
  console.error = error
})

/** An app deployed on that schema: it boots without touching the database */
function deploy(schema: string, extra: Partial<PostgresStorageOptions> = {}) {
  kernel.resetKernelForTests()
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 's', lockKey: LOCK_KEY, ensureSchema: false, ...extra })
  kernel.registerStorage(port)
  registerAccounts()
  kernel.registerRoles(['clerk'])
  kernel.registerAppProjector({ initTables: [], preservedTables: [], rules: () => {} })
  kernel.registerCommand({
    name: 'ping', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({}), output: z.null(), execute: async () => ({ events: [], result: null }),
  })
  kernel.registerQuery({ name: 'delegations', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.any(), handler: async () => kernel.db.prepare(`SELECT id FROM ${schema}.delegations`).all() })
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: 'u1', name: 'C', role: 'clerk', scopes: [] }
  const ping = () => kernel.executeCommand('ping', { contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf('ping')!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)
  return { port, me, ping }
}
const diagnoses = () => printed.filter((l) => l.code === CODE)

for (const [what, damage, found] of [
  ['an older generation', asGenerationTwo, /are of generation 2, and this version needs generation 3 \(missing: attempts\)/],
  ['tables that are not there', async (s: string) => void (await admin!.unsafe(kernelSchemaSql(s)), await admin!.unsafe(`DROP TABLE ${s}.attempts`)), /kernel tables are missing .*\[attempts\]/],
  ['a schema nobody created', async () => {}, /kernel tables are missing .*\[events, delegations, idempotency, attempts\]/],
] as const)
  maybe(`ensureSchema: false on ${what} — the caller gets one code, the operator the diagnosis once, and the process recovers`, async () => {
    const schema = freshSchema()
    await damage(schema)
    const { port, me, ping } = deploy(schema)
    try {
      const refusal = await ping()
      assert.ok(!refusal.ok)
      assert.deepEqual([refusal.code, refusal.recovery, refusal.stage, refusal.incident], [CODE, { action: 'stop' }, 8, undefined])
      assert.match(refusal.reason, /not prepared for this version/)
      assert.ok(!JSON.stringify(refusal).includes(schema), 'nothing about the database reaches the caller')
      assert.equal(diagnoses().length, 1)
      const { hint } = diagnoses()[0]
      assert.match(hint, found)
      for (const word of [`"${schema}"`, `kernelSchemaSql('${schema}')`, 'sql/kernel-schema.sql']) assert.ok(hint.includes(word), `${word} in: ${hint}`)
      const query = await kernel.executeQuery('delegations', {}, me)
      assert.ok(!query.ok && query.code === CODE, JSON.stringify(query))
      for (let i = 0; i < 3; i++) await ping()
      assert.equal(diagnoses().length, 1, 'once, not once per request')
      // the record has no place to go: each lost one is said, with the reason, and nothing is tried again
      const lost = printed.filter((l) => l.code === 'audit.write_failed')
      assert.deepEqual(lost.map((l) => [l.auditKind, l.command, l.errorCode]), Array(4).fill(['refused', 'ping', 'STORAGE_NOT_PREPARED']))
      assert.equal(printed.length, 5, JSON.stringify(printed))

      await admin!.unsafe(kernelSchemaSql(schema))
      await ensureUser('c@t.dev', 'C', 'clerk').then((id) => (me.userId = id))
      assert.ok((await ping()).ok, 'the same process, without a restart')
      assert.deepEqual(await kernel.readAttempts(), [])
    } finally {
      await port.close()
    }
  })

maybe('a schema step the adapter cannot take itself is the same outage, and says so', async () => {
  const schema = freshSchema()
  await asGenerationTwo(schema)
  await admin!.unsafe(`CREATE TABLE ${schema}.attempts (id INT, tries INT)`)
  const { port, ping } = deploy(schema, { ensureSchema: true })
  try {
    const refusal = await ping()
    assert.ok(!refusal.ok && refusal.code === CODE, JSON.stringify(refusal))
    assert.equal(diagnoses().length, 1)
    assert.match(diagnoses()[0].hint, /could not prepare the kernel tables in schema .*table named attempts that is not the kernel's/)
  } finally {
    await port.close()
  }
})

maybe('a database that does not answer is no matter of preparation', async () => {
  const { port, ping } = deploy(freshSchema(), { url: 'postgres://nobody@127.0.0.1:1/test', options: { connect_timeout: 1 } })
  try {
    const refusal = await ping()
    assert.ok(!refusal.ok && refusal.code === 'gate.execution_failed' && refusal.incident, JSON.stringify(refusal))
    assert.deepEqual(diagnoses(), [])
  } finally {
    await port.close()
  }
})

maybe('schemaStatus — what an app or a tool asks before the first request; it runs no DDL', async () => {
  const schema = freshSchema()
  const statements: string[] = []
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 's', lockKey: LOCK_KEY, ensureSchema: false, options: { debug: (_c, q) => void statements.push(String(q)) } })
  try {
    const about = { engine: 'Postgres', schema }
    const facts = async () => {
      const { problem, database, ...rest } = await port.schemaStatus()
      const { hostname, port: at, pathname } = new URL(PG_URL!)
      assert.equal(database, `${pathname.slice(1)} at ${hostname}:${at}`)
      return { problem, rest }
    }
    const { problem: none, rest: empty } = await facts()
    assert.deepEqual(empty, { ...about, generation: 0, needed: 3, missing: ['events', 'delegations', 'idempotency', 'attempts'] })
    assert.match(none!, /kernel tables are missing/)
    await asGenerationTwo(schema)
    const { problem, rest: old } = await facts()
    assert.deepEqual(old, { ...about, generation: 2, needed: 3, missing: ['attempts'] })
    assert.match(problem!, /generation 2, and this version needs generation 3/)
    await admin!.unsafe(kernelSchemaSql(schema))
    assert.deepEqual(await facts(), { problem: undefined, rest: { ...about, generation: 3, needed: 3, missing: [] } })
    assert.equal(port.schemaSql(), kernelSchemaSql(schema))
    assert.deepEqual(statements.filter((q) => /^\s*(CREATE|ALTER|DROP|DO|COMMENT)\b/i.test(q)), [])
  } finally {
    await port.close()
  }
})

maybe('opened to look only: an adapter that would create the tables creates nothing, takes no lock, and still answers', async () => {
  const schema = freshSchema()
  const statements: string[] = []
  await lookingOnly(async () => {
    const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 's', lockKey: LOCK_KEY, options: { debug: (_c, q) => void statements.push(String(q)) } })
    try {
      await assert.rejects(port.sql.exec(`CREATE SCHEMA ${schema}`), /read-only transaction/)
      await assert.rejects(port.immediate(() => port.sql.exec(`CREATE SCHEMA ${schema}`)), /read-only transaction/)
      const { generation, missing, problem } = await port.schemaStatus()
      assert.deepEqual([generation, missing.length, /kernel tables are missing/.test(problem!)], [0, 4, true])
    } finally {
      await port.close()
    }
  })
  assert.deepEqual(statements.filter((q) => /advisory/.test(q)), [])
  assert.equal((await admin!.unsafe(`SELECT 1 FROM pg_namespace WHERE nspname = '${schema}'`)).length, 0)
})
