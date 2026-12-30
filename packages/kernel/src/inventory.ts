/**
 * Catalog inventory — everything an assembled app registered, as one plain-JSON document.
 *
 * DEVELOPMENT TOOLING ONLY. Unlike buildCatalogDocument (personal: filtered by the caller's role,
 * assurance and delegation), the inventory applies NO visibility filter — it lists every command,
 * query and event contract, whoever may use them. Never wire it to a transport (REST, MCP): a caller
 * must learn only what the catalog document shows them. Its consumers are build-time tools that run
 * the assembly themselves (dev-checks catalog-dump → the catalog viewer).
 *
 * The inventory reads registrations only — no storage reads, no identity. It is deterministic
 * (entries sorted by name) and JSON-serializable (no functions, no schema objects), so two dumps of
 * the same assembly are byte-identical and dumps of different apps can sit side by side.
 */
import { sortedByName, sortedEntries } from './canonical.js'
import { PROTOCOL_VERSION, catalogMeta, catalogRevisionOf, publishedQuery, publishedUndoPolicy } from './catalog.js'
import { describeShape } from './contract-shape.js'
import { projectionTableGroups } from './projection-tables.js'
import { allErrorCodes, allEventContractTypes, allQueries, allTransitionMachines, allUndoPolicies, eventContractOf, eventTranslationStepsOf, eventVersionOf, lookupCommand } from './registry.js'
import { defaultKernelState } from './state.js'

/** The format of the inventory document — bumped when a consumer written for the previous format
 * would misread the new one (additions keep the number) */
export const CATALOG_INVENTORY_FORMAT = 1

const declarationsOf = (tables: ReadonlyArray<{ table: string; reason: string }> = []) =>
  tables.map(({ table, reason }) => ({ table, reason })).sort((a, b) => (a.table < b.table ? -1 : 1))

/** Everything this assembly registered. Throws before the seal (revisions are computed there). */
export function buildCatalogInventory() {
  const catalogRevision = catalogRevisionOf() // throws when the assembly is not sealed yet
  const machines = allTransitionMachines()
  const policies = allUndoPolicies()
  const { projector } = defaultKernelState
  return {
    format: CATALOG_INVENTORY_FORMAT,
    protocolVersion: PROTOCOL_VERSION,
    ...(defaultKernelState.catalogRelease ? { catalogVersion: defaultKernelState.catalogRelease.catalogVersion } : {}),
    catalogRevision,
    roles: [...defaultKernelState.roles].sort(),
    commands: sortedByName(catalogMeta()).map((c) => ({
      ...c,
      // the typed input (types, optional/nullable, enums) — the catalog entry's `fields` carries docs only
      input: describeShape(lookupCommand(c.name)?.input),
      transitions: Object.entries(machines)
        .flatMap(([machine, rules]) => rules.filter((r) => r.command === c.name).map((r) => ({ machine, from: r.from, to: r.to, roles: [...r.roles] })))
        .sort((a, b) => (a.machine + '\u0000' + a.from + '\u0000' + a.to < b.machine + '\u0000' + b.from + '\u0000' + b.to ? -1 : 1)),
    })),
    queries: sortedByName(allQueries()).map((q) => publishedQuery(q)),
    events: allEventContractTypes()
      .sort()
      .map((type) => {
        const policy = policies[type]
        const touches = defaultKernelState.undoFieldTouches.get(type)
        return {
          type,
          version: eventVersionOf(type) ?? 1,
          // the versions with a step to the next one. The steps are functions, so no revision contains them
          translations: eventTranslationStepsOf(type),
          shape: describeShape(eventContractOf(type)),
          undo: policy ? publishedUndoPolicy(policy) : null,
          // the declared-field-undo conflict map: '*' = every field, [] = none, names = those fields.
          // Absent = not declared (the planner then treats the type as touching every field)
          ...(touches !== undefined ? { touches: touches === '*' ? '*' : [...touches] } : {}),
        }
      }),
    // which tables the app declares and how its rules use them — the names of the members are the projector's own. Part of
    // no revision: a table is not something a caller has a contract with
    projections: {
      initTables: [...(projector?.initTables ?? [])].sort(),
      preservedTables: declarationsOf(projector?.preservedTables),
      outsideTables: declarationsOf(projector?.outsideTables),
      rules: sortedEntries(Object.fromEntries(projector?.rules ?? [])).map(([event, rule]) => ({ event, writes: [...rule.writes].sort(), reads: [...rule.reads].sort() })),
      groups: projectionTableGroups(),
    },
    errorCodes: Object.fromEntries(sortedEntries(allErrorCodes())),
    transitions: Object.fromEntries(
      sortedEntries(machines).map(([m, rules]) => [m, rules.map((r) => ({ from: r.from, to: r.to, command: r.command, roles: [...r.roles] }))]),
    ),
  }
}

export type CatalogInventory = ReturnType<typeof buildCatalogInventory>
