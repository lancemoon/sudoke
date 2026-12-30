/**
 * Foreign keys and a rebuild (I3), run on every shipped engine — a rebuild empties tables, and a key with a deleting
 * action carries that over to the tables that point to them. What the rebuild fills again is right afterwards; what it
 * does not fill would be gone, or blanked, for good. So the kernel asks the engine first and refuses, with nothing
 * emptied. What happens without a deleting action is the database's own answer, pinned here.
 *
 * `lines` points to `orders`. The scenes vary the key and what the projector says about `lines`.
 */
import assert from 'node:assert/strict'
import { db, projectionTableGroups, rebuildProjections, registerAppProjector, registerStorage, resetKernelForTests, verifyProjectionTables } from '../src/index.js'
import type { SceneStore } from './undo-scenes.js'

/** Where `lines` is listed, if it is */
type Listed = 'initTables' | 'preservedTables' | 'outsideTables' | 'nowhere'

export async function assembleOrders({ port, table }: SceneStore, key: string, listed: Listed = 'initTables', opts: { reads?: boolean; parentsFirst?: boolean } = {}) {
  resetKernelForTests()
  registerStorage(port)
  const [orders, lines, notes] = ['orders', 'lines', 'notes'].map(table)
  await db.exec(`CREATE TABLE ${orders} (id TEXT PRIMARY KEY); CREATE TABLE ${lines} (id TEXT PRIMARY KEY, o TEXT DEFAULT NULL REFERENCES ${orders} (id) ${key}); CREATE TABLE ${notes} (id TEXT PRIMARY KEY)`)
  const ruled = listed === 'initTables' || listed === 'preservedTables'
  const init = listed === 'initTables' ? [lines, orders] : [orders]
  const other = [{ table: lines, reason: 'a test' }]
  registerAppProjector({
    initTables: [...(opts.parentsFirst ? init.reverse() : init), notes],
    preservedTables: listed === 'preservedTables' ? other : [],
    outsideTables: listed === 'outsideTables' ? other : [],
    rules: (on) => {
      on('order.made', async (p) => void (await db.prepare(`INSERT INTO ${orders} VALUES (?)`).run(p.id)), { writes: [orders] })
      on('note.left', async (p) => void (await db.prepare(`INSERT INTO ${notes} VALUES (?)`).run(p.id)), { writes: [notes] })
      if (ruled)
        on('line.made', async (p) => void (await db.prepare(`INSERT INTO ${lines} VALUES (?, ?) ON CONFLICT (id) DO NOTHING`).run(p.id, p.o)), { writes: [lines], ...(opts.reads ? { reads: [orders] } : {}) })
    },
  })
  const record = (type: string, payload: { id: string }) => port.appendDomainRow({ type, aggregate_type: 'x', aggregate_id: payload.id, payload }, new Date().toISOString())
  await record('order.made', { id: 'o1' })
  if (ruled) await record('line.made', { id: 'l1', o: 'o1' } as { id: string })
  await record('note.left', { id: 'n1' })
  await db.exec(`INSERT INTO ${orders} VALUES ('o1'); INSERT INTO ${lines} VALUES ('l1', 'o1'); INSERT INTO ${notes} VALUES ('n1')`)
  /** Every row of the three tables */
  const dump = async () => JSON.stringify(await Promise.all([orders, lines, notes].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all())))
  return { orders, lines, notes, dump }
}

export function rebuildKeyScenes(engine: string, test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<SceneStore>): void {
  const scene = (name: string, fn: (store: SceneStore) => Promise<void>) =>
    test(`${engine} rebuild: ${name}`, async () => {
      const store = await open()
      try {
        await fn(store)
      } finally {
        await store.close()
      }
    })
  const messageOf = async (rebuild: () => Promise<unknown>): Promise<string> => {
    try {
      await rebuild()
    } catch (err) {
      return (err as Error).message
    }
    return 'nothing was refused'
  }

  for (const action of ['CASCADE', 'SET NULL', 'SET DEFAULT'])
    scene(`ON DELETE ${action} from a table of another group — refused before anything is emptied, and rebuilding everything works`, async (store) => {
      const f = await assembleOrders(store, `ON DELETE ${action}`)
      const before = await f.dump()
      const says = await messageOf(() => rebuildProjections({ table: f.orders }))
      assert.equal(await f.dump(), before)
      assert.ok(says.startsWith('Rebuild refused'), says)
      assert.ok(says.includes(`${f.lines} (foreign key to ${f.orders}, ON DELETE ${action})`), says)
      assert.match(says, /Either rebuild everything with rebuildProjections\(\)/)
      assert.ok(says.includes(`name ${f.orders} in the \`reads\``), says)

      await rebuildProjections({ table: f.lines }) // the key points away from it: nothing else changes
      await rebuildProjections({ table: f.notes })
      await rebuildProjections()
      assert.deepEqual(await verifyProjectionTables(), [])
      assert.equal(await f.dump(), before)
    })

  for (const [listed, action] of [['preservedTables', 'CASCADE'], ['outsideTables', 'SET NULL'], ['nowhere', 'CASCADE']] as const)
    scene(`ON DELETE ${action} from a table that no rebuild fills (${listed}) — a full rebuild is refused too, and so is the verification`, async (store) => {
      const f = await assembleOrders(store, `ON DELETE ${action}`, listed)
      const before = await f.dump()
      for (const rebuild of [() => rebuildProjections(), () => rebuildProjections({ table: f.orders }), () => verifyProjectionTables()]) {
        const says = await messageOf(rebuild)
        assert.equal(await f.dump(), before)
        assert.ok(says.includes(`${f.lines} (foreign key to ${f.orders}, ON DELETE ${action})`), says)
        assert.doesNotMatch(says, /rebuild everything/, 'that would not help')
        assert.match(says, /DEFERRABLE INITIALLY DEFERRED/)
      }
      await rebuildProjections({ table: f.notes })
      assert.equal(await f.dump(), before, 'a group nothing points to')
    })

  scene('a preserved table that belongs to the group is written again and not filled: a deleting key from it still stops the rebuild', async (store) => {
    const f = await assembleOrders(store, 'ON DELETE CASCADE', 'preservedTables', { reads: true })
    assert.deepEqual(projectionTableGroups().find((g) => g.tables.includes(f.orders)), { tables: [f.orders], preservedTables: [f.lines], events: ['line.made', 'order.made'] })
    await db.exec(`INSERT INTO ${f.lines} VALUES ('by hand', 'o1')`) // no event would bring it back
    const before = await f.dump()
    const says = await messageOf(() => rebuildProjections({ table: f.orders }))
    assert.ok(says.includes(`${f.lines} (foreign key to ${f.orders}, ON DELETE CASCADE)`), says)
    assert.equal(await f.dump(), before)
  })

  scene('a group whose own tables point to each other is rebuilt, whichever of them is emptied first', async (store) => {
    const f = await assembleOrders(store, 'ON DELETE CASCADE', 'initTables', { reads: true, parentsFirst: true })
    const before = await f.dump()
    await db.exec(`UPDATE ${f.lines} SET o = NULL`)
    await rebuildProjections({ table: f.orders })
    assert.equal(await f.dump(), before)
    await rebuildProjections()
    assert.equal(await f.dump(), before)
  })

  scene('without a deleting action the database decides: it refuses while rows point there, and nothing is lost', async (store) => {
    const f = await assembleOrders(store, '')
    const before = await f.dump()
    assert.match(await messageOf(() => rebuildProjections({ table: f.orders })), /foreign key/i)
    assert.equal(await f.dump(), before)
    await rebuildProjections()
    assert.equal(await f.dump(), before, 'initTables lists the lines first')
    await db.exec(`DELETE FROM ${f.lines}`)
    await rebuildProjections({ table: f.orders })
  })

  scene('without a deleting action, checked at the commit: the rows are back by then, so the rebuild passes', async (store) => {
    const f = await assembleOrders(store, 'DEFERRABLE INITIALLY DEFERRED', 'outsideTables')
    const before = await f.dump()
    await rebuildProjections()
    await rebuildProjections({ table: f.orders })
    assert.deepEqual(await verifyProjectionTables(), [])
    assert.equal(await f.dump(), before)
  })
}
