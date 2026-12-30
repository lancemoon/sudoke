/**
 * The job of check:ledger in the child process (app-child.mjs) — runs the kernel's checks over the whole ledger, and reads from the records
 * which commands held the write lane longest. What it is doing goes to the standard error while it does it; the answer is data.
 */
const PAGE = 1000

const quoted = (name) => `"${name.replaceAll('"', '""')}"`
/** A table of the projector as SQL has to spell it: a bare name is one of the kernel's schema, on an engine that has schemas */
const spelled = (name, kernelSchema) => (name.includes('.') || kernelSchema === undefined ? name : `${kernelSchema}.${name}`).split('.').map(quoted).join('.')
const sameTable = (a, b) => a.toLowerCase() === b.toLowerCase()

/** All rows of a table, without the columns the app says the database fills by itself */
function rowsWithout(kernel, ignored) {
  const { kernelSchema } = kernel.storageOf()
  return async (table) => {
    const rows = await kernel.db.prepare(`SELECT * FROM ${spelled(table, kernelSchema)}`).all()
    const [, columns = []] = Object.entries(ignored).find(([name]) => sameTable(name, table)) ?? []
    for (const column of columns)
      if (rows.length > 0 && !(column in rows[0])) throw new Error(`"sudoke".ignoreColumns names '${column}', and ${table} has no such column`)
    return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !columns.includes(column))))
  }
}

/** Who held the write lane, by command and outcome, the longest first. A batch and an undo are in it under their own names */
async function laneTimes(kernel) {
  const held = new Map()
  const collect = async (read, nameOf) => {
    for (let after = 0; ; ) {
      const rows = await read(after)
      for (const { payload } of rows) {
        if (!Number.isFinite(payload?.laneMs)) continue
        const key = JSON.stringify([nameOf(payload), payload.result])
        held.set(key, [...(held.get(key) ?? []), payload.laneMs])
      }
      if (rows.length < PAGE) return
      after = rows.at(-1).seq
    }
  }
  await collect((after) => kernel.readLedger({ kind: 'audit', after, limit: PAGE }), (p) => (p.batchItems ? 'batch' : p.undo ? 'undo' : p.command))
  await collect((after) => kernel.readAttempts({ after, limit: PAGE }), (p) => p.command)
  return [...held]
    .map(([key, times]) => {
      const [command, result] = JSON.parse(key)
      times.sort((a, b) => a - b)
      // the nearest rank: a time that really occurred
      return { command, result, count: times.length, maxMs: times.at(-1), p95Ms: times[Math.ceil(times.length * 0.95) - 1] }
    })
    .sort((a, b) => b.maxMs - a.maxMs || (a.command < b.command ? -1 : 1))
}

export async function checkLedger(kernel, { ignoreColumns = {}, top }, errorText, noAnswer) {
  const say = (text) => console.error(`  ${text}`)
  if (typeof kernel.verifyTableGroups !== 'function') return 'check:ledger needs kernel 0.15 or later'
  const { initTables, preservedTables } = kernel.buildCatalogInventory().projections
  const compared = [...initTables, ...preservedTables.map((t) => t.table)]
  const unknown = Object.keys(ignoreColumns).filter((table) => !compared.some((t) => sameTable(t, table)))
  if (unknown.length > 0) return `"sudoke".ignoreColumns names tables that are neither in initTables nor in preservedTables: ${unknown.join(', ')}`

  const port = kernel.storageOf()
  let empty
  let where = { engine: 'an engine that does not say what it is', database: 'unknown' }
  try {
    if (port.schemaStatus) where = await port.schemaStatus()
    const [newest] = await kernel.readLedger({ ascending: false, limit: 1 })
    empty = (await kernel.readLedger({ kind: 'domain', limit: 1 })).length === 0
    say(`engine: ${where.engine} · database: ${where.database}${where.schema ? ` · schema: ${where.schema}` : ''} · newest sequence of the ledger: ${newest?.seq ?? 'none'}`)
  } catch (err) {
    return `the ledger could not be read — ${noAnswer(err)}`
  }
  say(`it replays the whole ledger into ${initTables.length} read tables, several times, and rolls back each time. Until it is done every write of this database waits or is refused`)

  /** A check that throws has found something as well: a rule that cannot replay, a key that forbids the rebuild */
  const check = async (what, run) => {
    say(`${what} …`)
    try {
      return { found: await run() }
    } catch (err) {
      return { error: errorText(err) }
    }
  }
  const translations = await check('translating every older event', () => kernel.verifyEventTranslations())
  const tables = port.tableActivity
    ? await check('comparing the declared tables with those the rules write', () => kernel.verifyProjectionTables())
    : { notPossible: 'the storage engine cannot observe which tables change (StoragePort.tableActivity)' }
  const groups = await check('rebuilding each table group alone and comparing it with a full rebuild', () => kernel.verifyTableGroups({ rowsOf: rowsWithout(kernel, ignoreColumns) }))
  say('reading how long commands held the write lane …')
  const lane = await laneTimes(kernel)
  const { engine, database, schema } = where
  return { engine, database, ...(schema ? { schema } : {}), empty, translations, tables, groups, lane: lane.slice(0, top), laneEntries: lane.length }
}
