/**
 * What reading all contracts of an assembly shows: the shapes that cannot be read, for which the seal refuses it, and the
 * defaults that are another value at every call, or may be, which it is told about.
 *
 * Internal module: not exported through index.ts.
 */
import { sortedByName, sortedEntries } from './canonical.js'
import { readContract } from './contract-shape.js'
import type { AssemblyDiagnostic } from './diagnostics.js'
import { unmovedClocks } from './other-time.js'
import { defaultKernelState } from './state.js'

type Named = [name: string, contract: unknown]

/** Every contract by a name that says where to find it, in an order registration has no part in */
function allContracts(): Named[] {
  const { commands, queries, eventContracts } = defaultKernelState
  return [
    ...sortedByName([...commands.values()]).flatMap((c): Named[] => [[`command ${c.name} input`, c.input], [`command ${c.name} output`, c.output]]),
    ...sortedByName([...queries.values()]).flatMap((q): Named[] => [
      ...sortedEntries(q.params ?? {}).map(([name, schema]): Named => [`query ${q.name} param ${name}`, schema]),
      [`query ${q.name} output`, q.output],
    ]),
    ...sortedEntries(Object.fromEntries(eventContracts)).map(([type, schema]): Named => [`event ${type}`, schema]),
  ]
}

/** The places of one kind, by contract; contracts without any are left out */
const placesOf = (kind: 'unreadable' | 'dynamic' | 'assumed'): Array<[string, string[]]> =>
  allContracts().map(([name, contract]): [string, string[]] => [name, readContract(contract)[kind]]).filter(([, places]) => places.length > 0)
const listed = (found: Array<[string, string[]]>): string => found.map(([name, places]) => `${name} at ${places.join(', ')}`).join('; ')

/** A revision says "this is the contract you know". Where the contract cannot be read, another one would have the same revision, so
 * such an assembly does not boot */
export function unreadableContractErrors(): string[] {
  const found = placesOf('unreadable')
  if (found.length === 0) return []
  return [`Contracts hold shapes the kernel cannot read, so their revision could not tell a change: [${listed(found)}] — declare the value with another schema (reference: "What a revision contains")`]
}

/** A default that is another value at every call says only that it is one. Clients see no change when its meaning changes */
export function dynamicDefaultDiagnostics(): AssemblyDiagnostic[] {
  const found = placesOf('dynamic')
  if (found.length === 0) return []
  return [
    {
      code: 'assembly.dynamic_default',
      severity: 'warning',
      hint: `Contracts have defaults that a function gives anew at each call: [${listed(found)}] — what it gives is not part of the revision. Raise behaviorRevision when its meaning changes, or set the value in execute`,
      detail: { contracts: Object.fromEntries(found) },
    },
  ]
}

/** Where the global `Date` or `Temporal.Now` cannot be replaced, a default that comes from this clock is found only if it changes between two
 * reads. Said once, with the clocks and the defaults it concerns; an assembly without defaults has nothing to hear */
export function unmovedClockDiagnostics(): AssemblyDiagnostic[] {
  const found = placesOf('assumed')
  if (found.length === 0) return []
  const clocks = unmovedClocks()
  return [
    {
      code: 'assembly.clock_not_replaceable',
      severity: 'warning',
      hint: `Defaults that depend on the time may be taken for constants on this runtime, because its ${clocks.map((clock) => (clock === 'Date' ? 'global Date' : clock)).join(' and its ')} cannot be replaced for a moment: [${listed(found)}] — make sure that each is a constant. One that is a time gives every boot another revision: set such a value in execute`,
      detail: { contracts: Object.fromEntries(found), clocks },
    },
  ]
}
