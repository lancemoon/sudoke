/** The workspace's packages as the repository lists them — the one list, scripts/packages.json (package-list.test.ts
 * keeps it the only one). In dependency order, which is also the order they are published in. */
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface WorkspacePackage {
  /** The folder under packages/ */
  directory: string
  /** The name on npm */
  name: string
  /** Built by tsc into dist and type-checked; the others are published as written */
  typescript: boolean
  /** A storage engine: all engines share one version line and ask for the kernel of this repository */
  engine: boolean
}

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../..')
export const PACKAGES = JSON.parse(readFileSync(join(REPO, 'scripts/packages.json'), 'utf8')) as WorkspacePackage[]
