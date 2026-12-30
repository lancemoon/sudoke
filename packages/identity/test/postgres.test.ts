/** The scenes on Postgres, and what is of this engine alone: a schema of the kernel's, the script for deployments without DDL at run
 * time, and a column that is relaxed. Same gating as the engine's own suites (infra-postgres/test/pg-env.ts). */
import test from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { db, loadIdentity } from '@sudoke/kernel'
import { kernelSchemaSql, postgresStorage, type PostgresStorage, type PostgresStorageOptions } from '@sudoke/infra-postgres'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from '../../infra-postgres/test/pg-env.js'
import { copyPasswordsToVault, ensureIdentityTables, ensureUser, identitySchemaSql, identityTablesStatus, login } from '../src/index.js'
import { assembleApp, USERS_OF_0_14 } from './app.js'
import { identityScenes, type OpenedStore } from './scenes.js'

const LOCK_KEY = 0x53554944 // 'SUID' — this file's own write lane
const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 2, onnotice: () => {} }) : null
const schemas: string[] = []
test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  if (!admin) return
  for (const s of schemas) await admin.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await admin.end({ timeout: 5 })
})

const store = async (options: Partial<PostgresStorageOptions> = {}): Promise<OpenedStore & { schema: string }> => {
  const schema = `${BASE_SCHEMA}_identity_${schemas.length + 1}_${process.pid}`
  schemas.push(schema)
  const ports: PostgresStorage[] = []
  return {
    schema,
    open: () => {
      const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 'the-secret-of-the-engine', lockKey: LOCK_KEY, ...options })
      ports.push(port)
      return port
    },
    close: async () => void (await Promise.all(ports.map((p) => p.close()))),
  }
}
identityScenes('postgres', maybe, store, { emptied: null })

maybe('postgres: identityTablesStatus tells what the script is still needed for, and changes nothing', async () => {
  const s = await store({ ensureSchema: false })
  await admin!.unsafe(kernelSchemaSql(s.schema))
  assembleApp(s.open())
  const { missing, problem } = await identityTablesStatus()
  assert.deepEqual(missing, ['users', 'user_credentials'])
  assert.match(problem!, new RegExp(`apply identitySchemaSql\\('${s.schema}'\\)`))
  await admin!.unsafe(`${USERS_OF_0_14(`${s.schema}.users`)}; CREATE TABLE ${s.schema}.user_credentials (user_id TEXT, password_hash TEXT)`)
  assert.deepEqual((await identityTablesStatus()).missing, ['user_credentials.updated_at'])
  await admin!.unsafe(`ALTER TABLE ${s.schema}.user_credentials ADD COLUMN updated_at TEXT`)
  assert.match((await identityTablesStatus()).problem!, /users\.password still has to be filled/)
  await admin!.unsafe(identitySchemaSql(s.schema))
  assert.deepEqual(await identityTablesStatus(), { missing: [] })
  await s.close()
})

maybe('postgres: the copy does not ask for the write lane: it is done while somebody else has it', async () => {
  const s = await store()
  assembleApp(s.open())
  await ensureIdentityTables()
  await ensureUser('clock@t.dev', 'Clock', 'clerk')
  let free!: () => void
  const held = s.open().immediate(() => new Promise<void>((resolve) => (free = resolve)))
  while (free === undefined) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal((await copyPasswordsToVault({ fields: {} })).written, 1)
  free()
  await held
  await s.close()
})

const columnsIn = async (schema: string) => [...(await admin!.unsafe(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name IN ('users', 'user_credentials') ORDER BY 1, ordinal_position`))]

maybe('postgres: ensureSchema: false — the two scripts are enough, repeated or on the table of 0.14, and the app runs no DDL', async () => {
  const statements: string[] = []
  const s = await store({ ensureSchema: false, options: { debug: (_c, q) => void statements.push(String(q)) } })
  await admin!.unsafe(kernelSchemaSql(s.schema))
  await admin!.unsafe(USERS_OF_0_14(`${s.schema}.users`))
  await admin!.unsafe(identitySchemaSql(s.schema))
  await admin!.unsafe(identitySchemaSql(s.schema))
  assembleApp(s.open())
  // a rule may leave the column out from now on
  await db.prepare(`INSERT INTO ${s.schema}.users (id, email, name, role) VALUES ('u', 'u@t.dev', 'U', 'clerk')`).run()
  assert.equal((await loadIdentity('u'))?.name, 'U')
  await ensureIdentityTables() // finds nothing to do
  await ensureUser('admin@t.dev', 'Admin', 'admin', 'pw')
  assert.ok(await login('admin@t.dev', 'pw'))
  assert.ok(statements.length > 5)
  assert.deepEqual(statements.filter((q) => /^\s*(CREATE|ALTER|DROP|DO|COMMENT)\b/i.test(q)), [])
  const byScript = await columnsIn(s.schema)
  const other = await store()
  assembleApp(other.open())
  await ensureIdentityTables()
  assert.deepEqual(await columnsIn(other.schema), byScript, 'a new database gets the same tables')
  await Promise.all([s.close(), other.close()])
})

maybe('postgres: the script refuses a table of the app, whatever the schema is called', async () => {
  const s = await store()
  await admin!.unsafe(`CREATE SCHEMA ${s.schema}; CREATE TABLE ${s.schema}.user_credentials (id TEXT)`)
  await assert.rejects(() => admin!.unsafe(identitySchemaSql(s.schema)), /holds a table named user_credentials that is not the one of @sudoke\/identity/)
  const odd = `${s.schema}_$$"x`
  schemas.push(`"${odd.replace('"', '""')}"`)
  await admin!.unsafe(`CREATE SCHEMA "${odd.replace('"', '""')}"`)
  await admin!.unsafe(identitySchemaSql(odd))
  await admin!.unsafe(identitySchemaSql(odd))
  assert.equal((await columnsIn(odd)).length, 9)
})
