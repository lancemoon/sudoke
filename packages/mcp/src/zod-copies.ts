/**
 * More than one zod in the process. A contract is made with the app's copy, and here the tools are described with this package's. Copies of one
 * version work together. With an older one among them, the descriptions of fields, and sometimes their checks, are missing from the list of tools without a word: an agent
 * then calls with less than the contract says. The gate still judges every call by the contract itself.
 *
 * What counts is the version a schema says it was made by. Two things it cannot see: a second copy of the same version, which does no harm, and the copy of the
 * MCP SDK, which no contract tells of; `check:app` of @sudoke/dev-checks looks at the installation and finds both.
 *
 * Internal module.
 */
import { z } from 'zod'
import { api } from './kernel.js'

const { allCommands, allQueries, inputShapeOf } = api

/** The version that made a schema. A schema of zod 3 has no such mark */
export const zodVersionOf = (schema: unknown): string | undefined => {
  const version = (schema as { _zod?: { version?: { major: number; minor: number; patch: number } } } | null | undefined)?._zod?.version
  return version && [version.major, version.minor, version.patch].join('.')
}

/** The contracts that were made by another version than `own`, by that version */
export function foreignContracts(contracts: Iterable<readonly [name: string, fields: Record<string, unknown>]>, own: string): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const [name, fields] of contracts)
    for (const version of new Set(Object.values(fields).map((field) => zodVersionOf(field) ?? 'before 4'))) if (version !== own) found.set(version, [...(found.get(version) ?? []), name])
  return found
}

/** What was said already: a surface may build a server for every request */
const told = new Set<string>()

/** Says it to the operator, once for each version, as one JSON line on the standard error (the standard output may be the protocol's) */
export function tellForeignZod(): void {
  const own = zodVersionOf(z.string())!
  const contracts = [...allCommands().map((c) => [`command ${c.name}`, inputShapeOf(c.input)] as const), ...allQueries().map((q) => [`query ${q.name}`, q.params ?? {}] as const)]
  for (const [version, names] of foreignContracts(contracts, own)) {
    if (told.has(version)) continue
    told.add(version)
    const hint = `Contracts are made with zod ${version}, and @sudoke/mcp describes them with zod ${own}: descriptions and checks of their fields may be missing from the list of tools. Keep one zod in the app: raise it to the newest of the two (npm ls zod shows who brings which)`
    console.error(JSON.stringify({ code: 'mcp.zod_copies', hint, contracts: names.slice(0, 10), more: Math.max(0, names.length - 10), ts: new Date().toISOString() }))
  }
}
