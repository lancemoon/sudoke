/**
 * db:status — asks whether a database is ready for the code, and changes nothing while it asks: not on a database without the kernel's tables,
 * not on an older one, not where the app itself would create them at its start. What it prints as statements makes the next answer "ready".
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { freshSchema, maybe, PG_URL, sql } from './postgres-env.mjs'
import { withApp } from './tools-app.mjs'

const tablesOf = async (schema) => (await sql(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = '${schema}' ORDER BY 1`)).map((r) => r.t)
const WITH_IDENTITY = ['@sudoke/kernel', '@sudoke/infra-sqlite', '@sudoke/infra-postgres', '@sudoke/identity', 'zod', 'tsx']

maybe('Postgres: nothing there, an older generation, ready — with the statements for the app\'s own schema, and no write', () =>
  withApp({}, async ({ run, root, seed }) => {
    const schema = freshSchema()
    const env = { FIX_DATABASE_URL: PG_URL, FIX_SCHEMA: schema } // ensureSchema is on: a normal start would create everything
    const none = run('db-status', [], env)
    assert.equal(none.status, 1, none.all)
    assert.match(none.err, new RegExp(`engine +Postgres\\n +database +\\S+ at \\S+\\n +schema +${schema}\\n +generation +0 found, 3 needed\\n +missing +events, delegations, idempotency, attempts\\n`))
    assert.match(none.err, /💥 db:status — not ready for this version: apply the statements, then deploy/)
    assert.ok(!none.all.includes('the app says something'))
    assert.equal((await sql(`SELECT 1 FROM pg_namespace WHERE nspname = '${schema}'`)).length, 0, 'not even the schema was made')

    await sql(none.out)
    const ready = run('db-status', [], env)
    assert.deepEqual([ready.status, ready.out], [0, ''], ready.all)
    assert.match(ready.err, /✅ db:status — ready for this version/)
    assert.deepEqual(await tablesOf(schema), ['attempts', 'delegations', 'events', 'idempotency'], 'the tables of the app are not made either')

    await sql(`DROP TABLE ${schema}.attempts; COMMENT ON TABLE ${schema}.events IS 'sudoke kernel schema, generation 2'`)
    const out = join(root, 'migrations/kernel.sql')
    const old = run('db-status', ['--out', out], { ...env, FIX_ENSURE_SCHEMA: 'false' })
    assert.equal(old.status, 1)
    assert.match(old.err, /generation +2 found, 3 needed\n +missing +attempts/)
    assert.equal(old.out, '')
    assert.deepEqual(await tablesOf(schema), ['delegations', 'events', 'idempotency'])
    await sql(readFileSync(out, 'utf8'))
    const json = run('db-status', ['--json'], env)
    assert.equal(json.status, 0)
    const { database, ...answer } = JSON.parse(json.out)
    assert.ok(database && !PG_URL.includes(database))
    assert.deepEqual(answer, { ready: true, app: { name: 'tools-app', version: '1.0.0', kernel: answer.app.kernel }, engine: 'Postgres', schema, generation: 3, needed: 3, missing: [] })
    seed(env)
    assert.equal(run('db-status', [], env).status, 0, 'a database in use')
  }))

maybe('Postgres: with @sudoke/identity installed its tables are asked for as well, and its script is printed when they are missing', () =>
  withApp({ packages: WITH_IDENTITY }, async ({ run }) => {
    const env = { FIX_DATABASE_URL: PG_URL, FIX_SCHEMA: freshSchema() }
    const both = run('db-status', [], env)
    assert.equal(both.status, 1)
    assert.match(both.err, /@sudoke\/identity +missing: users, user_credentials/)
    assert.ok(both.out.indexOf('.attempts') < both.out.indexOf('.user_credentials'), 'the kernel first')
    await sql(both.out)
    assert.equal(run('db-status', [], env).status, 0)
    await sql(`DROP TABLE ${env.FIX_SCHEMA}.user_credentials`)
    const one = run('db-status', [], env)
    assert.equal(one.status, 1)
    assert.ok(one.out.includes('user_credentials') && !one.out.includes('.attempts'), 'only what is still needed')
  }))

test('SQLite: the engine prepares its own file at the next start, so there is nothing to apply — and the file is not touched', () =>
  withApp({ packages: WITH_IDENTITY }, ({ run, data, seed }) => {
    const none = run('db-status')
    assert.deepEqual([none.status, none.out], [0, ''], none.all)
    assert.match(none.err, /engine +SQLite\n +database +\S+sudoke\.sqlite \(not there yet\)\n +missing +events, .* — the engine adds it when the app next opens the database/)
    assert.equal(existsSync(data), false)
    seed()
    const file = join(data, 'sudoke.sqlite')
    const raw = new DatabaseSync(file)
    raw.exec('DROP TABLE attempts; CREATE TABLE attempts (id TEXT)')
    raw.close()
    const bytes = readFileSync(file)
    const taken = run('db-status')
    assert.equal(taken.status, 1, taken.all)
    assert.match(taken.err, /❌ The database holds a table named attempts that is not the kernel's/)
    assert.deepEqual(readFileSync(file), bytes)
  }))

test('it could not tell: no storage, no answer from the database — exit code 2', () =>
  withApp({}, ({ run }) => {
    const none = run('db-status', [], { FIX_DEFECT: 'no_storage' })
    assert.equal(none.status, 2, none.all)
    assert.match(none.err, /💥 db:status — could not tell: the assembly registered no storage — it ended with: no storage today/)
    const silent = run('db-status', [], { FIX_DATABASE_URL: 'postgres://u:hunter2@127.0.0.1:1/none', FIX_SCHEMA: 's' })
    assert.equal(silent.status, 2, silent.all)
    assert.match(silent.err, /could not tell: the database did not answer — .*ECONNREFUSED/)
    assert.ok(!silent.all.includes('hunter2'))
  }))
