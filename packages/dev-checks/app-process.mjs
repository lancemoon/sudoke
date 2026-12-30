/**
 * Assembling an app in a child process — what catalog:dump, check:app, check:ledger and db:status share. How an app is assembled is in
 * "sudoke" of its package.json, or in the flags of the same meaning (a flag wins):
 *
 *   "sudoke": { "assemble": "src/assemble.ts", "assembleExport": "assembleApp", "dataDirEnv": "APP_DATA_DIR", "env": { … } }
 *   --app <folder>  --assemble <file>  --export <name>  --data-dir-env <variable>  --env KEY=VALUE (repeatable)
 *
 * There are two ways to run it, and a tool states which one it wants:
 *
 *  - on throwaway data (`onItsData: false`): a temporary data folder, and only the environment variables on an allowlist. Database
 *    addresses and secrets are not passed on, so production data is out of reach. The data folder variable is asked for: without it the app
 *    would write to its own ./data. An app that keeps no files says `"dataDirEnv": false`. The tool cannot find that out beforehand: what is
 *    installed does not tell it, and once the assembly runs it is too late. It does not guess.
 *  - on the app's own data (`onItsData: true`): the environment as it is, for tools that ask about a database. `env` of the "sudoke" entry
 *    is for throwaway runs and is left out here. Such a tool works where the app has its connection. An app that has one only inside a request
 *    says how a request is opened, unless its storage does (the kernel's storage port, `withConnection`):
 *
 *      "sudoke": { "databaseUrlEnv": "APP_DATABASE_URL" }    the storage is given its address by each request: the variable that has it here
 *      "sudoke": { "scope": "src/request.ts#inRequest" }     a function of the app, (work) => …, that runs `work` inside a request. Without a name: the default export
 *      --database-url-env <variable>  --scope <file>[#<name>]
 *
 * What runs in the child is app-child.mjs. Not a command by itself.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/** Environment variables a throwaway run gets — nothing else is passed (database addresses, tokens, secrets) */
const ENV_ALLOW = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LANG', 'LC_ALL', 'TZ']

/** Marks the child process — keeps a tool from being started again inside it */
const CHILD_MARK = 'SUDOKE_DEV_CHECKS_CHILD'

/** Something a person has to put right before the tool can do its work: a missing setting, a wrong name. The message is for people */
export class ToolError extends Error {}
/** The tool did what it should, and the app did not get through its assembly */
export class AssemblyFailed extends ToolError {}

/** Was this module started directly (not imported)? argv[1] can be a link (pnpm, npm link and workspaces symlink
 * packages) while import.meta.url is the real path, so real paths are compared — comparing the text would make a linked
 * install do nothing and exit successfully */
export const isMain = (moduleUrl) =>
  Boolean(process.argv[1]) && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl))

/** Reads a command line: the flags every tool that assembles an app takes, and those of `own` — name → 'flag' | 'value' */
export function parseArgs(argv, own = {}) {
  const VALUES = { '--app': 'app', '--assemble': 'assemble', '--export': 'assembleExport', '--data-dir-env': 'dataDirEnv', '--database-url-env': 'databaseUrlEnv', '--scope': 'scope' }
  const out = { env: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      const v = argv[++i]
      if (v === undefined) throw new ToolError(`${a} needs a value`)
      return v
    }
    const name = a.replace(/^--/, '').replace(/-(\w)/g, (_, c) => c.toUpperCase())
    if (own[a] === 'flag') out[name] = true
    else if (own[a] === 'value') out[name] = next()
    else if (VALUES[a]) out[VALUES[a]] = next()
    else if (a === '--env') {
      const kv = next()
      const eq = kv.indexOf('=')
      if (eq < 1) throw new ToolError(`--env takes KEY=VALUE: ${kv}`)
      out.env[kv.slice(0, eq)] = kv.slice(eq + 1)
    } else throw new ToolError(`unknown argument: ${a}`)
  }
  return out
}

/** The app root and its package.json */
export function appOf(opts = {}) {
  const root = resolve(opts.app ?? process.cwd())
  const manifest = join(root, 'package.json')
  if (!existsSync(manifest)) throw new ToolError(`not an app root (no package.json): ${root}`)
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  return { root, manifest, name: pkg.name ?? null, version: pkg.version ?? null, conf: pkg.sudoke ?? {} }
}

/** Of the parent's node options, only those about loading modules are passed on (--conditions, --import, --require) —
 * -e, --test or --watch would make the child do something else. An app that runs from TypeScript sources is read with its own tsx
 * (left alone when already there) */
function nodeOptions(manifest) {
  const options = []
  for (let i = 0; i < process.execArgv.length; i++) {
    const a = process.execArgv[i]
    if (/^(--conditions|--import|--require)=/.test(a)) options.push(a)
    else if (['--conditions', '-C', '--import', '--require', '-r'].includes(a) && process.execArgv[i + 1] !== undefined) options.push(a, process.execArgv[++i])
  }
  try {
    createRequire(manifest).resolve('tsx')
    if (!options.some((a, i) => a === '--import=tsx' || (a === '--import' && options[i + 1] === 'tsx'))) options.push('--import', 'tsx')
  } catch {}
  return options
}

/**
 * Assembles the app in a child process, does one job there (app-child.mjs) and answers what it found: { app: { name, version, kernel }, found }.
 * Throws a ToolError, or an AssemblyFailed when the app itself did not get through. With `show`, what the child says goes to the standard
 * error as it is said; otherwise it is kept, and told when the child ends without an answer.
 */
export function runInApp(job, opts = {}, { onItsData = false, show = false, args = {}, timeoutMs = 120_000 } = {}) {
  // A tool that assembles the app inside the assembly would start processes without end — one level is allowed
  if (process.env[CHILD_MARK]) throw new ToolError('this tool cannot be called again from inside its own assembly process')
  const { root, manifest, name, version, conf } = appOf(opts)
  const assemble = opts.assemble ?? conf.assemble ?? 'src/assemble.ts'
  const assembleExport = opts.assembleExport ?? conf.assembleExport ?? 'assembleApp'
  const dataDirEnv = opts.dataDirEnv ?? conf.dataDirEnv
  const keepsNoFiles = dataDirEnv === false
  if (!dataDirEnv && !keepsNoFiles && !onItsData)
    throw new ToolError(
      'name the environment variable that sets the data folder — "sudoke": { "dataDirEnv": "<name>" } in package.json, or --data-dir-env <name>. ' +
        'An app that keeps no files of its own, because its data is in Postgres for example, says "dataDirEnv": false there. ' +
        '(An app that has a folder would write to the real one, and whether it has one cannot be seen from outside, so the tool does not guess)',
    )
  if (!existsSync(join(root, assemble))) throw new ToolError(`no assembly module: ${assemble} (set "sudoke".assemble or --assemble)`)
  const scope = opts.scope ?? conf.scope
  const databaseUrlEnv = opts.databaseUrlEnv ?? conf.databaseUrlEnv
  if (onItsData && scope !== undefined && !existsSync(join(root, String(scope).split('#')[0]))) throw new ToolError(`no scope module: ${scope} (set "sudoke".scope or --scope)`)
  // the child reads the address by itself: on a command line everybody on this machine could read it
  if (onItsData && scope === undefined && databaseUrlEnv !== undefined && !{ ...process.env, ...opts.env }[databaseUrlEnv])
    throw new ToolError(`"sudoke".databaseUrlEnv names ${databaseUrlEnv}, and this environment has no such variable — it holds the connection string of the database to look at`)

  const work = mkdtempSync(join(tmpdir(), 'sudoke-catalog-'))
  try {
    const env = { ...(onItsData ? process.env : conf.env), ...opts.env, [CHILD_MARK]: '1' }
    if (!onItsData) {
      if (!keepsNoFiles) mkdirSync((env[dataDirEnv] = join(work, 'data')))
      for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k]
    }
    const answer = join(work, 'answer.json')
    const child = join(dirname(fileURLToPath(import.meta.url)), 'app-child.mjs')
    // what the app prints must not get between the lines of the tool's own output, so both of its streams go to the standard error
    const r = spawnSync(process.execPath, [...nodeOptions(manifest), child, job, assemble, assembleExport, answer, JSON.stringify({ ...args, scope, databaseUrlEnv, keepsNoFiles: keepsNoFiles && !onItsData })], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', show ? 2 : 'pipe', show ? 2 : 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    })
    if (r.error) throw new ToolError(`could not run the assembly process: ${r.error.code === 'ETIMEDOUT' ? `it was not done after ${timeoutMs / 1000} seconds` : r.error.message}`)
    if (!existsSync(answer)) {
      const said = (r.stderr || r.stdout || '').trim()
      throw new AssemblyFailed(`the assembly process ended (${r.signal ?? `exit code ${r.status}`}) before the assembly was done${said ? `:\n${said}` : ''}`)
    }
    const { kernel, found, failed, problem } = JSON.parse(readFileSync(answer, 'utf8'))
    if (failed) throw new AssemblyFailed(`the assembly failed:\n${failed}`)
    if (problem) throw new ToolError(problem)
    return { app: { name, version, kernel }, found }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Runs a tool: a ToolError becomes one line and an exit code, everything else is a defect of the tool and shows itself */
export async function runTool(name, main, { toolError = 2, assemblyFailed = toolError } = {}) {
  try {
    process.exitCode = (await main()) ?? 0
  } catch (e) {
    if (!(e instanceof ToolError)) throw e
    console.error(`💥 ${name} — ${e.message}`)
    process.exitCode = e instanceof AssemblyFailed ? assemblyFailed : toolError
  }
}
