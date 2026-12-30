/**
 * catalog-view tests — the bundler that turns catalog dumps into ONE self-contained HTML viewer:
 *  - the page carries every app's data, recoverable exactly, and makes no external request
 *  - text that would break out of the script block (</script>, <!--, U+2028) is embedded inert;
 *    replacement patterns in data ($&) are not interpreted
 *  - unreadable inputs (missing, not JSON, not a dump) ride along as that app's error — others still show
 *  - --app dumps the app first (same tool, same safety); no input / unknown flag → clear line, exit 1
 *  - run through a symlink (how pnpm, npm link and workspaces place a package) both tools still run
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import vm from 'node:vm'
import { embedJson, renderViewer } from '../catalog-view.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SCRIPT = join(HERE, '..', 'catalog-view.mjs')
const APP = join(HERE, 'fixtures', 'catalog-app')
const NODE_ARGS = ['--conditions=@sudoke/source', '--import', 'tsx']

/** Reads back what the page will see: the one data line, evaluated as the browser would */
function embedded(html) {
  const line = html.split('\n').find((l) => l.startsWith('const CATALOGS = '))
  assert.ok(line, 'the data line is present')
  return vm.runInNewContext(line.replace('const CATALOGS = ', '(').replace(/;$/, ')'))
}
const doc = (name, description = 'd') => ({
  app: { name, version: '1.0.0', kernel: '0.11.1' },
  inventory: { format: 1, protocolVersion: '1.3.0', catalogRevision: 'r1:x', roles: [], commands: [{ name: 'a.b', description }], queries: [], events: [], errorCodes: {}, transitions: {} },
})
function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-view-test-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('viewer page — carries every app, self-contained (no external requests)', () => {
  const html = renderViewer([{ source: 'a.json', ...doc('app-a') }, { source: 'b.json', ...doc('app-b') }])
  assert.deepEqual(JSON.parse(JSON.stringify(embedded(html))).map((c) => c.app.name), ['app-a', 'app-b'])
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|https?:\/\/|@import|fetch\(|XMLHttpRequest/)
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
})

test('viewer page — hostile text is embedded inert and recovered exactly', () => {
  const nasty = '</script><script>alert(1)</script><!-- $& $1 \u2028 \u2029 `${x}`'
  const html = renderViewer([{ source: 's', ...doc('app', nasty) }])
  // exactly the template's own script block — the data opened or closed none
  assert.equal(html.match(/<script/g).length, 1)
  assert.equal(html.match(/<\/script>/g).length, 1)
  assert.doesNotMatch(html, /<!--/)
  assert.equal(embedded(html)[0].inventory.commands[0].description, nasty)
  assert.equal(JSON.parse(embedJson({ t: nasty })).t, nasty)
})

test('view CLI — files and unreadable inputs: the readable apps show, the rest carry their reason', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'good.json'), JSON.stringify(doc('good-app')))
    writeFileSync(join(dir, 'broken.json'), '{ not json')
    writeFileSync(join(dir, 'other.json'), JSON.stringify({ hello: 1 }))
    const out = join(dir, 'out', 'catalog.html')
    const r = spawnSync(process.execPath, [SCRIPT, 'good.json', 'broken.json', 'other.json', 'missing.json', '--out', out], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /apps: 1 \(unreadable: 3\)/)
    const data = embedded(readFileSync(out, 'utf8'))
    assert.equal(data[0].app.name, 'good-app')
    assert.match(data[1].error, /not readable as JSON/)
    assert.match(data[2].error, /not a file written by catalog-dump/)
    assert.match(data[3].error, /no such file/)
  })
})

test('view CLI — nothing readable → exit 1 (the page still explains why); no input / unknown flag → exit 1', () => {
  withDir((dir) => {
    const out = join(dir, 'catalog.html')
    const none = spawnSync(process.execPath, [SCRIPT, 'missing.json', '--out', out], { cwd: dir, encoding: 'utf8' })
    assert.equal(none.status, 1)
    assert.equal(existsSync(out), true)
    const empty = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8' })
    assert.equal(empty.status, 1)
    assert.match(empty.stderr, /no input/)
    const flag = spawnSync(process.execPath, [SCRIPT, '--wat'], { cwd: dir, encoding: 'utf8' })
    assert.equal(flag.status, 1)
    assert.match(flag.stderr, /unknown argument: --wat/)
  })
})

test('view CLI — --app dumps the app first, then bundles it', () => {
  withDir((dir) => {
    const out = join(dir, 'catalog.html')
    const r = spawnSync(process.execPath, [...NODE_ARGS, SCRIPT, '--app', APP, '--out', out], { cwd: join(HERE, '..'), encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const data = embedded(readFileSync(out, 'utf8'))
    assert.equal(data[0].app.name, 'catalog-fixture-app')
    assert.deepEqual(Array.from(data[0].inventory.commands, (c) => c.name), ['book.add', 'loan.start'])
    assert.equal(existsSync(join(APP, 'data')), false)
  })
})

test('both CLIs run through a symlinked package folder — never a silent success', (t) => {
  withDir((dir) => {
    const linked = join(dir, 'linked')
    try {
      symlinkSync(join(HERE, '..'), linked, 'junction')
    } catch (err) {
      t.skip(`symlink creation not permitted on this platform (${err.code ?? err.message})`)
      return
    }
    writeFileSync(join(dir, 'good.json'), JSON.stringify(doc('good-app')))
    const out = join(dir, 'catalog.html')
    const view = spawnSync(process.execPath, [join(linked, 'catalog-view.mjs'), 'good.json', '--out', out], { cwd: dir, encoding: 'utf8' })
    assert.equal(view.status, 0, view.stdout + view.stderr)
    assert.match(view.stdout, /✅ catalog:view — apps: 1/)
    assert.equal(existsSync(out), true)
    const dump = spawnSync(process.execPath, [join(linked, 'catalog-dump.mjs'), '--app', join(dir, 'nowhere')], { cwd: dir, encoding: 'utf8' })
    assert.equal(dump.status, 1, 'a dump that could not run is not a success')
    assert.match(dump.stderr, /not an app root/)
  })
})
