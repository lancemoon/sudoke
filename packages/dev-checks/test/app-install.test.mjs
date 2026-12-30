/**
 * scripts/app-install.mjs — trying unpublished packages in an app whose repository is an npm workspace. Left to itself npm puts the new version at the root
 * and the published one below each member, and the app runs on that. Here a small workspace with stand-in packages, a registry of its own and a cache of its own:
 * after the installation there is one copy of each, no file of the app has changed, and `npm ci` is the way back.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { copiesIn, installInto, layoutOf } from '../../../scripts/app-install.mjs'

const NAMES = ['@sudoke/kernel', '@sudoke/infra-postgres']
const npm = (args, cwd) => promisify(execFile)('npm', args, { cwd, shell: process.platform === 'win32' })
const json = (path, value) => (mkdirSync(join(path, '..'), { recursive: true }), writeFileSync(path, JSON.stringify(value)))

/** The two versions of each package as tarballs, and a registry that has the older one */
async function withPackages(fn) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'app-install-')))
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url)
    if (path.endsWith('.tgz')) return response.end(readFileSync(join(base, path)))
    const manifest = published.find((p) => `/${p.name}` === path)
    if (!manifest) return response.writeHead(404).end('{}')
    const { port } = server.address()
    response.end(JSON.stringify({ name: manifest.name, 'dist-tags': { latest: manifest.version }, versions: { [manifest.version]: { ...manifest, dist: { tarball: `http://127.0.0.1:${port}/${manifest.file}` } } } }))
  })
  const published = []
  try {
    const packed = async (name, version, peerDependencies = {}) => {
      const dir = join(base, 'src', `${name.slice(8)}-${version}`)
      json(join(dir, 'package.json'), { name, version, peerDependencies })
      const { stdout } = await npm(['pack', '--pack-destination', base, '--silent'], dir)
      return { name, version, peerDependencies, file: stdout.trim() }
    }
    published.push(await packed(NAMES[0], '0.14.0'), await packed(NAMES[1], '0.11.0', { [NAMES[0]]: '^0.14.0' }))
    const next = [await packed(NAMES[0], '0.15.0'), await packed(NAMES[1], '0.12.0', { [NAMES[0]]: '^0.15.0' })].map((p) => join(base, p.file))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const npmrc = `registry=http://127.0.0.1:${server.address().port}/\ncache=${join(base, 'cache')}\naudit=false\nfund=false\nupdate-notifier=false\n`
    return await fn({ base, next, npmrc })
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(base, { recursive: true, force: true })
  }
}

const versions = (layout) => [...copiesIn(layout, NAMES).values()].map((copies) => copies.map((c) => c.version))

test('a workspace gets one copy of each package, from its root and from a member, and npm ci takes them back', () =>
  withPackages(async ({ base, next, npmrc }) => {
    const root = join(base, 'app')
    const files = { 'package.json': { name: 'app', private: true, workspaces: ['domain', 'apps/*', '!apps/old'] } }
    const uses = { [NAMES[0]]: '^0.14.0', [NAMES[1]]: '^0.11.0' }
    files['domain/package.json'] = { name: 'domain', version: '1.0.0', dependencies: uses }
    files['apps/web/package.json'] = { name: 'web', version: '1.0.0', dependencies: { ...uses, domain: '*' } }
    files['apps/site/package.json'] = { name: 'site', version: '1.0.0' }
    for (const [path, value] of Object.entries(files)) json(join(root, path), value)
    json(join(root, 'apps/old/package.json'), { name: 'old', version: '1.0.0' })
    writeFileSync(join(root, '.npmrc'), npmrc)
    await npm(['install'], root)
    const written = () => ['package-lock.json', ...Object.keys(files)].map((path) => readFileSync(join(root, path), 'utf8'))
    const before = written()

    const layout = layoutOf(root)
    assert.deepEqual([layout.root, layout.workspace, layout.folders.map((f) => f.slice(root.length)).sort()], [root, true, ['', '/apps/site', '/apps/web', '/domain']])
    assert.deepEqual(layoutOf(join(root, 'apps/web')), layout, 'a member stands for its workspace')
    assert.equal(layoutOf(join(root, 'apps/old')).workspace, false, 'a folder the workspace leaves out does not')
    assert.deepEqual(versions(layout), [['0.14.0'], ['0.11.0']])

    // what npm does with the same tarballs by itself, and that the count sees the copies below the members
    await installInto({ ...layout, workspace: false }, next)
    assert.deepEqual(versions(layout).map((v) => v.sort()), [['0.14.0', '0.14.0', '0.15.0'], ['0.11.0', '0.11.0', '0.12.0']])

    // also on top of that
    for (const from of [root, join(root, 'domain')]) {
      await installInto(layoutOf(from), next)
      assert.deepEqual(versions(layout), [['0.15.0'], ['0.12.0']], from)
      assert.deepEqual(written(), before, 'no package.json and no lock file has changed')
    }
    await npm(['ci'], root)
    assert.deepEqual(versions(layout), [['0.14.0'], ['0.11.0']])
  }))

test('an app that is no workspace is installed as before', () =>
  withPackages(async ({ base, next, npmrc }) => {
    const root = join(base, 'plain')
    json(join(root, 'package.json'), { name: 'plain', dependencies: { [NAMES[0]]: '^0.14.0' } })
    writeFileSync(join(root, '.npmrc'), npmrc)
    await npm(['install'], root)
    const layout = layoutOf(root)
    assert.deepEqual(layout, { root, folders: [root], workspace: false })
    await installInto(layout, next)
    assert.deepEqual(versions(layout), [['0.15.0'], ['0.12.0']], 'the one the app does not name yet is counted as well')
  }))
