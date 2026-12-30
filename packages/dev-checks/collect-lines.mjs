#!/usr/bin/env node
/**
 * collect:lines — runs a command of the app, its smoke or integration test, and collects the JSON lines the kernel writes to the standard
 * error meanwhile. A hook that writes past the gate is refused and may catch the refusal: the test then passes, and the line is the only sign.
 *
 *   node node_modules/@sudoke/dev-checks/collect-lines.mjs [--allow <code>] [--fail-on <code>] [--require-lines] [--out <file.json>] -- npm run smoke
 *
 * The output of the command goes through untouched; the summary comes after it, on the standard error. Both streams are read, because test
 * runners print what a test process said on their own standard output, sometimes with something in front of it.
 *
 * Fails (exit code 1) on lines that tell of a defect in the app's code its caller cannot see: gate.direct_write (a hook tried to write),
 * query.scope_violation (a query answered rows outside the caller's range), row_check.no_target (a query declares a check of its rows, and
 * the check found nothing to go by, so any row passes), identity.role_not_registered (the accounts have a role nobody
 * registered: whoever has it is refused as nobody), refusal_observer.failed (the app's observer threw).
 * Reports the others (error.unclassified, audit.write_failed, gate.storage_not_prepared, refusal_observer.timed_out, assembly.* …): the request itself
 * failed there, or it is the state of the storage, or check:app judges it. --fail-on adds a code, --allow takes one out; both can be repeated.
 *
 * No line at all is what a clean run looks like, and also a run whose lines never came here: it says so, and does not end with ✅. With --require-lines that fails
 * (exit code 3). It is there to try the path once, on a command that is known to make a line.
 * What it cannot see: a reporter that prints the standard error of a test as escaped JSON, a process that writes its standard error to a file, an app that runs
 * somewhere else and is only called from here.
 *
 * A command that fails keeps its own exit code. 2: the command could not be run, or a wrong argument.
 */
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { constants } from 'node:os'

const DEFECTS = ['gate.direct_write', 'query.scope_violation', 'row_check.no_target', 'identity.role_not_registered', 'refusal_observer.failed']

const stop = (text) => {
  console.error(`💥 collect:lines — ${text}`)
  process.exit(2)
}
const argv = process.argv.slice(2)
const dashes = argv.indexOf('--')
if (dashes < 0 || dashes === argv.length - 1) stop('say which command to run, after two dashes: collect-lines.mjs -- npm run smoke')
const failing = new Set(DEFECTS)
let out
let requireLines = false
for (let i = 0; i < dashes; i++) {
  if (argv[i] === '--require-lines') {
    requireLines = true
    continue
  }
  const [flag, value] = [argv[i], argv[++i]]
  if (!['--allow', '--fail-on', '--out'].includes(flag)) stop(`unknown argument: ${flag}`)
  if (value === undefined || i >= dashes) stop(`${flag} needs a value`)
  if (flag === '--allow') failing.delete(value)
  else if (flag === '--fail-on') failing.add(value)
  else out = value
}

/** The kernel's line in a line of output: JSON with a `code` and a `ts`, whatever a test runner put around it */
function lineIn(text) {
  const [from, to] = [text.indexOf('{"code":"'), text.lastIndexOf('}')]
  if (from < 0 || to < from) return undefined
  try {
    const line = JSON.parse(text.slice(from, to + 1))
    return typeof line.code === 'string' && typeof line.ts === 'string' ? line : undefined
  } catch {
    return undefined
  }
}

/** What tells one finding from another of the same code: what was running, and the place in the code */
const aboutOf = (line) => {
  const { command, query, role, at } = line
  const running = command !== undefined ? `command ${command}` : query !== undefined ? `query ${query}` : role !== undefined ? `role ${role}` : ''
  return [running, Array.isArray(at) ? at[0] : undefined].filter(Boolean).join(' ')
}

const groups = new Map()
const collect = (line) => {
  const about = line.code.startsWith('assembly.') ? '' : aboutOf(line)
  const key = JSON.stringify([line.code, about])
  const group = groups.get(key) ?? { code: line.code, about, times: 0, fails: failing.has(line.code), first: line }
  group.times++
  groups.set(key, group)
}
/** Hands a stream on as it comes, and reads the lines in it */
const through = (stream, to) => {
  let rest = ''
  stream.setEncoding('utf8')
  stream.on('data', (text) => {
    if (!to.write(text)) {
      stream.pause()
      to.once('drain', () => stream.resume())
    }
    const lines = (rest + text).split('\n')
    rest = lines.pop()
    for (const line of lines) if (lineIn(line)) collect(lineIn(line))
  })
  stream.on('end', () => lineIn(rest) && collect(lineIn(rest)))
}

const [command, ...args] = argv.slice(dashes + 1)
const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'], shell: process.platform === 'win32' })
child.on('error', (err) => stop(`could not run ${command}: ${err.message}`))
through(child.stdout, process.stdout)
through(child.stderr, process.stderr)
// the terminal sends an interrupt to the command as well: wait for its end, and tell what was seen until then
process.on('SIGINT', () => {})
process.on('SIGTERM', () => child.kill('SIGTERM'))

child.on('close', (status, signal) => {
  const found = [...groups.values()].sort((a, b) => Number(b.fails) - Number(a.fails) || (a.code < b.code ? -1 : a.code > b.code ? 1 : b.times - a.times))
  const defects = found.filter((g) => g.fails)
  console.error('')
  for (const g of found) console.error(`${g.fails ? '❌' : '⚠️ '} ${g.code}${g.about ? ` — ${g.about}` : ''} (${g.times}×)`)
  const own = signal ? 128 + (constants.signals[signal] ?? 0) : status
  const lines = found.reduce((sum, g) => sum + g.times, 0)
  if (out) writeFileSync(out, JSON.stringify({ command: [command, ...args], exitCode: own, found }, null, 2) + '\n')
  if (lines === 0)
    console.error(`${requireLines && own === 0 ? '❌' : '⚠️ '} 0 kernel lines seen — either the kernel had nothing to say, or its lines never came here: a test reporter that escapes them, a process with its standard error in a file, an app that runs somewhere else`)
  const clean = lines === 0 ? (requireLines ? '💥' : '⚠️ ') : '✅'
  console.error(`${defects.length === 0 && own === 0 ? clean : '💥'} collect:lines — lines of the kernel: ${lines}, defects: ${defects.length}${own === 0 ? '' : `, and the command itself failed (exit code ${own})`}`)
  process.exitCode = own !== 0 ? own : defects.length > 0 ? 1 : lines === 0 && requireLines ? 3 : 0
})
