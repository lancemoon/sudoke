#!/usr/bin/env node
/**
 * check:ui — checks the standard surface contract (surface-development-guide: §0 and "Before you commit")
 *
 * Fails (exit code 1): raw <button>/<select>, style strings, arbitrary hex colors, custom font tokens
 * Reports as debt (does not fail): raw <table> — until existing pages have moved to ui/Table (R7)
 * --strict makes debt fail too.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const STRICT = process.argv.includes('--strict')
const cwd = process.cwd()
// Run from the app root it reads surface/main/src, run inside a surface package it reads src
const SRC = existsSync(join(cwd, 'src/domain')) ? join(cwd, 'surface/main/src') : join(cwd, 'src')
if (!existsSync(SRC)) {
// Say where it looked instead of showing a stack — the app has no surface, or this is the wrong folder
  console.error(`💥 check:ui — no surface source folder: ${relative(cwd, SRC).split(sep).join('/')} (run it from the app root or from the root of a surface package)`)
  process.exit(1)
}

const files = []
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
// The ui/ components themselves are not checked — rendering raw elements is their job
      if (dir.endsWith('components') && e.name === 'ui') continue
      walk(p)
    } else if (/\.(tsx|ts)$/.test(e.name)) {
      files.push(p)
    }
  }
}
walk(SRC)
if (files.length === 0) {
// A check that saw nothing does not pass
  console.error(`💥 check:ui — no .ts or .tsx files to check: ${relative(cwd, SRC).split(sep).join('/')}`)
  process.exit(1)
}

const RULES = [
  { re: /<button($|[\s>])/, level: 'error', msg: 'raw <button> — use Button from @/components/ui/button (§0)' },
  { re: /<select($|[\s>])/, level: 'error', msg: 'raw <select> — use Select from @/components/ui/select (§0)' },
  { re: /style="/, level: 'error', msg: 'style string — use classes ("Controls and styles")' },
  { re: /\w-\[#[0-9a-f]{3}/i, level: 'error', msg: 'arbitrary hex color — use semantic tokens (R13)' },
  { re: /\btext-\d+["\s]/, level: 'error', msg: 'custom font token — use standard tokens such as text-sm (R12)' },
  { re: /<table($|[\s>])/, level: 'warn', msg: 'raw <table> — debt until it moves to ui/Table, not allowed in new code (R7)' },
]

let errors = 0
let warns = 0
for (const f of files) {
  const lines = readFileSync(f, 'utf8').split('\n')
  lines.forEach((line, i) => {
    if (/check:ui-allow/.test(line)) return // an explicit exception (a custom widget) — the reason is written next to it
    for (const r of RULES) {
      if (r.re.test(line)) {
        const fatal = r.level === 'error' || STRICT
        if (fatal) errors++
        else warns++
        console.log(`${fatal ? '❌' : '⚠️ '} ${relative(SRC, f).split(sep).join('/')}:${i + 1}  ${r.msg}`) // always /, on Windows too
      }
    }
  })
}
const debtNote = warns ? `, known debt: ${warns} (raw <table>, to be moved — R7; --strict makes it fail)` : ''
console.log(`\n${errors === 0 ? '✅' : '💥'} check:ui — violations: ${errors}${debtNote} (files: ${files.length})`)
process.exit(errors === 0 ? 0 : 1)
