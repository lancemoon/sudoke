/** Rebuilding a group alone against rebuilding everything, on the kernel's test storage: the shipped SQLite engine. Postgres runs the
 * same scenes (infra-postgres/test/table-groups.test.ts). */
import test from 'node:test'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { tableGroupScenes } from './table-group-scenes.js'

tableGroupScenes('SQLite', test, async () => {
  const port = sqliteOperationStorage()
  return { port, table: (name: string) => name, close: () => port.close() }
})
