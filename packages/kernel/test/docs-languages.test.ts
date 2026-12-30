/**
 * The pages outside the packages come in two languages: `X.md` in English, which a reader meets first, and `X.ko.md` beside it. Whether both say
 * the same is a reviewer's job; that neither is missing, forgotten in a change of structure, or written in the other's language is checked here.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { REPO } from './packages.js'

const read = (path: string) => readFileSync(join(REPO, path), 'utf8')
const pages = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--', '*.md'], { cwd: REPO, encoding: 'utf8' })
  .split('\n')
  .filter((p) => p && existsSync(join(REPO, p)))
const korean = (path: string) => path.replace(/\.md$/, '.ko.md')
const english = pages.filter((p) => !p.endsWith('.ko.md'))
const paired = english.filter((p) => p.startsWith('docs/') || p === 'README.md')
/** What a page is made of, whatever its language: the depth of each heading, the cells of each table row, code blocks, list items */
const outline = (text: string) => {
  const prose = text.replace(/```[\s\S]*?```/g, '```')
  return prose.split('\n').flatMap((line) => {
    if (/^#{1,6} /.test(line)) return [line.replace(/ .*/, '')]
    if (/^\s*\|/.test(line)) return [`row of ${line.split(/(?<!\\)\|/).length - 2}`]
    if (/^\s*```/.test(line)) return ['code']
    return /^\s*(?:[-*]|\d+\.) /.test(line) ? ['item'] : []
  })
}

test('every page outside the packages is there in English, and in Korean beside it', () => {
  assert.ok(paired.length >= 8, 'the pages were found')
  assert.deepEqual(paired.filter((p) => !pages.includes(korean(p))), [], 'pages without a Korean version')
  assert.deepEqual(pages.filter((p) => p.endsWith('.ko.md') && !pages.includes(p.replace(/\.ko\.md$/, '.md'))), [], 'pages without an English version')
})

test('a page in English is in English: Korean stands only in the link to the other version', () => {
  const found = english.flatMap((page) =>
    read(page).split('\n').flatMap((line, i) => (/\p{Script=Hangul}/u.test(line.replace(/\[한국어\]\([^)]*\)/, '')) ? [`${page}:${i + 1}`] : [])))
  assert.deepEqual(found, [])
})

test('the two versions of a page lead to each other and have the same outline', () => {
  for (const page of paired) {
    const other = korean(page)
    assert.ok(read(page).includes(`**English** · [한국어](${basename(other)})`), `${page} leads to its Korean version`)
    assert.ok(read(other).includes(`[English](${basename(page)}) · **한국어**`), `${other} leads to its English version`)
    assert.deepEqual(outline(read(other)), outline(read(page)), `${other} has the outline of ${page}`)
  }
})

test('a page leads to pages in its own language', () => {
  const strays: string[] = []
  for (const page of paired.flatMap((p) => [p, korean(p)]))
    for (const [, label, href] of read(page).matchAll(/\[([^\]]*)\]\(([^)\s#]+\.md)(?:#[^)\s]*)?\)/g)) {
      if (/^[a-z]+:/i.test(href) || label === 'English' || label === '한국어') continue
      const target = join(dirname(page), href)
      const wanted = page.endsWith('.ko.md') && paired.includes(target) ? korean(target) : !page.endsWith('.ko.md') && target.endsWith('.ko.md') ? target.replace(/\.ko\.md$/, '.md') : target
      if (wanted !== target) strays.push(`${page} → ${href}`)
    }
  assert.deepEqual(strays, [])
})
