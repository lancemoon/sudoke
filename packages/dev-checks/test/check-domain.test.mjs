/**
 * check-domain tests — the mechanical contract this package ships. Three layers:
 *  - UNIT: the helper module (relPathFor, readsLedgerDirectly) runs directly, so the Windows path
 *    behavior is proven ON ANY OS by feeding backslash-style inputs (pure string logic — no platform
 *    API), and the ledger-detection false positives (comments, description strings, import from
 *    "events") and split-SQL merging are pinned;
 *  - E2E: the script runs as a child process against fixture apps (the script keys everything off
 *    process.cwd()), which is exactly what an app repo runs with `npm run check:domain`;
 *  - ANY LAYOUT: without the opt-in an app of any shape is scanned for the kernel's tables and nothing else;
 *  - WRITTEN E2E: apps written to a temp folder, one change away from a clean one — what the check must SEE
 *    whatever the app's formatter, folder depth or file layout, and that seeing nothing is a failure;
 *  - LINKED E2E: the same violating app checked THROUGH A SYMLINKED script path — the npm-workspaces
 *    shape — must still report violations (0.2.1 silently exited 0 there: argv[1] is the link path,
 *    import.meta.url the real one, so the main guard never fired).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { kernelTableUsesIn, keysIn, relPathFor, readsLedgerDirectly, withoutComments } from '../check-domain-helpers.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SCRIPT = join(HERE, '..', 'check-domain.mjs')
const FIXTURES = join(HERE, 'fixtures')

const runCheck = (appDir, scriptPath = SCRIPT) =>
  spawnSync(process.execPath, [scriptPath, '--layout'], { cwd: join(FIXTURES, appDir), encoding: 'utf8' })

// ——— UNIT: relPathFor — no platform API involved, so Windows input is proven here on any OS

test('relPathFor — POSIX separators', () => {
  assert.equal(relPathFor('/apps/pm', '/apps/pm/src/domain/undo/checkLater.ts'), 'src/domain/undo/checkLater.ts')
  assert.equal(relPathFor('/apps/pm', '/apps/pm'), '.')
  assert.equal(relPathFor('/apps/pm', '/elsewhere/x.ts'), '/elsewhere/x.ts') // a path outside the root stays as it is
})

test('relPathFor — Windows backslash separators on both sides (the reported failure)', () => {
  assert.equal(relPathFor('C:\\apps\\pm', 'C:\\apps\\pm\\src\\domain\\undo\\checkLater.ts'), 'src/domain/undo/checkLater.ts')
})

test('relPathFor — mixed separators (cwd-normalized vs join-built) still reduce', () => {
  assert.equal(relPathFor('C:/apps/pm', 'C:\\apps\\pm\\surface\\main\\src\\Events.tsx'), 'surface/main/src/Events.tsx')
  assert.equal(relPathFor('/apps/pm/', '/apps/pm/src/x.ts'), 'src/x.ts') // trailing slash on the root is tolerated
})

// ——— UNIT: readsLedgerDirectly — three false positives pass, real SQL is still caught, joined SQL counts as one

test('readsLedgerDirectly — prose mentions never flag (comment, description string, import)', () => {
  assert.equal(readsLedgerDirectly('// reads counts from events for the audit\nexport const x = 1'), false, 'line comment')
  assert.equal(readsLedgerDirectly('/* the ledger is the events table, not SQL */'), false, 'block comment')
  assert.equal(readsLedgerDirectly(`export const d = 'reads recent rows from events for display'`), false, 'description string')
  assert.equal(readsLedgerDirectly(`export const d = \`explains what the projector keeps from events\``), false, 'template description')
  assert.equal(readsLedgerDirectly('import { EventEmitter } from "events"\nexport const e = new EventEmitter()'), false, 'import from "events"')
  assert.equal(readsLedgerDirectly("import events from 'events'"), false, "import from 'events'")
})

test('readsLedgerDirectly — real queries keep flagging, lowercase included', () => {
  assert.equal(readsLedgerDirectly(`db.prepare('SELECT COUNT(*) AS n FROM events WHERE kind = ?')`), true, 'uppercase SQL')
  assert.equal(
    readsLedgerDirectly("db.prepare(`select count(*) as n from events where aggregate_id = ? and json_extract(payload, '$.id') is not null`)"),
    true,
    'lowercase SQL with engine functions',
  )
  assert.equal(readsLedgerDirectly(`db.prepare("select payload from events where seq = ?")`), true, 'lowercase double-quoted SQL')
  assert.equal(readsLedgerDirectly(`db.prepare('update events set meta = null where seq = ?')`), true, 'UPDATE whose verb IS the clause word')
  assert.equal(readsLedgerDirectly(`db.prepare('insert into events (kind, payload) values (?, ?)')`), true, 'INSERT INTO')
  assert.equal(readsLedgerDirectly(`db.prepare('delete from events where seq > 100')`), true, 'DELETE FROM')
})

test('readsLedgerDirectly — SQL split across concatenated literals is judged as the merged string', () => {
  assert.equal(readsLedgerDirectly(`db.prepare('SELECT x ' + 'FROM events WHERE seq = ?')`), true, 'verb and events in separate literals')
  assert.equal(
    readsLedgerDirectly("db.prepare(\n  'select payload '\n  // split for line length\n  + 'from events where seq = ?'\n)"),
    true,
    'concatenation across lines with a comment between',
  )
  assert.equal(readsLedgerDirectly(`db.prepare('select x from ' + tableName)`), false, 'a VARIABLE tail is not merged — only literal+literal')
  assert.equal(readsLedgerDirectly(`const msg = 'reads rows ' + 'from events nightly'`), false, 'concatenated PROSE still passes (no SQL verb)')
})

// ——— E2E: the whole script against fixture apps (exactly what an app repo runs)

test('a clean minimal app passes AND reports its summary line (empty-output success is a failure)', () => {
  const r = runCheck('clean-app')
  assert.equal(r.status, 0, `expected success — stdout: ${r.stdout}\nstderr: ${r.stderr}`)
  assert.match(r.stdout, /✅ check:domain — violations: 0 /, 'the ✅ summary line must actually print')
})

test('prose mentions of the events table do not flag — comments, descriptions, import from "events"', () => {
  const r = runCheck('prose-app')
  assert.equal(r.status, 0, `prose mentions must pass — stdout: ${r.stdout}\nstderr: ${r.stderr}`)
  assert.match(r.stdout, /✅ check:domain — violations: 0 /)
})

test('a domain file querying the events table directly fails with the sanctioned-path guidance (lowercase SQL)', () => {
  const r = runCheck('ledger-app')
  assert.equal(r.status, 1, 'the direct ledger read must fail the check')
  assert.match(r.stdout, /queries the ledger \(the events table\) directly/)
  assert.match(r.stdout, /readDomainEventsAfter/)
  assert.match(r.stdout, /undo\/checkLater\.ts/, 'the offending file is named by its app-relative path')
  assert.ok(!r.stdout.includes(join(FIXTURES, 'ledger-app')), 'the report never prints the absolute fixture path')
})

test('commands/ folders are scanned too — split-SQL reads inside them still fail the check', () => {
  const r = runCheck('in-commands-app')
  assert.equal(r.status, 1, 'a split-SQL ledger read inside commands/ must fail the check')
  assert.match(r.stdout, /commands\/item\/check\.ts/)
  assert.ok(!r.stdout.includes(join(FIXTURES, 'in-commands-app')), 'relative path only, on every OS')
})

// ——— WRITTEN E2E: apps written to a temp folder — one change away from a clean app each

/** The smallest app that keeps every rule — one command, one event type */
const CLEAN = {
  'package.json': '{ "sudoke": { "layoutChecks": true } }',
  'src/domain/event-contracts.ts': `import { z } from 'zod'
registerEventContracts({
  'item.created': z.object({ id: z.string() }),
})
`,
  'src/domain/app-projector.ts': `export const appProjector = {
  rules(on) {
    on('item.created', async (p) => {})
  },
}
`,
  'src/domain/command-input-map.ts': `export interface Inputs {
  'item.create': InputOf<typeof itemCreate>
}
export interface Outputs {
  'item.create': OutputOf<typeof itemCreate>
}
`,
  'src/domain/commands/index.ts': `import { itemCreate } from './item/create.js'
export const commands = [itemCreate]
`,
  'src/domain/commands/item/create.ts': `export const itemCreate = {
  name: 'item.create',
  execute: async () => ({ events: [{ type: 'item.created' }], result: null }),
}
`,
  'surface/main/src/Events.tsx': `export const summarize = (e) => {
  switch (e.type) {
    case 'item.created':
      return 'Created'
  }
}
`,
}

/** Checks CLEAN with only the given files replaced (null = the file is missing) */
const checkApp = (changes = {}, args = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'devchecks-app-'))
  try {
    for (const [path, body] of Object.entries({ ...CLEAN, ...changes })) {
      if (body === null) continue
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), body)
    }
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' })
    return { status: r.status, out: r.stdout, errors: r.stdout.split('\n').filter((l) => l.startsWith('❌')), stderr: r.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const mapFiles = (files, fn) => Object.fromEntries(Object.entries(files).map(([path, body]) => [path, path.endsWith('.json') ? body : fn(body)]))

/** The same source under different formatters — double quotes are the Prettier default */
const STYLES = {
  'single quotes, 2 spaces': (s) => s,
  'double quotes (the Prettier default)': (s) => s.replaceAll("'", '"'),
  'double quotes, tabs': (s) => s.replaceAll("'", '"').replace(/^( {2})+/gm, (m) => '\t'.repeat(m.length / 2)),
  '4 spaces': (s) => s.replace(/^( {2})+/gm, (m) => m + m),
}

test('the formatter never decides what is checked — every style reads the same command and event', () => {
  for (const [style, format] of Object.entries(STYLES)) {
    const clean = checkApp(mapFiles(CLEAN, format))
    assert.equal(clean.status, 0, `${style}: ${clean.out}${clean.stderr}`)
    assert.match(clean.out, /violations: 0 \(files: 5, commands: 1, event contracts: 1\)/, style)
    // the same app with every accompanying part missing — three violations in every style. The missing projection rule is the seal's to refuse (check:app)
    const bare = checkApp(
      mapFiles(
        {
          ...CLEAN,
          'src/domain/app-projector.ts': 'export const appProjector = {}\n',
          'src/domain/command-input-map.ts': 'export {}\n',
          'src/domain/commands/index.ts': 'export const commands = []\n',
          'surface/main/src/Events.tsx': 'export const summarize = () => null\n',
        },
        format,
      ),
    )
    assert.equal(bare.status, 1, style)
    assert.equal(bare.errors.length, 3, `${style}: ${bare.out}`)
    for (const part of [/no history summary/, /not imported by the registry/, /command-input-map/]) assert.ok(bare.errors.some((e) => part.test(e)), `${style}: ${part}`)
  }
})

test('names with digits, underscores and hyphens are names too', () => {
  const r = checkApp({
    'src/domain/event-contracts.ts': `registerEventContracts({ 'item.created': a, 'stock_item2.re-counted': b })\n`,
  })
  assert.equal(r.status, 1)
  assert.deepEqual(r.errors.length, 1)
  assert.ok(r.errors.every((e) => e.includes("'stock_item2.re-counted'")), r.out)
})

test('a command file is judged wherever it sits under commands/ — the path is the name', () => {
  const at = (path, name) => checkApp({
    [`src/domain/commands/${path}.ts`]: `export const c = { name: '${name}', execute: async () => ({ events: [], result: null }) }\n`,
    'src/domain/commands/index.ts': `import './item/create.js'\nimport './${path}.js'\n`,
    'src/domain/command-input-map.ts': `${CLEAN['src/domain/command-input-map.ts']}type A = { '${name}': 1 }\ntype B = { '${name}': 1 }\n`,
  })
  assert.equal(at('item/parts/add', 'item.parts.add').status, 0, 'a deeper folder is a longer name')
  for (const [path, name] of [['flat', 'item.flat'], ['item/parts/add', 'item.addPart'], ['order/place', 'item.place']]) {
    const r = at(path, name)
    assert.equal(r.status, 1, `${path} ↔ ${name}`)
    assert.match(r.errors.join('\n'), /its file .* does not match its name/)
  }
})

test('the second command of a file is checked like the first — sharing the file is debt, not a blind spot', () => {
  const second = `${CLEAN['src/domain/commands/item/create.ts']}export const itemClear = { name: 'item.clear', execute: async () => ({ events: [], result: null }) }\n`
  const unmapped = checkApp({ 'src/domain/commands/item/create.ts': second })
  assert.equal(unmapped.status, 1)
  assert.match(unmapped.errors.join('\n'), /command 'item\.clear' — command-input-map/)
  const mapped = {
    'src/domain/commands/item/create.ts': second,
    'src/domain/command-input-map.ts': `${CLEAN['src/domain/command-input-map.ts']}type A = { 'item.clear': 1 }\ntype B = { 'item.clear': 1 }\n`,
  }
  const debt = checkApp(mapped)
  assert.equal(debt.status, 0, debt.out)
  assert.match(debt.out, /⚠️ {2}commands\/item\/create\.ts — holds 2 commands \(item\.clear\)/)
  assert.match(debt.out, /violations: 0, known debt: 1 .*\(files: 5, commands: 2/)
  assert.equal(checkApp(mapped, ['--strict']).status, 1, '--strict turns debt into a violation')
})

test('commented-out code is not there — a parked import or contract does not count', () => {
  const parked = checkApp({
    'src/domain/commands/index.ts': `// import { itemCreate } from './item/create.js'\n`,
  })
  assert.deepEqual([parked.status, parked.errors.length], [1, 1], parked.out)
  const retired = checkApp({ 'src/domain/event-contracts.ts': `registerEventContracts({\n  // 'item.retired': z.any(),\n  'item.created': z.any(),\n})\n` })
  assert.equal(retired.status, 0, retired.out)
})

test('outside commands/: a command definition is misplaced, a query of the same shape is not', () => {
  const query = `registerQuery({ name: 'item.list', output: z.null(), handler: async () => null })\n`
  assert.equal(checkApp({ 'src/domain/queries.ts': query }).status, 0)
  const r = checkApp({ 'src/domain/queries.ts': `${query}export const c = { name: 'item.rename', async execute() { return { events: [], result: null } } }\n` })
  assert.equal(r.status, 1)
  assert.deepEqual(r.errors.length, 1, r.out)
  assert.match(r.errors[0], /command 'item\.rename' — defined outside commands\/ \(src\/domain\/queries\.ts\)/)
})

test('tests and type declarations beside the domain are not domain code', () => {
  const r = checkApp({
    'src/domain/commands/item/create.test.ts': `test('x', () => { const c = { name: 'other.name', execute: 1 }; db.prepare('SELECT * FROM events') })\n`,
    'src/domain/types.d.ts': `declare const c: { name: 'other.name'; execute: () => void }\n`,
  })
  assert.equal(r.status, 0, r.out)
})

test('a check that read nothing is a failure, not a pass', () => {
  const spread = checkApp({ 'src/domain/event-contracts.ts': `registerEventContracts({ ...itemContracts, ...orderContracts })\n` })
  assert.equal(spread.status, 1)
  assert.match(spread.out, /not one event contract could be read/)
  const factory = checkApp({ 'src/domain/commands/item/create.ts': `export const itemCreate = defineCommand('item.create')\n` })
  assert.equal(factory.status, 1)
  assert.match(factory.out, /not one command could be read/)
  assert.match(factory.out, /⚠️ {2}commands\/item\/create\.ts — the registry imports it, but no command name could be read/)
})

test('ledger reads are reported with their line, and a marked line is skipped', () => {
  const reading = (line) => checkApp({ 'src/domain/later.ts': `import { db } from '@sudoke/kernel'\n\n${line}\n` })
  const r = reading("export const n = () => db.prepare('SELECT COUNT(*) FROM sudoke.events').get()")
  assert.equal(r.status, 1)
  assert.match(r.errors.join('\n'), /src\/domain\/later\.ts:3 — queries the ledger \(the events table\) directly/)
  const resends = reading("export const forget = () => db.prepare('DELETE FROM idempotency WHERE request_key = ?').run('k')")
  assert.equal(resends.status, 1, "the kernel's other table is off limits too")
  assert.match(resends.errors.join('\n'), /src\/domain\/later\.ts:3 — touches the record of resent requests \(the idempotency table\) directly/)
  const attempts = reading("export const forget = () => db.prepare('DELETE FROM attempts WHERE ts < ?').run('2026')")
  assert.equal(attempts.status, 1, 'and so is the third')
  assert.match(attempts.errors.join('\n'), /src\/domain\/later\.ts:3 — touches the record of refusals, dry runs and resends \(the attempts table\) directly — .*pruneAttempts/)
  const quiz = reading("// check:domain-allow — the answers of a quiz, in the app's own schema\nexport const n = () => db.prepare('SELECT COUNT(*) FROM quiz.attempts').get()")
  assert.equal(quiz.status, 0, quiz.out)
  const marked = reading("// check:domain-allow — the app's own table in its own schema, not the kernel ledger\nexport const n = () => db.prepare('SELECT COUNT(*) FROM calendar.events').get()")
  assert.equal(marked.status, 0, marked.out)
})

// ——— ANY LAYOUT: what runs without the opt-in

/** An app with folders of its own */
const checkOther = (files, args = []) => checkApp({ ...Object.fromEntries(Object.keys(CLEAN).map((path) => [path, null])), ...files }, args)

test('an app with another layout is checked for the tables of the kernel, in the folders it names, and is told once that the rest is off', () => {
  const files = { 'package.json': '{ "sudoke": { "domainFolders": ["packages/core/src", "jobs"] } }', 'packages/core/src/all-commands.ts': 'export const x = 1\n', 'jobs/nightly.mjs': 'export const y = 1\n' }
  const clean = checkOther(files)
  assert.equal(clean.status, 0, clean.out)
  assert.match(clean.out, /✅ check:domain — violations: 0 \(files: 2, layout checks: off\)/)
  assert.equal(clean.out.match(/layoutChecks/g).length, 1)
  assert.match(clean.out, /in package\.json, or with --layout where there is none/, 'an app that runs it in a folder without a package.json can follow it too')
  const dirty = checkOther({ ...files, 'jobs/nightly.mjs': "db.prepare('DELETE FROM attempts')\n", 'jobs/node_modules/x/index.js': "db.prepare('DELETE FROM events')\n", 'elsewhere.ts': "db.prepare('DELETE FROM events')\n" })
  assert.equal(dirty.status, 1)
  assert.deepEqual(dirty.errors.map((e) => e.split(' — ')[0]), ['❌ jobs/nightly.mjs:1'])
  const said = checkOther({ ...files, 'package.json': files['package.json'].replace(' } }', ', "layoutChecks": false } }') })
  assert.doesNotMatch(said.out, /layoutChecks/, 'an app that has decided is not told again')
})

test('without settings src/domain is read, whatever is in it; a folder that is not there or holds nothing fails', () => {
  const bare = checkOther({ 'src/domain/anything.ts': 'export const x = 1\n' })
  assert.equal(bare.status, 0, bare.out)
  assert.match(bare.out, /files: 1, layout checks: off/)
  const none = checkOther({ 'package.json': '{}' })
  assert.equal(none.status, 1)
  assert.match(none.out, /missing: the folder src\/domain — name the folders of your domain code in package\.json/)
  const empty = checkOther({ 'src/domain/readme.md': 'x' })
  assert.equal(empty.status, 1)
  assert.match(empty.out, /no source file in src\/domain — a check that saw nothing does not pass/)
  assert.equal(checkOther({ 'package.json': '{ "sudoke": { "domainFolders": "src" } }' }).status, 1)
})

test('the layout checks are switched on in package.json or by --layout, and want the layout then', () => {
  const unmapped = { 'src/domain/command-input-map.ts': 'export {}\n' }
  assert.equal(checkApp(unmapped).status, 1)
  assert.equal(checkApp({ ...unmapped, 'package.json': null }).status, 0)
  assert.equal(checkApp({ ...unmapped, 'package.json': null }, ['--layout']).status, 1)
  const partly = checkApp({ 'src/domain/command-input-map.ts': null, 'src/domain/app-projector.ts': null })
  assert.equal(partly.status, 1)
  assert.match(partly.out, /missing: surface maps \(src\/domain\/command-input-map\.ts\)/)
  assert.match(partly.out, /structure incomplete, missing: 1/, 'the file of the projection rules is no longer read')
})

// ——— UNIT: reading source

test('readsLedgerDirectly — a schema before the table, an interpolated schema and TRUNCATE are the ledger too', () => {
  for (const sql of ['select * from sudoke.events', 'SELECT 1 FROM "sudoke"."events"', 'TRUNCATE events', 'TRUNCATE TABLE events', 'update sudoke.events set meta = null'])
    assert.equal(readsLedgerDirectly(`db.prepare(${JSON.stringify(sql)})`), true, sql)
  assert.equal(readsLedgerDirectly('db.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM ${schema}.events WHERE seq = ?`)'), true, 'nested templates')
  for (const sql of ['SELECT 1 FROM items, events', 'REPLACE INTO idempotency VALUES (1)', 'select result from sudoke.attempts', 'MERGE INTO events e USING x ON true', 'COPY events TO STDOUT', 'CREATE INDEX i ON events (ts)', 'PRAGMA table_info(events)', 'UPDATE events e SET ts = 1'])
    assert.equal(kernelTableUsesIn(`db.prepare(${JSON.stringify(sql)})`).length, 1, sql)
  for (const sql of ['SELECT * FROM usage_events', 'SELECT * FROM login_attempts', 'SELECT * FROM sudoke.usage_events', 'SELECT events FROM items', 'Update events of a calendar and delete old events'])
    assert.equal(readsLedgerDirectly(`db.prepare('${sql}')`), false, sql)
})

test('source reading survives quotes inside regular expressions and unpaired quotes', () => {
  const query = `\nexport const n = db.prepare('SELECT 1 FROM events')`
  for (const line of [`const q = s.replace(/'/g, '')`, `const c = /[/*'"]/.test(s)`, `const u = /https?:\\/\\//.test(s)`, `const half = a / 2 // don't`, `return /"/.test(s)`])
    assert.deepEqual(kernelTableUsesIn(line + query), [{ line: 2, table: 'events' }], line)
})

test('withoutComments keeps every line and position; keysIn reads keys only', () => {
  const src = `const a = 'x // not a comment' // a comment\n/* two\nlines */ const b = \`\${c /* inner */}\`\n`
  const code = withoutComments(src)
  assert.equal(code.length, src.length)
  assert.equal(code.split('\n').length, src.split('\n').length)
  assert.match(code, /'x \/\/ not a comment'/)
  assert.doesNotMatch(code, /a comment\n|two|lines|inner/)
  assert.deepEqual(keysIn(`{ 'a.b': 1, "c.d" : 2, plain: x ? 'e.f' : 'g.h' }; switch (t) { case 'i.j': }`), ['a.b', 'c.d'])
})

// ——— LINKED E2E: the workspace shape (node_modules/@sudoke/dev-checks → packages/dev-checks)

test('a symlinked script path reports violations exactly like the real path (no silent exit 0)', (t) => {
  const linkDir = mkdtempSync(join(tmpdir(), 'devchecks-link-'))
  let linked
  try {
    linked = join(linkDir, 'check-domain.mjs')
    try {
      symlinkSync(SCRIPT, linked)
    } catch (err) {
      t.skip(`symlink creation not permitted on this platform (${err.code ?? err.message}) — the guard removal makes the script path-independent by construction`)
      return
    }
    const viaLink = runCheck('ledger-app', linked)
    assert.equal(viaLink.status, 1, 'violations must surface through the symlinked path too')
    assert.match(viaLink.stdout, /queries the ledger \(the events table\) directly/, 'the report body prints, not an empty success')
    assert.match(viaLink.stdout, /💥 check:domain — violations: 1 /, 'the summary line prints too')
    const clean = runCheck('clean-app', linked)
    assert.equal(clean.status, 0)
    assert.match(clean.stdout, /✅ check:domain — violations: 0 /)
  } finally {
    rmSync(linkDir, { recursive: true, force: true })
  }
})
