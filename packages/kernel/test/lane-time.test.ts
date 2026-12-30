/** The time in the write lane: the scenes on the kernel's test storage, the shipped SQLite engine. Postgres runs the same ones
 * (infra-postgres/test/lane-time.test.ts). */
import test from 'node:test'
import { laneTimeScenes } from './lane-time-scenes.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

laneTimeScenes(test, async () => {
  const port = sqliteOperationStorage()
  return { port, table: (name) => name, close: () => port.close() }
})
