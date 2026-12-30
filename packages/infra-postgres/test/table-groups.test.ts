/** Rebuilding a group alone against rebuilding everything, on Postgres: the shared scenes
 * (packages/kernel/test/table-group-scenes.ts). Same gating as the other Postgres suites. */
import test from 'node:test'
import postgres from 'postgres'
import { tableGroupScenes } from '../../kernel/test/table-group-scenes.js'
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

tableGroupScenes('Postgres', maybe, async () => {
  const schema = `${BASE_SCHEMA}_grp_${++opened}_${Date.now() % 100000}`
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-groups-secret', lockKey: 0x53554752 /* 'SUGR' — this file's own lane */ })
  return {
    port,
    table: (name) => `${schema}.${name}`,
    close: async () => {
      await port.close()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    },
  }
})
