/**
 * An app that has a connection only inside a request (Cloudflare Workers) — the tools that read its database open a scope for their work, as the runtime does for a
 * request. The storage may tell them how (StoragePort.withConnection), or the app names its own scope.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freshSchema, maybe, PG_URL, sql } from './postgres-env.mjs'
import { withApp } from './tools-app.mjs'

const COPY = '--on-a-copy'
const PORT = fileURLToPath(new URL('./fixtures/tools-app/src/request-port.ts', import.meta.url))
/** The database is on 127.0.0.1 without a password; one that is given all the same must show up nowhere */
const secret = 'hunter2'
const urlWithPassword = () => Object.assign(new URL(PG_URL), { password: secret }).href

/** A seeded database, and the app in a form that needs a request for each statement */
const perRequest = (env, sudoke, fn) =>
  withApp({ sudoke }, async (app) => {
    const plain = { FIX_DATABASE_URL: PG_URL, FIX_SCHEMA: freshSchema() }
    app.seed(plain)
    writeFileSync(join(app.root, 'src/request-port.ts'), `export * from ${JSON.stringify(PORT)}\nexport { inRequest as default } from ${JSON.stringify(PORT)}\n`)
    await fn({ ...app, env: { ...plain, ...env } })
  })
const bothTell = async ({ run, env }) => {
  const status = run('db-status', [], env)
  assert.equal(status.status, 0, status.all)
  assert.match(status.err, /generation +3 found, 3 needed\n +missing +nothing/)
  const ledger = run('check-ledger', [COPY], env)
  assert.equal(ledger.status, 0, ledger.all)
  for (const title of ['event translations', 'declared tables', 'table groups']) assert.match(ledger.out, new RegExp(`✅ ${title}: nothing found`))
  assert.match(ledger.out, /batch$/m, 'the records of the lane were read as well')
  await sql(`DROP TABLE ${env.FIX_SCHEMA}.attempts`)
  const missing = run('db-status', [], env)
  assert.equal(missing.status, 1, missing.all)
  assert.match(missing.out, /CREATE TABLE[^;]*attempts/)
  for (const { all } of [status, ledger, missing]) assert.ok(!all.includes(secret), 'no password in the output')
}

maybe('requestPostgresStorage that knows its database: nothing to set', () => perRequest({ FIX_STORAGE: 'request' }, {}, bothTell))

maybe('… that is given it by the runtime: the variable is named, its value is never shown', () =>
  perRequest({ FIX_STORAGE: 'request', FIX_WORKER: '1' }, { databaseUrlEnv: 'TOOLS_URL' }, async (app) => {
    const unset = app.run('db-status', [], app.env)
    assert.equal(unset.status, 2, unset.all)
    assert.match(unset.err, /"sudoke"\.databaseUrlEnv names TOOLS_URL, and this environment has no such variable/)
    await bothTell({ ...app, env: { ...app.env, TOOLS_URL: urlWithPassword() } })
  }))

maybe('a forwarding port of the app\'s own: one line names its scope', async () => {
  for (const scope of ['src/request-port.ts', 'src/request-port.ts#inRequest']) await perRequest({ FIX_STORAGE: 'forwarding' }, { scope }, bothTell)
})

maybe('no scope, a wrong one, and one that does not run the work — exit code 2, with what to set', () =>
  perRequest({ FIX_STORAGE: 'forwarding' }, {}, ({ run, env }) => {
    for (const [tool, ...args] of [['db-status'], ['check-ledger', COPY]]) {
      const none = run(tool, args, env)
      assert.equal(none.status, 2, none.all)
      assert.match(none.err, /no request is running[^]*"sudoke"\.scope/)
      for (const [scope, says] of [
        ['src/nowhere.ts', /no scope module: src\/nowhere\.ts/],
        ['src/request-port.ts#inReqest', /src\/request-port\.ts does not export 'inReqest'.*Exports: .*inRequest/],
        ['src/request-port.ts#callsNothing', /ended without running what it was given/],
      ]) {
        const wrong = run(tool, [...args, '--scope', scope], env)
        assert.equal(wrong.status, 2, wrong.all)
        assert.match(wrong.err, says)
      }
    }
    const noAddress = run('db-status', [], { ...env, FIX_STORAGE: 'request', FIX_WORKER: '1' })
    assert.equal(noAddress.status, 2, noAddress.all)
    assert.match(noAddress.err, /connection string[^]*"sudoke"\.databaseUrlEnv/)
  }))

test('the tools on throwaway data ask nothing of a database, so such an app needs nothing for them', () =>
  withApp({ sudoke: { env: { FIX_STORAGE: 'request', FIX_WORKER: '1', FIX_SCHEMA: 's' } } }, ({ run, root }) => {
    const checked = run('check-app')
    assert.equal(checked.status, 0, checked.all)
    const dumped = run('catalog-dump', ['--out', join(root, 'catalog.json')])
    assert.equal(dumped.status, 0, dumped.all)
  }))
