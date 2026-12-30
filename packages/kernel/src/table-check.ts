/**
 * The table check — do the declarations say what the code does? The kernel does not read SQL, so it cannot know which
 * tables a rule or a hook changes. The engine can: while the check is on, app code runs under observation
 * (`StoragePort.tableActivity`), and a table that changed without being declared stops the run.
 *
 * It is for tests and staging and off by default. Observing costs extra statements around every rule and hook; with the
 * check off nothing is observed, no statement is added, and app code runs exactly as if this module were not there.
 *
 * What is observed: every application of a projection rule, live and in a replay; every hook the kernel can wait for;
 * every statement through `outsideLedger`. Not the hooks that answer at once (`targetOf` of a command, `target`,
 * `targetOfRow`, `rowsOf`): they cannot be waited for, and neither can what they start.
 *
 * A hook may call an entry of the kernel in turn (executeCommand, a query, a rebuild). What that writes in a transaction of its own
 * is not the hook's: its rules and hooks are observed by themselves (`atEntry`, `apartFromHook`). In a transaction the hook is part of,
 * everything counts for everybody in it, because it is committed together.
 *
 * Internal module: not exported through index.ts, except the switch.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { AssemblyDiagnostic } from './diagnostics.js'
import { asHooks, hookRunning, UNDECLARED_WRITE, type Running } from './hook-mark.js'
import { tableKey } from './projection-tables.js'
import { assertOpenFor, defaultKernelState } from './state.js'
import type { SqlDialect, SqlStatement, TableActivityCapability } from './storage.js'
import { GateError } from './types.js'

/** Switches the table check on for this process — call it before the assembly completes, from a test harness or a staging
 * entry, never from the app's own assembly. From then on a projection rule that changes a table it does not declare, a
 * hook that changes any table but a declared one outside the ledger, and an `outsideLedger` statement that changes
 * another table are refused with `gate.undeclared_write`. The storage engine has to support it (`tableActivity` on the
 * port): the seal refuses one that does not, instead of checking nothing. A boot with the check on says so on the
 * standard error (`assembly.table_check_on`). */
export function enableTableCheck(): void {
  assertOpenFor(defaultKernelState, 'enableTableCheck')
  defaultKernelState.tableCheck = true
}

/** What the seal has against the check */
export const tableCheckErrors = (): string[] =>
  defaultKernelState.tableCheck && defaultKernelState.storage && !defaultKernelState.storage.tableActivity
    ? ['The table check is on (enableTableCheck), but the registered storage engine cannot observe which tables change (StoragePort.tableActivity) — use an engine that can, or leave the check off']
    : []

/** The check slows every write down, so a process that runs with it says so at every boot */
export const tableCheckDiagnostics = (): AssemblyDiagnostic[] =>
  defaultKernelState.tableCheck
    ? [{ code: 'assembly.table_check_on', severity: 'warning', hint: 'The table check is on (enableTableCheck): the engine observes every projection rule and hook. It is for tests and staging — a production process should not run with it' }]
    : []

const activity = (): TableActivityCapability | undefined => (defaultKernelState.tableCheck ? defaultKernelState.storage?.tableActivity : undefined)

/** Runs what the kernel does for itself, also when a hook under observation asked for it */
export function apartFromHook<T>(run: () => Promise<T>): Promise<T> {
  const engine = activity()
  return engine ? engine.unobserved(run) : run()
}

/** Every entry point of the kernel runs its request through this: marked as hooks (hook-mark.ts), and apart from the hook that may
 * have called it */
export const atEntry = <T>(running: Running, run: () => Promise<T>): Promise<T> => apartFromHook(() => asHooks(running, run))

/** The kernel's own tables that the kernel wrote itself during an observation. The engine reports them with the rest, and
 * nobody has to declare them */
const ownWrites = new AsyncLocalStorage<{ tables: Set<string>; outer?: { tables: Set<string> } }>()
/** Said by the kernel before it writes a table of its own where code of the app may be under observation */
export function kernelWrote(table: string): void {
  for (let at = ownWrites.getStore(); at; at = at.outer) at.tables.add(table)
}

/** Runs `run` under observation and answers the tables that changed besides the allowed ones, sorted */
export async function observed<T>(engine: TableActivityCapability, allowed: readonly string[], run: () => T | Promise<T>): Promise<{ result: T; undeclared: string[] }> {
  const own = { tables: new Set<string>(), outer: ownWrites.getStore() }
  const { result, written } = await engine.observe(() => ownWrites.run(own, async () => run()))
  const may = new Set([...allowed, ...own.tables].map(tableKey))
  return { result, undeclared: [...new Set(written)].filter((name) => !may.has(tableKey(name))).sort() }
}

const undeclaredWrite = (stage: number, what: string): GateError => new GateError(stage, 'execute', `${what} (table check: assembly defect, not something the caller did)`, { code: UNDECLARED_WRITE })

/** One application of a projection rule. While the check is on, a table it changes without declaring it is refused */
export async function checkedRule(event: string, writes: readonly string[], run: () => Promise<void>): Promise<void> {
  const engine = activity()
  if (!engine) return run()
  const { undeclared } = await observed(engine, writes, run)
  if (undeclared.length > 0)
    throw undeclaredWrite(
      8,
      `The projection rule for '${event}' changed tables it does not declare: ${undeclared.join(', ')} — add them to its \`writes\` (declared: ${writes.join(', ') || 'none'}), or leave them alone`,
    )
}

/** One hook that can be waited for. While the check is on, it may change tables declared outside the ledger and no other:
 * this finds what the handles cannot, a write inside `get` or `all` (INSERT … RETURNING) or through a handle the app kept */
export function checkedHook<T>(run: () => Promise<T>): Promise<T>
export function checkedHook<T>(run: () => T | Promise<T>): T | Promise<T>
export function checkedHook<T>(run: () => T | Promise<T>): T | Promise<T> {
  const engine = activity()
  const hook = engine && hookRunning()
  if (!hook) return run()
  return (async () => {
    const outside = defaultKernelState.projector?.outsideTables.map((t) => t.table) ?? []
    const { result, undeclared } = await observed(engine, outside, run)
    if (undeclared.length > 0)
      throw undeclaredWrite(
        hook.stage,
        `A hook of '${hook.name}' changed tables that are not declared outside the ledger: ${undeclared.join(', ')} — hooks only read: return an event and let its projection rule write, or list the table in outsideTables and write it through outsideLedger(table)`,
      )
    return result
  })()
}

/** The handle `outsideLedger(table)` answers. While the check is on, its statements may change that table and no other */
export function checkedHandle(table: string, sql: SqlDialect): SqlDialect {
  const engine = activity()
  if (!engine) return sql
  const alone = async <T>(run: () => Promise<T>): Promise<T> => {
    const { result, undeclared } = await observed(engine, [table], run)
    if (undeclared.length > 0)
      throw undeclaredWrite(hookRunning()?.stage ?? 8, `A statement through outsideLedger('${table}') changed other tables: ${undeclared.join(', ')} — take a handle of its own for each table`)
    return result
  }
  const prepare = (text: string): SqlStatement => {
    const statement = sql.prepare(text)
    return {
      get: (...args) => alone(() => statement.get(...args)),
      all: (...args) => alone(() => statement.all(...args)),
      run: (...args) => alone(() => statement.run(...args)),
    }
  }
  return { prepare, exec: (text) => alone(() => sql.exec(text)) }
}
