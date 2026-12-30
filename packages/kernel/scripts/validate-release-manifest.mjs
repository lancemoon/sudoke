#!/usr/bin/env node
/**
 * Release-manifest check command — validates the current catalog release manifest against the previous
 * one with the kernel's pure validator (validateReleaseManifest). Exits 1 with the problem list when the
 * declaration is inconsistent (a changed contract without a change record, a structural break without a
 * MAJOR bump, an event shape changed under the same event version, ...). What could not be compared, because the previous
 * manifest is of an earlier revision scheme or records no events, is said on the standard error and fails nothing. Semantic compatibility stays the release author's explicit classification.
 *
 * Usage: node --import tsx scripts/validate-release-manifest.mjs <previous.json> <current.json>
 * (previous.json may be 'null' for the first recorded release)
 */
import { readFileSync } from 'node:fs'
import { releaseManifestNotes, validateReleaseManifest } from '../src/releases.js'

const [prevPath, currPath] = process.argv.slice(2)
if (!currPath) {
  console.error('Usage: node --import tsx scripts/validate-release-manifest.mjs <previous.json|null> <current.json>')
  process.exit(2)
}
const readManifest = (p) => (p === 'null' ? null : JSON.parse(readFileSync(p, 'utf8')))
const [previous, current] = [readManifest(prevPath), readManifest(currPath)]
for (const note of releaseManifestNotes(previous, current)) console.error(`Note: ${note}`)
const errors = validateReleaseManifest(previous, current)
if (errors.length > 0) {
  console.error(`Release manifest is inconsistent (${errors.length}):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log('Release manifest is consistent.')
