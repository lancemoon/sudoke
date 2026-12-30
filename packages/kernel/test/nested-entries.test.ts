/** Entries of the kernel called from inside a hook, with the table check on: the scenes on the kernel's test storage, the
 * shipped SQLite engine. Postgres runs the same ones (infra-postgres/test/nested-entries.test.ts). */
import test from 'node:test'
import { nestedEntryScenes } from './nested-entry-scenes.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

nestedEntryScenes(test, async () => {
  const port = sqliteOperationStorage()
  return { port, table: (name) => name, close: () => port.close() }
})
