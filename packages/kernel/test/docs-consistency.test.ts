/**
 * The documents against the code — what a reader would look up exists, under the name the page gives it: link targets and
 * their headings, the names imported in examples, error codes, versions. The check is mechanical on purpose; whether a
 * sentence is true stays a reviewer's job, but a page can no longer point to something that was renamed or removed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import * as kernel from '../src/index.js'
import { PACKAGES, REPO } from './packages.js'

const read = (path: string) => readFileSync(join(REPO, path), 'utf8')
/** Every Markdown file git knows or would add — the same set a reader of the repository or a package sees */
const PAGES = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', '*.md'], { cwd: REPO, encoding: 'utf8' })
  .split('\n')
  .filter((p) => p && existsSync(join(REPO, p)))
const SHIPPED = PAGES.filter((p) => p.startsWith('packages/'))

const withoutCode = (text: string) => text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
/** GitHub's heading anchors: lower case, punctuation dropped, every space a hyphen */
const anchorsOf = (text: string): Set<string> => {
  const seen = new Map<string, number>()
  return new Set(
    [...text.replace(/```[\s\S]*?```/g, '').matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)].map(([, title]) => {
      const slug = title
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[*`]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .replace(/\s/g, '-')
      const n = seen.get(slug) ?? 0
      seen.set(slug, n + 1)
      return n ? `${slug}-${n}` : slug
    }),
  )
}

test('every link inside the repository leads somewhere, down to the heading', () => {
  const broken: string[] = []
  for (const page of PAGES) {
    const text = withoutCode(read(page))
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      // a package README links its own pages through unpkg: those must exist here before they are published
      const published = /^https:\/\/unpkg\.com\/@sudoke\/([\w-]+)\/(.+)$/.exec(href)
      if (!published && /^[a-z]+:/i.test(href)) continue
      const [path, anchor] = (published ? `packages/${published[1]}/${published[2]}` : href).split('#')
      const target = published ? path : path ? relative(REPO, join(REPO, dirname(page), decodeURI(path))) : page
      if (!existsSync(join(REPO, target))) broken.push(`${page} → ${href}`)
      else if (anchor && !anchorsOf(read(target)).has(decodeURI(anchor))) broken.push(`${page} → ${href} (no such heading)`)
    }
  }
  assert.deepEqual(broken, [])
})

test('every name an example imports from a package of this repository is exported there', () => {
  const unknown: string[] = []
  let seen = 0
  for (const { directory } of PACKAGES.filter((p) => p.typescript)) {
    const index = read(`packages/${directory}/src/index.ts`)
    if (/export \*/.test(index)) continue // an entry that hands on whole modules does not list its names
    const exported = new Set([...index.matchAll(/export (?:type )?\{([^}]*)\}/g)].flatMap(([, names]) => names.split(',').map((n) => n.trim())).filter(Boolean))
    // pages about earlier versions keep the names of their time
    for (const page of SHIPPED.filter((p) => !/upgrade/.test(p)))
      for (const [, names] of read(page).matchAll(new RegExp(`import (?:type )?\\{([^}]*)\\} from '@sudoke/${directory}'`, 'g')))
        for (const name of names.split(',').map((n) => n.replace(/\btype\b/, '').trim()).filter(Boolean)) {
          seen++
          if (!exported.has(name)) unknown.push(`${page}: ${name}`)
        }
  }
  assert.ok(seen > 50, 'the imports were read')
  assert.deepEqual(unknown, [])
})

test('every kernel error code a page names is in the dictionary, and the reference lists them all', () => {
  kernel.resetKernelForTests()
  const dictionary = kernel.allErrorCodes()
  const unknown: string[] = []
  for (const page of PAGES)
    for (const [, code] of read(page).matchAll(/`((?:gate|auth|policy|query|undo|surface)\.(?!ts`)[a-z]+(?:_[a-z]+)*)`/g))
      // undo.attached_lost is a loss a preview reports, not a refusal
      if (!dictionary[code] && code !== 'undo.attached_lost') unknown.push(`${page}: ${code}`)
  assert.deepEqual([...new Set(unknown)], [])

  const listed = Object.fromEntries([...read('packages/kernel/docs/reference.md').matchAll(/^\| `([a-z]+\.[a-z_]+)` \| \d \| ([a-z_]+) \|/gm)].map(([, code, recovery]) => [code, recovery]))
  assert.deepEqual(listed, Object.fromEntries(Object.entries(dictionary).map(([code, def]) => [code, def.recovery])))
})

test('the stages the pages teach are the stages the gate answers', () => {
  for (const page of ['packages/kernel/README.md', 'docs/concept/agent-first-app-concept.md'])
    kernel.STAGE_NAMES.forEach((name, stage) => assert.match(read(page), new RegExp(`^\\| ${stage} \\|.*\`${name}\``, 'm'), `${page}: stage ${stage}`))
})

test('an app without this repository finds out that a version is out, and where its steps are', () => {
  const newest = 'https://unpkg.com/@sudoke/kernel/docs/upgrading.md'
  for (const { directory } of PACKAGES) assert.ok(read(`packages/${directory}/README.md`).includes(`](${newest})`), `the README of ${directory} leads to Upgrading`)
  const route = read('packages/kernel/docs/upgrading.md')
  const beginning = route.slice(0, route.indexOf('\n## 2.'))
  assert.ok(beginning.includes(`<${newest}>`), 'a copy in node_modules is old as soon as a version is out: it names the newest one before its table')
  for (const page of ['packages/kernel/README.md', 'packages/kernel/docs/upgrading.md']) assert.match(read(page), /npm outdated/, page)
  // the first thing an app from before 0.15 meets, and the module loader names no package to go to
  assert.match(route.slice(route.indexOf('\n## 4.')), /does not provide an export named `login`/)
})

test('no page promises that npm refuses versions that do not fit: in an app that is installed already it only warns', () => {
  const promised = SHIPPED.flatMap((page) =>
    read(page).split(/\n\s*\n|\n- /).filter((p) => /npm refuses/.test(p) && !/installed already/.test(p)).map((p) => `${page}: ${p.slice(0, 120)}`))
  assert.deepEqual(promised, [])
})

test('the versions the pages tell people to install are the versions here', () => {
  const versionOf = (name: string) => JSON.parse(read(`packages/${name}/package.json`)).version as string
  const caret = (name: string) => `^${versionOf(name).split('.').slice(0, 2).join('.')}.0`
  const route = read('packages/kernel/docs/upgrading.md')
  const engines = PACKAGES.filter((p) => p.engine).map((p) => p.directory)
  // one row per package; the engines share one, because they move together
  const rows = [...PACKAGES.filter((p) => !p.engine).map((p) => [p.directory]), engines]
  for (const row of rows) {
    const [range, ...others] = new Set(row.map(caret))
    assert.deepEqual(others, [], `${row.join(' and ')} move together`)
    assert.ok(route.includes(`| ${row.map((name) => `\`@sudoke/${name}\``).join(' · ')} | \`${range}\` |`), `upgrading.md sends ${row.join(' and ')} to ${range}`)
  }
  assert.match(read('packages/kernel/docs/kernel-upgrade-guide.md'), new RegExp(`^## ${versionOf('kernel').replaceAll('.', '\\.')}\\b`, 'm'), 'the version history covers this version')
  for (const { directory } of PACKAGES) {
    const range = JSON.parse(read(`packages/${directory}/package.json`)).peerDependencies?.['@sudoke/kernel']
    if (range !== undefined) assert.equal(range, caret('kernel'), `${directory} asks for this kernel`)
    else assert.ok(!engines.includes(directory), `${directory} is an engine and asks for a kernel`)
  }
})
