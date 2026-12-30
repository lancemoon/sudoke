/**
 * The child process of the tools that assemble an app (app-process.mjs runs it) — it runs in the app root (cwd), assembles the app, does one
 * job on it and writes what it found to the answer file.
 * Usage: app-child.mjs <job> <assembly module> <export name> <answer file> <arguments as JSON>   (not run by hand)
 *
 * It uses the copy of the kernel **that the app resolves** — a process must have one kernel, and what the app registered
 * can only be read from that copy.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [job, assemble, assembleExport, answerFile, args] = process.argv.slice(2)
/** Exits at once, so that nothing the app opened (database handles, timers) keeps the process alive */
const answer = (said) => {
  writeFileSync(answerFile, JSON.stringify(said))
  process.exit(said.found === undefined ? 1 : 0)
}
const problem = (text) => answer({ problem: text })
const { scope, databaseUrlEnv, keepsNoFiles, ...jobArgs } = JSON.parse(args)

/** An error as it is shown: its text in full, where it came from, and what is behind it */
const errorText = (err) => {
  if (!(err instanceof Error)) return String(err)
  // some errors have no text (a refused connection to several addresses); their code says what it was
  const text = err.message || err.code || err.constructor.name
  const frames = String(err.stack).split('\n').filter((line) => /^\s+at /.test(line) && !/node:|node_modules/.test(line)).slice(0, 5)
  return [text, ...frames, ...(err.cause instanceof Error ? [`caused by: ${errorText(err.cause)}`] : [])].join('\n')
}

/** What the database did not answer to. An error without a code is none of the database or of the driver: the app may have no connection here */
const noAnswer = (err) =>
  errorText(err) +
  (scope === undefined && (!err?.code || err.code === 'NO_REQUEST_CONNECTION')
    ? '\nAn app that has a connection only inside a request says how one is opened: "sudoke".scope in package.json, or "sudoke".databaseUrlEnv where its storage waits for an address (README of @sudoke/dev-checks, settings)'
    : '')

/** The app's own function around a request: a module of the app, and the name after # or its default export */
async function scopeOfTheApp() {
  const [file, name = 'default'] = scope.split('#')
  const mod = await import(pathToFileURL(resolve(appRoot, file)).href)
  if (typeof mod[name] !== 'function') problem(`no scope function: ${file} does not export '${name}' ("sudoke".scope is '<file>#<name>', or '<file>' for its default export). Exports: ${Object.keys(mod).join(', ') || '(none)'}`)
  return mod[name]
}

/** Runs a job where the app has its connection: inside the scope the app names, else inside the one its storage opens, else as it is. What the job
 * answered counts, whatever the scope hands on, and also when the scope fails while it closes */
async function connected(kernel, work) {
  let done
  const run = async () => {
    try {
      done = { found: await work() }
    } catch (err) {
      done = { err }
    }
  }
  try {
    let port
    try {
      port = kernel.storageOf()
    } catch {} // no storage: the job says so
    if (scope !== undefined) await (await scopeOfTheApp())(run)
    else if (typeof port?.withConnection === 'function') await port.withConnection(run, databaseUrlEnv && process.env[databaseUrlEnv])
    else await run()
  } catch (err) {
    if (!done) problem(`could not tell: there is no connection to the database — ${noAnswer(err)}`)
  }
  if (!done) problem(`${scope ?? 'the storage of this app'} ended without running what it was given — it has to call the function it gets, and wait for it`)
  if (done.err) throw done.err
  return done.found
}

const JOBS = {
  /** What the catalog viewer shows */
  inventory: (kernel) => ({ inventory: kernel.buildCatalogInventory(), ...(kernel.assemblyDiagnostics ? { diagnostics: kernel.assemblyDiagnostics() } : {}) }),
  check: (kernel, version) => {
    if (typeof kernel.assemblyDiagnostics !== 'function') problem(`the @sudoke/kernel of this app (${version ?? 'unknown version'}) has no assemblyDiagnostics — check:app needs kernel 0.15 or later`)
    const { commands, queries, events, projections } = kernel.buildCatalogInventory()
    const { initTables, preservedTables, outsideTables, groups } = projections
    return {
      diagnostics: kernel.assemblyDiagnostics(),
      registered: { commands: commands.length, queries: queries.length, events: events.length, tables: initTables.length + preservedTables.length + outsideTables.length, tableGroups: groups.length },
    }
  },
  ledger: async (kernel) => {
    const { checkLedger } = await import('./ledger-job.mjs')
    return connected(kernel, () => checkLedger(kernel, jobArgs, errorText, noAnswer))
  },
}

const appRoot = process.cwd()
const require = createRequire(join(appRoot, 'package.json'))
/** Status: the app is stopped by its first write, and what it left running fails for the same reason */
const looking = job === 'status'
if (looking) {
  globalThis[Symbol.for('sudoke.look-only')] = true
  process.on('unhandledRejection', () => {})
}

let kernelEntry
try {
  kernelEntry = require.resolve('@sudoke/kernel')
} catch {
  problem('@sudoke/kernel was not found from this app — run this in the app root, after installing (npm ci)')
}

let stopped
try {
  const mod = await import(pathToFileURL(resolve(appRoot, assemble)).href)
  const fn = mod[assembleExport]
  if (typeof fn !== 'function')
    problem(`no assembly function: ${assemble} does not export '${assembleExport}' (set "sudoke".assembleExport or --export). Exports: ${Object.keys(mod).join(', ') || '(none)'}`)
  await fn()
} catch (err) {
  if (!looking) answer({ failed: errorText(err) })
  stopped = errorText(err)
}

const kernel = await import(pathToFileURL(kernelEntry).href)
// Walk up from the entry file to read the version of the installed kernel
let kernelVersion = null
for (let dir = dirname(kernelEntry); dir !== dirname(dir); dir = dirname(dir)) {
  try {
    const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (p.name === '@sudoke/kernel') {
      kernelVersion = p.version
      break
    }
  } catch {}
}
if (looking) {
  const { storageStatus } = await import('./status-job.mjs')
  const found = await connected(kernel, () => storageStatus(kernel, { require, stopped, noAnswer }))
  answer(typeof found === 'string' ? { problem: found } : { kernel: kernelVersion, found })
}
if (typeof kernel.buildCatalogInventory !== 'function')
  problem(`the @sudoke/kernel of this app (${kernelVersion ?? 'unknown version'}) has no buildCatalogInventory — upgrade the kernel to 0.11.1 or later`)
if (typeof kernel.registriesSealed === 'function' && !kernel.registriesSealed())
  problem(`'${assembleExport}' returned, but the assembly is not sealed — name the function that calls sealRegistries() at its end`)
// an engine without schemas is a file: this is the one that ships, and it tells where it is without a connection
const port = keepsNoFiles ? kernel.storageOf() : undefined
if (port && port.kernelSchema === undefined) {
  const { engine, database } = (await port.schemaStatus?.()) ?? {}
  if (engine === 'SQLite') problem(`"dataDirEnv": false says that this app keeps no files, and it opened the SQLite file ${database} — name the environment variable that sets the data folder instead, and look whether that file is one you need`)
}
const found = await JOBS[job](kernel, kernelVersion)
answer(typeof found === 'string' ? { problem: found } : { kernel: kernelVersion, found })
