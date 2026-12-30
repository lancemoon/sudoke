/**
 * One list of packages — scripts/packages.json. Building, testing, packing, trying in an app and two of these tests all
 * walk the workspace; while each kept its own copy, a package missing from one of them was simply not built, not packed
 * or not checked. Adding a package is one entry, and this file fails until that entry is there and true.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { PACKAGES, REPO } from './packages.js'

const manifestOf = (directory: string) => JSON.parse(readFileSync(join(REPO, 'packages', directory, 'package.json'), 'utf8'))
const has = (directory: string, path: string) => existsSync(join(REPO, 'packages', directory, path))

test('every folder under packages/ is on the list, and nothing else', () => {
  const folders = readdirSync(join(REPO, 'packages'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  assert.deepEqual(PACKAGES.map((p) => p.directory).sort(), folders.sort())
})

test('what the list says about a package is what the package says', () => {
  for (const p of PACKAGES)
    assert.deepEqual(
      p,
      { directory: p.directory, name: manifestOf(p.directory).name, typescript: has(p.directory, 'tsconfig.json'), engine: has(p.directory, 'test/conformance.test.ts') },
      p.directory,
    )
})

test('every package carries the license of the repository, and leads back to it', () => {
  const license = readFileSync(join(REPO, 'LICENSE'), 'utf8')
  for (const { directory } of PACKAGES) {
    const manifest = manifestOf(directory)
    assert.equal(has(directory, 'LICENSE') && readFileSync(join(REPO, 'packages', directory, 'LICENSE'), 'utf8'), license, `packages/${directory}/LICENSE is a copy of the one at the root`)
    assert.equal(manifest.license, 'Apache-2.0', directory)
    assert.equal(manifest.repository?.directory, `packages/${directory}`, directory)
  }
})

test('the list is in dependency order — a package comes after every package it needs', () => {
  PACKAGES.forEach((p, at) => {
    const { dependencies, peerDependencies } = manifestOf(p.directory)
    for (const needed of Object.keys({ ...dependencies, ...peerDependencies }).filter((n) => n.startsWith('@sudoke/')))
      assert.ok(PACKAGES.slice(0, at).some((earlier) => earlier.name === needed), `${p.name} needs ${needed}, which is not listed before it`)
  })
})

/** The packages one piece of text names, by npm name or by path */
const namedIn = (text: string) => PACKAGES.filter((p) => new RegExp(`(?:@sudoke|packages)/${p.directory}(?![\\w-])`).test(text)).map((p) => p.directory)

test('no root script names a package', () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.deepEqual(Object.entries(scripts).filter(([, command]) => namedIn(command).length > 0 || /\s(?:-w|--workspace)[\s=]/.test(command)), [])
})

test('no script and no test keeps a second list', () => {
  const sources = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', 'scripts', 'packages/kernel/test'], { cwd: REPO, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(?:mjs|js|ts)$/.test(f) && existsSync(join(REPO, f)))
  assert.ok(sources.includes('scripts/check-pack.mjs'), 'the scripts were read')
  const second: string[] = []
  for (const file of sources) {
    const source = ts.createSourceFile(file, readFileSync(join(REPO, file), 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = (n: ts.Node): void => {
      // a list is an array or an object that names two packages or more, or one line of text that does (a command)
      const entries = ts.isArrayLiteralExpression(n)
        ? n.elements.map((e) => (ts.isStringLiteralLike(e) ? e.text : ''))
        : ts.isObjectLiteralExpression(n)
          ? n.properties.map((p) => (p.name && (ts.isStringLiteralLike(p.name) || ts.isIdentifier(p.name)) ? p.name.text : ''))
          : ts.isStringLiteralLike(n) && !n.text.includes('\n')
            ? [n.text]
            : []
      const named = new Set(entries.flatMap((text) => [...namedIn(text), ...PACKAGES.filter((p) => p.directory === text).map((p) => p.directory)]))
      if (named.size > 1) second.push(`${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${[...named].join(', ')}`)
      ts.forEachChild(n, visit)
    }
    visit(source)
  }
  assert.deepEqual(second, [])
})
