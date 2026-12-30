/**
 * check:ledger — on a ledger that was written through the gate: nothing found is success, each defect of a rule or a translation is named, and
 * the commands that held the write lane are listed. It does nothing before somebody says that this is a copy, and what it replays is
 * rolled back. On both engines, because a bare table name means another place on each.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { freshSchema, maybe, PG_URL, sql } from './postgres-env.mjs'
import { withApp } from './tools-app.mjs'

const COPY = '--on-a-copy'

test('without the acknowledgement nothing runs, and it says what would have', () =>
  withApp({}, ({ run, data }) => {
    const r = run('check-ledger')
    assert.equal(r.status, 2)
    assert.match(r.err, /💥 check:ledger — nothing was done\. .*keeps every other write waiting.*--on-a-copy/)
    assert.equal(existsSync(data), false, 'the app was not assembled')
  }))

/** The scenes, on an engine: `env` for the app, and what the read tables hold */
function scenes(engine, define, open) {
  define(`${engine}: a clean ledger passes, says beforehand where it is, and shows who held the write lane`, async () => {
    const { env, rows, where } = open()
    await withApp({}, async ({ run, seed, data }) => {
      seed(env)
      const before = await rows(data)
      const r = run('check-ledger', [COPY], env)
      assert.equal(r.status, 0, r.all)
      assert.match(r.err, /assembling tools-app with the environment of this shell; what its boot writes is written/)
      assert.match(r.err, where(data))
      assert.ok(r.err.indexOf('engine: ') < r.err.indexOf('comparing the declared tables'), 'where, before it begins')
      assert.doesNotMatch(r.out, /the app says something/)
      for (const title of ['event translations', 'declared tables', 'table groups']) assert.match(r.out, new RegExp(`✅ ${title}: nothing found`))
      assert.match(r.out, /✅ check:ledger — tools-app on /)
      assert.deepEqual(await rows(data), before)

      const json = run('check-ledger', [COPY, '--json', '--top', '2'], env)
      const found = JSON.parse(json.out)
      assert.deepEqual([found.ok, found.empty, found.engine, found.translations, found.tables, found.groups, found.lane.length, found.laneEntries], [true, false, engine, { found: [] }, { found: [] }, { found: [] }, 2, 5])
      const all = JSON.parse(run('check-ledger', [COPY, '--json'], env).out).lane
      assert.deepEqual(all.map((l) => `${l.command} ${l.result} ${l.count}`).sort(), ['batch ok 1', 'item.count ok 1', 'item.create ok 2', 'item.create refused 1', 'item.label ok 1'])
      for (const l of all) assert.ok(Number.isInteger(l.maxMs) && l.p95Ms <= l.maxMs)
    })
  })

  define(`${engine}: a ledger without an event is nothing checked, not all fine — unless something is found all the same`, async () => {
    const { env } = open()
    await withApp({}, ({ run }) => {
      const r = run('check-ledger', [COPY], env)
      assert.equal(r.status, 2, r.all)
      assert.doesNotMatch(r.out, /✅/)
      for (const title of ['event translations', 'declared tables', 'table groups']) assert.match(r.out, new RegExp(`⚠️  ${title}: nothing to check`))
      assert.match(r.out, /⚠️ {2}check:ledger — tools-app on .*: nothing was checked, because this ledger has no event\. .*just been set up.*not the copy you mean/)
      const json = JSON.parse(run('check-ledger', [COPY, '--json'], env).out)
      assert.deepEqual([json.ok, json.empty, json.translations], [false, true, { found: [] }])
      const wrong = run('check-ledger', [COPY], { ...env, FIX_DEFECT: 'cascade' })
      assert.equal(wrong.status, 1, wrong.all)
      assert.match(wrong.out, /❌ table groups: the check ended with an error — Rebuild refused/)
    })
  })

  define(`${engine}: a write and a read that were not declared, and an old event that does not fit, are named`, async () => {
    const { env } = open()
    await withApp({}, ({ run, seed }) => {
      seed(env)
      const wrote = run('check-ledger', [COPY], { ...env, FIX_DEFECT: 'undeclared_write' })
      assert.equal(wrote.status, 1, wrote.all)
      assert.match(wrote.out, /❌ declared tables: the rule of 'item\.created' writes (\S+\.)?counts without declaring it \(it declares: items\) — 2 event\(s\), the first at seq 1/)
      const read = run('check-ledger', [COPY], { ...env, FIX_DEFECT: 'undeclared_read' })
      assert.equal(read.status, 1, read.all)
      assert.match(read.out, /✅ declared tables/)
      assert.match(read.out, /❌ table groups: labels — rebuilt alone \(with its group: labels\) it has 1 row\(s\) a full rebuild does not give, and lacks 1\. A rule reads a table it does not declare/)
      const translated = run('check-ledger', [COPY], { ...env, FIX_DEFECT: 'bad_translation' })
      assert.equal(translated.status, 1, translated.all)
      assert.match(translated.out, /❌ event translations: event 'item\.created' of version 1 — does not fit the contract: size \(invalid_type\) — 2 event\(s\), seq 1, \d+/)
      assert.match(translated.out, /💥 check:ledger — .*findings in event translations/)
    })
  })

  define(`${engine}: a preserved table that a rebuild of one group would set back is named as what it is, and its columns can be left out`, async () => {
    const { env } = open()
    const preserved = { ...env, FIX_DEFECT: 'preserved_write' }
    await withApp({}, ({ run, seed }) => {
      seed(preserved)
      const r = run('check-ledger', [COPY], preserved)
      assert.equal(r.status, 1, r.all)
      assert.match(r.out, /❌ table groups: owners — a preserved table: after a rebuild of items alone it has 1 row\(s\) a full rebuild does not give, and lacks 1\. .*or writes one it does not declare/)
      assert.doesNotMatch(r.out, /table groups: (items|labels|counts)/)
    })
    const other = open()
    const again = { ...other.env, FIX_DEFECT: 'preserved_write' }
    await withApp({ sudoke: { ignoreColumns: { owners: ['label'] } } }, ({ run, seed }) => {
      seed(again)
      assert.match(run('check-ledger', [COPY], again).out, /✅ table groups: nothing found/)
    })
  })

  define(`${engine}: a column the database fills by itself is a difference until the app names it`, async () => {
    const { env } = open()
    const filled = { ...env, FIX_DEFECT: 'filled_column' }
    await withApp({}, ({ run, seed }) => {
      seed(filled)
      const r = run('check-ledger', [COPY], filled)
      assert.equal(r.status, 1, r.all)
      assert.match(r.out, /❌ table groups: items — rebuilt alone \(with its group: items\) it has 2 row\(s\) a full rebuild does not give, and lacks 2\..*ignoreColumns/)
    })
    const other = open()
    const again = { ...other.env, FIX_DEFECT: 'filled_column' }
    await withApp({ sudoke: { ignoreColumns: { items: ['made'] } } }, ({ run, seed }) => {
      seed(again)
      assert.equal(run('check-ledger', [COPY], again).status, 0)
    })
  })
}

scenes('SQLite', test, () => ({
  env: {},
  where: (data) => new RegExp(`engine: SQLite · database: ${join(data, 'sudoke.sqlite')} · newest sequence of the ledger: \\d+`),
  rows: (data) => {
    const db = new DatabaseSync(join(data, 'sudoke.sqlite'), { readOnly: true })
    try {
      return ['items', 'labels', 'counts', 'events', 'attempts'].map((t) => db.prepare(`SELECT * FROM ${t}`).all())
    } finally {
      db.close()
    }
  },
}))
scenes('Postgres', maybe, () => {
  const schema = freshSchema()
  return {
    env: { FIX_DATABASE_URL: PG_URL, FIX_SCHEMA: schema },
    where: () => new RegExp(`engine: Postgres · database: \\S+ at \\S+ · schema: ${schema} · newest`),
    rows: async () => {
      const all = []
      for (const t of ['items', 'labels', 'counts', 'events', 'attempts']) all.push([...(await sql(`SELECT * FROM ${schema}.${t} ORDER BY 1`))])
      return all
    },
  }
})

test('settings that name what is not there, and a database without a ledger to read, are exit code 2', () =>
  withApp({ sudoke: { ignoreColumns: { itmes: ['made'] } } }, ({ run }) => {
    const r = run('check-ledger', [COPY])
    assert.equal(r.status, 2, r.all)
    assert.match(r.err, /ignoreColumns names tables that are neither in initTables nor in preservedTables: itmes/)
    const gone = run('check-ledger', [COPY], { FIX_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', FIX_SCHEMA: 's' })
    assert.equal(gone.status, 2, gone.all)
    assert.match(gone.err, /the assembly failed/)
    assert.equal(run('check-ledger', [COPY, '--top', 'many']).status, 2)
  }))
