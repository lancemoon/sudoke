/** A write that idles in its turn: the scenes on the kernel's test storage, the shipped SQLite engine. Postgres runs the same ones
 * (infra-postgres/test/idle-limit.test.ts). */
import test from 'node:test'
import { idleLimitScenes } from './idle-limit-scenes.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

idleLimitScenes(
  test,
  async (options) => {
    const port = sqliteOperationStorage(options)
    return { port, table: (name) => name, close: () => port.close() }
  },
  'end',
)
