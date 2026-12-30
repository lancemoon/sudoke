/**
 * check:app — the assembled app is what is judged: an app that boots passes whatever its folders are called, one that the seal refuses shows
 * the refusal in full, and what the kernel only remarks on is a warning that can be accepted by name. And what is installed beside it:
 * one kernel, one zod around it, packages that fit each other.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copiesOf, installedPackages, peersOfSudoke, satisfies, zodsAroundTheKernel } from '../installed-copies.mjs'
import { install, withApp } from './tools-app.mjs'

const defect = (name) => ['--env', `FIX_DEFECT=${name}`]

test('an app that boots passes, on throwaway data, and the summary says what is registered', () =>
  withApp({}, ({ run, data }) => {
    const r = run('check-app', [], { FIX_DATABASE_URL: 'postgres://prod.example/app' })
    assert.equal(r.status, 0, r.all)
    assert.match(r.out, /^✅ check:app — tools-app, violations: 0, commands: 3 · queries: 0 · events: 3 · tables: 3 in 3 group\(s\) that can be rebuilt · kernel \d/m)
    assert.equal(existsSync(data), false, 'the data folder and the database of the shell were not touched')
  }))

test('an app the seal refuses fails with the refusal in full; an exception in the assembly likewise', () =>
  withApp({}, ({ run }) => {
    const refused = run('check-app', defect('no_rule'))
    assert.equal(refused.status, 1, refused.all)
    assert.match(refused.out, /❌ the app does not boot — the assembly failed:\nCatalog inconsistencies — assembly defect.*every registered event type needs a projection rule.*missing: \[item\.counted\]/)
    const thrown = run('check-app', defect('throws'))
    assert.equal(thrown.status, 1)
    assert.match(thrown.out, /boom from the tools fixture\n\s+at .*assemble\.ts/)
    assert.match(thrown.out, /💥 check:app — tools-app, violations: 1$/m)
  }))

test('a finding of the kernel warns, fails with --strict, and is accepted by its code and the names in it', async () => {
  const code = 'assembly.secret_name_in_event'
  await withApp({}, ({ run }) => {
    const warned = run('check-app', defect('secret_name'))
    assert.equal(warned.status, 0, warned.all)
    assert.match(warned.out, /⚠️ {2}assembly\.secret_name_in_event \(item\.labelled\) — Event contracts have fields that are named like secrets/)
    assert.match(warned.out, /violations: 0, warnings: 1 \(--strict makes them fail\)/)
    assert.equal(run('check-app', [...defect('secret_name'), '--strict']).status, 1)
  })
  for (const [accepted, status] of [[[code], 0], [{ [code]: true }, 0], [{ [code]: ['item.labelled'] }, 0], [{ [code]: ['item.created'] }, 1], [['assembly.dynamic_default'], 1]])
    await withApp({ sudoke: { acceptDiagnostics: accepted } }, ({ run }) => {
      const r = run('check-app', [...defect('secret_name'), '--strict'])
      assert.equal(r.status, status, `${JSON.stringify(accepted)}: ${r.all}`)
      if (status === 0) assert.match(r.out, /accepted: 1/)
    })
})

test('what keeps the tool from its work is exit code 2, not a finding', () =>
  withApp({}, ({ run, root }) => {
    assert.deepEqual([run('check-app', ['--wat']).status, run('check-app', ['--assemble', 'src/nope.ts']).status, run('check-app', ['--app', join(root, 'nowhere')]).status], [2, 2, 2])
    writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}')
    assert.match(run('check-app').err, /name the environment variable that sets the data folder/)
  }))

test('an app without a data folder says so, and one that says it wrongly is told', async () => {
  // Postgres alone: the assembly here has no address in the throwaway environment, so it is given one that is never asked
  await withApp({ sudoke: { dataDirEnv: false, env: { FIX_STORAGE: 'request', FIX_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', FIX_SCHEMA: 's' } } }, ({ run, root }) => {
    const r = run('check-app')
    assert.equal(r.status, 0, r.all)
    assert.match(r.out, /✅ check:app — tools-app, violations: 0/)
    assert.equal(existsSync(join(root, 'data')), false)
    writeFileSync(join(root, 'package.json'), '{"name":"x","type":"module"}')
    assert.match(run('check-app').err, /name the environment variable that sets the data folder.*"dataDirEnv": false/s, 'who has not said anything is asked, and told both answers')
  })
  await withApp({ sudoke: { dataDirEnv: false } }, ({ run, root }) => {
    const r = run('check-app')
    assert.equal(r.status, 2, r.all)
    assert.match(r.err, /"dataDirEnv": false says that this app keeps no files, and it opened the SQLite file \S+\/data\/sudoke\.sqlite/)
    assert.equal(run('catalog-dump').status, 1, 'the same for the other tool on throwaway data')
    assert.ok(existsSync(join(root, 'data')))
  })
})

test('a second kernel fails the app, although it boots', () =>
  withApp({}, ({ run, root }) => {
    // a package of the app's repository that brings a kernel of its own
    const own = install(root, '@sudoke/mcp', { version: '0.1.0', dependencies: { '@sudoke/kernel': '^0.13.0' }, peerDependencies: { zod: '^4.6.7' } })
    install(own, '@sudoke/kernel', { version: '0.13.4' })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tools-app', type: 'module', sudoke: { dataDirEnv: 'FIX_DATA_DIR' }, dependencies: { '@sudoke/mcp': '*' } }))
    const r = run('check-app')
    assert.equal(r.status, 1, r.all)
    assert.match(r.out, /❌ 2 copies of @sudoke\/kernel are installed: .*0\.13\.4 at node_modules\/@sudoke\/mcp\/node_modules\/@sudoke\/kernel \(@sudoke\/mcp\)/)
    assert.match(r.out, /commands: 3/, 'the rest was checked all the same')
  }))

/** An installation of manifests only */
const withTree = (manifest, fn) => {
  const root = mkdtempSync(join(tmpdir(), 'tools-tree-'))
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
    return fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('installed packages — copies are counted as Node resolves them, and only a zod around the kernel matters', () =>
  withTree({ name: 'a', dependencies: { '@sudoke/kernel': '*', '@sudoke/mcp': '*' }, devDependencies: { linter: '*' } }, (root) => {
    install(root, '@sudoke/kernel', { version: '0.15.0', dependencies: { zod: '^4.6.7' } })
    install(root, 'zod', { version: '4.6.7' })
    const linter = install(root, 'linter', { version: '1.0.0', dependencies: { zod: '^3.0.0' } })
    install(linter, 'zod', { version: '3.25.0' })
    const mcp = install(root, '@sudoke/mcp', { version: '0.1.0', dependencies: { '@modelcontextprotocol/sdk': '*' }, peerDependencies: { '@sudoke/kernel': '^0.15.0', zod: '^4.6.7' } })
    let packages = installedPackages(root)
    assert.equal(copiesOf(packages, '@sudoke/kernel').length, 1)
    assert.equal(copiesOf(packages, 'zod').length, 2)
    assert.deepEqual(zodsAroundTheKernel(packages).map((z) => [z.version, z.usedBy]), [['4.6.7', ['the app', '@sudoke/kernel', '@sudoke/mcp']]])
    assert.deepEqual(peersOfSudoke(packages).map((p) => p.ok), [true, true])

    const sdk = install(root, '@modelcontextprotocol/sdk', { version: '1.32.1', dependencies: { zod: '^4.0.0' } })
    install(sdk, 'zod', { version: '4.1.0' })
    install(root, '@sudoke/infra-sqlite', { version: '0.11.0', peerDependencies: { '@sudoke/kernel': '^0.14.0' } })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'a', dependencies: { '@sudoke/kernel': '*', '@sudoke/mcp': '*', '@sudoke/infra-sqlite': '*' } }))
    packages = installedPackages(root)
    assert.deepEqual(zodsAroundTheKernel(packages).map((z) => z.path), ['node_modules/zod', 'node_modules/@modelcontextprotocol/sdk/node_modules/zod'])
    assert.deepEqual(peersOfSudoke(packages).filter((p) => !p.ok).map((p) => [p.package, p.range, p.found]), [['@sudoke/infra-sqlite', '^0.14.0', '0.15.0']])
    assert.ok(mcp)
  }))

test('version ranges — those package.json files use; one that cannot be read is not judged', () => {
  for (const [range, yes, no] of [
    ['^0.14.0', ['0.14.0', '0.14.9'], ['0.13.9', '0.15.0', '0.15.0-rc.1', '1.0.0', '0.14.0-rc.1']], ['^4.6.7', ['4.6.7', '4.9.0'], ['4.6.6', '5.0.0']], ['^4', ['4.0.0', '4.9.1'], ['3.9.9', '5.0.0']],
    ['~1.2.3', ['1.2.9'], ['1.3.0']], ['1.x', ['1.9.0'], ['2.0.0']], ['*', ['0.0.1', '9.9.9'], []], ['', ['1.0.0'], []], ['0.14.2', ['0.14.2'], ['0.14.3']], ['^0.0.3', ['0.0.3'], ['0.0.4']],
    ['>=0.14.0 <0.16.0', ['0.14.0', '0.15.9'], ['0.16.0', '0.13.0']], ['>= 1.2 || ^0.15.0', ['0.15.1', '1.2.0', '3.0.0'], ['0.14.0', '1.1.0']], ['>1.2.3', ['1.2.4'], ['1.2.3']], ['<=1.2', ['1.2.9'], ['1.3.0']], ['^0.15.0-rc.1', ['0.15.0-rc.2', '0.15.0'], ['0.15.0-rc.0']],
  ]) {
    for (const v of yes) assert.equal(satisfies(v, range), true, `${v} in ${range}`)
    for (const v of no) assert.equal(satisfies(v, range), false, `${v} not in ${range}`)
  }
  assert.equal(satisfies('1.0.0', 'workspace:*'), undefined)
  assert.equal(satisfies('1.0.0', '1.2.0 - 1.4.0'), undefined)
})
