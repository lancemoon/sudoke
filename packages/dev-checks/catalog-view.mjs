#!/usr/bin/env node
/**
 * catalog:view — bundles the inventories of one or more apps (the JSON of catalog-dump) into a **one-file HTML viewer**
 * that opens with a double click: no server, no login, no network.
 *
 *   node node_modules/@sudoke/dev-checks/catalog-view.mjs a/catalog.json b/catalog.json --out catalog.html
 *   node …/catalog-view.mjs --app ../app-a --app ../app-b --out catalog.html     # dumps each app first, then bundles
 *
 * --app runs catalog-dump with the "sudoke" settings of that app's package.json (temporary data folder, allowlisted
 * environment). A file that cannot be read or has another format is listed as "unreadable"; the other apps still show.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DumpError, dumpCatalog, isMain } from './catalog-dump.mjs'

const MARK = '/*__CATALOG_DATA__*/[]'

/** Embeds JSON safely in a <script> — escapes '<', so that a </script> or <!-- in a description cannot break the page,
 * and the line separators that end a JS string literal (U+2028, U+2029). The result is still JSON of the same value. */
export const embedJson = (value) =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

/** Catalog documents → the viewer's HTML */
export function renderViewer(catalogs) {
  const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'catalog-viewer.html'), 'utf8')
  if (!template.includes(MARK)) throw new Error('catalog-viewer.html has no data placeholder')
// A function as the replacement — patterns such as '$&' inside the data are not interpreted
  return template.replace(MARK, () => embedJson(catalogs))
}

function loadFile(file) {
  const source = file
  if (!existsSync(file)) return { source, error: `no such file: ${file}` }
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    if (!doc || typeof doc !== 'object' || !doc.inventory) return { source, error: 'not a file written by catalog-dump (no inventory)' }
    return { source, app: doc.app ?? {}, inventory: doc.inventory, ...(Array.isArray(doc.diagnostics) ? { diagnostics: doc.diagnostics } : {}) }
  } catch (e) {
    return { source, error: `not readable as JSON: ${e.message}` }
  }
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2)
  const inputs = []
  let out = 'catalog.html'
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out' || a === '--app') {
      const v = argv[++i]
      if (v === undefined) {
        console.error(`💥 catalog:view — ${a} needs a value`)
        process.exit(1)
      }
      if (a === '--out') out = v
      else inputs.push({ app: v })
    } else if (a.startsWith('--')) {
      console.error(`💥 catalog:view — unknown argument: ${a}`)
      process.exit(1)
    } else inputs.push({ file: a })
  }
  if (!inputs.length) {
    console.error('💥 catalog:view — no input. Pass one or more catalog.json files or --app <app folder>')
    process.exit(1)
  }
  const catalogs = inputs.map((inp) => {
    if (inp.file) return loadFile(inp.file)
    try {
      return { source: inp.app, ...dumpCatalog({ app: inp.app }) }
    } catch (e) {
      if (!(e instanceof DumpError)) throw e
      return { source: inp.app, error: e.message }
    }
  })
  const target = resolve(out)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, renderViewer(catalogs))
  const bad = catalogs.filter((c) => c.error)
  for (const c of bad) console.error(`⚠️  ${c.source}: ${c.error}`)
  console.log(`${bad.length ? '⚠️ ' : '✅'} catalog:view — apps: ${catalogs.length - bad.length}${bad.length ? ` (unreadable: ${bad.length})` : ''} → ${target}`)
// Fail when nothing could be read (the viewer file is still written, with the reasons)
  if (bad.length === catalogs.length) process.exit(1)
}
