/** The kernel's test storage is the shipped SQLite engine with failure injection around it. The wrapper must not
 * change what it wraps — otherwise the undo, race and redelivery suites would prove things about an engine nobody runs. */
import test from 'node:test'
import { storagePortConformance } from './storage-conformance.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

storagePortConformance('kernel test adapter', test, async () => {
  const port = sqliteOperationStorage()
  return {
    port,
    reopen: (waits) => sqliteOperationStorage({ path: port.path, ...waits }),
    table: (name) => name,
    close: () => port.close(),
    unprepared: () => {
      port.raw.exec('DROP TABLE attempts; CREATE TABLE attempts (id TEXT, tries INTEGER)')
      return sqliteOperationStorage({ path: port.path })
    },
  }
})
