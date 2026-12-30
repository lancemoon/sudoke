/** The storage port contract, run against the shipped SQLite engine (the suite lives beside the port it
 * describes: packages/kernel/test/storage-conformance.ts). */
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storagePortConformance } from '../../kernel/test/storage-conformance.js'
import { sqliteStorage } from '../src/index.js'

storagePortConformance('SQLite', test, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-conformance-'))
  const port = sqliteStorage({ dataDir })
  return {
    port,
    reopen: (waits) => sqliteStorage({ dataDir, ...waits }),
    table: (name) => name,
    // a table of the app under the kernel's name: the one thing the engine does not put right when it opens a file
    unprepared: async () => {
      await port.sql.exec('DROP TABLE attempts; CREATE TABLE attempts (id TEXT, tries INTEGER)')
      return sqliteStorage({ dataDir })
    },
    close: async () => {
      await port.close?.()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
})
