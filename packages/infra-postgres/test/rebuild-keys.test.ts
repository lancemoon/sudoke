/** Foreign keys and a rebuild on Postgres: the shared scenes (packages/kernel/test/rebuild-keys-scenes.ts), and what only
 * this engine has — schemas, partitions and inheritance. Same gating as the other Postgres suites. */
import test from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { rebuildKeyScenes } from '../../kernel/test/rebuild-keys-scenes.js'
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

const open = async () => {
  const schema = `${BASE_SCHEMA}_keys_${++opened}_${Date.now() % 100000}`
  const port = postgresStorage({ url: PG_URL!, schema, jwtSecret: 'pg-keys-secret', lockKey: 0x53554b59 /* 'SUKY' — this file's own lane */ })
  return {
    schema,
    port,
    table: (name: string) => `${schema}.${name}`,
    close: async () => {
      await port.close()
      await admin!.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE; DROP SCHEMA IF EXISTS ${schema}_app CASCADE`)
    },
  }
}

rebuildKeyScenes('Postgres', maybe, open)

maybe('changedByEmptying: tables are told apart by schema, and a partition or an inheriting table belongs to its parent', async () => {
  const store = await open()
  try {
    const { port, schema: K } = store
    const A = `${K}_app`
    await port.sql.exec(`CREATE SCHEMA ${A};
      CREATE TABLE ${K}.items (id INT PRIMARY KEY); CREATE TABLE ${A}.items (id INT PRIMARY KEY);
      CREATE TABLE ${A}.tags (item INT REFERENCES ${A}.items ON DELETE CASCADE); CREATE TABLE ${K}.tags (item INT REFERENCES ${K}.items ON DELETE SET NULL);
      CREATE TABLE ${A}."Odd ""name" (item INT REFERENCES ${A}.items ON DELETE CASCADE, plain INT REFERENCES ${A}.items ON DELETE RESTRICT);
      CREATE TABLE ${A}.part (id INT PRIMARY KEY) PARTITION BY RANGE (id);
      CREATE TABLE ${A}.part_a PARTITION OF ${A}.part FOR VALUES FROM (0) TO (10); CREATE TABLE ${A}.part_b PARTITION OF ${A}.part FOR VALUES FROM (10) TO (20);
      CREATE TABLE ${A}.on_whole (p INT REFERENCES ${A}.part ON DELETE CASCADE); CREATE TABLE ${A}.on_a (p INT REFERENCES ${A}.part_a ON DELETE CASCADE);
      CREATE TABLE ${A}.split (id INT, i INT REFERENCES ${K}.items ON DELETE CASCADE) PARTITION BY RANGE (id); CREATE TABLE ${A}.split_a PARTITION OF ${A}.split FOR VALUES FROM (0) TO (10);
      CREATE TABLE ${A}.base (id INT); CREATE TABLE ${A}.special (PRIMARY KEY (id)) INHERITS (${A}.base); CREATE TABLE ${A}.on_special (s INT REFERENCES ${A}.special ON DELETE CASCADE)`)
    const told = async (...tables: string[]) => (await port.changedByEmptying(tables)).map((k) => `${k.table} -> ${k.references} ${k.onDelete}`.replaceAll(`${A}.`, 'app.').replaceAll(`${K}.`, 'kernel.')).sort()
    assert.deepEqual(await told(`${A}.items`), ['app.Odd "name -> app.items CASCADE', 'app.tags -> app.items CASCADE'])
    const inKernelSchema = ['app.split -> kernel.items CASCADE', 'kernel.tags -> kernel.items SET NULL']
    assert.deepEqual(await told('items'), inKernelSchema, 'a bare name is a table of the kernel schema; a referencing partition is told as its table, once')
    assert.deepEqual(await told(`${K}.items`), inKernelSchema)
    assert.deepEqual(await told('items', 'tags', `${A}.split`), [], 'emptied themselves')
    assert.deepEqual(await told(`${A}.part`), ['app.on_a -> app.part CASCADE', 'app.on_whole -> app.part CASCADE'], 'emptying the whole empties its partitions')
    assert.deepEqual(await told(`${A}.part_a`), ['app.on_a -> app.part CASCADE', 'app.on_whole -> app.part CASCADE'], 'and a key to the whole reaches from a partition')
    assert.deepEqual(await told(`${A}.part_b`), ['app.on_whole -> app.part CASCADE'])
    assert.deepEqual(await told(`${A}.base`), ['app.on_special -> app.special CASCADE'], 'DELETE reaches the tables that inherit')
    assert.deepEqual(await told(), [])
    assert.deepEqual(await told('nothing'), [])

    // what is told is what happens
    await port.sql.exec(`INSERT INTO ${A}.part VALUES (1), (11); INSERT INTO ${A}.on_whole VALUES (1), (11); INSERT INTO ${A}.on_a VALUES (1); INSERT INTO ${A}.special VALUES (1); INSERT INTO ${A}.on_special VALUES (1)`)
    for (const [table, alsoChanged] of [['part', ['on_a', 'on_whole']], ['base', ['on_special']]] as const) {
      const undo = new Error('undo')
      await assert.rejects(
        port.rebuild([`${A}.${table}`], async () => {
          for (const name of alsoChanged) assert.equal((await port.sql.prepare(`SELECT 1 FROM ${A}.${name}`).all()).length, 0, name)
          throw undo
        }),
        (err) => err === undo,
      )
    }
  } finally {
    await store.close()
  }
})
