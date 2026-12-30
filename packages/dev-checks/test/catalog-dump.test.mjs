/**
 * catalog-dump tests — the tool run exactly as an app runs it (a child process from the app root),
 * against a fixture app that assembles a real (temporary) SQLite:
 *  - the dump lists everything the assembly registered, with the app's name·version and kernel version
 *  - the app folder is left untouched (no ./data), the temp folder is cleaned up
 *  - the data-folder variable is mandatory — without it the tool stops instead of guessing
 *  - a database address in the caller's environment never reaches the assembly (allow-listed env only)
 *  - failures answer one clear line and exit 1: assembly throws, wrong export name, unsealed assembly, no assembly module
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SCRIPT = join(HERE, '..', 'catalog-dump.mjs')
const APP = join(HERE, 'fixtures', 'catalog-app')
// the fixture reads the workspace's kernel SOURCE (same condition the kernel's own tests use)
const NODE_ARGS = ['--conditions=@sudoke/source', '--import', 'tsx']

function withOut(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-dump-test-'))
  try {
    return fn(join(dir, 'catalog.json'), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const run = (args, env = {}) => spawnSync(process.execPath, [...NODE_ARGS, SCRIPT, ...args], { cwd: APP, encoding: 'utf8', env: { ...process.env, ...env } })
// the tool's working folders land under TMPDIR — a private one per test shows exactly what THIS run left behind
const leftovers = (tmp) => readdirSync(tmp).filter((n) => n.startsWith('sudoke-catalog-'))

test('dump — everything the assembly registered, app and kernel versions, app folder untouched', () => {
  withOut((out, dir) => {
    const r = run(['--out', out], { TMPDIR: dir, TEMP: dir, TMP: dir })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /✅ catalog:dump — catalog-fixture-app \(commands: 2 · queries: 1 · events: 2\)/)
    const doc = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(doc.app.name, 'catalog-fixture-app')
    assert.equal(doc.app.version, '1.2.3')
    assert.match(doc.app.kernel, /^\d+\.\d+\.\d+/)
    assert.equal(doc.inventory.format, 1)
    assert.deepEqual(doc.inventory.commands.map((c) => c.name), ['book.add', 'loan.start'])
    assert.deepEqual(doc.inventory.queries.map((q) => q.name), ['books'])
    assert.deepEqual(doc.inventory.events.map((e) => e.type), ['book.added', 'loan.started'])
    assert.deepEqual(doc.inventory.commands[0].input, { fields: { title: { shape: 'string', desc: 'The title' }, isbn: { optional: true, shape: 'string' } } })
    assert.deepEqual(doc.inventory.projections.initTables, ['books'])
    assert.deepEqual(doc.diagnostics, [], 'what the kernel has to say about the assembly travels with it')
    // the assembly wrote its SQLite somewhere else — never into the app, and nothing is left behind
    assert.equal(existsSync(join(APP, 'data')), false)
    assert.deepEqual(leftovers(dir), [])
  })
})

test('dump — two runs give the same bytes (no timestamps, sorted entries)', () => {
  withOut((out, dir) => {
    const second = join(dir, 'second.json')
    assert.equal(run(['--out', out]).status, 0)
    assert.equal(run(['--out', second]).status, 0)
    assert.equal(readFileSync(out, 'utf8'), readFileSync(second, 'utf8'))
  })
})

test('dump — a database address in the environment never reaches the assembly', () => {
  withOut((out) => {
    // the fixture assembly THROWS if it sees this variable — the dump succeeding proves it was not passed
    const r = run(['--out', out], { FIX_DATABASE_URL: 'postgres://prod.example/app' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    // …and an explicitly passed variable does arrive (the same throw, now reached)
    const passed = run(['--out', out, '--env', 'FIX_DATABASE_URL=postgres://x'])
    assert.equal(passed.status, 1)
    assert.match(passed.stderr, /FIX_DATABASE_URL reached the assembly/)
  })
})

test('dump — the data-folder variable is mandatory: no guess, no write into the app', () => {
  withOut((out) => {
    // an app whose package.json declares no "sudoke" entry, and no flag given
    const NOCONF = join(HERE, 'fixtures', 'catalog-noconf-app')
    const r = spawnSync(process.execPath, [...NODE_ARGS, SCRIPT, '--out', out], { cwd: NOCONF, encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /💥 catalog:dump — name the environment variable that sets the data folder/)
    assert.equal(existsSync(out), false)
    assert.deepEqual(readdirSync(NOCONF), ['package.json'])
  })
})

test('dump — failures answer one clear line and exit 1, and clean up', () => {
  withOut((out, dir) => {
    const thrown = run(['--out', out, '--assemble', 'src/assemble-throws.ts'], { TMPDIR: dir, TEMP: dir, TMP: dir })
    assert.equal(thrown.status, 1)
    assert.match(thrown.stderr, /💥 catalog:dump — the assembly failed/)
    assert.match(thrown.stderr, /boom from the fixture assembly/)

    const wrongExport = run(['--out', out, '--export', 'marker'])
    assert.equal(wrongExport.status, 1)
    assert.match(wrongExport.stderr, /no assembly function: src\/assemble\.ts does not export 'marker'/)
    assert.match(wrongExport.stderr, /assembleApp/) // lists what IS exported

    const unsealed = run(['--out', out, '--export', 'assembleUnsealed'])
    assert.equal(unsealed.status, 1)
    assert.match(unsealed.stderr, /the assembly is not sealed/)

    const missing = run(['--out', out, '--assemble', 'src/nope.ts'])
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /no assembly module: src\/nope\.ts/)

    const badArg = run(['--wat'])
    assert.equal(badArg.status, 1)
    assert.match(badArg.stderr, /unknown argument: --wat/)

    assert.equal(existsSync(out), false)
    assert.deepEqual(leftovers(dir), [])
  })
})

test('dump — used as a function from an eval/test-runner parent: only module-loading node options reach the child', () => {
  // the parent here runs with -e; handing that to the child would make it run the parent's script again
  const code = `import(${JSON.stringify(new URL('../catalog-dump.mjs', import.meta.url).href)}).then((m) => console.log('N=' + m.dumpCatalog({ app: ${JSON.stringify(APP)} }).inventory.commands.length))`
  const r = spawnSync(process.execPath, [...NODE_ARGS, '--no-warnings', '-e', code], { cwd: APP, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^N=2$/m)
})

test('dump — a nested dump inside the assembly process is refused (no process chain)', () => {
  withOut((out) => {
    const r = run(['--out', out, '--export', 'assembleRecursive'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /cannot be called again from inside its own assembly process/)
  })
})
