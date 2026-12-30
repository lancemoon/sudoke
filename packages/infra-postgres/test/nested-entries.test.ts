/** Entries of the kernel called from inside a hook, with the table check on: the shared scenes
 * (packages/kernel/test/nested-entry-scenes.ts) on Postgres, where the observation goes by transaction and not by statement.
 * Same gating as the other Postgres suites. */
import test from 'node:test'
import postgres from 'postgres'
import { nestedEntryScenes } from '../../kernel/test/nested-entry-scenes.js'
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

nestedEntryScenes(maybe, async () => {
  const schema = `${BASE_SCHEMA}_nest_${++opened}_${Date.now() % 100000}`
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-nested-secret', lockKey: 0x53554e45 /* 'SUNE' — this file's own lane */ })
  return {
    port,
    table: (name) => `${schema}.${name}`,
    close: async () => {
      await port.close()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    },
  }
})
