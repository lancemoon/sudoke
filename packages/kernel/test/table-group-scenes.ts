/**
 * What a rule reads without saying so (I3), run on every shipped engine — no engine can tell which tables were read, so the table check
 * does not find it. It shows when one group is rebuilt alone: the rule then finds the other table as it is today, not as it was
 * when the event was recorded. `verifyTableGroups` compares the two ways of rebuilding, before anybody relies on the shorter one.
 *
 * A price is set, a sale copies it, the price is set again.
 *
 * The second half is about a table that a rebuild does not empty and that rules write all the same: accounts, some of them made by hand. A
 * rebuild that runs only some of its rules leaves it at an old value, and gives a demoted owner the role back.
 */
import assert from 'node:assert/strict'
import * as kernel from '../src/index.js'
import { groupDifferences } from '../src/projections.js'
import type { SceneStore } from './undo-scenes.js'

const { db, rebuildProjections, registerAppProjector, registerStorage, resetKernelForTests, verifyTableGroups } = kernel

export function tableGroupScenes(engine: string, test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<SceneStore>): void {
  async function assemble({ port, table }: SceneStore, declared: { sales?: boolean; totals?: boolean } = {}) {
    resetKernelForTests()
    registerStorage(port)
    const [prices, sales, totals, notes] = ['prices', 'sales', 'totals', 'notes'].map(table)
    await db.exec(`CREATE TABLE ${prices} (item TEXT PRIMARY KEY, price INTEGER); CREATE TABLE ${sales} (id TEXT, price INTEGER); CREATE TABLE ${totals} (id TEXT, total INTEGER); CREATE TABLE ${notes} (text TEXT)`)
    registerAppProjector({
      initTables: [prices, sales, totals, notes],
      preservedTables: [],
      rules: (on) => {
        on('price.set', async (p) => void (await db.prepare(`INSERT INTO ${prices} VALUES (?, ?) ON CONFLICT (item) DO UPDATE SET price = excluded.price`).run(p.item, p.price)), { writes: [prices] })
        on('sale.made', async (p) => void (await db.prepare(`INSERT INTO ${sales} SELECT ?, price FROM ${prices} WHERE item = ?`).run(p.id, p.item)), { writes: [sales], reads: declared.sales ? [prices] : [] })
        on('day.closed', async (p) => void (await db.prepare(`INSERT INTO ${totals} SELECT ?, sum(price) FROM ${sales}`).run(p.id)), { writes: [totals], reads: declared.totals ? [sales] : [] })
        on('note.left', async (p) => void (await db.prepare(`INSERT INTO ${notes} VALUES (?)`).run(p.id)), { writes: [notes] })
      },
    })
    const record = (type: string, payload: Record<string, unknown>) => port.appendDomainRow({ type, aggregate_type: 'x', aggregate_id: 'x', payload }, new Date().toISOString())
    for (const [type, payload] of [
      ['note.left', { id: 'same' }], ['note.left', { id: 'same' }], ['price.set', { item: 'pen', price: 1 }], ['sale.made', { id: 's1', item: 'pen' }], ['day.closed', { id: 'd1' }],
      ['price.set', { item: 'pen', price: 9 }], ['sale.made', { id: 's2', item: 'pen' }],
    ] as const) await record(type, payload)
    await rebuildProjections()
    const rowsOf = (name: string) => db.prepare(`SELECT * FROM ${name}`).all()
    const dump = async () => JSON.stringify(await Promise.all([prices, sales, totals, notes].map(rowsOf)))
    return { prices, sales, totals, notes, record, rowsOf, dump }
  }
  const scene = (name: string, fn: (store: SceneStore) => Promise<void>) =>
    test(`${engine} groups: ${name}`, async () => {
      const store = await open()
      try {
        await fn(store)
      } finally {
        resetKernelForTests()
        await store.close()
      }
    })

  scene('an undeclared read shows as a table that comes out differently alone, and nothing stays of the look', async (store) => {
    const f = await assemble(store)
    const before = await f.dump()
    assert.deepEqual(await verifyTableGroups({ rowsOf: f.rowsOf }), [
      { table: f.sales, group: [f.sales], onlyAlone: 1, onlyTogether: 1 }, // s1 for 9 instead of 1; s2 is right by chance
      { table: f.totals, group: [f.totals], onlyAlone: 1, onlyTogether: 1 }, // the sum of today
    ])
    assert.equal(await f.dump(), before)
    // the difference is a real one
    await rebuildProjections({ table: f.sales })
    assert.notEqual(await f.dump(), before)
    assert.equal((await verifyTableGroups({ rowsOf: f.rowsOf })).length, 2, 'the comparison is with a full rebuild, not with what the tables hold')
  })

  scene('what is declared is rebuilt together, and then nothing differs', async (store) => {
    const f = await assemble(store, { sales: true, totals: true })
    assert.deepEqual(kernel.projectionTableGroups().map((g) => g.tables), [[f.notes], [f.prices, f.sales, f.totals].sort()])
    assert.deepEqual(await verifyTableGroups({ rowsOf: f.rowsOf }), [])
  })

  scene('the order of rows says nothing, their number does', async (store) => {
    const f = await assemble(store, { sales: true, totals: true })
    let calls = 0
    const shuffled = async (name: string) => (await f.rowsOf(name)).sort(() => (++calls % 2 ? 1 : -1))
    assert.deepEqual(await verifyTableGroups({ rowsOf: shuffled }), [])
    let looks = 0
    const oneNoteLess = async (name: string) => (await f.rowsOf(name)).slice(name === f.notes && ++looks === 2 ? 1 : 0)
    assert.deepEqual(await verifyTableGroups({ rowsOf: oneNoteLess }), [{ table: f.notes, group: [f.notes], onlyAlone: 0, onlyTogether: 1 }])
    const odd = async (name: string) => [{ name, big: 2n ** 70n, at: new Date(0), bytes: new Uint8Array([1]) }]
    assert.deepEqual(await verifyTableGroups({ rowsOf: odd }), [], 'values JSON does not know')
  })

  scene('what goes wrong leaves the tables as they were: a dump that fails, a dump that is none, a ledger that moves meanwhile', async (store) => {
    const f = await assemble(store)
    const before = await f.dump()
    await assert.rejects(() => verifyTableGroups({ rowsOf: async () => Promise.reject(new Error('no such table')) }), /no such table/)
    await assert.rejects(() => verifyTableGroups({ rowsOf: (async () => undefined) as never }), /rowsOf.*answered no list of rows/)
    await assert.rejects(() => verifyTableGroups({} as never), /rowsOf/)
    const { rebuild } = store.port
    store.port.rebuild = async (tables, fn) => {
      await f.record('note.left', { id: 'meanwhile' })
      return rebuild(tables, fn)
    }
    await assert.rejects(() => verifyTableGroups({ rowsOf: f.rowsOf }), /events were recorded meanwhile/)
    store.port.rebuild = rebuild
    assert.equal(await f.dump(), before)
  })

  /** Accounts are written by the rules of three events, and a badge copies the role its owner had that day. `root` was made by hand, and so was
   * the change of `b`'s role: no event tells of either */
  async function assembleAccounts({ port, table }: SceneStore, { roleChanged = true, badge = true } = {}) {
    resetKernelForTests()
    registerStorage(port)
    const [people, profiles, badges, notes] = ['people', 'profiles', 'badges', 'notes'].map(table)
    await db.exec(`CREATE TABLE ${people} (id TEXT PRIMARY KEY, role TEXT); CREATE TABLE ${profiles} (id TEXT PRIMARY KEY); CREATE TABLE ${badges} (id TEXT, role TEXT); CREATE TABLE ${notes} (text TEXT)`)
    registerAppProjector({
      initTables: [profiles, badges, notes],
      preservedTables: [{ table: people, reason: 'the first account is made by hand' }],
      rules: (on) => {
        on('person.registered', async (p) => {
          await db.prepare(`INSERT INTO ${people} VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET role = excluded.role`).run(p.id, p.role)
          await db.prepare(`INSERT INTO ${profiles} VALUES (?)`).run(p.id)
        }, { writes: [people, profiles] })
        on('person.roleChanged', async (p) => void (await db.prepare(`UPDATE ${people} SET role = ? WHERE id = ?`).run(p.role, p.id)), { writes: roleChanged ? [people] : [] })
        on('badge.printed', async (p) => void (await db.prepare(`INSERT INTO ${badges} SELECT id, role FROM ${people} WHERE id = ?`).run(p.id)), { writes: [badges], reads: badge ? [people] : [] })
        on('note.left', async (p) => void (await db.prepare(`INSERT INTO ${notes} VALUES (?)`).run(p.id)), { writes: [notes] })
      },
    })
    await db.exec(`INSERT INTO ${people} VALUES ('root', 'owner')`)
    for (const [type, payload] of [
      ['person.registered', { id: 'a', role: 'owner' }], ['person.registered', { id: 'b', role: 'staff' }], ['badge.printed', { id: 'a' }],
      ['note.left', { id: 'n' }], ['person.roleChanged', { id: 'a', role: 'staff' }],
    ] as const) await port.appendDomainRow({ type, aggregate_type: 'x', aggregate_id: 'x', payload }, new Date().toISOString())
    await rebuildProjections()
    const rowsOf = (name: string) => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()
    const accounts = async () => Object.fromEntries(((await rowsOf(people)) as Array<{ id: string; role: string }>).map((p) => [p.id, p.role]))
    assert.deepEqual(await accounts(), { a: 'staff', b: 'staff', root: 'owner' })
    await db.exec(`UPDATE ${people} SET role = 'guest' WHERE id = 'root'`)
    const dump = async () => JSON.stringify(await Promise.all([people, profiles, badges, notes].map(rowsOf)))
    return { people, profiles, badges, notes, accounts, rowsOf, dump }
  }

  scene('a preserved table is written by every rule of its own when a group with it is rebuilt: nobody gets an old role back', async (store) => {
    const f = await assembleAccounts(store)
    assert.deepEqual(kernel.projectionTableGroups(), [
      { tables: [f.badges, f.profiles].sort(), preservedTables: [f.people], events: ['badge.printed', 'person.registered', 'person.roleChanged'] },
      { tables: [f.notes], preservedTables: [], events: ['note.left'] },
    ])
    const before = await f.dump()
    for (const table of [f.profiles, f.badges, f.notes]) {
      await rebuildProjections({ table })
      assert.equal(await f.dump(), before, table)
    }
    assert.deepEqual(await f.accounts(), { a: 'staff', b: 'staff', root: 'guest' })
    assert.equal(JSON.stringify(await f.rowsOf(f.badges)), '[{"id":"a","role":"owner"}]', 'the badge shows the role of its day')
  })

  scene('the comparison looks at preserved tables: rows no event tells of are no difference, and they are left alone', async (store) => {
    const f = await assembleAccounts(store)
    // out of step with the ledger as well: both rebuilds begin with it, and neither may leave a trace
    await db.exec(`UPDATE ${f.people} SET role = 'by hand' WHERE id = 'b'; DELETE FROM ${f.people} WHERE id = 'a'`)
    const before = await f.dump()
    const asked: string[] = []
    assert.deepEqual(await verifyTableGroups({ rowsOf: (name) => (asked.push(name), f.rowsOf(name)) }), [])
    assert.ok(asked.filter((name) => name === f.people).length === 2, `once for everything, once for its group: ${asked}`)
    assert.equal(await f.dump(), before)
  })

  scene('a group that leaves out a rule of a preserved table is found by it', async (store) => {
    const f = await assembleAccounts(store)
    const before = await f.dump()
    // the groups as they were when tables of initTables alone made them
    const alone = [{ tables: [f.badges], events: ['badge.printed'] }, { tables: [f.notes], events: ['note.left'] }, { tables: [f.profiles], events: ['person.registered'] }]
    assert.deepEqual(await groupDifferences(alone, f.rowsOf), [
      { table: f.badges, group: [f.badges], onlyAlone: 1, onlyTogether: 1 }, // the role of today
      { table: f.people, group: [f.profiles], onlyAlone: 1, onlyTogether: 1 }, // an owner again
    ])
    assert.equal(await f.dump(), before)
  })

  scene('the same from the outside: a rule that does not say it writes a preserved table, and one that does not say it reads it', async (store) => {
    const f = await assembleAccounts(store, { roleChanged: false, badge: false })
    const before = await f.dump()
    assert.deepEqual(await verifyTableGroups({ rowsOf: f.rowsOf }), [
      { table: f.badges, group: [f.badges], onlyAlone: 1, onlyTogether: 1 },
      { table: f.people, group: [f.profiles], onlyAlone: 1, onlyTogether: 1 },
    ])
    assert.equal(await f.dump(), before)
  })
}
