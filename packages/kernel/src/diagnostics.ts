/**
 * Assembly diagnostics — what the kernel has to say about an assembly it accepts. A contradiction refuses the seal
 * (assembly.ts); a diagnostic lets it pass and names something the app probably did not mean. The seal prints each one
 * on the standard error for the operator, and assemblyDiagnostics answers the same list as data, so a tool never has to
 * read a log.
 *
 * Every diagnostic is derived from the registrations alone: names and counts, no time, no path of this machine. The same
 * assembly gives the same list on every boot.
 *
 * To add one, write a function that answers a list, in the module that knows the subject, and name it in SOURCES. What takes part in the
 * assembly and is not the kernel (a package such as @sudoke/identity, the app) hands in its own with registerAssemblyDiagnostic.
 */
import { dynamicDefaultDiagnostics, unmovedClockDiagnostics } from './contract-check.js'
import { secretNameDiagnostics } from './contract-marks.js'
import { unrebuiltReadDiagnostics } from './projection-tables.js'
import { assertOpenFor, defaultKernelState, frozenCopyOf } from './state.js'
import { tableCheckDiagnostics } from './table-check.js'

/** One finding about an assembly that boots all the same */
export interface AssemblyDiagnostic {
  /** Stable identifier, like an error code: the sentence may be reworded, the code stays */
  readonly code: string
  /** How much it matters. `warning`: the app works, but probably not as its author believes. Later versions may add
   * others, so treat one you do not know as a warning */
  readonly severity: 'warning'
  /** What was found and what to do about it, for people */
  readonly hint: string
  /** The facts behind the hint, for programs; the members depend on the code */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** What others handed in, by code: the order of registration says nothing about an assembly */
const contributedDiagnostics = (): AssemblyDiagnostic[] => [...defaultKernelState.contributedDiagnostics.values()].sort((a, b) => (a.code < b.code ? -1 : 1))

/** Everything that contributes diagnostics, in the order the list and the boot give them. A finding is either a
 * contradiction or a diagnostic, never both */
const SOURCES: Array<() => AssemblyDiagnostic[]> = [tableCheckDiagnostics, secretNameDiagnostics, dynamicDefaultDiagnostics, unmovedClockDiagnostics, unrebuiltReadDiagnostics, contributedDiagnostics]

/** Derives the list from what is registered now. Internal: the seal keeps the answer (assembly.ts) */
export const collectDiagnostics = (): readonly AssemblyDiagnostic[] => frozenCopyOf(SOURCES.flatMap((source) => source()))

/** Prints one JSON line per diagnostic on the standard error (stdout belongs to an MCP server over stdio). The members
 * of `detail` stand beside `code` and `hint`, so a detail never uses those names or `ts`. Internal: only the seal
 * prints, once per boot */
export function printDiagnostics(diagnostics: readonly AssemblyDiagnostic[]): void {
  for (const { code, hint, detail } of diagnostics) console.error(JSON.stringify({ code, hint, ...detail, ts: new Date().toISOString() }))
}

/** What the kernel has to say about this assembly, although it accepts it — an empty list when there is nothing. Before
 * the seal it answers what the seal would print, judged on what is registered so far; after it, the list the seal
 * found. Asking prints nothing and seals nothing. The list is frozen. */
export const assemblyDiagnostics = (): readonly AssemblyDiagnostic[] => defaultKernelState.diagnostics ?? collectDiagnostics()

/** `namespace.name`, and the first word is not the kernel's */
const CONTRIBUTED_CODE = /^(?!assembly\.)[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/
/** The members of the printed line that are not from `detail` */
const LINE_MEMBERS = ['code', 'hint', 'ts']

/** Adds a finding about this assembly, for whatever takes part in it beside the kernel: a package that saw a setting it accepts and advises
 * against, or the app. It is listed and printed with the kernel's own. Called at assembly, before the seal; one finding for each code.
 *
 * `code` is `namespace.name` with a namespace of your own: `assembly.` is the kernel's. Say nothing in it that is secret, or that is another value at the next boot. */
export function registerAssemblyDiagnostic(diagnostic: AssemblyDiagnostic): void {
  assertOpenFor(defaultKernelState, 'registerAssemblyDiagnostic')
  const { code, severity, hint, detail, ...others } = (diagnostic ?? {}) as AssemblyDiagnostic
  const wrong = (why: string) => new Error(`registerAssemblyDiagnostic: ${why}`)
  if (typeof code !== 'string' || !CONTRIBUTED_CODE.test(code)) throw wrong(`'${String(code)}' is no code for it — write namespace.name in lower case, with a namespace of your own ('assembly.' is the kernel's)`)
  if (severity !== 'warning' || typeof hint !== 'string' || hint.length === 0 || Object.keys(others).length > 0) throw wrong(`${code} must be { code, severity: 'warning', hint, detail? }, with a sentence as hint`)
  if (detail !== undefined && (typeof detail !== 'object' || detail === null || Array.isArray(detail) || LINE_MEMBERS.some((name) => name in detail))) throw wrong(`the detail of ${code} must be an object without a member named ${LINE_MEMBERS.join(', ')}`)
  if (defaultKernelState.contributedDiagnostics.has(code)) throw wrong(`${code} is there already — one finding for each code, with all it is about in detail`)
  defaultKernelState.contributedDiagnostics.set(code, frozenCopyOf({ code, severity, hint, ...(detail === undefined ? {} : { detail }) }))
}
