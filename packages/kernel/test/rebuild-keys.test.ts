/** The scenes about foreign keys and a rebuild on the kernel's test storage: the shipped SQLite engine. Postgres runs the
 * same ones (infra-postgres/test/rebuild-keys.test.ts). Then what an engine that cannot answer leaves an app with. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { db, rebuildProjections } from '../src/index.js'
import { assembleOrders, rebuildKeyScenes } from './rebuild-keys-scenes.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

const open = async () => {
  const port = sqliteOperationStorage()
  return { port, table: (name: string) => name, close: () => port.close() }
}

rebuildKeyScenes('SQLite', test, open)

test('an engine that cannot tell which keys reach further is not asked: the rebuild runs, and the other table is emptied', async () => {
  const store = await open()
  const f = await assembleOrders({ ...store, port: { ...store.port, changedByEmptying: undefined } }, 'ON DELETE CASCADE')
  await rebuildProjections({ table: f.orders })
  assert.equal((await db.prepare('SELECT id FROM lines').all()).length, 0)
  store.close()
})
