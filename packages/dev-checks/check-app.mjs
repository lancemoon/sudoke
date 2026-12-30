#!/usr/bin/env node
/**
 * check:app — checks the app as it is assembled, not its source text: whatever folders and names it uses, what counts is what it
 * registers. Run it from the app root:
 *
 *   node node_modules/@sudoke/dev-checks/check-app.mjs [--strict]
 *
 * Fails (exit code 1):
 *   1) the assembly does not boot — the refusal of the seal is shown in full: tables and rules that do not agree, event types without a rule
 *      or a translation, contracts the kernel cannot read, secrets in events …
 *   2) more than one copy of @sudoke/kernel is installed — commands would be registered in one and the storage in the other
 *   3) a @sudoke package is installed beside a kernel, or a zod, it does not fit
 * Warns (fails only with --strict):
 *   4) every finding of assemblyDiagnostics() — an app that boots and is probably not what its author means. Findings that are
 *      known and right are accepted in package.json: "sudoke": { "acceptDiagnostics": { "<code>": ["<name in it>", …] } }, or true for all of a code
 *   5) more than one copy of zod around the kernel
 * Exit code 2: the tool could not do its work (a setting is missing, the kernel is older than 0.15).
 *
 * The assembly runs like that of catalog:dump: in a child process, with a temporary data folder and without the environment of the shell.
 */
import { AssemblyFailed, appOf, parseArgs, runInApp, runTool } from './app-process.mjs'
import { copiesOf, installedPackages, peersOfSudoke, zodsAroundTheKernel } from './installed-copies.mjs'

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const shown = (copies, by) => copies.map((c) => `${c.version} at ${c.path} (${[...by(c)].join(', ')})`).join(' · ')

/** The names a finding is about: the keys of the maps in its detail (event types, commands, contracts) */
const namesIn = (finding) => Object.values(finding.detail ?? {}).filter(isObject).flatMap(Object.keys)

/** What of a finding nobody accepted: undefined when all of it was, else the names that are new, if it has names */
function notAccepted(finding, accepted) {
  const entry = Array.isArray(accepted) ? accepted.includes(finding.code) : accepted?.[finding.code]
  if (entry === true) return undefined
  const names = namesIn(finding)
  const open = names.filter((name) => !(Array.isArray(entry) && entry.includes(name)))
  return names.length > 0 && open.length === 0 ? undefined : open
}

await runTool('check:app', async () => {
  const args = parseArgs(process.argv.slice(2), { '--strict': 'flag' })
  const { root, name, conf } = appOf(args)
  const errors = []
  const warnings = []

  const packages = installedPackages(root)
  const kernels = copiesOf(packages, '@sudoke/kernel')
  if (kernels.length > 1)
    errors.push(`${kernels.length} copies of @sudoke/kernel are installed: ${shown(kernels, (c) => c.neededBy)} — what is registered in one the other does not know. Raise all @sudoke packages together, then npm install (npm ls @sudoke/kernel shows who brings which)`)
  for (const p of peersOfSudoke(packages)) {
    const pair = `${p.package}@${p.version} asks for ${p.peer} ${p.range}`
    if (p.ok === false) errors.push(`${pair}, and ${p.found === undefined ? 'there is none' : `${p.found} is installed`} — raise the @sudoke packages together`)
    if (p.ok === undefined) warnings.push(`${pair}, and ${p.found} is installed — this range cannot be read here, npm ls ${p.peer} can`)
  }
  const zods = zodsAroundTheKernel(packages)
  if (zods.length > 1)
    warnings.push(`${zods.length} copies of zod are in use around the kernel: ${shown(zods, (c) => c.usedBy)} — descriptions of fields are lost without a word on their way to MCP tools, and an older copy may hold contracts the kernel cannot read. Keep one, that of the app (npm ls zod)`)

  let app
  let found
  try {
    ;({ app, found } = runInApp('check', args))
  } catch (e) {
    if (!(e instanceof AssemblyFailed)) throw e
    errors.push(`the app does not boot — ${e.message}`)
  }
  const accepted = conf.acceptDiagnostics
  let known = 0
  for (const finding of found?.diagnostics ?? []) {
    const open = notAccepted(finding, accepted)
    if (open === undefined) known++
    else warnings.push(`${finding.code}${open.length > 0 ? ` (${open.join(', ')})` : ''} — ${finding.hint}`)
  }

  for (const e of errors) console.log(`❌ ${e}`)
  for (const w of warnings) console.log(`${args.strict ? '❌' : '⚠️ '} ${w}`)
  const violations = errors.length + (args.strict ? warnings.length : 0)
  const notes = [
    warnings.length > 0 && !args.strict ? `warnings: ${warnings.length} (--strict makes them fail)` : '',
    known > 0 ? `accepted: ${known}` : '',
    found ? `commands: ${found.registered.commands} · queries: ${found.registered.queries} · events: ${found.registered.events} · tables: ${found.registered.tables} in ${found.registered.tableGroups} group(s) that can be rebuilt · kernel ${app.kernel}` : '',
  ].filter(Boolean)
  console.log(`${errors.length + warnings.length > 0 ? '\n' : ''}${violations === 0 ? '✅' : '💥'} check:app — ${name ?? '(no name)'}, violations: ${violations}${notes.length > 0 ? `, ${notes.join(', ')}` : ''}`)
  return violations === 0 ? 0 : 1
})
