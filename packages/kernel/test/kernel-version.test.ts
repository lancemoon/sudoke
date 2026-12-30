/**
 * Versions that fit — the kernel says which one it is, and every package of this repository that runs on it checks that at its first use, because not every
 * package manager refuses a pair that does not fit. What is proved here: the numbers written down twice agree, the check is the same everywhere, and it names the package to raise.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as kernel from '../src/index.js'
import { kernelMisfit, type KernelNeeds } from '../../identity/src/kernel-fit.js'
import { PACKAGES, REPO } from './packages.js'

const read = (path: string) => readFileSync(join(REPO, 'packages', path), 'utf8')
const manifestOf = (directory: string) => JSON.parse(read(`${directory}/package.json`)) as { name: string; version: string; peerDependencies?: Record<string, string> }
const onKernel = PACKAGES.filter((p) => manifestOf(p.directory).peerDependencies?.['@sudoke/kernel'] !== undefined).map((p) => p.directory)
const needsOf = async (directory: string): Promise<KernelNeeds> => (await import(`../../${directory}/src/${existsSync(join(REPO, 'packages', directory, 'src/kernel.ts')) ? 'kernel' : 'kernel-needs'}.js`)).KERNEL_NEEDS

test('KERNEL_VERSION is the version of the package', () => {
  assert.equal(kernel.KERNEL_VERSION, manifestOf('kernel').version)
})

test('every package that asks for a kernel has the same check, and asks it for the range of its package.json', async () => {
  assert.deepEqual(onKernel, PACKAGES.filter((p) => p.typescript && p.directory !== 'kernel').map((p) => p.directory), 'every package with code that runs in an app')
  for (const directory of onKernel) {
    assert.equal(read(`${directory}/src/kernel-fit.ts`), read('identity/src/kernel-fit.ts'), directory)
    const { name, peerDependencies } = manifestOf(directory)
    const needs = await needsOf(directory)
    assert.deepEqual([needs.package, needs.kernel], [name, peerDependencies!['@sudoke/kernel']])
    assert.equal(kernelMisfit(kernel, needs), undefined, `${directory} fits the kernel beside it`)
  }
})

test('a kernel that does not fit is answered with the package to raise, and to what', () => {
  const needs: KernelNeeds = { package: '@sudoke/identity', kernel: '^0.15.2', names: ['db', 'storageOf'] }
  const on = (KERNEL_VERSION: unknown, more: object = { db: 1, storageOf: 1 }) => kernelMisfit({ KERNEL_VERSION, ...more }, needs)
  for (const fits of ['0.15.2', '0.15.10', '0.15.2-rc.1']) assert.equal(on(fits), undefined, fits)
  assert.match(on(undefined)!, /^@sudoke\/identity is made for @sudoke\/kernel \^0\.15\.2, and the one it runs on is from before 0\.15 — raise @sudoke\/kernel to \^0\.15\.2/)
  for (const older of ['0.14.0', '0.15.1']) assert.match(on(older)!, new RegExp(`runs on is ${older} — raise @sudoke/kernel to \\^0\\.15\\.2`))
  for (const newer of ['0.16.0', '1.0.0']) assert.match(on(newer)!, new RegExp(`runs on is ${newer} — raise @sudoke/identity to the release that is made for this kernel \\(npm install @sudoke/identity@latest\\)`))
  assert.match(on('0.15.2', { db: 1 })!, /does not have what it needs \(storageOf\) — raise @sudoke\/kernel/)
  // whoever reads one of these has only the installed files: the sentence leads to the steps, at an address without a version
  for (const said of [on(undefined), on('0.14.0'), on('0.16.0'), on('0.15.2', { db: 1 }), engineTooOld()]) {
    const [, page] = /What else changes: https:\/\/unpkg\.com\/@sudoke\/kernel\/(docs\/[\w-]+\.md)$/.exec(said!) ?? assert.fail(`no address at the end of: ${said}`)
    assert.ok(existsSync(join(REPO, 'packages/kernel', page)), page)
  }
  // from 1.0 on a caret stays within the major
  const major: KernelNeeds = { package: 'p', kernel: '^1.2.0' }
  assert.equal(kernelMisfit({ KERNEL_VERSION: '1.9.0' }, major), undefined)
  assert.match(kernelMisfit({ KERNEL_VERSION: '2.0.0' }, major)!, /raise p to/)
  assert.equal(kernelMisfit({ KERNEL_VERSION: '0.0.3' }, { package: 'p', kernel: '^0.0.3' }), undefined)
  assert.match(kernelMisfit({ KERNEL_VERSION: '0.0.4' }, { package: 'p', kernel: '^0.0.3' })!, /raise p to/)
})

/** What the kernel says about an engine from before 0.12, which cannot check anything itself */
function engineTooOld(): string {
  const source = read('kernel/src/attempts.ts')
  return /'(the registered storage engine has no place for attempts[^']*)'/.exec(source)?.[1] ?? assert.fail('the sentence was not found')
}

/** Loads a package's sources in a process where '@sudoke/kernel' is another module, and answers what its first use says */
function firstUseOn(kernelSource: string, directory: string, use: string): string {
  const hook = `import { register } from 'node:module'
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(`export const resolve = (name, context, next) => name === '@sudoke/kernel' ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(kernelSource)}`)}, shortCircuit: true } : next(name, context)`)}))`
  const run = `import(${JSON.stringify(pathToFileURL(join(REPO, 'packages', directory, 'src/index.ts')).href)}).then(async (p) => { await (${use})(p); console.log('NOTHING SAID') }).catch((err) => console.log(err.message))`
  const { stdout, stderr } = spawnSync(process.execPath, ['--conditions=@sudoke/source', '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(hook)}`, '--input-type=module', '-e', run], { cwd: REPO, encoding: 'utf8' })
  return stdout.trim() || stderr
}

test('… and it is asked at the first use, before anything else, also on a kernel without the names a package takes', () => {
  const firstUse = `(p) =>
    p.sqliteStorage ? p.sqliteStorage({ dataDir: '/nowhere/at/all' })
    : p.postgresStorage ? p.postgresStorage({ url: 'postgres://nobody@127.0.0.1:1/x', jwtSecret: 's' })
    : p.registerIdentity ? p.registerIdentity({ secret: 's' })
    : p.buildMcpServer({}, {})`
  for (const { directory, engine } of PACKAGES.filter((p) => onKernel.includes(p.directory))) {
    assert.match(firstUseOn('export const db = {}', directory, firstUse), new RegExp(`^@sudoke/${directory} is made for @sudoke/kernel .* from before 0\\.15 — raise @sudoke/kernel to`), directory)
    assert.match(firstUseOn("export const KERNEL_VERSION = '7.0.0'", directory, firstUse), new RegExp(`^@sudoke/${directory} .* 7\\.0\\.0 — raise @sudoke/${directory} to`), directory)
    // the engines take nothing from the kernel but types
    if (!engine) assert.match(firstUseOn(`export const KERNEL_VERSION = '${kernel.KERNEL_VERSION}'`, directory, firstUse), /does not have what it needs \(.*toGateError/, directory)
  }
  assert.match(firstUseOn('export const db = {}', 'identity', '(p) => p.ensureIdentityTables()'), /raise @sudoke\/kernel to/)
  assert.match(firstUseOn('export const db = {}', 'infra-postgres', '(p) => p.requestPostgresStorage()'), /raise @sudoke\/kernel to/, 'at the assembly, not in the first request')
})
