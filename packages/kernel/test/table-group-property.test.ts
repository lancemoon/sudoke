/**
 * What a table group promises (I3), on generated declarations: after a rebuild of one group, every table that a replayed rule touches
 * holds what a full rebuild would leave in it, and every other table keeps its rows.
 *
 * Each case is a random projector over tables of all three kinds and a random ledger. The rules do what they declare and lean on it as
 * hard as they can: what one writes depends on all rows of all tables it reads or writes, so a table that is a step ahead or behind
 * shows. Two things stand in the preserved tables beside the work of the rules: rows no event tells of, and changes made by hand.
 *
 * The seeds are fixed. A failing case prints its number and its declarations. GROUP_CASES runs more of them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import * as kernel from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

const { projectionTableGroups, rebuildProjections, registerAppProjector, registerStorage, resetKernelForTests, verifyTableGroups } = kernel

/** mulberry32: small, and the same on every machine */
function randomOf(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (n: number) => Math.floor(next() * n)
  return { below, some: <T,>(from: readonly T[], odds: number): T[] => from.filter(() => next() < odds) }
}

const digest = (text: string): number => {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}

type Rule = { event: string; writes: string[]; reads: string[] }

function declarationsOf(seed: number) {
  const r = randomOf(seed)
  const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)
  const init = names('i', 1 + r.below(6))
  const preserved = names('p', r.below(4))
  const outside = names('o', r.below(2))
  const all = [...init, ...preserved, ...outside]
  // few names per rule, or everything would be one group
  const rules: Rule[] = names('e', 2 + r.below(6)).map((event) => {
    const writes = r.some([...init, ...preserved], 0.17)
    return { event, writes, reads: r.some(all.filter((t) => !writes.includes(t)), 0.1) }
  })
  // an init table no rule fills is no valid declaration
  for (const table of init) if (!rules.some((rule) => rule.writes.includes(table))) rules[r.below(rules.length)].writes.push(table)
  for (const rule of rules) rule.reads = rule.reads.filter((t) => !rule.writes.includes(t))
  const ledger = Array.from({ length: 4 + r.below(14) }, () => ({ type: rules[r.below(rules.length)].event, n: r.below(1000) }))
  return { init, preserved, outside, rules, ledger }
}

async function caseOf(seed: number) {
  const d = declarationsOf(seed)
  const { init, preserved, outside, rules, ledger } = d
  resetKernelForTests()
  const port = sqliteOperationStorage()
  registerStorage(port)
  const tables = [...init, ...preserved, ...outside]
  const { raw } = port
  for (const t of tables) raw.exec(`CREATE TABLE ${t} (k INTEGER PRIMARY KEY, v INTEGER NOT NULL)`)
  const rowsOf = (t: string) => raw.prepare(`SELECT k, v FROM ${t} ORDER BY k`).all() as Array<{ k: number; v: number }>
  const ran = new Set<string>()
  registerAppProjector({
    initTables: init,
    preservedTables: preserved.map((table) => ({ table, reason: 'a test' })),
    outsideTables: outside.map((table) => ({ table, reason: 'a test' })),
    rules: (on) => {
      for (const { event, writes, reads } of rules)
        on(event, async (p, ctx) => {
          ran.add(event)
          const seen = JSON.stringify([...reads, ...writes].map(rowsOf))
          for (const t of writes) {
            const [k, v] = [digest(`${p.n} ${t}`) % 4, digest(`${seen} ${ctx.seq} ${t}`) % 100000]
            if (v % 5 === 0) raw.prepare(`DELETE FROM ${t} WHERE k = ?`).run(k)
            else raw.prepare(`INSERT INTO ${t} VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v`).run(k, v)
          }
        }, { writes, reads })
    },
  })
  for (const { type, n } of ledger) await port.appendDomainRow({ type, aggregate_type: 'x', aggregate_id: 'x', payload: { n } }, '2026-01-01T00:00:00.000Z')
  for (const t of [...preserved, ...outside]) raw.exec(`INSERT INTO ${t} VALUES (0, ${seed}), (100, 1)`)
  await rebuildProjections() // the rows as they are today
  for (const t of preserved) raw.exec(`INSERT INTO ${t} VALUES (1, -1) ON CONFLICT (k) DO UPDATE SET v = -1`)

  const dump = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(rowsOf(t))]))
  const today = Object.fromEntries(tables.map((t) => [t, rowsOf(t)]))
  const putBack = () => {
    for (const t of tables) {
      raw.exec(`DELETE FROM ${t}`)
      for (const { k, v } of today[t]) raw.prepare(`INSERT INTO ${t} VALUES (?, ?)`).run(k, v)
    }
  }
  return { ...d, port, ran, dump, putBack, rowsOf }
}

const SEEDS = Array.from({ length: Number(process.env.GROUP_CASES ?? 150) }, (_, i) => i + 1)

test('a rebuild of a group leaves every table its rules touch as a full rebuild would, and no other table is changed', async () => {
  const seen = { groups: 0, severalGroups: 0, withPreserved: 0, partOfTheRules: 0 }
  for (const seed of SEEDS) {
    const f = await caseOf(seed)
    const about = () => `case ${seed}: ${JSON.stringify({ rules: f.rules, groups: projectionTableGroups(), ledger: f.ledger.map((e) => e.type) })}`
    const today = f.dump()
    await rebuildProjections()
    const full = f.dump()
    f.putBack()
    const groups = projectionTableGroups()
    assert.deepEqual(groups.flatMap((g) => g.tables).sort(), [...f.init].sort(), about())
    if (groups.length > 1) seen.severalGroups++
    for (const { tables } of groups) {
      f.ran.clear()
      await rebuildProjections({ table: tables[0] })
      const alone = f.dump()
      const touched = new Set([...tables, ...f.rules.filter((r) => f.ran.has(r.event)).flatMap((r) => [...r.writes, ...r.reads])])
      for (const t of Object.keys(alone)) assert.equal(alone[t], touched.has(t) ? full[t] : today[t], `${t} after a rebuild of ${tables.join(', ')} — ${about()}`)
      f.putBack()
      seen.groups++
      if (f.preserved.some((t) => touched.has(t))) seen.withPreserved++
      if (f.ran.size < f.rules.length) seen.partOfTheRules++
    }
    assert.deepEqual(await verifyTableGroups({ rowsOf: async (t) => f.rowsOf(t) }), [], `true declarations — ${about()}`)
    assert.deepEqual(f.dump(), today, about())
    f.port.close()
  }
  // the cases have to be worth something: not everything in one group, and preserved tables among them
  assert.ok(Math.min(seen.severalGroups, seen.withPreserved, seen.partOfTheRules) > SEEDS.length / 3, JSON.stringify(seen))
  resetKernelForTests()
})
