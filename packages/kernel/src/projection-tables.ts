/**
 * The app's table declarations, judged as a whole — every table that is not the kernel's own is in exactly one of three
 * lists (backed by the ledger, updated from it but not rebuildable, outside it), and every projection rule says which of
 * them it writes. This module holds what follows from the declarations: whether they agree with each other and with the
 * engine, which tables have to be rebuilt together, what stands against emptying them, and whether `outsideLedger` serves a name. Whether they agree with
 * what the code really does only the engine can tell (table-check.ts).
 *
 * It reads the registrations and nothing else: no storage call, no SQL.
 *
 * Internal module: not exported through index.ts, except the read of the groups.
 */
import { sortedEntries, sortedSet } from './canonical.js'
import type { AssemblyDiagnostic } from './diagnostics.js'
import { defaultKernelState, type RegisteredProjector } from './state.js'
import type { ForeignKeyEffect } from './storage.js'
import { isKernelTable, splitTableName } from './table-names.js'

/** One table under one name, however it was written: a bare name is a table of the kernel's schema where the engine has
 * schemas. Compared without case, because SQLite does not distinguish it. */
export function tableKey(name: string): string {
  const { schema, table } = splitTableName(name)
  return `${schema ?? defaultKernelState.storage?.kernelSchema ?? ''}.${table}`.toLowerCase()
}

const LISTS = ['initTables', 'preservedTables', 'outsideTables'] as const
type List = (typeof LISTS)[number]
/** How the sentences call an entry of each list */
export const LIST_WORDS: Record<List, { kind: string; not: string }> = {
  initTables: { kind: 'init', not: 'a replay-init target' },
  preservedTables: { kind: 'preserved', not: 'a preserved table' },
  outsideTables: { kind: 'outside', not: 'a table outside the ledger' },
}
const capitalized = (word: string): string => word[0].toUpperCase() + word.slice(1)

const namesIn = (projector: RegisteredProjector, list: List): readonly string[] =>
  list === 'initTables' ? projector.initTables : projector[list].map((t) => t.table)

/** The list each declared table is in, by its key; the first one counts where a name is there twice */
function declaredTables(projector: RegisteredProjector): Map<string, { name: string; list: List }> {
  const declared = new Map<string, { name: string; list: List }>()
  for (const list of LISTS) for (const name of namesIn(projector, list)) if (!declared.has(tableKey(name))) declared.set(tableKey(name), { name, list })
  return declared
}

/** Tables the rules name in `writes` or `reads`, each with the event types of those rules */
function tablesNamedIn(projector: RegisteredProjector, member: 'writes' | 'reads'): Map<string, { name: string; events: string[] }> {
  const named = new Map<string, { name: string; events: string[] }>()
  for (const [event, rule] of projector.rules)
    for (const name of rule[member]) {
      const at = named.get(tableKey(name)) ?? { name, events: [] }
      if (!at.events.includes(event)) at.events.push(event)
      named.set(tableKey(name), at)
    }
  return named
}

/** What the registered projector's tables mean together and on the registered storage engine — the part of the contract
 * that one name alone does not decide (the kernel does not know schemas; the engine declares the one its kernel tables
 * live in through `StoragePort.kernelSchema`):
 *  - a schema-qualified name needs an engine with schemas;
 *  - `<kernelSchema>.events` / `.idempotency` / `.attempts` are the kernel's own tables under another spelling, and in none of the
 *    lists; the same table names in any OTHER schema are the app's;
 *  - a bare name and its kernel-schema-qualified twin are one table, and a table is in one list, once;
 *  - what a rule writes is a declared table and not one outside the ledger, what it reads is a declared table (one that no rebuild
 *    fills is a diagnostic, unrebuiltReadDiagnostics), and every table that a replay empties has a rule that fills it.
 * Empty = consistent. Checked at the seal (catalogConsistencyErrors) and again before every replay. */
export function projectionTableErrors(): string[] {
  const { projector, storage } = defaultKernelState
  if (!projector || !storage) return []
  const errors: string[] = []
  const { kernelSchema } = storage
  const written = tablesNamedIn(projector, 'writes')
  const read = tablesNamedIn(projector, 'reads')

  const everyName = new Set([...LISTS.flatMap((list) => namesIn(projector, list)), ...[...projector.rules.values()].flatMap((r) => [...r.writes, ...r.reads])])
  if (kernelSchema === undefined)
    for (const name of everyName)
      if (splitTableName(name).schema !== undefined)
        errors.push(`projection table '${name}' is schema-qualified, but the registered storage engine declares no kernel schema (it has no schemas) — list the bare table name`)

  const seen = new Map<string, { name: string; list: List }>()
  for (const list of LISTS)
    for (const name of namesIn(projector, list)) {
      if (isKernelTable(name, kernelSchema))
        errors.push(`Table cannot be ${LIST_WORDS[list].not}: ${name} — the ledger (events), the attempts and the idempotency records${kernelSchema === undefined ? '' : ` in the kernel schema '${kernelSchema}'`} are kernel-owned`)
      const twin = seen.get(tableKey(name))
      if (!twin) seen.set(tableKey(name), { name, list })
      else if (twin.list === list) errors.push(`${capitalized(LIST_WORDS[list].kind)} tables name the same table twice: ${twin.name} / ${name}`)
      else errors.push(`Table is listed as both ${LIST_WORDS[twin.list].kind} and ${LIST_WORDS[list].kind}: ${twin.name} / ${name} — pick one`)
    }

  for (const [key, { name, events }] of written) {
    const list = seen.get(key)?.list
    if (!list)
      errors.push(
        `Projection rules write a table that is in no table list: ${name} (${events.join(', ')}) — add it to initTables (a replay empties and refills it) or to preservedTables (it does not, with the reason)`,
      )
    else if (list === 'outsideTables')
      errors.push(`Projection rules write a table that is declared outside the ledger: ${name} (${events.join(', ')}) — what a rule writes is updated from the ledger: move it to initTables or preservedTables`)
  }
  for (const [key, { name, events }] of read)
    if (!seen.has(key)) errors.push(`Projection rules declare a read of a table that is in no table list: ${name} (${events.join(', ')}) — add it to initTables, preservedTables or outsideTables, whichever says how it is filled`)
  for (const name of projector.initTables)
    if (!written.has(tableKey(name)))
      errors.push(`No projection rule writes the init table ${name} — a replay would empty it and never fill it: name it in the \`writes\` of the rules that fill it, or move it to preservedTables or outsideTables`)
  return errors
}

/** Rules that read tables no rebuild fills. Declaring that is right; a replay begins with the table as it is today, though, and
 * only the app knows whether that is what the live run found */
export function unrebuiltReadDiagnostics(): AssemblyDiagnostic[] {
  const { projector } = defaultKernelState
  if (!projector) return []
  const backed = new Set(projector.initTables.map(tableKey))
  const rules = sortedEntries(Object.fromEntries(projector.rules))
    .map(([event, { reads }]): [string, string[]] => [event, sortedSet(reads.filter((name) => !backed.has(tableKey(name))))])
    .filter(([, tables]) => tables.length > 0)
  if (rules.length === 0) return []
  return [
    {
      code: 'assembly.rule_reads_unrebuilt_table',
      severity: 'warning',
      hint: `Projection rules read tables that no rebuild fills: [${rules.map(([event, tables]) => `${event}: ${tables.join(', ')}`).join('; ')}] — a replay begins with the rows they hold today. That is fine where rows are only added and never changed; otherwise put the value into the event when it is recorded`,
      detail: { rules: Object.fromEntries(rules) },
    },
  ]
}

/** Tables that are only right together. A rule applies to all the tables it writes at once, and what it reads has to be
 * as old as the event it applies: so whatever one rule writes and reads is one group, and groups that share a table are one.
 * A preserved table links like the ledger-backed ones as soon as a rule writes it. It is not emptied, but every rule of the
 * group that writes it runs again, and one of them left out would leave it at an old value. */
export interface ProjectionTableGroup {
  /** The ledger-backed tables of the group, under their names in initTables, sorted — what a rebuild of the group empties */
  readonly tables: readonly string[]
  /** The tables of preservedTables in the group, sorted: rules of the group write them, so a rebuild writes to them again, on
   * the rows they hold */
  readonly preservedTables: readonly string[]
  /** The event types whose rules write a table of either list, sorted — what a rebuild of the group replays */
  readonly events: readonly string[]
}

/** The groups the ledger-backed tables form — what `rebuildProjections({ table })` rebuilds at once. Every table of
 * `initTables` is in exactly one, alone where no rule connects it to another. A rule that writes preserved tables only is in a
 * group when another rule ties one of them to a table of `initTables`, and in none otherwise: there is nothing to rebuild
 * then. Derived from the registered declarations; an empty list without a projector. */
export function projectionTableGroups(): ProjectionTableGroup[] {
  const { projector } = defaultKernelState
  if (!projector) return []
  // a table no rule writes is the same all through a replay, whichever rules run: reading it ties nothing together
  const written = tablesNamedIn(projector, 'writes')
  const init = new Map(projector.initTables.map((name) => [tableKey(name), name]))
  const preserved = new Map(projector.preservedTables.map(({ table }) => [tableKey(table), table] as const).filter(([key]) => written.has(key)))
  const groupOf = new Map([...init.keys(), ...preserved.keys()].map((key) => [key, new Set([key])]))
  for (const { writes, reads } of projector.rules.values()) {
    const [first, ...others] = [...writes, ...reads].map(tableKey).filter((key) => groupOf.has(key))
    if (first === undefined) continue
    const joined = groupOf.get(first)!
    for (const other of others)
      for (const key of groupOf.get(other)!) {
        joined.add(key)
        groupOf.set(key, joined)
      }
  }
  const namesOf = (keys: ReadonlySet<string>, names: ReadonlyMap<string, string>) => [...keys].flatMap((key) => names.get(key) ?? []).sort()
  return [...new Set(groupOf.values())]
    .map((keys) => ({
      tables: namesOf(keys, init),
      preservedTables: namesOf(keys, preserved),
      events: [...projector.rules].filter(([, rule]) => rule.writes.some((name) => keys.has(tableKey(name)))).map(([event]) => event).sort(),
    }))
    .filter(({ tables }) => tables.length > 0)
    .sort((a, b) => (a.tables[0] < b.tables[0] ? -1 : 1))
}

/** The preserved tables that a replay of these event types writes to, read from the rules themselves and not from the groups: what
 * the comparison of the groups looks at must not depend on what it judges */
export function preservedTablesWrittenBy(events: readonly string[]): string[] {
  const { projector } = defaultKernelState
  const written = new Set(events.flatMap((event) => projector?.rules.get(event)?.writes ?? []).map(tableKey))
  return (projector?.preservedTables ?? []).map(({ table }) => table).filter((name) => written.has(tableKey(name)))
}

/** The group one table is rebuilt with. Throws for a name that is not a ledger-backed table, saying what it is instead */
export function groupOfTable(name: string): ProjectionTableGroup {
  const { projector } = defaultKernelState
  const group = projectionTableGroups().find((g) => g.tables.some((t) => tableKey(t) === tableKey(name)))
  if (group) return group
  const other = projector && declaredTables(projector).get(tableKey(name))
  throw new Error(
    other
      ? `Not a table the ledger can rebuild: ${name} — it is listed in ${other.list}; only the tables of initTables are emptied and replayed`
      : `Unknown table: ${name} — the ledger rebuilds the tables of initTables: [${projector?.initTables.join(', ') ?? ''}]`,
  )
}

/** Why a rebuild must not empty its tables: the foreign keys that carry it over to tables it does not fill again, as the
 * engine reported them (StoragePort.changedByEmptying). The way out depends on whether another rebuild would fill them. */
export function reachingFurther(keys: readonly ForeignKeyEffect[]): string {
  const { projector } = defaultKernelState
  const rebuilt = new Set(projector?.initTables.map(tableKey))
  const unique = (names: string[]) => [...new Set(names)].join(', ')
  const joinable = keys.filter((k) => rebuilt.has(tableKey(k.table)))
  const never = keys.filter((k) => !rebuilt.has(tableKey(k.table)))
  const joined = `name ${unique(joinable.map((k) => k.references))} in the \`reads\` of the rules that write ${unique(joinable.map((k) => k.table))}, so that they are rebuilt together`
  return [
    `Rebuild refused — emptying its tables would also change tables it does not fill again: ${keys.map((k) => `${k.table} (foreign key to ${k.references}, ON DELETE ${k.onDelete})`).join(', ')}. Nothing was changed.`,
    ...(joinable.length > 0 ? [never.length === 0 ? `Either rebuild everything with rebuildProjections(), or ${joined}.` : `For ${unique(joinable.map((k) => k.table))}: ${joined}.`] : []),
    ...(never.length > 0 ? [`No rebuild fills ${unique(never.map((k) => k.table))}: not in initTables.`] : []),
    `${joinable.length > 0 && never.length === 0 ? 'Or change' : 'Change'} the foreign key: drop it, or declare it DEFERRABLE INITIALLY DEFERRED without a deleting action, so that it is checked when the rows are back.`,
  ].join(' ')
}

/** The tables outside the ledger by their keys, once per sealed assembly: every statement through `outsideLedger` asks */
const outsideOfSealed = new WeakMap<RegisteredProjector, ReadonlySet<string>>()

/** Why `outsideLedger` does not serve a name — nothing when the projector declares it outside the ledger */
export function undeclaredOutside(name: string): string | undefined {
  const { projector, sealed } = defaultKernelState
  if (sealed && projector) {
    let outside = outsideOfSealed.get(projector)
    if (!outside) outsideOfSealed.set(projector, (outside = new Set(projector.outsideTables.map((t) => tableKey(t.table)))))
    if (outside.has(tableKey(name))) return undefined
  }
  const at = projector && declaredTables(projector).get(tableKey(name))
  if (at?.list === 'outsideTables') return undefined
  return at
    ? `Not a table outside the ledger: ${name} — it is listed in ${at.list}, so projection rules write it: return an event instead, or move the table to outsideTables if no rule does`
    : `Not declared as a table outside the ledger: ${name} — list it in registerAppProjector: outsideTables: [{ table: '${name}', reason: '…' }]`
}

/** The names `outsideLedger` was asked for before the seal, judged when the declarations are complete. In the order of
 * their names: which module was loaded first says nothing */
export const outsideLedgerErrors = (): string[] => [...defaultKernelState.outsideNames].sort().flatMap((name) => undeclaredOutside(name) ?? [])
