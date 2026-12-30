/**
 * Table declarations (I3) — every table is of one of three kinds, every projection rule says which it writes, and an
 * assembly whose declarations contradict each other does not boot. What follows from them is tested here too: which
 * tables are rebuilt together, and that rebuilding one group leaves every other table alone.
 *
 * Whether the declarations agree with what the code does is table-check.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { defaultKernelState } from '../src/state.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { catalogConsistencyErrors, commandRevisionOf, db, executeCommand, outsideLedger, projectionTableGroups, PROTOCOL_VERSION, rebuildProjections, registerAppProjector, resetKernelForTests } = kernel

const noop = async () => {}
const reason = 'a test'
type Projector = Omit<Partial<kernel.AppProjector>, 'rules'> & { rules?: kernel.AppProjector['rules'] }
const register = (p: Projector) => {
  resetKernelForTests()
  registerAppProjector({ initTables: [], preservedTables: [], rules: () => {}, ...p })
}
/** What the seal says about the tables of one projector, on an engine that has schemas or does not */
const errorsOf = (p: Projector, kernelSchema?: string): string[] => {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(Object.assign(storage, kernelSchema === undefined ? {} : { kernelSchema }))
  registerAccounts()
  registerAppProjector({ initTables: [], preservedTables: [], rules: () => {}, ...p })
  const errors = catalogConsistencyErrors()
  if (errors.length > 0) assert.throws(kernel.sealRegistries, /assembly defect/)
  storage.close()
  return errors
}

test('a rule without a declaration fails the registration, with all of its kind in one sentence that shows both ways to declare', () => {
  assert.throws(
    () => register({ initTables: ['items'], rules: (on) => (on('a.made', noop), on('a.left', noop), on('a.seen', noop, { writes: [] })) }),
    (err: Error) => {
      assert.match(err.message, /\[a\.made, a\.left\]/)
      assert.match(err.message, /on\.tables\(\{ writes: \['…'\] \}/)
      assert.match(err.message, /on\('a\.made', apply, \{ writes: \['…'\] \}\)/)
      assert.match(err.message, /writes: \[\]/)
      return true
    },
  )
})

test('a malformed declaration names the rule, or the group, and the member', () => {
  const bad: Array<[unknown, RegExp]> = [
    [{}, /'a\.made'.*`writes` must be a list/],
    [{ write: ['items'] }, /`writes` must be a list/],
    [{ writes: 'items' }, /`writes` must be a list/],
    [{ writes: ['items'], reads: 'x' }, /`reads` must be a list/],
    [{ writes: ['a.b.c'] }, /invalid table name in `writes`: a\.b\.c/],
    [{ writes: ['items'], reads: ['x y'] }, /invalid table name in `reads`: x y/],
  ]
  for (const [tables, says] of bad) assert.throws(() => register({ rules: (on) => on('a.made', noop, tables as kernel.RuleTables) }), says, JSON.stringify(tables))
  assert.throws(() => register({ rules: (on) => on.tables({ writes: ['x;'] }, () => {}) }), /on\.tables.*invalid table name/)
  let late!: kernel.ProjectionRules
  register({ rules: (on) => void (late = on) })
  assert.throws(() => late('a.made', noop, { writes: [] }), /too late/)
})

test('a group declares for its rules; a declaration of the rule replaces it, and does not leak to the next one', () => {
  register({
    initTables: ['items', 'notes', 'tags', 'log'],
    rules: (on) => {
      on.tables({ writes: ['items'], reads: ['tags'] }, () => {
        on('a.made', noop)
        on('a.noted', noop, { writes: ['notes'] })
        on.tables({ writes: ['tags'] }, () => on('a.tagged', noop))
        on('a.left', noop)
      })
      on('a.seen', noop, { writes: ['log'] })
    },
  })
  assert.deepEqual(projectionTableGroups(), [
    { tables: ['items', 'tags'], preservedTables: [], events: ['a.left', 'a.made', 'a.tagged'] },
    { tables: ['log'], preservedTables: [], events: ['a.seen'] },
    { tables: ['notes'], preservedTables: [], events: ['a.noted'] }, // had the group's been added, it would be joined to items and tags
  ])
  assert.throws(
    () => register({ initTables: ['items'], rules: (on) => (on.tables({ writes: ['items'] }, () => on('a.made', noop)), on('a.left', noop)) }),
    /which tables they write: \[a\.left\]/,
    'a rule after the group is on its own',
  )
})

test('a table is in one list, the kernel\'s own in none, and what the ledger does not rebuild has a reason', () => {
  const cases: Array<[Projector, RegExp]> = [
    [{ outsideTables: [{ table: 'a b', reason }] }, /Invalid outside table name/],
    [{ outsideTables: [{ table: 'Events', reason }] }, /cannot be a table outside the ledger: Events.*kernel-owned/],
    [{ preservedTables: [{ table: 'idempotency', reason }] }, /cannot be a preserved table: idempotency.*kernel-owned/],
    [{ initTables: ['jobs'], outsideTables: [{ table: 'Jobs', reason }] }, /both init and outside: Jobs — pick one/],
    [{ preservedTables: [{ table: 'jobs', reason }], outsideTables: [{ table: 'jobs', reason }] }, /both preserved and outside: jobs/],
    [{ outsideTables: [{ table: 'jobs', reason }, { table: 'JOBS', reason }] }, /Outside tables collide case-insensitively/],
    [{ outsideTables: [{ table: 'jobs', reason: ' ' }] }, /outside table jobs needs a reason/],
  ]
  for (const [p, says] of cases) assert.throws(() => register(p), says, JSON.stringify(p))
})

test('the same judgments wait for the engine where a name alone does not decide: schemas, and the bare name of a qualified table', () => {
  const outside = (table: string): Projector => ({ outsideTables: [{ table, reason }] })
  assert.match(errorsOf(outside('app.jobs')).join(), /'app\.jobs' is schema-qualified, but the registered storage engine declares no kernel schema/)
  assert.deepEqual(errorsOf(outside('app.jobs'), 'core'), [])
  assert.match(errorsOf(outside('CORE.events'), 'core').join(), /cannot be a table outside the ledger: CORE\.events/)
  assert.deepEqual(errorsOf(outside('app.events'), 'core'), [], "the app's own table of that name")
  const fill = (table: string): kernel.AppProjector['rules'] => (on) => on('a.made', noop, { writes: [table] })
  assert.match(errorsOf({ initTables: ['jobs'], ...outside('core.jobs'), rules: fill('jobs') }, 'core').join(), /both init and outside: jobs \/ core\.jobs/)
  assert.deepEqual(errorsOf({ initTables: ['core.items'], rules: fill('Items') }, 'core'), [], 'a rule may use the other spelling')
  assert.match(errorsOf({ initTables: ['app.items'], rules: fill('items') }, 'core').join(), /in no table list: items/, 'but not the name of another table')
})

test('the seal holds the rules against the lists', () => {
  const rules = (tables: kernel.RuleTables): kernel.AppProjector['rules'] => (on) => on('a.made', noop, tables)
  const cases: Array<[string, Projector, RegExp[]]> = [
    ['a write in no list', { initTables: ['items'], rules: rules({ writes: ['items', 'itmes'] }) }, [/write a table that is in no table list: itmes \(a\.made\) — add it to initTables .* or to preservedTables/]],
    ['a kernel table', { rules: rules({ writes: ['events'] }) }, [/in no table list: events/]],
    ['a table nobody fills', { initTables: ['items', 'orphan'], rules: rules({ writes: ['items'] }) }, [/No projection rule writes the init table orphan — a replay would empty it and never fill it/]],
    ['a read is no write', { initTables: ['items', 'tags'], rules: rules({ writes: ['items'], reads: ['tags'] }) }, [/No projection rule writes the init table tags/]],
    ['a write outside the ledger', { outsideTables: [{ table: 'jobs', reason }], rules: rules({ writes: ['jobs'] }) }, [/declared outside the ledger: jobs \(a\.made\).*move it to initTables or preservedTables/]],
    ['a read of a table nobody declared', { initTables: ['items'], rules: rules({ writes: ['items'], reads: ['users', 'prices'] }) }, [/read of a table that is in no table list: users \(a\.made\) — /, /in no table list: prices/]],
  ]
  for (const [what, p, says] of cases) {
    const errors = errorsOf(p)
    assert.equal(errors.length, says.length, `${what}: ${errors.join('\n')}`)
    says.forEach((re, i) => assert.match(errors[i], re, what))
  }
  assert.deepEqual(errorsOf({ initTables: ['items'], preservedTables: [{ table: 'users', reason }], rules: rules({ writes: ['items', 'users'] }) }), [], 'a rule may write a table that a replay does not empty')
})

test('outsideLedger serves declared tables only: a call before the seal is judged at the seal, a later one at once', async () => {
  const assemble = (p: Projector) => {
    register(p)
    const storage = sqliteOperationStorage()
    kernel.registerStorage(storage)
    registerAccounts()
    return storage
  }
  const declared = { outsideTables: [{ table: 'jobs', reason }] }
  let storage = assemble(declared)
  outsideLedger('jobs')
  outsideLedger('caches')
  assert.deepEqual(catalogConsistencyErrors(), ["Not declared as a table outside the ledger: caches — list it in registerAppProjector: outsideTables: [{ table: 'caches', reason: '…' }]"])
  assert.throws(kernel.sealRegistries, /Not declared as a table outside the ledger: caches/)
  storage.close()

  storage = assemble({ ...declared, initTables: ['items'], rules: (on) => on('a.made', noop, { writes: ['items'] }) })
  const early = outsideLedger('Jobs')
  await db.exec('CREATE TABLE jobs (id TEXT)')
  await early.exec("INSERT INTO jobs VALUES ('boot')") // before the seal: a seed step
  kernel.sealRegistries()
  assert.throws(() => outsideLedger('caches'), /outsideTables: \[\{ table: 'caches'/)
  assert.throws(() => outsideLedger('items'), /Not a table outside the ledger: items — it is listed in initTables/)
  await outsideLedger('jobs').prepare('INSERT INTO jobs VALUES (?)').run('later')
  await early.prepare('INSERT INTO jobs VALUES (?)').run('early handle')
  assert.equal((await db.prepare('SELECT * FROM jobs').all()).length, 3)
  storage.close()

  // a handle from an earlier assembly (a module loaded once) is held to the one that is running
  storage = assemble({})
  kernel.sealRegistries()
  assert.throws(() => early.prepare('SELECT 1'), /Not declared as a table outside the ledger: Jobs/)
  storage.close()
})

// ——— groups

/** Three groups: items+tags (one rule writes both), totals+daily (one is computed from the other) and notes. The table
 * `profiles` is written by a rule as well and never emptied */
async function shop() {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  await db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE tags (item TEXT, tag TEXT); CREATE TABLE totals (day TEXT PRIMARY KEY, n INTEGER);
    CREATE TABLE daily (seq INTEGER PRIMARY KEY, share TEXT); CREATE TABLE notes (seq INTEGER PRIMARY KEY, body TEXT); CREATE TABLE profiles (id TEXT PRIMARY KEY, seen INTEGER NOT NULL DEFAULT 0)`)
  kernel.registerRoles(['clerk'])
  const payload = z.strictObject({ id: z.string(), text: z.string() })
  const types = ['item.made', 'item.renamed', 'sale.counted', 'sale.shared', 'note.left']
  kernel.registerEventContracts(Object.fromEntries(types.map((t) => [t, payload])))
  const applied: string[] = []
  registerAppProjector({
    initTables: ['items', 'tags', 'totals', 'daily', 'notes'],
    preservedTables: [{ table: 'profiles', reason: 'the last visit is written by the server as well' }],
    rules: (on) => {
      const rule = (type: string, apply: (p: { id: string; text: string }, ctx: kernel.ProjectContext) => Promise<unknown>, tables?: kernel.RuleTables) =>
        on(type, async (p, ctx) => (applied.push(type), void (await apply(p, ctx))), tables)
      rule('item.made', async (p, ctx) => {
        await db.prepare('INSERT INTO items VALUES (?, ?)').run(p.id, p.text)
        await db.prepare('INSERT INTO tags VALUES (?, ?)').run(p.id, `t${ctx.seq}`)
        await db.prepare('INSERT INTO profiles (id, seen) VALUES (?, 1) ON CONFLICT (id) DO UPDATE SET seen = seen + 1').run(p.id)
      }, { writes: ['items', 'tags', 'profiles'] })
      on.tables({ writes: ['items'] }, () => rule('item.renamed', (p) => db.prepare('UPDATE items SET name = ? WHERE id = ?').run(p.text, p.id)))
      rule('sale.counted', (p) => db.prepare('INSERT INTO totals VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET n = n + 1').run(p.id), { writes: ['totals'] })
      rule('sale.shared', async (p, ctx) => {
        const { n } = (await db.prepare('SELECT n FROM totals WHERE day = ?').get(p.id)) as { n: number }
        await db.prepare('INSERT INTO daily VALUES (?, ?)').run(ctx.seq, `1/${n}`)
      }, { writes: ['daily'], reads: ['totals'] })
      rule('note.left', (p, ctx) => db.prepare('INSERT INTO notes VALUES (?, ?)').run(ctx.seq, p.text), { writes: ['notes'] })
    },
  })
  kernel.registerCommand({
    name: 'shop.write', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.strictObject({ type: z.string(), id: z.string(), text: z.string() }), output: z.null(),
    execute: async ({ type, id, text }) => ({ events: [{ type, aggregate_type: 'shop', aggregate_id: id, payload: { id, text } }], result: null }),
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(types.map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  kernel.sealRegistries()
  const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  for (const [type, id, text] of [
    ['item.made', 'i1', 'one'], ['sale.counted', 'mon', ''], ['sale.shared', 'mon', ''], ['item.made', 'i2', 'two'], ['note.left', 'n', 'hello'],
    ['sale.counted', 'mon', ''], ['item.renamed', 'i1', 'uno'], ['sale.shared', 'mon', ''], ['note.left', 'n', 'bye'], ['item.renamed', 'i2', 'dos'],
  ]) {
    const r = await executeCommand('shop.write', { type, id, text, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('shop.write')!, protocolVersion: PROTOCOL_VERSION } }, me)
    assert.ok(r.ok, JSON.stringify(r))
  }
  /** Every row of every table, the kernel's own included, down to the row ids */
  const dump = (): Record<string, string> =>
    Object.fromEntries(
      (storage.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => [
        name,
        JSON.stringify(storage.raw.prepare(`SELECT * FROM "${name}" ORDER BY 1, 2`).all()),
      ]),
    )
  return { storage, applied, dump }
}

test('the groups follow from what the rules write and read, and the inventory publishes the declarations', async () => {
  const f = await shop()
  const groups = [
    { tables: ['daily', 'totals'], preservedTables: [], events: ['sale.counted', 'sale.shared'] },
    { tables: ['items', 'tags'], preservedTables: ['profiles'], events: ['item.made', 'item.renamed'] },
    { tables: ['notes'], preservedTables: [], events: ['note.left'] },
  ]
  assert.deepEqual(projectionTableGroups(), groups)
  const { projections } = JSON.parse(JSON.stringify(kernel.buildCatalogInventory()))
  assert.deepEqual(projections, {
    initTables: ['daily', 'items', 'notes', 'tags', 'totals'],
    preservedTables: [{ table: 'profiles', reason: 'the last visit is written by the server as well' }],
    outsideTables: [],
    rules: [
      { event: 'item.made', writes: ['items', 'profiles', 'tags'], reads: [] },
      { event: 'item.renamed', writes: ['items'], reads: [] },
      { event: 'note.left', writes: ['notes'], reads: [] },
      { event: 'sale.counted', writes: ['totals'], reads: [] },
      { event: 'sale.shared', writes: ['daily'], reads: ['totals'] },
    ],
    groups,
  })
  f.storage.close()
})

test('rebuilding one table repairs its group and leaves every other table as it is, wrong rows included', async () => {
  const f = await shop()
  const good = f.dump()
  f.storage.raw.exec("UPDATE items SET name = 'corrupt'; DELETE FROM tags; UPDATE notes SET body = 'corrupt'; UPDATE totals SET n = 99")
  const broken = f.dump()
  f.applied.length = 0
  await rebuildProjections({ table: 'Tags' })
  assert.deepEqual([...f.applied], ['item.made', 'item.made', 'item.renamed', 'item.renamed'], 'only its rules ran, in the order of the ledger')
  const after = f.dump()
  assert.deepEqual([after.items, after.tags], [good.items, good.tags], 'the group is right again, the table that was not named too')
  const { items: _i, tags: _t, profiles, ...others } = after
  for (const [name, rows] of Object.entries(others)) assert.equal(rows, broken[name], `${name} is untouched`)
  assert.notEqual(broken.notes, good.notes)
  assert.deepEqual(JSON.parse(profiles), [{ id: 'i1', seen: 2 }, { id: 'i2', seen: 2 }], 'a table that is not emptied is written again by the rules that ran')

  await rebuildProjections({ table: 'daily' })
  assert.deepEqual([f.dump().daily, f.dump().totals], [good.daily, good.totals], 'what a rule reads is rebuilt with it, so it finds the count of its own time')
  assert.equal(f.dump().notes, broken.notes)
  f.storage.close()
})

test('a preserved table that rules write ties a group together, whichever way it is spelled, and a rule that ends in none is in none', () => {
  const tables = { initTables: ['app.badges', 'profiles', 'notes'], preservedTables: ['people', 'settings', 'visits'].map((table) => ({ table, reason })) }
  const errors = errorsOf({
    ...tables,
    rules: (on) => {
      on('person.registered', noop, { writes: ['People', 'profiles'] })
      on('person.roleChanged', noop, { writes: ['core.people'] })
      on('badge.printed', noop, { writes: ['app.badges'], reads: ['people'] })
      on('note.left', noop, { writes: ['notes'], reads: ['settings'] }) // no rule writes settings: it is the same all through a replay
      on('door.opened', noop, { writes: ['visits'] })
      on('door.read', noop, { writes: [], reads: ['visits'] })
    },
  }, 'core')
  assert.deepEqual(errors, [])
  assert.deepEqual(projectionTableGroups(), [
    { tables: ['app.badges', 'profiles'], preservedTables: ['people'], events: ['badge.printed', 'person.registered', 'person.roleChanged'] },
    { tables: ['notes'], preservedTables: [], events: ['note.left'] },
  ])
})

test('rebuilding every group one by one gives what rebuilding everything gives', async () => {
  const f = await shop()
  const live = f.dump()
  for (const { tables } of projectionTableGroups()) await rebuildProjections({ table: tables[0] })
  const { profiles: _, ...parts } = f.dump()
  await rebuildProjections()
  const { profiles: __, ...whole } = f.dump()
  const { profiles: ___, ...first } = live
  assert.deepEqual(parts, whole)
  assert.deepEqual(whole, first)
  f.storage.close()
})

test('foreign keys: a group is emptied in the order of initTables, and a key from another group stops the rebuild', async () => {
  const assemble = async (onDelete: string, reads: string[]) => {
    register({
      initTables: ['z_lines', 'a_orders'], // children first, as a full rebuild needs them
      rules: (on) => {
        on('order.made', async (p) => void (await db.prepare('INSERT INTO a_orders VALUES (?)').run(p.id)), { writes: ['a_orders'] })
        on('line.made', async (p) => void (await db.prepare('INSERT INTO z_lines VALUES (?)').run(p.id)), { writes: ['z_lines'], reads })
      },
    })
    const storage = sqliteOperationStorage()
    kernel.registerStorage(storage)
    registerAccounts()
    await db.exec(`CREATE TABLE a_orders (id TEXT PRIMARY KEY); CREATE TABLE z_lines (id TEXT REFERENCES a_orders (id) ${onDelete})`)
    for (const type of ['order.made', 'line.made']) storage.insertLegacyDomainRow(type, 'order', 'o1', '{"id":"o1"}')
    await rebuildProjections()
    const lines = () => storage.raw.prepare('SELECT COUNT(*) AS n FROM z_lines').get()!.n
    assert.equal(lines(), 1)
    return { storage, lines }
  }
  let f = await assemble('', ['a_orders'])
  await rebuildProjections({ table: 'a_orders' })
  assert.equal(f.lines(), 1, 'one group: both are rebuilt')
  f.storage.close()
  f = await assemble('', [])
  await assert.rejects(() => rebuildProjections({ table: 'a_orders' }), /FOREIGN KEY/)
  assert.equal(f.lines(), 1, 'two groups without a cascade: refused by the database, nothing lost')
  f.storage.close()
  f = await assemble('ON DELETE CASCADE', [])
  await assert.rejects(() => rebuildProjections({ table: 'a_orders' }), /Rebuild refused — .*z_lines \(foreign key to a_orders, ON DELETE CASCADE\)/)
  assert.equal(f.lines(), 1, 'two groups with one: refused by the kernel, before the cascade (rebuild-keys-scenes.ts has the rest)')
  f.storage.close()
})

test('a failing rebuild of a group puts the group back', async () => {
  const f = await shop()
  f.storage.raw.exec("DROP TABLE tags; CREATE TABLE tags (item TEXT, tag TEXT CHECK (tag = 'none')); UPDATE items SET name = 'as before'")
  const before = f.dump()
  await assert.rejects(() => rebuildProjections({ table: 'items' }), /CHECK/)
  assert.deepEqual(f.dump(), before)
  f.storage.close()
})

test('a rebuild refuses a table it cannot rebuild, and a name that got lost', async () => {
  const f = await shop()
  const before = f.dump()
  for (const [table, says] of [
    ['nothing', /Unknown table: nothing — .*\[items, tags, totals, daily, notes\]/],
    ['profiles', /Not a table the ledger can rebuild: profiles — it is listed in preservedTables/],
    ['events', /Unknown table: events/],
    [undefined, /needs the name of a table/],
    ['', /needs the name of a table/],
  ] as const)
    await assert.rejects(() => rebuildProjections({ table } as { table: string }), says, String(table))
  assert.deepEqual(f.dump(), before)
  f.storage.close()
  resetKernelForTests()
  kernel.registerStorage(sqliteOperationStorage())
  registerAccounts()
  registerAppProjector({ initTables: ['items'], preservedTables: [], rules: () => {} })
  await assert.rejects(() => rebuildProjections({ table: 'items' }), /declarations are inconsistent.*No projection rule writes/)
})

test('users and delegations are the app\'s to declare: the kernel reads them, whoever fills them', () => {
  const rules: kernel.AppProjector['rules'] = (on) => on('a.made', noop, { writes: ['users', 'delegations'] })
  assert.deepEqual(errorsOf({ initTables: ['delegations'], preservedTables: [{ table: 'users', reason }], rules }), [], 'filled by events')
  assert.deepEqual(errorsOf({ initTables: ['delegations', 'users'], rules }), [], 'both')
  assert.deepEqual(errorsOf({ outsideTables: [{ table: 'users', reason }, { table: 'delegations', reason }] }), [], 'owned by somebody else')
  assert.deepEqual(errorsOf({}), [], 'and the kernel does not ask for them')
})

test('a rule may read a table that no rule writes: it joins no group, and the boot names the rule and the table', () => {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  registerAppProjector({
    initTables: ['items', 'sales'],
    preservedTables: [{ table: 'users', reason }],
    outsideTables: [{ table: 'rates', reason }],
    rules: (on) => {
      on('sale.made', noop, { writes: ['sales'], reads: ['users', 'rates', 'items'] })
      on('item.made', noop, { writes: ['items'], reads: ['rates'] })
      on('item.seen', noop, { writes: ['items'], reads: ['sales'] })
    },
  })
  assert.deepEqual(catalogConsistencyErrors(), [])
  assert.deepEqual(projectionTableGroups(), [{ tables: ['items', 'sales'], preservedTables: [], events: ['item.made', 'item.seen', 'sale.made'] }])
  const found = kernel.assemblyDiagnostics()
  assert.deepEqual(found.map((d) => [d.code, d.severity, d.detail]), [
    ['assembly.rule_reads_unrebuilt_table', 'warning', { rules: { 'item.made': ['rates'], 'sale.made': ['rates', 'users'] } }],
  ])
  assert.match(found[0].hint, /\[item\.made: rates; sale\.made: rates, users\]/)
  storage.close()
})

test('outsideLedger asks a sealed assembly once which tables are outside, not at every statement', async () => {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE queue (id TEXT); CREATE TABLE cache (id TEXT)')
  registerAppProjector({ initTables: [], preservedTables: [], outsideTables: [{ table: 'queue', reason }, { table: 'Cache', reason }], rules: () => {} })
  kernel.sealRegistries()
  const projector = defaultKernelState.projector!
  const { outsideTables } = projector
  let looks = 0
  Object.defineProperty(projector, 'outsideTables', { get: () => (looks++, outsideTables) })
  for (let i = 0; i < 5; i++) await outsideLedger(i % 2 ? 'queue' : 'cache').prepare('SELECT 1').get()
  assert.ok(looks <= 1, `${looks} looks for 5 statements`)
  assert.throws(() => outsideLedger('items'), /Not declared as a table outside the ledger: items/)
  storage.close()
})
