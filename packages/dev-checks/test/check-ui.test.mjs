/**
 * check-ui tests — the surface contract this package ships, run exactly as an app runs it
 * (`npm run check:ui` = the script as a child process with the app as cwd) against fixture apps:
 *  - clean surface → exit 0, and look-alikes (<ButtonGroup>, text-2xl, text-[13px], bg-primary) never flag;
 *    components/ui itself (the standard components render raw elements) is outside the check
 *  - each of the five error rules → its own line with file:line (forward slashes, nested path), exit 1;
 *    a `check:ui-allow` line is skipped
 *  - raw <table> is reported debt (exit 0) — and fails under --strict
 *  - both run locations: app root (src/domain present → surface/main/src) and the surface package (src)
 *  - an app root without a surface → a clear message naming the folder, exit 1 (no stack trace)
 *  - a surface folder with nothing to read → exit 1: a check that saw no file is not a pass
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SCRIPT = join(HERE, '..', 'check-ui.mjs')
const FIXTURES = join(HERE, 'fixtures')

const runCheck = (appDir, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: join(FIXTURES, appDir), encoding: 'utf8' })

test('clean surface — exit 0, look-alikes and components/ui never flag', () => {
  const r = runCheck('ui-clean-app')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /✅ check:ui — violations: 0 /)
  assert.doesNotMatch(r.stdout, /❌|⚠️/)
})

test('each of the five error rules reports its own file:line and fails; check:ui-allow is skipped', () => {
  const r = runCheck('ui-violations-app')
  assert.equal(r.status, 1)
  const expected = [
    ['nested/Bad.tsx:4', /raw <button>/],
    ['nested/Bad.tsx:5', /raw <select>/],
    ['nested/Bad.tsx:6', /style string/],
    ['nested/Bad.tsx:7', /arbitrary hex color/],
    ['nested/Bad.tsx:8', /custom font token/],
  ]
  const lines = r.stdout.split('\n').filter((l) => l.startsWith('❌'))
  assert.equal(lines.length, expected.length, r.stdout)
  expected.forEach(([where, rule], i) => {
    assert.ok(lines[i].includes(where), `line ${i}: ${lines[i]}`)
    assert.match(lines[i], rule)
  })
  assert.doesNotMatch(r.stdout, /Bad\.tsx:9/, 'the check:ui-allow line is skipped')
  assert.match(r.stdout, /💥 check:ui — violations: 5 /)
})

test('raw <table> is reported debt (exit 0) — and a failure under --strict', () => {
  const plain = runCheck('ui-debt-app')
  assert.equal(plain.status, 0)
  assert.match(plain.stdout, /⚠️ {2}Old\.tsx:2 {2}raw <table>/)
  assert.match(plain.stdout, /violations: 0, known debt: 1 /)
  const strict = runCheck('ui-debt-app', '--strict')
  assert.equal(strict.status, 1)
  assert.match(strict.stdout, /❌ Old\.tsx:2/)
  assert.match(strict.stdout, /violations: 1 /)
})

test('run from the surface package root (no src/domain) — reads src directly', () => {
  const r = runCheck('ui-surface-pkg')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /❌ Page\.tsx:2 {2}raw <button>/)
})

test('an app root without a surface — a clear message naming the folder, exit 1, no stack trace', () => {
  const r = runCheck('ui-no-surface-app')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no surface source folder: surface\/main\/src/)
  assert.doesNotMatch(r.stderr, /ENOENT|at .*\(/)
})

test('a surface without a single .ts·.tsx file — nothing was checked, so it is not a pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-ui-empty-'))
  try {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'App.vue'), '<button>x</button>')
    const r = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /no \.ts or \.tsx files to check: src/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
