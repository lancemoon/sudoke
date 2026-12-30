/**
 * Whether the kernel this package runs on is one it was made for. The peer range in package.json asks for the same, but not every installation
 * holds to it (npm in an app that is installed already, pnpm by its settings, yarn, `npm --legacy-peer-deps`), and a pair that does not fit
 * fails later, somewhere else, with a word that means nothing to anybody. So the package looks at its first use.
 *
 * It looks at a namespace import of the kernel: a name that an older kernel does not have is undefined there, where an import by name
 * would stop the process with a sentence of the module loader's.
 *
 * The same file is in every package of the repository that asks for a kernel; the kernel's test/kernel-version.test.ts keeps them equal.
 *
 * Internal module.
 */
export interface KernelNeeds {
  /** This package */
  package: string
  /** The peer range of its package.json: `^major.minor.patch` */
  kernel: string
  /** What it takes from the kernel while it runs */
  names?: readonly string[]
}

const numbersOf = (version: unknown): number[] | undefined => /^\^?(\d+)\.(\d+)\.(\d+)/.exec(String(version))?.slice(1).map(Number)
const compare = (a: readonly number[], b: readonly number[]): number => a.map((n, i) => n - b[i]).find((d) => d !== 0) ?? 0
/** What a caret keeps still: everything up to the first number that is not 0 */
const lineOf = (version: readonly number[]): string => version.slice(0, Math.max(1, version.findIndex((n) => n !== 0) + 1)).join('.')

/** Where the steps of an upgrade are written. Without a version the address answers with the newest release; an installed copy ends at its own */
const UPGRADING = 'https://unpkg.com/@sudoke/kernel/docs/upgrading.md'

/** What is wrong, which package to raise to what and where the steps are, or undefined when the two fit */
export function kernelMisfit(kernel: object, needs: KernelNeeds): string | undefined {
  const names = kernel as Record<string, unknown>
  const wanted = numbersOf(needs.kernel)!
  const found = numbersOf(names.KERNEL_VERSION)
  const asks = `${needs.package} is made for @sudoke/kernel ${needs.kernel}, and the one it runs on is`
  const raiseKernel = `raise @sudoke/kernel to ${needs.kernel}, together with the other @sudoke packages (npm ls @sudoke/kernel shows who brings which). What else changes: ${UPGRADING}`
  if (!found) return `${asks} from before 0.15 — ${raiseKernel}`
  if (compare(found, wanted) < 0) return `${asks} ${String(names.KERNEL_VERSION)} — ${raiseKernel}`
  if (lineOf(found) !== lineOf(wanted)) return `${asks} ${String(names.KERNEL_VERSION)} — raise ${needs.package} to the release that is made for this kernel (npm install ${needs.package}@latest). What else changes: ${UPGRADING}`
  const missing = (needs.names ?? []).filter((name) => names[name] === undefined)
  if (missing.length > 0) return `${asks} ${String(names.KERNEL_VERSION)} and does not have what it needs (${missing.join(', ')}) — ${raiseKernel}`
  return undefined
}

export function assertKernelFits(kernel: object, needs: KernelNeeds): void {
  const misfit = kernelMisfit(kernel, needs)
  if (misfit !== undefined) throw new Error(misfit)
}
