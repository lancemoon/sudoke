/** The storage port contract, run against the shipped Postgres engine (the suite lives beside the port it
 * describes: packages/kernel/test/storage-conformance.ts). Same gating as the other Postgres suites. */
import test from 'node:test'
import postgres from 'postgres'
import { storagePortConformance } from '../../kernel/test/storage-conformance.js'
import { postgresStorage } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'

const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
let opened = 0

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  await admin?.end({ timeout: 5 })
})

storagePortConformance('Postgres', maybe, async () => {
  const schema = `${BASE_SCHEMA}_conf_${++opened}_${Date.now() % 100000}`
  const open = (extra = {}) => postgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-conformance-secret', lockKey: 0x53554346 /* 'SUCF' — this file's own lane */, ...extra })
  const port = open()
  return {
    port,
    reopen: open,
    table: (name) => `${schema}.${name}`,
    unprepared: async () => {
      await port.sql.exec(`DROP TABLE ${schema}.attempts`)
      return open({ ensureSchema: false })
    },
    close: async () => {
      await port.close?.()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    },
  }
})
