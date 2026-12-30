/** Source language and protocol neutrality.
 * Everything that reaches npm is English throughout, in every package of this repository — README, docs, comments,
 * error and refusal sentences, screens (this rule has broken twice, last in dev-checks 0.4.0, so it is tested, not
 * assumed).
 * The common protocol preamble must assert nothing a specific surface owns: no HTTP paths, no query
 * parameter spellings — such guidance lives in the optional named constants (protocol.ts). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { protocolPreamble } from '../src/protocol.js'
import { PACKAGES, REPO } from './packages.js'

const packagesDir = join(REPO, 'packages')

/** What npm publishes of a package — `files`, plus the package.json and README it always adds. `dist` is left out: it is
 * built from the `src` read here, and does not exist before a build */
const publishedFiles = (name: string): string[] => {
  const root = join(packagesDir, name)
  const { files } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { files: string[] }
  const under = (path: string): string[] =>
    statSync(path).isDirectory() ? readdirSync(path).flatMap((entry) => under(join(path, entry))) : [path]
  return ['package.json', 'README.md', ...files.filter((entry) => entry !== 'dist')].flatMap((entry) => under(join(root, entry)))
}

test('everything published to npm is English — READMEs, docs, sources and messages of every package', () => {
  const korean = PACKAGES.flatMap((p) => publishedFiles(p.directory)).flatMap((path) =>
    readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((line, i) => (/\p{Script=Hangul}/u.test(line) ? [`${relative(packagesDir, path)}:${i + 1}`] : [])),
  )
  assert.deepEqual(korean, [])
})

test('the common protocol preamble asserts no surface facts — no HTTP paths, no query parameter spellings', () => {
  // fresh test process: the default instance carries no app lines, so this is exactly baseProtocol
  for (const line of protocolPreamble()) {
    assert.ok(!line.includes('/api/'), `a surface HTTP path leaked into the common protocol: ${line}`)
    assert.ok(!line.includes('after='), `a surface query parameter leaked into the common protocol: ${line}`)
  }
})
