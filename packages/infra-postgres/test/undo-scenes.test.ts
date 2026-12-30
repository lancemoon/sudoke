/** The undo scenes on Postgres (the scenes live in packages/kernel/test/undo-scenes.ts), and what only an engine with
 * concurrent writers can show: a preview while somebody else commits. Same gating as the other Postgres suites. */
import test from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { assembleCards, undoScenes, type SceneStore } from '../../kernel/test/undo-scenes.js'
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

const open = async (): Promise<SceneStore> => {
  const schema = `${BASE_SCHEMA}_undo_${++opened}_${Date.now() % 100000}`
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-undo-secret', lockKey: 0x53555343 /* 'SUSC' — this file's own lane */ })
  return {
    port,
    table: (name) => `${schema}.${name}`,
    close: async () => {
      await port.close?.()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    },
  }
}

undoScenes('Postgres', maybe, open)

maybe('a preview sees one moment: a write that commits while it plans is not in it, and the execution notices', async () => {
  const store = await open()
  try {
    const c = await assembleCards(store)
    await c.run('card.create', { id: '1', title: 'A', colour: 'red' })
    const seq = await c.run('card.edit', { id: '1', title: 'B' })

    let resume!: () => void
    const written = new Promise<void>((r) => (resume = r))
    const planning = new Promise<void>((reached) => {
      c.hooks.beforeCurrent = async () => {
        reached()
        await written
      }
    })
    const pending = c.preview(seq) // it has read the operation, and has yet to read the card and the later events
    await planning
    c.hooks.beforeCurrent = undefined
    const later = await c.run('card.edit', { id: '1', title: 'C' })
    assert.equal((await c.read('1'))?.title, 'C', 'committed while the preview is open')
    resume()

    const p = await pending
    assert.deepEqual([p.status, p.changes], ['available', [{ target: 'card:1', field: 'title', before: 'B', after: 'A' }]], 'neither the new title nor the new event')
    assert.equal(await c.blockedBy(seq), later, 'the next preview has both')
    const res = await c.execute({ sourceSeq: seq, expectedPlanHash: p.planHash! }, c.me)
    assert.deepEqual([res.ok, (res as { code?: string }).code], [false, 'undo.later_change'])
    assert.equal((await c.read('1'))?.title, 'C')
  } finally {
    await store.close()
  }
})
