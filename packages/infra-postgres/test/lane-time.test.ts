/** The time in the write lane: the shared scenes (packages/kernel/test/lane-time-scenes.ts) on Postgres, where the lane is a lock of the
 * database and the wait for it is not counted. Same gating as the other Postgres suites. */
import test from 'node:test'
import postgres from 'postgres'
import { laneTimeScenes } from '../../kernel/test/lane-time-scenes.js'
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

laneTimeScenes(maybe, async () => {
  const schema = `${BASE_SCHEMA}_lane_${++opened}_${Date.now() % 100000}`
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-lane-secret', lockKey: 0x53554c54 /* 'SULT' — this file's own lane */ })
  return {
    port,
    table: (name) => `${schema}.${name}`,
    close: async () => {
      await port.close()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    },
  }
})
