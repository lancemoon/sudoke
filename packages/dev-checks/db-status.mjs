#!/usr/bin/env node
/**
 * db:status — is the database ready for this version of the code, and if not, which statements make it so? For the step before a deployment:
 * the database comes first, the code after it.
 *
 *   APP_DATABASE_URL=postgres://… node node_modules/@sudoke/dev-checks/db-status.mjs [--out kernel-schema.sql] [--json]
 *
 * It assembles the app with the environment it is started in and asks the storage engine. The report is on the standard error, the
 * statements on the standard output or in --out, so `db-status.mjs > step.sql` gives a script. With --json the standard output is the whole answer.
 *
 * **It writes nothing to the database**, the live one included: the shipped engines are opened to look only, and the database itself refuses every
 * write through them. The app's assembly usually ends at its first write, which is expected. What the app does through a connection
 * of its own, or elsewhere, while it assembles is not held back.
 *
 * Exit code 0: ready. 1: not ready. 2: it could not tell — no assembly, no storage registered, a database that does not answer.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseArgs, runInApp, runTool } from './app-process.mjs'

await runTool('db:status', async () => {
  const args = parseArgs(process.argv.slice(2), { '--out': 'value', '--json': 'flag' })
  const { app, found } = runInApp('status', args, { onItsData: true })
  const { sql: kernelSql, identity, ...status } = found
  // what the engine does by itself at the next boot is no step for anybody, and the tables of an app go with it
  const identityProblem = status.preparesItself ? undefined : identity?.problem
  const ready = !status.problem && !identityProblem
  const sql = [status.problem && kernelSql, identityProblem && identity.sql].filter(Boolean).join('\n')

  const say = (label, text) => console.error(`  ${label.padEnd(18)}${text}`)
  console.error(`db:status — ${app.name ?? '(no name)'}, kernel ${app.kernel}`)
  say('engine', status.engine)
  say('database', status.database)
  if (status.schema !== undefined) say('schema', status.schema)
  if (status.needed !== undefined) say('generation', `${status.generation} found, ${status.needed} needed`)
  say('missing', `${status.missing.join(', ') || 'nothing'}${status.missing.length > 0 && status.preparesItself && !status.problem ? ' — the engine adds it when the app next opens the database' : ''}`)
  if (identity) say('@sudoke/identity', identity.missing.length > 0 ? `missing: ${identity.missing.join(', ')}${status.preparesItself ? ' — ensureIdentityTables() adds it in the schema step of the app' : ''}` : identityProblem ? 'out of date' : 'nothing missing')
  for (const problem of [status.problem, identityProblem]) if (problem) console.error(`\n❌ ${problem}`)

  if (args.json) console.log(JSON.stringify({ ready, app, ...status, ...(identity ? { identity: { missing: identity.missing, ...(identityProblem ? { problem: identityProblem } : {}) } } : {}), ...(sql ? { sql } : {}) }, null, 2))
  if (sql && args.out) {
    const out = resolve(args.out)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, sql)
    console.error(`\nthe statements to apply → ${out}`)
  } else if (sql && !args.json) console.log(sql)
  console.error(`\n${ready ? '✅ db:status — ready for this version' : `💥 db:status — not ready for this version${sql ? ': apply the statements, then deploy' : ''}`}`)
  return ready ? 0 : 1
})
