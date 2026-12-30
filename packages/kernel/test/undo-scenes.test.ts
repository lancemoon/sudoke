/** The undo scenes on the kernel's test storage: the shipped SQLite engine. Postgres runs the same ones
 * (infra-postgres/test/undo-scenes.test.ts). */
import test from 'node:test'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { undoScenes } from './undo-scenes.js'

undoScenes('SQLite', test, async () => {
  const port = sqliteOperationStorage()
  return { port, table: (name) => name, close: () => port.close() }
})
