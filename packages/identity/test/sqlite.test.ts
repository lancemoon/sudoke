/** The scenes on SQLite, and what is of this engine alone. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { ensureIdentityTables, ensureUser, identitySchemaSql, identityTablesStatus, login } from '../src/index.js'
import { assembleApp } from './app.js'
import { identityScenes, type OpenedStore } from './scenes.js'

const store = async (): Promise<OpenedStore & { file: string }> => {
  const dataDir = mkdtempSync(join(tmpdir(), 'identity-'))
  const ports: Array<{ close(): void }> = []
  return {
    file: join(dataDir, 'sudoke.sqlite'),
    open: () => {
      const port = sqliteStorage({ dataDir, jwtSecret: 'the-secret-of-the-engine' })
      ports.push(port)
      return port
    },
    close: () => ports.forEach((p) => p.close()),
  }
}
identityScenes('sqlite', test, store, { emptied: '' })

test('sqlite: the script is what ensureIdentityTables runs, and a file of the first versions gets its status', async () => {
  const s = await store()
  const app = assembleApp(s.open())
  const raw = new DatabaseSync(s.file)
  raw.exec(identitySchemaSql())
  raw.exec(identitySchemaSql())
  const made = () => raw.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('users', 'user_credentials') ORDER BY name").all()
  const byScript = made()
  raw.exec('DROP TABLE users; DROP TABLE user_credentials')
  assert.deepEqual((await identityTablesStatus()).missing, ['users', 'user_credentials'])
  await ensureIdentityTables()
  assert.deepEqual(made(), byScript)
  assert.deepEqual(await identityTablesStatus(), { missing: [] })
  raw.exec("DROP TABLE users; CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL); INSERT INTO users VALUES ('u', 'old@t.dev', 'Old', 'clerk', '')")
  await ensureIdentityTables()
  await ensureUser('admin@t.dev', 'Admin', 'admin', 'pw')
  assert.ok(await login('admin@t.dev', 'pw'))
  assert.deepEqual((await app.rows('users')).map((r) => r.status), ['active', 'active'])
  raw.close()
  await s.close()
})
