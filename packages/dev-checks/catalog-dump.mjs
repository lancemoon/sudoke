#!/usr/bin/env node
/**
 * catalog:dump — writes everything an app registered with the kernel (commands, queries, events, error codes, state
 * transitions, tables), and the findings of its assembly, as one JSON file, the input of the viewer (catalog-view.mjs). Run it from the app root:
 *
 *   node node_modules/@sudoke/dev-checks/catalog-dump.mjs --out catalog.json
 *
 * It runs the app's assembly function (by default assembleApp of src/assemble.ts) in a **child process** with a
 * **temporary data folder**, and writes down buildCatalogInventory() of the app's kernel (a development listing without
 * role filters, kernel 0.11.1+).
 *
 * Production data is out of reach by construction:
 *  - The child gets only the environment variables on an allowlist (PATH, HOME, temp folders …). Database addresses and
 *    secrets are not passed on (app-process.mjs).
 *  - The data folder variable (dataDirEnv) is asked for — without it the tool stops instead of guessing (the app would
 *    write to its own ./data). An app that keeps no files says false.
 *
 * Settings come from "sudoke" in the app's package.json, or from the flags of the same meaning (a flag wins):
 *   "sudoke": { "assemble": "src/assemble.ts", "assembleExport": "assembleApp", "dataDirEnv": "APP_DATA_DIR" }
 *   --assemble <file>  --export <name>  --data-dir-env <variable>  --env KEY=VALUE (repeatable)  --app <app folder>  --out <file>
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isMain, parseArgs, runInApp, runTool, ToolError } from './app-process.mjs'

export { isMain, ToolError as DumpError }

/** Assembles one app and returns its inventory document — { app: {name, version, kernel}, inventory, diagnostics }.
 * --app of catalog-view.mjs uses it too. Failures are a DumpError (a message for people). */
export function dumpCatalog(opts = {}) {
  const { app, found } = runInApp('inventory', opts, { timeoutMs: opts.timeoutMs })
  return { app, ...found }
}

// Acts as a CLI only when started directly (not when catalog-view.mjs imports it)
if (isMain(import.meta.url))
  await runTool(
    'catalog:dump',
    () => {
      const args = parseArgs(process.argv.slice(2), { '--out': 'value' })
      const doc = dumpCatalog(args)
      const out = resolve(args.out ?? 'catalog.json')
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, JSON.stringify(doc, null, 2) + '\n')
      const i = doc.inventory
      console.log(`✅ catalog:dump — ${doc.app.name ?? '(no name)'} (commands: ${i.commands.length} · queries: ${i.queries.length} · events: ${i.events.length}) → ${out}`)
    },
    { toolError: 1 },
  )
