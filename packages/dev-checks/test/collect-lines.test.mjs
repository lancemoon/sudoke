/**
 * collect:lines — a hook that swallows the refusal of its own write leaves the test green and one line on the standard error. The tool
 * finds that line, fails where the test did not, and otherwise stays out of the way: output and exit code are the command's.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NODE_ARGS, scriptOf } from './tools-app.mjs'

const SMOKE = fileURLToPath(new URL('./fixtures/smoke.mjs', import.meta.url))
const node = (...args) => spawnSync(process.execPath, args, { encoding: 'utf8' })
const collect = (own, ...command) => node(scriptOf('collect-lines'), ...own, '--', process.execPath, SMOKE, ...command)
const summary = (r) => r.stderr.split('\n').filter((l) => /^(❌|⚠️|✅|💥)/.test(l))

test('no line of the kernel passes, but is no all-clear: it says that nothing was seen, and fails where lines are required', () => {
  const r = collect([], 'quiet')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, node(SMOKE, 'quiet').stdout)
  const [seen, last] = summary(r)
  assert.match(seen, /^⚠️ {2}0 kernel lines seen — .*never came here/)
  assert.equal(last, '⚠️  collect:lines — lines of the kernel: 0, defects: 0')
  const required = collect(['--require-lines'], 'quiet')
  assert.equal(required.status, 3)
  assert.match(summary(required)[0], /^❌ 0 kernel lines seen/)
  assert.match(summary(required)[1], /^💥/)
  assert.deepEqual([collect(['--require-lines'], 'state').status, collect(['--require-lines'], 'write').status, collect(['--require-lines'], 'quiet', '7').status], [0, 1, 7])
})

test('refused writes of hooks fail a command that succeeded — grouped by what was running and where', () => {
  const r = collect([], 'write')
  assert.equal(r.status, 1)
  assert.ok(r.stderr.startsWith(node(SMOKE, 'write').stderr), 'the lines themselves went through')
  assert.deepEqual(summary(r), [
    '❌ gate.direct_write — command item.create at touch (/app/src/items.ts:12:5) (2×)',
    '❌ gate.direct_write — command item.create at other (/app/src/items.ts:40:5) (1×)',
    '💥 collect:lines — lines of the kernel: 3, defects: 2',
  ])
  assert.deepEqual(summary(collect([], 'scope')), ['❌ query.scope_violation — query items (1×)', '💥 collect:lines — lines of the kernel: 1, defects: 1'])
  assert.deepEqual(summary(collect([], 'unchecked')), ['❌ row_check.no_target — query items (1×)', '💥 collect:lines — lines of the kernel: 1, defects: 1'])
  assert.equal(collect(['--allow', 'row_check.no_target'], 'unchecked').status, 0)
  assert.equal(collect([], 'runner').status, 1, 'a test runner that repeats the line on its own output, with something before it')
})

test('the real line of the real kernel: a run whose hook swallows the refusal succeeds, and is found', () => {
  const dir = mkdtempSync(join(tmpdir(), 'collect-'))
  try {
    const seed = fileURLToPath(new URL('./fixtures/tools-app/src/seed.ts', import.meta.url))
    const run = (tool, env) => spawnSync(process.execPath, [...tool, process.execPath, ...NODE_ARGS, seed], { encoding: 'utf8', env: { ...process.env, FIX_DATA_DIR: join(dir, env.FIX_DEFECT ?? 'clean'), ...env } })
    const tool = [scriptOf('collect-lines'), '--']
    const clean = run(tool, {})
    assert.equal(clean.status, 0, clean.stderr)
    const r = run(tool, { FIX_DEFECT: 'hook_writes' })
    assert.equal(r.status, 1, r.stderr)
    assert.match(summary(r)[0], /^❌ gate\.direct_write — command item\.count at .*assemble\.ts:\d+:\d+\)? \(3×\)$/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('what tells of the state of the storage, or came back to the caller, is reported and does not fail — unless asked', () => {
  const r = collect([], 'state')
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(summary(r), [
    '⚠️  assembly.dynamic_default (1×)', '⚠️  audit.write_failed — command item.create (1×)', '⚠️  error.unclassified — command a.b at f (/app/f.ts:1:1) (1×)', '✅ collect:lines — lines of the kernel: 3, defects: 0',
  ])
  assert.equal(collect(['--fail-on', 'error.unclassified'], 'state').status, 1)
  assert.equal(collect(['--allow', 'gate.direct_write'], 'write').status, 0)
})

test('a command that fails keeps its exit code; a killed one gets that of its signal; the answer can be a file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'collect-'))
  try {
    const out = join(dir, 'lines.json')
    const r = collect(['--out', out], 'write', '7')
    assert.equal(r.status, 7)
    assert.match(summary(r).at(-1), /defects: 2, and the command itself failed \(exit code 7\)/)
    const doc = JSON.parse(readFileSync(out, 'utf8'))
    assert.deepEqual([doc.exitCode, doc.found.map((g) => [g.code, g.times, g.fails])], [7, [['gate.direct_write', 2, true], ['gate.direct_write', 1, true]]])
    if (process.platform !== 'win32') assert.equal(collect([], 'quiet', 'signal').status, 143)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no command, an unknown argument, a command that does not exist — exit code 2', () => {
  assert.equal(node(scriptOf('collect-lines')).status, 2)
  assert.equal(collect(['--wat', 'x'], 'quiet').status, 2)
  assert.equal(collect(['--allow'], 'quiet').status, 2)
  if (process.platform !== 'win32') assert.equal(node(scriptOf('collect-lines'), '--', '/no/such/command').status, 2)
})
