#!/usr/bin/env node
/**
 * check:ledger — runs the kernel's own checks over a whole ledger: things no test thought of are in the data. For a restored backup, before
 * an upgrade or a release:
 *
 *   APP_DATABASE_URL=postgres://…/the_copy node node_modules/@sudoke/dev-checks/check-ledger.mjs --on-a-copy [--json] [--top <n>]
 *
 * It assembles the app with the environment it is started in, so it works on the database that environment names. **Never on the live
 * one**: it replays the ledger several times and holds the write lane meanwhile, so every other write waits or is refused. What it
 * replays is rolled back. What the app does when it boots (schema steps, seeds) is not: that is written. So it does nothing without --on-a-copy.
 *
 * Fails (exit code 1):
 *   1) an older event does not fit the present contract of its type when it is translated (verifyEventTranslations)
 *   2) a projection rule writes a table it does not declare (verifyProjectionTables), or cannot replay an event
 *   3) a table comes out differently when a group is rebuilt alone, because a rule reads or writes a table it does not declare
 *      (verifyTableGroups). That goes for the preserved tables the rules write as well. All columns are compared. One the database fills by itself (a serial number, a default time) is another one after each rebuild:
 *      name it, "sudoke": { "ignoreColumns": { "<table>": ["<column>"] } }
 * Shows: the commands that held the write lane longest, from the records the kernel keeps (--top, 10 by default).
 * Exit code 2: nothing was checked — no --on-a-copy, no assembly, no database, or a ledger without an event. What fails without an event, such as a
 * foreign key that forbids the rebuild, is a finding all the same.
 *
 * With --json the standard output is the answer as JSON. What it is doing, and what the app prints, is on the standard error either way.
 */
import { appOf, parseArgs, runInApp, runTool, ToolError } from './app-process.mjs'

const listed = (items, max = 5) => `${items.slice(0, max).join(', ')}${items.length > max ? `, … ${items.length - max} more` : ''}`
const PROBLEMS = { contract: 'does not fit the contract', failed: 'its translation fails', later_version: 'was written by a later version of the app', no_contract: 'its type has no contract any more' }

/** One line per finding of each check */
const LINES = {
  translations: (p) => {
    const [first] = p.examples
    const places = (first.issues ?? []).map((i) => `${i.path} (${i.code})`)
    return `event '${p.event}' of version ${p.recordedVersion} — ${PROBLEMS[p.problem] ?? p.problem}${first.step ? ` in the step from version ${first.step}` : ''}${places.length > 0 ? `: ${listed(places)}` : ''} — ${p.times} event(s), seq ${listed(p.examples.map((e) => e.seq))}`
  },
  tables: (m) => `the rule of '${m.event}' writes ${m.undeclared.join(', ')} without declaring it (it declares: ${m.declared.join(', ') || 'nothing'}) — ${m.times} event(s), the first at seq ${m.firstSeq}`,
  // a preserved table is not rebuilt, but the rules that rebuild the group write to it
  groups: (d) => `${d.table} — ${d.group.includes(d.table) ? `rebuilt alone (with its group: ${d.group.join(', ')})` : `a preserved table: after a rebuild of ${d.group.join(', ')} alone`} it has ${d.onlyAlone} row(s) a full rebuild does not give, and lacks ${d.onlyTogether}. A rule reads a table it does not declare in \`reads\`, or writes one it does not declare in \`writes\`, or the database fills a column by itself ("sudoke".ignoreColumns)`,
}
const TITLES = { translations: 'event translations', tables: 'declared tables', groups: 'table groups' }

await runTool('check:ledger', async () => {
  const args = parseArgs(process.argv.slice(2), { '--on-a-copy': 'flag', '--json': 'flag', '--top': 'value' })
  const top = args.top === undefined ? 10 : Number(args.top)
  if (!Number.isInteger(top) || top < 0) throw new ToolError(`--top takes a whole number: ${args.top}`)
  if (!args.onACopy)
    throw new ToolError(
      'nothing was done. This assembles the app on the database this environment names, replays its ledger several times and keeps every other write waiting meanwhile. ' +
        'Restore a backup, point the environment at it, and say so with --on-a-copy',
    )
  const { name, conf } = appOf(args)
  const ignoreColumns = conf.ignoreColumns ?? {}
  if (typeof ignoreColumns !== 'object' || Object.values(ignoreColumns).some((c) => !Array.isArray(c))) throw new ToolError('"sudoke".ignoreColumns must be { "<table>": ["<column>", …] }')

  console.error(`check:ledger — assembling ${name ?? 'the app'} with the environment of this shell; what its boot writes is written`)
  const { app, found } = runInApp('ledger', args, { onItsData: true, show: true, args: { ignoreColumns, top }, timeoutMs: 0 })
  const failed = Object.keys(TITLES).filter((check) => found[check].error || found[check].found?.length > 0)
  // three checks that saw nothing must not read like three that found nothing
  const nothingChecked = found.empty && failed.length === 0
  const code = nothingChecked ? 2 : failed.length === 0 ? 0 : 1
  if (args.json) {
    console.log(JSON.stringify({ ok: code === 0, app, ...found }, null, 2))
    return code
  }

  for (const [check, title] of Object.entries(TITLES)) {
    const { error, found: findings, notPossible } = found[check]
    if (notPossible) console.log(`⚠️  ${title}: not checked — ${notPossible}`)
    else if (error) console.log(`❌ ${title}: the check ended with an error — ${error}`)
    else if (findings.length === 0) console.log(found.empty ? `⚠️  ${title}: nothing to check` : `✅ ${title}: nothing found`)
    for (const finding of findings ?? []) console.log(`❌ ${title}: ${LINES[check](finding)}`)
  }
  if (found.laneEntries === 0) console.log('\ntime in the write lane: no record tells it yet (kernel 0.15 and later write it)')
  else {
    console.log(`\ntime in the write lane, the longest first (${found.lane.length} of ${found.laneEntries}):`)
    const rows = [['max ms', 'p95 ms', 'count', 'result', 'command'], ...found.lane.map((l) => [l.maxMs, l.p95Ms, l.count, l.result, l.command])].map((row) => row.map(String))
    const width = [0, 1, 2, 3].map((i) => Math.max(...rows.map((row) => row[i].length)))
    for (const row of rows) console.log(`  ${row.map((cell, i) => (i < 3 ? cell.padStart(width[i]) : i === 3 ? cell.padEnd(width[i]) : cell)).join('  ')}`)
  }
  const outcome = nothingChecked
    ? 'nothing was checked, because this ledger has no event. A database that has just been set up looks like this, and so does one that is not the copy you mean: compare the name, and the schema above'
    : failed.length === 0 ? 'nothing found' : `findings in ${failed.map((c) => TITLES[c]).join(', ')}`
  console.log(`\n${['✅', '💥', '⚠️ '][code]} check:ledger — ${app.name ?? '(no name)'} on ${found.engine}, ${found.database}: ${outcome}`)
  return code
})
