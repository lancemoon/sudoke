import type { DatabaseSync } from 'node:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'

/** One running observation. A statement counts for every observation around it */
interface Watch {
  written: Set<string>
  outer?: Watch
}

const PREFIX = 'sudoke_watch_'
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`
const text = (value: string): string => `'${value.replaceAll("'", "''")}'`

/**
 * Tells which tables a statement changed (the port's `tableActivity`). SQLite keeps no such record, so while somebody
 * observes, every table gets TEMP triggers that report its name. Temporary triggers belong to this connection: they are
 * not in the file, and no other process meets them.
 *
 * The device exists only around observed statements. It is put up by the first one and taken down when the last
 * observation has ended; an adapter nobody observes never creates one. Creating it is transactional like any statement:
 * a rollback may take away what the transaction put up, or bring back what it took down. So it is never taken down inside
 * a transaction, and after each one its presence is no longer assumed (`transactionEnded`).
 *
 * Triggers and not SQLite's session extension: a changeset leaves out tables without a primary key, and nets out a row
 * that was inserted and deleted again.
 *
 * Statements are attributed one by one (node:sqlite is synchronous, so nothing comes between a statement and its
 * report). That is what keeps other callers of the one connection out of an observation.
 *
 * Not seen: virtual tables (SQLite allows no trigger on them, nor does this put one on the shadow tables behind them), tables of a
 * database that was ATTACHed, a table that is created and written within one `exec` (the triggers are made before it runs),
 * and writes of another connection.
 */
export function tableWatch(db: DatabaseSync) {
  const context = new AsyncLocalStorage<Watch | undefined>()
  let running = 0
  /** The schema version the triggers were made for — undefined when their presence is not certain */
  let madeFor: number | undefined
  let mayBeUp = false
  let hasFunction = false
  let touched: Set<string> | undefined

  const schemaVersion = () => (db.prepare('PRAGMA main.schema_version').get() as { schema_version: number }).schema_version

  const takeDown = (): void => {
    const names = db.prepare(`SELECT name FROM temp.sqlite_master WHERE type = 'trigger' AND substr(name, 1, ${PREFIX.length}) = '${PREFIX}'`).all() as Array<{ name: string }>
    for (const { name } of names) db.exec(`DROP TRIGGER temp.${quoted(name)}`)
    madeFor = undefined
    mayBeUp = false
  }
  const putUp = (): void => {
    const version = schemaVersion()
    if (madeFor === version) return
    if (!hasFunction) {
      db.function('sudoke_table_changed', (name) => {
        touched?.add(String(name))
        return null
      })
      hasFunction = true
    }
    takeDown()
    mayBeUp = true
    const tables = db.prepare(`SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`).all() as Array<{ name: string }>
    let n = 0
    for (const { name } of tables)
      for (const change of ['INSERT', 'UPDATE', 'DELETE'])
        db.exec(`CREATE TEMP TRIGGER ${PREFIX}${++n} AFTER ${change} ON main.${quoted(name)} BEGIN SELECT sudoke_table_changed(${text(name)}); END`)
    madeFor = version
  }

  return {
    /** Runs one statement — `context` is that of the caller, who may have had to wait for his turn in between */
    statement<T>(run: () => T, watch: Watch | undefined): T {
      if (!watch) return run()
      putUp()
      touched = new Set()
      try {
        return run()
      } finally {
        for (let w: Watch | undefined = watch; w; w = w.outer) for (const name of touched) w.written.add(name)
        touched = undefined
      }
    },
    /** The observation the current code belongs to */
    current: (): Watch | undefined => context.getStore(),
    /** Runs `fn` as if nobody observed it */
    unobserved: <T>(fn: () => Promise<T>): Promise<T> => context.run(undefined, fn),
    /** Called when a transaction has ended, still in its turn */
    transactionEnded(): void {
      madeFor = undefined
      if (mayBeUp && running === 0) takeDown()
    },
    /** `outsideTransactions` runs a step when no transaction is open — or not at all, when the caller is in one */
    async observe<T>(fn: () => Promise<T>, outsideTransactions: (step: () => void) => Promise<void>): Promise<{ result: T; written: readonly string[] }> {
      const watch: Watch = { written: new Set(), outer: context.getStore() }
      running++
      try {
        const result = await context.run(watch, fn)
        return { result, written: [...watch.written].sort() }
      } finally {
        if (--running === 0)
          await outsideTransactions(() => {
            if (mayBeUp && running === 0) takeDown()
          })
      }
    },
  }
}
