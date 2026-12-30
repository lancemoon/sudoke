#!/usr/bin/env node
/**
 * check:domain — reads the domain code as text. Two parts, and only the first is for every app:
 *
 *  A) Domain code does not touch the tables the kernel owns. It looks in src/domain, or in the folders the app names:
 *     "sudoke": { "domainFolders": ["packages/domain/src"] }.
 *  B) The folder layout of docs/domain-development-guide.md of the kernel package (each § below is a section of that page). Only for an app that
 *     has that layout and asks for it: "sudoke": { "layoutChecks": true }, or --layout.
 *
 * Run it from the app root. It reads the sources and never assembles the app, so it cannot tell what is really registered: that is
 * check:app. Quote style, indentation and line breaks do not matter; commented-out code is not there.
 *
 * Fails (exit code 1) when:
 *   A1) domain code queries the ledger (the events table) directly — read it with the kernel's functions
 *      (readDomainEvent, readLatestDomainEvent, readDomainEventsAfter). The record of resent requests (the idempotency
 *      table) and of what did not succeed (attempts) are the kernel's too. For a table of the same name in another schema, write
 *      check:domain-allow and the reason on that line.
 *   A2) no domain source was found — a check that saw nothing does not pass.
 *   B1) a type in the event contracts (event-contracts.ts) has no history summary (case 'type':) — the screen would show
 *      the bare event type. Any file of the default surface (surface/main/src) may hold the summary.
 *   B2) a command is defined outside commands/, or its file path differs from its name — the name is the path (§0).
 *   B3) a command file is not imported by the registry (commands/index.ts) — as good as no command.
 *   B4) a command is missing from the input or the output map of the surface (command-input-map.ts).
 *   B5) not one command or event contract could be read.
 * Reports as debt (B, fails only with --strict): several commands in one file, or no readable command name in a file the
 * registry imports.
 *
 * There is no main guard — the check runs whatever path starts it, symlinks included, and always prints its summary line.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { kernelTableUsesIn, keysIn, namesIn, relPathFor, withoutComments } from './check-domain-helpers.mjs'

const STRICT = process.argv.includes('--strict')
const APP = process.cwd()
const DOMAIN = join(APP, 'src/domain')
const COMMANDS = join(DOMAIN, 'commands')
const REGISTRY = join(COMMANDS, 'index.ts')
const CONTRACTS = join(DOMAIN, 'event-contracts.ts')
const MAP = join(DOMAIN, 'command-input-map.ts')
const SURFACE = join(APP, 'surface/main/src')

const conf = (existsSync(join(APP, 'package.json')) && JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')).sudoke) || {}
const LAYOUT = process.argv.includes('--layout') || conf.layoutChecks === true
const FOLDERS = conf.domainFolders ?? ['src/domain']
const stop = (summary) => {
  console.log(`\n💥 check:domain — ${summary}`)
  process.exit(1)
}
if (!Array.isArray(FOLDERS) || FOLDERS.length === 0 || FOLDERS.some((f) => typeof f !== 'string')) stop('"sudoke".domainFolders must be a list of folders')

// ===== Structure — when files are missing, say which ones and stop (the state of a new app) =====

const missing = FOLDERS.filter((f) => !existsSync(join(APP, f))).map((f) => `the folder ${f} — name the folders of your domain code in package.json: "sudoke": { "domainFolders": ["…"] }`)
if (LAYOUT) {
  const parts = [
    [CONTRACTS, 'event contracts (src/domain/event-contracts.ts)'],
    [REGISTRY, 'command registry (src/domain/commands/index.ts)'],
    [MAP, 'surface maps (src/domain/command-input-map.ts)'],
  ].filter(([p]) => !existsSync(p))
  if (!existsSync(SURFACE) || readdirSync(SURFACE).length === 0) parts.push([SURFACE, 'default surface (surface/main/src — holds the history summaries)'])
  missing.push(...parts.map(([, label]) => `${label} — the layout checks run once the structure of the domain development guide (§2) is in place`))
}
if (missing.length) {
  for (const label of missing) console.log(`❌ missing: ${label}`)
  stop(`structure incomplete, missing: ${missing.length}`)
}

// ===== Reading =====

/** Every file under a folder, at any depth */
const filesUnder = (dir, pattern, skip = () => false) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return skip(dir, e.name) ? [] : filesUnder(p, pattern, skip)
    return pattern.test(e.name) ? [p] : []
  })
const codeOf = (p) => withoutComments(readFileSync(p, 'utf8'))

const errors = []
const debts = []

// ===== A. The tables of the kernel =====

/** Domain sources — tests and type declarations do not run in the app, and what is installed or built is not written here */
const sources = [
  ...new Set(FOLDERS.flatMap((f) => filesUnder(join(APP, f), /(?<!\.(?:test|spec|d))\.[cm]?[jt]sx?$/, (_dir, name) => name === 'node_modules' || name === 'dist'))),
]
const KERNEL_TABLES = {
  events: 'queries the ledger (the events table) directly — read it only with the kernel functions (readDomainEvent, readLatestDomainEvent, readDomainEventsAfter); the db handle is for read tables the app owns',
  idempotency: 'touches the record of resent requests (the idempotency table) directly — the kernel owns it, so that no request runs twice',
  attempts: 'touches the record of refusals, dry runs and resends (the attempts table) directly — read it with readAttempts, and delete old rows with pruneAttempts in a command, so that the ledger tells',
}
for (const p of sources) for (const { line, table } of kernelTableUsesIn(readFileSync(p, 'utf8'))) errors.push(`${relPathFor(APP, p)}:${line} — ${KERNEL_TABLES[table]}`)
if (sources.length === 0) errors.push(`no source file in ${FOLDERS.join(', ')} — a check that saw nothing does not pass`)

// ===== B. The folder layout — for the apps that ask for it =====

/** Judges the layout into `errors` and `debts`, and answers what it counted */
function checkLayout() {
  /** Tests and type declarations define no commands */
  const domainFiles = filesUnder(DOMAIN, /(?<!\.(?:test|spec|d))\.ts$/)
  const inCommands = (p) => relPathFor(APP, p).startsWith('src/domain/commands/')

  const NAME = '\\bname\\s*:\\s*' // name: 'object.verb' in a command definition
  const contractTypes = keysIn(codeOf(CONTRACTS))
  const mapKeys = keysIn(codeOf(MAP))

  // Summaries are searched in the raw screen source — quotes in JSX text are not strings, so comments cannot be told apart. The ui component folder is skipped
  const summarized = new Set(
    filesUnder(SURFACE, /\.tsx?$/, (dir, name) => dir.endsWith('components') && name === 'ui').flatMap((p) =>
      namesIn(readFileSync(p, 'utf8'), '\\bcase\\s*', '\\s*:').map((m) => m.name),
    ),
  )

  /** Files inside commands/ — the name is the path: commands/item/create.ts → item.create */
  const commandFiles = domainFiles
    .filter((p) => p !== REGISTRY && inCommands(p))
    .map((p) => {
      const path = relPathFor(COMMANDS, p).replace(/\.ts$/, '')
      return { path, expected: path.replaceAll('/', '.'), names: namesIn(codeOf(p), NAME).map((m) => m.name) }
    })
  const commands = commandFiles.flatMap((f) => f.names)

  /** Command definitions outside commands/ — queries have a name too, so only a definition that contains execute is a command */
  const outside = domainFiles
    .filter((p) => !inCommands(p))
    .flatMap((p) => {
      const code = codeOf(p)
      const found = namesIn(code, NAME)
      return found
        .filter((m, i) => /\bexecute\s*[:(,}]/.test(code.slice(m.index, found[i + 1]?.index)))
        .map((m) => ({ name: m.name, file: relPathFor(APP, p) }))
    })

  /** What the registry imports — compared without the extension (.js, .ts and none are all in use) */
  const imported = [...codeOf(REGISTRY).matchAll(/\b(?:from|import)\s*\(?\s*(['"])([^'"\n]+)\1/g)].map((m) => m[2].replace(/\.[jt]s$/, ''))
  const isImported = (path) => imported.some((spec) => spec === path || spec.endsWith(`/${path}`))

  for (const t of contractTypes) {
    if (!summarized.has(t)) errors.push(`event contract '${t}' — no history summary (case '${t}':) in the default surface — the screen would show the bare event type`)
  }

  for (const c of outside) errors.push(`command '${c.name}' — defined outside commands/ (${c.file}) — one file, one command: commands/<object>/<verb>.ts (§0)`)

  for (const f of commandFiles) {
    if (!f.names.length) {
      if (isImported(f.path)) debts.push(`commands/${f.path}.ts — the registry imports it, but no command name could be read — write name: 'object.verb' in this file so that it is checked`)
      continue
    }
    if (!f.names.includes(f.expected)) errors.push(`command '${f.names[0]}' — its file (commands/${f.path}.ts) does not match its name — the name is the path (§0)`)
    const extra = f.names.filter((n) => n !== f.expected)
    if (f.names.length > 1) debts.push(`commands/${f.path}.ts — holds ${f.names.length} commands (${extra.join(' · ')}) — one file, one command (§0)`)
    if (!isImported(f.path)) errors.push(`command '${f.names.join("' · '")}' — not imported by the registry (commands/index.ts), so REST and MCP do not have it`)
  }

  for (const name of commands)
    if (mapKeys.filter((k) => k === name).length < 2) errors.push(`command '${name}' — command-input-map.ts needs one line in the input map and one in the output map (the surface builds against them)`)

  // If nothing was read, every check above passed over nothing
  if (commandFiles.length && !commands.length) errors.push(`commands/ holds files (${commandFiles.length}), but not one command could be read — write name: 'object.verb'`)
  if (commands.length && !contractTypes.length) errors.push(`there are commands (${commands.length}), but not one event contract could be read — write 'object.happened': schema inside event-contracts.ts`)

  return `commands: ${commands.length}, event contracts: ${contractTypes.length}`
}

// ===== Report =====

const counted = LAYOUT ? checkLayout() : 'layout checks: off'

for (const e of errors) console.log(`❌ ${e}`)
for (const d of debts) console.log(`${STRICT ? '❌' : '⚠️ '} ${d}`)
const violations = errors.length + (STRICT ? debts.length : 0)
const debtNote = debts.length && !STRICT ? `, known debt: ${debts.length} (--strict makes it fail)` : ''
console.log(`\n${violations === 0 ? '✅' : '💥'} check:domain — violations: ${violations}${debtNote} (files: ${sources.length}, ${counted})`)
if (!LAYOUT && conf.layoutChecks === undefined)
  console.log('ℹ️  the checks of the folder layout did not run. They are for an app laid out like the domain development guide (§2): switch them on with "sudoke": { "layoutChecks": true } in package.json, or with --layout where there is none in this folder. Saying false there ends this note')
process.exit(violations === 0 ? 0 : 1)
