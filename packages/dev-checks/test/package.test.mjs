/** What npm gets: every file of the package that a script needs, and a README that knows every command. A script that imports a file missing from
 * `files` works here and fails in every app. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const ours = readdirSync(ROOT).filter((f) => /\.(mjs|html)$/.test(f))

test('`files` lists every script and nothing that is not there, and the package has no dependency', () => {
  assert.deepEqual([...manifest.files].sort(), ours.sort())
  assert.deepEqual([manifest.dependencies, manifest.peerDependencies], [undefined, undefined])
  for (const f of ours.filter((f) => f.endsWith('.mjs')))
    for (const [, from] of readFileSync(join(ROOT, f), 'utf8').matchAll(/^(?:import|export)\b.*\bfrom '([^']+)'/gm)) assert.match(from, /^(node:|\.\/)/, `${f} imports ${from}`)
})

test('the README names every command', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const commands = ours.filter((f) => f.endsWith('.mjs') && readFileSync(join(ROOT, f), 'utf8').startsWith('#!'))
  assert.equal(commands.length, 8)
  for (const f of commands) assert.ok(readme.includes(`node_modules/@sudoke/dev-checks/${f}`), f)
})
