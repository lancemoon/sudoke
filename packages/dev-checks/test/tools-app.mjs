/** Running the tools on the fixture app — shared by the tests of check:app, check:ledger and db:status. Each test gets an app folder of its own
 * outside the repository, with a package.json and installed packages it chooses; the code of the app is the fixture's. */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO = join(HERE, '../../..')
const FIXTURE = join(HERE, 'fixtures/tools-app/src')
/** The fixture reads the sources of the packages, as the kernel's own tests do */
export const NODE_ARGS = ['--conditions=@sudoke/source', '--import', 'tsx']
export const scriptOf = (tool) => join(HERE, '..', `${tool}.mjs`)

/** A real folder under node_modules, or a link to a package of this repository */
export function install(root, name, manifest) {
  const at = join(root, 'node_modules', name)
  mkdirSync(manifest ? at : dirname(at), { recursive: true })
  if (manifest) writeFileSync(join(at, 'package.json'), JSON.stringify({ name, ...manifest }))
  else symlinkSync(name.startsWith('@sudoke/') ? join(REPO, 'packages', name.slice(8)) : join(REPO, 'node_modules', name), at, 'junction')
  return at
}

/** Runs `fn` with an app: { root, data, run(tool, args, env), seed(env) } */
export async function withApp({ sudoke = {}, packages = ['@sudoke/kernel', '@sudoke/infra-sqlite', '@sudoke/infra-postgres', 'zod', 'tsx'] } = {}, fn) {
  const root = mkdtempSync(join(tmpdir(), 'tools-app-'))
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tools-app', version: '1.0.0', type: 'module', sudoke: { dataDirEnv: 'FIX_DATA_DIR', ...sudoke } }))
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src/assemble.ts'), `export * from ${JSON.stringify(join(FIXTURE, 'assemble.ts'))}\n`)
    for (const name of packages) install(root, name)
    const data = join(root, 'real-data')
    const node = (args, env) => spawnSync(process.execPath, [...NODE_ARGS, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, FIX_DATA_DIR: data, ...env } })
    return await fn({
      root, data,
      run: (tool, args = [], env = {}) => {
        const { status, stdout, stderr } = node([scriptOf(tool), ...args], env)
        return { status, out: stdout, err: stderr, all: stdout + stderr }
      },
      seed: (env = {}) => {
        const r = node([join(FIXTURE, 'seed.ts')], env)
        if (r.status !== 0) throw new Error(`the seed failed: ${r.stdout}${r.stderr}`)
      },
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
