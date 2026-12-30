/**
 * What an app has installed, read from its folders — no network, no npm. It follows the dependencies of the app the way Node resolves
 * them (from a package's real folder upwards through every node_modules), so hoisted, nested, linked and pnpm installations all come out
 * as what the running app would load. Not a command by itself: check:app uses it.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

/** The folder Node finds a package in, asked from another folder */
function folderOf(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate)
    if (dir === dirname(dir)) return undefined
  }
}

/**
 * Every package the app reaches: folder → { name, version, manifest, dir, path, own, needs (name → folder), neededBy (names) }. `own` marks the
 * app and the packages of its own repository, which are not installed but linked. `unnamed` are packages to look for from the app although it does
 * not name them: it may use the kernel through a package of its own.
 */
export function installedPackages(appRoot, unnamed = ['@sudoke/kernel', 'zod']) {
  const root = realpathSync(appRoot)
  const found = new Map()
  const visit = (dir, isApp) => {
    if (found.has(dir)) return found.get(dir)
    const manifest = readManifest(dir)
    const path = relative(root, dir).split(sep).join('/')
    const pkg = { name: manifest.name ?? '(no name)', version: manifest.version ?? '0.0.0', manifest, dir, path: path || '.', own: isApp || !dir.split(sep).includes('node_modules'), needs: new Map(), neededBy: new Set() }
    found.set(dir, pkg)
    const wanted = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies, ...(isApp ? manifest.devDependencies : {}) }
    for (const name of new Set([...Object.keys(wanted), ...(isApp ? unnamed : [])])) {
      const at = folderOf(name, dir)
      if (at === undefined) continue
      pkg.needs.set(name, at)
      visit(at, false).neededBy.add(isApp ? 'the app' : pkg.name)
    }
    return pkg
  }
  visit(root, true)
  return found
}

/** The copies of one package among them */
export const copiesOf = (packages, name) => [...packages.values()].filter((p) => p.name === name)

/** The copies of zod that meet the contracts of the app: those of the app and its own packages, of every @sudoke package, and of the SDK that
 * @sudoke/mcp hands its tools to. A copy only a build tool uses is nobody's concern */
export function zodsAroundTheKernel(packages) {
  const copies = new Map()
  const mcpUsesSdk = copiesOf(packages, '@sudoke/mcp').map((p) => p.needs.get('@modelcontextprotocol/sdk'))
  for (const p of packages.values()) {
    const zod = p.needs.get('zod')
    if (!zod || !(p.own || p.name.startsWith('@sudoke/') || mcpUsesSdk.includes(p.dir))) continue
    copies.set(zod, [...(copies.get(zod) ?? []), p.path === '.' ? 'the app' : p.name])
  }
  return [...copies].map(([dir, usedBy]) => ({ ...packages.get(dir), usedBy }))
}

// ===== version ranges — as much of them as package.json files use =====

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/
const parsed = (version) => {
  const m = VERSION.exec(version)
  return m && { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] }
}
const compare = (a, b) => {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i]
  if (a.pre === b.pre) return 0
  if (!a.pre || !b.pre) return a.pre ? -1 : 1
  return a.pre.localeCompare(b.pre, 'en', { numeric: true })
}

/** One comparator as bounds: [lowest, first one above]. Undefined when it is written in a way not known here */
function boundsOf(comparator) {
  const m = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?$/.exec(comparator)
  if (!m) return undefined
  const [, op = '', ...rest] = m
  const parts = rest.slice(0, 3).map((n) => (n === undefined || /[xX*]/.test(n) ? undefined : Number(n)))
  const given = parts[0] === undefined ? 0 : parts[1] === undefined ? 1 : parts[2] === undefined ? 2 : 3
  if (given === 0) return [undefined, undefined]
  const core = parts.map((n) => n ?? 0)
  const low = { core, pre: rest[3]?.slice(1) }
  /** The first version above those that agree in the first `n` numbers — a prerelease of it is above them too */
  const after = (n) => ({ core: core.map((v, i) => (i < n - 1 ? v : i === n - 1 ? v + 1 : 0)), pre: '0' })
  const next = after(given)
  if (op === '>=') return [low, undefined]
  if (op === '<') return [undefined, { ...low, pre: low.pre ?? '0' }]
  if (op === '>') return [{ core: next.core }, undefined]
  if (op === '<=') return [undefined, next]
  if (op === '~') return [low, after(Math.min(given, 2))]
  if (op === '^') return [low, after(Math.min(given, core[0] > 0 || given === 1 ? 1 : core[1] > 0 || given === 2 ? 2 : 3))]
  return [low, next]
}

/** Whether a version is within a range — undefined when the range is written in a way this does not read */
export function satisfies(version, range) {
  const v = parsed(version)
  if (!v) return undefined
  let unread = false
  for (const alternative of range.split('||')) {
    const text = alternative.trim().replace(/(\^|~|>=|<=|>|<|=)\s+/g, '$1')
    const bounds = text === '' ? [[undefined, undefined]] : text.split(/\s+/).map(boundsOf)
    if (bounds.includes(undefined)) unread = true
    else if (bounds.every(([low, high]) => (!low || compare(v, low) >= 0) && (!high || compare(v, high) < 0))) return true
  }
  return unread ? undefined : false
}

/** Every peer a @sudoke package asks for, against the copy it gets: [{ package, version, peer, range, found, ok }]. `ok` is undefined where the range
 * could not be read */
export function peersOfSudoke(packages) {
  return [...packages.values()]
    .filter((p) => p.name.startsWith('@sudoke/'))
    .flatMap((p) =>
      Object.entries(p.manifest.peerDependencies ?? {}).flatMap(([peer, range]) => {
        const found = packages.get(p.needs.get(peer))?.version
        if (found === undefined && p.manifest.peerDependenciesMeta?.[peer]?.optional) return []
        return [{ package: p.name, version: p.version, peer, range, found, ok: found === undefined ? false : satisfies(found, range) }]
      }),
    )
}
