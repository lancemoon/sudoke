import { domainRowPages, presentEventOf } from './event-translations.js'
import { notAsHook } from './hook-mark.js'
import { toDomainReadRow, type DomainEventReadRow } from './ledger.js'
import { groupOfTable, LIST_WORDS, preservedTablesWrittenBy, projectionTableErrors, projectionTableGroups, reachingFurther, type ProjectionTableGroup } from './projection-tables.js'
import { storageOf, type LedgerRow } from './storage.js'
import { assertOpenFor, assertUnset, defaultKernelState, frozenCopyOf, type RegisteredProjector, type RegisteredRule } from './state.js'
import { apartFromHook, checkedRule, observed } from './table-check.js'
import { isKernelTable, TABLE_NAME_RE } from './table-names.js'
import type { ContentErasure, DomainEvent } from './types.js'
import { keepingAttempts } from './write-turn.js'

/** Projection context — the recorded facts of an event (timestamp, sequence) and the version of its shape.
 * A rule gets every payload in the present shape of the event type, live and in a replay: what was recorded in an older
 * version was translated before (registerEventTranslations), so a rule handles one shape. */
export interface ProjectContext {
  ts: string
  seq: number
  /** The version of the shape the payload has: the present one, 1 for an event type no version was registered for. The kernel
   * always fills it in */
  eventVersion?: number
  /** The version the event was recorded in — only in a replay, and only where that is another one */
  recordedVersion?: number
  /** What was erased from the payload since — only in a replay. The fields it names are null (erasePersonalContent) */
  contentErased?: ContentErasure[]
}

export type ProjectionHandler = (payload: any, ctx: ProjectContext) => Promise<void>

/** The tables a projection rule touches, under the names the projector lists them by */
export interface RuleTables {
  /** Every table the rule may change, from initTables or preservedTables — `[]` for a rule that changes none. A table it
   * writes only sometimes belongs here too */
  writes: readonly string[]
  /** The other declared tables the rule reads. Those of initTables are rebuilt together with the ones it writes, so that a replay
   * finds in them what the live run found. A table of the other two lists is never emptied: a replay begins with it as it is that
   * day, which the boot points out (assembly.rule_reads_unrebuilt_table). Where rules write a preserved one, they run in the same rebuild */
  reads?: readonly string[]
}

/** What `rules` receives: it registers one rule per event type, and every rule declares its tables */
export interface ProjectionRules {
  /** Registers the rule of one event type — a second one for the same type fails the registration. `tables` declares what
   * it touches; inside `on.tables(…)` it may be left out */
  (event: string, apply: ProjectionHandler, tables?: RuleTables): void
  /** One declaration for all the rules registered in `register`. A rule in there with a declaration of its own keeps only
   * its own: the two are not added up, and an inner `on.tables` replaces the outer one the same way */
  tables(tables: RuleTables, register: () => void): void
}

/**
 * App projector contract — the kernel knows neither event names nor table structures (S-02).
 * The app provides per-event apply rules and says of every table of its own which of three kinds it is; the kernel
 * guarantees registration, invocation, the replay procedure and atomicity. The assembly layer registers it.
 *
 * The three kinds are the three lists. A table is in one of them, once. A name is `table` or `schema.table`: a bare name
 * is resolved by the storage engine (on an engine with schemas, the kernel's own schema); a qualified name lets the app's
 * tables live in the app's schema while the kernel tables keep their own (engines without schemas refuse it). The kernel's
 * `events` and `idempotency` are in none of them. `users` and `delegations` are declared like any other table, by how
 * this app fills them.
 *
 * Discipline of the rules (replay integrity contract):
 * - Business timestamps use ctx.ts (recorded time) only — depending on the current time, randomness or external calls changes values per replay.
 * - Past events are read only via eventPayloadBefore(…, ctx) — the seq bound is structurally enforced.
 * - Never begin or commit transactions inside rules — atomicity is the kernel's guarantee.
 */
export interface AppProjector {
  /** Tables backed by the ledger: fully derived from events, so a replay empties them and fills them again. At least one
   * rule writes each of them */
  initTables: string[]
  /** Tables that rules update and a replay does not empty, with the reason — because something else fills them too. A
   * replay runs the rules that write them again, on the rows as they are: the reason has to cover that */
  preservedTables: Array<{ table: string; reason: string }>
  /** Tables outside the ledger, with the reason: no event explains their rows and no rule writes them (a queue, a cache, a
   * table another system owns). `outsideLedger(table)` serves these and no others */
  outsideTables?: Array<{ table: string; reason: string }>
  /** Register the per-event apply rules, each with the tables it touches */
  rules: (on: ProjectionRules) => void
}

/** A checked copy of one declaration */
function ruleTablesOf(tables: RuleTables, where: string): Required<RuleTables> {
  const listOf = (member: 'writes' | 'reads', names: unknown): readonly string[] => {
    if (!Array.isArray(names)) throw new Error(`${where}: \`${member}\` must be a list of table names, [] for none — e.g. { writes: ['items'] }`)
    for (const name of names) if (typeof name !== 'string' || !TABLE_NAME_RE.test(name)) throw new Error(`${where}: invalid table name in \`${member}\`: ${String(name)} — expected 'table' or 'schema.table'`)
    return [...names]
  }
  return { writes: listOf('writes', tables?.writes), reads: listOf('reads', tables?.reads ?? []) }
}

/** Collects the rules of one projector */
function collectRules(register: AppProjector['rules']): Map<string, RegisteredRule> {
  const rules = new Map<string, RegisteredRule>()
  const undeclared: string[] = []
  let group: Required<RuleTables> | undefined
  let open = true
  const assertOpen = () => {
    if (!open) throw new Error('Projection rule registered too late — register every rule while `rules` runs')
  }
  const on = (event: string, apply: ProjectionHandler, tables?: RuleTables): void => {
    assertOpen()
    if (rules.has(event)) throw new Error(`Projection rule registered twice: ${event}`)
    const declared = tables === undefined ? group : ruleTablesOf(tables, `Projection rule '${event}'`)
    if (!declared) undeclared.push(event)
    rules.set(event, frozenCopyOf({ apply, writes: declared?.writes ?? [], reads: declared?.reads ?? [] }))
  }
  register(
    Object.assign(on, {
      tables: (tables: RuleTables, inside: () => void): void => {
        assertOpen()
        const outer = group
        group = ruleTablesOf(tables, 'on.tables')
        try {
          inside()
        } finally {
          group = outer
        }
      },
    }),
  )
  open = false
  // all of them at once: this is one edit in the app, not one per boot
  if (undeclared.length > 0)
    throw new Error(
      `Projection rules do not say which tables they write: [${undeclared.join(', ')}] — wrap the rules of the same tables in on.tables({ writes: ['…'] }, () => { … }), or declare one rule: on('${undeclared[0]}', apply, { writes: ['…'] }). A rule that changes no table declares writes: []`,
    )
  return rules
}

/** Register the app projector — the assembly layer (server·mcp·seed) calls it before execution or replay */
export function registerAppProjector(p: AppProjector): void {
  assertOpenFor(defaultKernelState, 'registerAppProjector')
  assertUnset(defaultKernelState.projector, 'registerAppProjector')
  const rules = collectRules(p.rules)
  const { initTables, preservedTables, outsideTables = [] } = p
  // What one name says by itself is judged here — SQLite does not distinguish table-name case, so compare lowercased
  // (EVENTS·Idempotency cannot bypass the guard). A BARE forbidden name always means the kernel's own table. A QUALIFIED
  // one (`app.events`) may be the app's own table in another schema — which schema is the kernel's is the storage engine's
  // knowledge, so that judgment waits for it, and so does what the rules declare against the lists (projectionTableErrors,
  // at the seal and before every replay).
  const listed = new Map<string, { name: string; kind: string }>()
  for (const [list, entries] of [
    ['initTables', initTables.map((table) => ({ table, reason: undefined }))],
    ['preservedTables', preservedTables],
    ['outsideTables', outsideTables],
  ] as const) {
    const { kind, not } = LIST_WORDS[list]
    for (const { table, reason } of entries) {
      if (typeof table !== 'string' || !TABLE_NAME_RE.test(table)) throw new Error(`Invalid ${kind} table name: ${String(table)} — expected 'table' or 'schema.table'`)
      if (isKernelTable(table)) throw new Error(`Table cannot be ${not}: ${table} — the ledger (events), the attempts and the idempotency records are kernel-owned`)
      if (list !== 'initTables' && (typeof reason !== 'string' || !reason.trim())) throw new Error(`The ${kind} table ${table} needs a reason — say why the ledger does not rebuild it`)
      const twin = listed.get(table.toLowerCase())
      if (twin && twin.kind === kind) throw new Error(`${kind[0].toUpperCase()}${kind.slice(1)} tables collide case-insensitively: ${twin.name} / ${table}`)
      if (twin) throw new Error(`Table is listed as both ${twin.kind} and ${kind}: ${table} — pick one`)
      listed.set(table.toLowerCase(), { name: table, kind })
    }
  }
  defaultKernelState.projector = {
    initTables: frozenCopyOf(initTables),
    preservedTables: frozenCopyOf(preservedTables),
    outsideTables: frozenCopyOf(outsideTables),
    rules,
  }
}

function requireProjector(): RegisteredProjector {
  const p = defaultKernelState.projector
  if (!p) throw new Error('No app projector registered — check that registerAppProjector is called in the assembly layer')
  return p
}

/**
 * Projection: applies domain events to read tables.
 * Commands never mutate state directly — they only emit events —
 * so this one function is the sole path of state change (ledger → passbook).
 * An event with no apply rule fails instead of being skipped.
 *
 * Kernel-internal: the package does not export it. Handed to an app it would write rows no record explains.
 */
export async function applyDomainEvent(e: DomainEvent, ctx: ProjectContext): Promise<void> {
  const rule = ruleOf(e.type)
  // writing the read tables is what a rule is for; the table check, when it is on, holds it to the ones it declares
  await notAsHook(() => checkedRule(e.type, rule.writes, () => rule.apply(e.payload, ctx)))
}

function ruleOf(type: string): RegisteredRule {
  const rule = requireProjector().rules.get(type)
  if (!rule) throw new Error(`No projection rule for event: ${type}`)
  return rule
}

/**
 * Sequence-bounded event recovery — the source for restore/undo snapshots.
 * It only reads records earlier than ctx.seq, so future references during replay are structurally impossible.
 * The payload comes in the present shape of its event type, like the one the rule itself was given. Fields that were erased
 * since are null in it; domainEventBefore says which.
 */
export async function eventPayloadBefore(type: string, aggregateId: string, ctx: ProjectContext): Promise<any> {
  return presentEventOf(await rowBefore(type, aggregateId, ctx)).payload
}

/** The same event with everything a read of the ledger tells about it: its sequence, its time, its versions, and what was
 * erased from it (`contentErased`) */
export async function domainEventBefore(type: string, aggregateId: string, ctx: ProjectContext): Promise<DomainEventReadRow> {
  return toDomainReadRow(await rowBefore(type, aggregateId, ctx))
}

async function rowBefore(type: string, aggregateId: string, ctx: ProjectContext): Promise<LedgerRow> {
  const row = await storageOf().latestDomainEventRow(type, aggregateId, ctx.seq)
  if (!row) throw new Error(`Replay failed — no record of ${type}(${aggregateId}) before seq ${ctx.seq}`)
  if (row.seq >= ctx.seq)
    throw new Error('The registered storage engine ignores the bound of latestDomainEventRow (before) — update the physical package; the row it answered is not an earlier one')
  return row
}

/** Passes the recorded events to `apply` in their order, each as the rule would receive it live: in the present shape.
 * `types` narrows them to some event types */
async function replay(apply: (e: DomainEvent, ctx: ProjectContext) => Promise<void>, types?: readonly string[]): Promise<void> {
  for await (const page of domainRowPages(types))
    for (const r of page) {
      const { payload, ...versions } = presentEventOf(r)
      // Domain rows always carry their aggregates (the column is only physically nullable for audit rows)
      await apply({ type: r.type, aggregate_type: r.aggregate_type ?? '', aggregate_id: r.aggregate_id ?? '', payload: payload as DomainEvent['payload'] }, { seq: r.seq, ts: r.ts, ...versions })
    }
}

/** The projector of a replay — with its declarations judged again, on the engine that will act on them */
function consistentProjector(): RegisteredProjector {
  const projector = requireProjector()
  const errors = projectionTableErrors()
  if (errors.length > 0) throw new Error(`Replay refused — the projector's table declarations are inconsistent: ${errors.join(' / ')}`)
  return projector
}

/** Empties the tables and replays into them, in one transaction — after asking the engine whether emptying them changes any
 * other table. Those would lose rows that this rebuild does not bring back, and no error would say so. */
async function rebuild(tables: readonly string[], refill: () => Promise<void>): Promise<void> {
  const keys = (await storageOf().changedByEmptying?.(tables)) ?? []
  if (keys.length > 0) throw new Error(reachingFurther(keys))
  await apartFromHook(() => keepingAttempts(() => storageOf().rebuild(tables, refill)))
}

/**
 * Rebuilds read tables from the ledger (verification criterion #3): every table of `initTables`, or with `table` that one
 * and the tables it has to be rebuilt with (its group, projectionTableGroups). For a group only the rules that write one
 * of its tables run, and only their event types are read; every other table keeps its rows. Every table the rules of the group touch
 * holds afterwards what a rebuild of everything would leave in it, provided that they declare what they touch.
 *
 * The registered contract is validated first, then init and the replay run in one transaction —
 * a failure mid-way returns to the pre-init state. The ledger and audit records are never touched. The
 * transaction holds the write lane (the port's contract), so no event appears between two pages.
 *
 * Tables of `preservedTables` are not emptied, but the rules that run write them again. A rebuild of one group runs every rule
 * that writes them, or it would leave them at an older value.
 *
 * A rebuild changes no table it does not fill: where a foreign key with ON DELETE CASCADE, SET NULL or SET DEFAULT points to
 * one of its tables from a table outside it, it throws before anything is emptied (on an engine that can tell,
 * StoragePort.changedByEmptying). Such keys between its own tables are fine.
 */
export async function rebuildProjections(options: { table?: string } = {}): Promise<void> {
  // a name that got lost on the way (an unset variable) must not turn into "everything"
  const { table } = options
  if ('table' in options && (typeof table !== 'string' || !table)) throw new Error('rebuildProjections({ table }) needs the name of a table — leave `table` out to rebuild all of them')
  const projector = consistentProjector()
  const group: ProjectionTableGroup | undefined = table === undefined ? undefined : groupOfTable(table)
  // emptied in the order the app lists them: where foreign keys connect tables, that order has a meaning
  const tables = group ? projector.initTables.filter((name) => group.tables.includes(name)) : projector.initTables
  await rebuild(tables, () => replay(applyDomainEvent, group?.events))
}

/** A rebuild for the sake of what can be seen in it: everything it did is rolled back */
async function lookAtRebuild(tables: readonly string[], look: () => Promise<void>): Promise<void> {
  const seen = new Error('rolled back on purpose: this rebuild was only looked at')
  try {
    await rebuild(tables, async () => {
      await look()
      throw seen
    })
  } catch (err) {
    if (err !== seen) throw err
  }
}

/** One projection rule whose declaration does not say what it did */
export interface ProjectionTableMismatch {
  /** The event type of the rule */
  event: string
  /** The tables it declares in `writes` */
  declared: readonly string[]
  /** The tables it changed without declaring them, as the engine names them */
  undeclared: readonly string[]
  /** How many events of the ledger it happened for, and the first one's sequence */
  times: number
  firstSeq: number
}

/**
 * Replays the whole ledger under the engine's observation and answers every rule that changed a table it does not declare
 * — an empty list when declarations and rules agree. For an app's tests, and for a check on a copy of real data: rules
 * that write only sometimes are judged by what the ledger made them do.
 *
 * Everything it does is rolled back, so the tables keep their rows, wrong ones included. It still holds the write
 * lane for as long as the replay takes: on a database with traffic every command waits or is refused. Run it on a copy.
 *
 * It needs an engine that can observe (`StoragePort.tableActivity`) and throws without one. It does not need
 * enableTableCheck. A rule that throws ends it with that error, and it refuses what a full rebuild refuses.
 */
export async function verifyProjectionTables(): Promise<ProjectionTableMismatch[]> {
  const { initTables } = consistentProjector()
  const engine = storageOf().tableActivity
  if (!engine) throw new Error('The registered storage engine cannot observe which tables change (StoragePort.tableActivity), so the declarations cannot be verified on it')
  const found = new Map<string, { declared: readonly string[]; undeclared: Set<string>; times: number; firstSeq: number }>()
  await lookAtRebuild(initTables, () =>
    replay(async (e, ctx) => {
      const rule = ruleOf(e.type)
      const { undeclared } = await notAsHook(() => observed(engine, rule.writes, () => rule.apply(e.payload, ctx)))
      if (undeclared.length === 0) return
      const mismatch = found.get(e.type) ?? { declared: rule.writes, undeclared: new Set<string>(), times: 0, firstSeq: ctx.seq }
      for (const name of undeclared) mismatch.undeclared.add(name)
      mismatch.times++
      found.set(e.type, mismatch)
    }),
  )
  return [...found].map(([event, m]) => ({ event, ...m, undeclared: [...m.undeclared].sort() })).sort((a, b) => (a.event < b.event ? -1 : 1))
}

/** One table that comes out differently when a group is rebuilt alone */
export interface TableGroupDifference {
  /** The table, under its name in initTables or preservedTables */
  table: string
  /** The tables of initTables that were rebuilt (projectionTableGroups). A preserved table is not among them: the rules that ran
   * wrote to it */
  group: readonly string[]
  /** How many rows only the rebuild of the group gave, and how many only the rebuild of everything */
  onlyAlone: number
  onlyTogether: number
}

/** The rows of a table, counted by what is in them: their order says nothing */
function countedRows(name: string, rows: unknown): Map<string, number> {
  if (!Array.isArray(rows)) throw new Error(`verifyTableGroups: rowsOf('${name}') answered no list of rows`)
  const counted = new Map<string, number>()
  for (const row of rows) {
    const text = JSON.stringify(row, (_key, value: unknown) => (typeof value === 'bigint' ? `${value}n` : value)) ?? 'undefined'
    counted.set(text, (counted.get(text) ?? 0) + 1)
  }
  return counted
}
const onlyIn = (a: Map<string, number>, b: Map<string, number>): number => [...a].reduce((sum, [row, times]) => sum + Math.max(0, times - (b.get(row) ?? 0)), 0)

/**
 * Rebuilds everything, then every table group alone, and answers the tables whose rows are not the same both ways — an empty
 * list when `rebuildProjections({ table })` can be trusted. A table differs when a rule reads or writes another table and does not declare
 * it. The storage engine cannot tell what is read, so the table check does not find that.
 *
 * Compared are the tables of the group and every preserved table its rules write. A preserved table begins both rebuilds with the rows it
 * has, so rows that no event tells of are no difference.
 *
 * `rowsOf` answers all rows of a table of `initTables` or `preservedTables`, in any order: `(table) => db.prepare(\`SELECT * FROM ${table}\`).all()`.
 * It is the app's because the kernel writes no SQL, and because a column that the database fills by itself (a serial number, a default time)
 * is another one after every rebuild and has to be left out.
 *
 * For a test, or for a copy of real data. Each rebuild is a transaction of its own and is rolled back, so the tables keep their rows; it
 * holds the write lane meanwhile, and the ledger is read once for everything and once for every group. If events are recorded between two of
 * them it throws, because there is nothing to compare then.
 */
export async function verifyTableGroups({ rowsOf }: { rowsOf: (table: string) => Promise<readonly unknown[]> }): Promise<TableGroupDifference[]> {
  if (typeof rowsOf !== 'function') throw new Error('verifyTableGroups needs rowsOf, a function that answers all rows of a table')
  consistentProjector()
  return groupDifferences(projectionTableGroups(), rowsOf)
}

/** The comparison itself, of the groups it is given. Kernel-internal: a test hands it groups that are wrong, to see that it finds them */
export async function groupDifferences(groups: ReadonlyArray<Pick<ProjectionTableGroup, 'tables' | 'events'>>, rowsOf: (table: string) => Promise<readonly unknown[]>): Promise<TableGroupDifference[]> {
  const { initTables } = requireProjector()
  const rowsAfter = async (tables: readonly string[], compared: readonly string[], events?: readonly string[]) => {
    const rows = new Map<string, Map<string, number>>()
    let newest = 0
    await lookAtRebuild(tables, async () => {
      newest = (await storageOf().ledgerRows(0, 1, false, { kind: 'domain' }))[0]?.seq ?? 0
      await replay(applyDomainEvent, events)
      for (const table of compared) rows.set(table, countedRows(table, await rowsOf(table)))
    })
    return { rows, newest }
  }
  const together = await rowsAfter(initTables, [...initTables, ...preservedTablesWrittenBy(groups.flatMap((g) => g.events))])
  const differences: TableGroupDifference[] = []
  for (const group of groups) {
    const compared = [...group.tables, ...preservedTablesWrittenBy(group.events)]
    // in the order the app lists them, like rebuildProjections
    const alone = await rowsAfter(initTables.filter((name) => group.tables.includes(name)), compared, group.events)
    if (alone.newest !== together.newest) throw new Error('verifyTableGroups: events were recorded meanwhile, so the rebuilds cannot be compared — run it on a copy nobody writes to')
    for (const table of compared) {
      const [a, b] = [alone.rows.get(table)!, together.rows.get(table)!]
      const difference = { table, group: group.tables, onlyAlone: onlyIn(a, b), onlyTogether: onlyIn(b, a) }
      if (difference.onlyAlone + difference.onlyTogether > 0) differences.push(difference)
    }
  }
  return differences
}
