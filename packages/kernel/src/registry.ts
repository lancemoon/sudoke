/**
 * Kernel registry — where the app's declarations are recorded and looked up (S-03): roles, commands,
 * queries, transition tables, event contracts and versions, error codes, undo policies and handlers,
 * the catalog release. The kernel knows nothing of their contents: the app registers, and the gate and
 * the query entry execute only what is registered. Unregistered commands are refused at stage 0
 * (registry), unregistered transition tables at stage 7 (transitions).
 *
 * Each register* validates what it can judge alone (shape, duplicates, references that must already
 * exist). Whatever needs the whole assembly is judged once, at the seal (assembly.ts).
 */
import type { ZodType } from 'zod'
import { assertZod4Schema, objectShapeOf, topLevelKeysOf } from './contract-shape.js'
import { SEMVER_RE } from './releases.js'
import { REQUEST_OPTIONS } from './request-options.js'
import { assertOpenFor, assertUnset, defaultKernelState, frozenCopyOf } from './state.js'
import {
  GateError,
  UNDO_UNAVAILABLE_CATEGORIES,
  type CatalogRelease,
  type CommandDefinition,
  type ErrorCodeDefinition,
  type EventTranslation,
  type EventUndoPolicy,
  type QueryDefinition,
  type TransitionRule,
  type UndoHandler,
  type UndoMayRead,
} from './types.js'

// ===== roles =====

/** Role registration — the app registers its role vocabulary. The kernel knows no name semantics;
 * commands, queries and transition tables may reference only registered roles */
export function registerRoles(list: readonly string[]): void {
  assertOpenFor(defaultKernelState, 'registerRoles')
  for (const r of list) {
    if (!r) throw new Error('Role name cannot be empty')
    if (defaultKernelState.roles.has(r)) throw new Error(`Role registered twice: ${r}`)
    defaultKernelState.roles.add(r)
  }
}

/** An allowedAssurances declaration is a non-empty list of non-empty names — an empty list would be a
 * command (or query) nobody can ever use, which is a declaration mistake, not a policy */
function assertAssuranceDeclaration(list: readonly string[] | undefined, name: string): void {
  if (list === undefined) return
  if (!Array.isArray(list) || list.length === 0 || list.some((a) => typeof a !== 'string' || !a.trim()))
    throw new Error(`allowedAssurances must be a non-empty list of session-assurance names: ${name} — omit the field for "no requirement"`)
}

// ===== commands =====

/** Command registration — duplicate names, empty or unregistered role references, and missing output contracts fail the assembly */
export function registerCommand(def: CommandDefinition<any, any>): void {
  assertOpenFor(defaultKernelState, `registerCommand ${def.name}`)
  if (defaultKernelState.commands.has(def.name)) throw new Error(`Command registered twice: ${def.name}`)
  if (def.name === 'read') throw new Error(`Command name 'read' is reserved — 'read:…' entries of a delegation grant queries, so a delegation could not name this command; rename it`)
  if (def.allowedRoles.length === 0) throw new Error(`allowedRoles is empty: ${def.name} — declare at least one role`)
  for (const r of def.allowedRoles)
    if (!defaultKernelState.roles.has(r))
      throw new Error(`Command references an unregistered role: ${def.name} → '${r}' — register it with registerRoles first`)
  assertAssuranceDeclaration(def.allowedAssurances, def.name)
  if (!def.output)
    throw new Error(`Missing output contract: ${def.name} — declare the result shape with zod (use z.null() when there is nothing to return)`)
  assertZod4Schema(def.input, `Command input contract: ${def.name}`)
  assertZod4Schema(def.output, `Command output contract: ${def.name}`)
  // an input field named like a request option is stripped before the schema sees it: the catalog would
  // publish a field whose value can never arrive
  const reserved = topLevelKeysOf(def.input).filter((k) => REQUEST_OPTIONS.includes(k))
  if (reserved.length > 0)
    throw new Error(`Command input declares a reserved request option: ${def.name} → '${reserved.join("', '")}' — ${REQUEST_OPTIONS.join('·')} ride beside the business input and never reach the command; rename the field`)
  // copy-and-freeze: the caller's object is never touched (no hidden freeze), and the registry's copy
  // shares no plain object with anyone — see frozenCopyOf. The spread wrap guarantees the top level is a
  // fresh plain object even for exotic registrant objects.
  defaultKernelState.commands.set(def.name, frozenCopyOf({ ...def }))
}

export const lookupCommand = (name: string): CommandDefinition<any, any> | undefined => defaultKernelState.commands.get(name)

/** Registered commands — a fresh array of the frozen originals (the array is new; the definitions are not copies) */
export const allCommands = (): CommandDefinition<any, any>[] => [...defaultKernelState.commands.values()]

/** Unwraps z.object(...).refine(...)·.transform(...) etc. down to the field map (for tool schemas
 * and field docs) — the structural read lives in contract-shape.ts, the kernel's one zod boundary */
export const inputShapeOf = (input: any): Record<string, any> => objectShapeOf(input)

// ===== queries =====

/** Query registration — registering the same name twice fails the assembly. Copy-and-freeze (frozenCopyOf):
 * the registrant's object stays untouched; what the registry stores is a frozen copy — flipping `public` (or
 * anything else) on a returned definition throws TypeError immediately (ESM strict mode). */
export function registerQuery(def: QueryDefinition): void {
  assertOpenFor(defaultKernelState, `registerQuery ${def.name}`)
  if (defaultKernelState.queries.has(def.name)) throw new Error(`Query registered twice: ${def.name}`)
  // without this a definition from before 0.16 would lose its promise in silence: lists refused to agents, and nobody told why
  if ('clientScoped' in def) throw new Error(`Query ${def.name} declares clientScoped — since kernel 0.16 the field is called callerScoped, with the same meaning`)
  if (def.name.includes(':'))
    throw new Error(`Query name contains ':': ${def.name} — delegation entries separate the query from its target with it ('read:query:target'), so none could name this query`)
  if (def.public === true && (def.scope ?? 'none') !== 'none')
    throw new Error(`public and scope contradict each other: ${def.name} — a public query is callable without login, so there is nobody whose range could be judged`)
  if (def.public === true && def.allowedRoles)
    throw new Error(`public and allowedRoles contradict each other: ${def.name} — a public query is callable without login by anyone`)
  if (def.public === true && def.allowedAssurances)
    throw new Error(`public and allowedAssurances contradict each other: ${def.name} — a public query is callable without login, so it has no session to judge`)
  assertAssuranceDeclaration(def.allowedAssurances, def.name)
  for (const r of def.allowedRoles ?? [])
    if (!defaultKernelState.roles.has(r))
      throw new Error(`Query references an unregistered role: ${def.name} → '${r}' — register it with registerRoles first`)
  for (const [param, schema] of Object.entries(def.params ?? {})) assertZod4Schema(schema, `Query param contract: ${def.name}.${param}`)
  assertZod4Schema(def.output, `Query output contract: ${def.name}`)
  defaultKernelState.queries.set(def.name, frozenCopyOf({ ...def }))
}

export const lookupQuery = (name: string): QueryDefinition | undefined => defaultKernelState.queries.get(name)

export const allQueries = (): QueryDefinition[] => [...defaultKernelState.queries.values()]

// ===== transition tables =====

/** Transition-table registration — the app's state-machine module registers at boot.
 * The list and its rules are copied once and frozen (the registrant's own objects stay untouched; see
 * frozenCopyOf) — a rule added after the seal would open a transition nobody reviewed. */
export function registerTransitionMachine(machine: string, rules: readonly TransitionRule[]): void {
  assertOpenFor(defaultKernelState, `registerTransitionMachine ${machine}`)
  if (defaultKernelState.machines.has(machine)) throw new Error(`Transition table registered twice: ${machine}`)
  for (const rule of rules)
    for (const r of rule.roles)
      if (!defaultKernelState.roles.has(r))
        throw new Error(`Transition table references an unregistered role: ${machine}/${rule.command} → '${r}'`)
  defaultKernelState.machines.set(machine, frozenCopyOf(rules.map((r) => ({ ...r }))))
}

/** Registered transition table — the frozen original; missing means a stage-7 refusal (never silently passed) */
export const transitionRulesOf = (machine: string): readonly TransitionRule[] => {
  const rules = defaultKernelState.machines.get(machine)
  if (!rules) throw new GateError(7, 'transition', `Unregistered transition table: ${machine}`, { code: 'gate.transition_unregistered' })
  return rules
}

/** All registered transition tables — exported by the self-describing catalog (REST /api/catalog·MCP catalog tool).
 * A fresh outer record of the frozen rule lists */
export const allTransitionMachines = (): Record<string, readonly TransitionRule[]> =>
  Object.fromEntries([...defaultKernelState.machines.entries()])

// ===== event contracts =====

/** Event format contract registration — the app registers payload contracts for its events.
 * The gate's ledger append checks writes against them: unregistered types and violations never reach the
 * ledger and become gate refusals (stage 8) — cutting format drift between commands (producers) and
 * surfaces (consumers) at write time. The kernel knows nothing of contract contents: formats belong to the
 * app, the 'must pass the contract to write' rule to the kernel. */
export function registerEventContracts(contracts: Record<string, ZodType>): void {
  assertOpenFor(defaultKernelState, 'registerEventContracts')
  for (const [type, schema] of Object.entries(contracts)) {
    if (defaultKernelState.eventContracts.has(type)) throw new Error(`Event contract registered twice: ${type}`)
    assertZod4Schema(schema, `Event contract: ${type}`)
    defaultKernelState.eventContracts.set(type, schema)
  }
}

export const eventContractOf = (type: string): ZodType | undefined => defaultKernelState.eventContracts.get(type)

/** Registered event-contract types — used for assembly completeness checks (every event has a contract) */
export const allEventContractTypes = (): string[] => [...defaultKernelState.eventContracts.keys()]

/** Event payload format versions — domain-managed, independent of command versions. Absent = 1.
 * Recorded on the event envelope by engines with the operation-ledger capability. */
export function registerEventVersions(versions: Record<string, number>): void {
  assertOpenFor(defaultKernelState, 'registerEventVersions')
  for (const [type, version] of Object.entries(versions)) {
    if (!Number.isInteger(version) || version < 1) throw new Error(`Event version must be a positive integer: ${type} → ${version}`)
    if (defaultKernelState.eventVersions.has(type)) throw new Error(`Event version registered twice: ${type}`)
    defaultKernelState.eventVersions.set(type, version)
  }
}

export const eventVersionOf = (type: string): number | undefined => defaultKernelState.eventVersions.get(type)
/** All registered event versions — a fresh record (catalog fingerprint input) */
export const allEventVersions = (): Record<string, number> => Object.fromEntries([...defaultKernelState.eventVersions.entries()])

/**
 * Event translations — how a payload of an older version is read in the present shape. Per event type, one step per version;
 * the key is the version the function READS:
 *
 *   registerEventVersions({ 'client.created': 3 })
 *   registerEventTranslations({ 'client.created': { 1: (payload) => payloadOfVersion2, 2: (payload) => payloadOfVersion3 } })
 *
 * Wherever the kernel hands out the payload of a recorded event, it runs the steps from the recorded version on
 * (event-translations.ts). The ledger keeps the row as it was written. The seal wants every step from 1 to the present version,
 * and no other.
 */
export function registerEventTranslations(translations: Record<string, Record<number, EventTranslation>>): void {
  assertOpenFor(defaultKernelState, 'registerEventTranslations')
  for (const [type, steps] of Object.entries(translations)) {
    if (defaultKernelState.eventTranslations.has(type)) throw new Error(`Event translations registered twice: ${type} — register all steps of one event type together`)
    const entries = Object.entries(steps)
    if (entries.length === 0) throw new Error(`Event translations hold no step: ${type} — e.g. { 1: (payload) => ({ … }) }`)
    for (const [from, step] of entries) {
      if (!/^[1-9]\d*$/.test(from)) throw new Error(`Event translations are named by the version they read, a positive integer: ${type} → '${from}'`)
      if (typeof step !== 'function') throw new Error(`An event translation must be a function: ${type} → ${from}`)
      if (Object.prototype.toString.call(step) === '[object AsyncFunction]')
        throw new Error(`An event translation cannot be async: ${type} → ${from} — it is a function of the payload alone, with nothing to wait for`)
    }
    defaultKernelState.eventTranslations.set(type, frozenCopyOf({ ...steps }))
  }
}

/** The versions of an event type that have a step to the next one, ascending */
export const eventTranslationStepsOf = (type: string): number[] =>
  Object.keys(defaultKernelState.eventTranslations.get(type) ?? {}).map(Number).sort((a, b) => a - b)

// ===== error codes =====

/**
 * Error-code registry — the dictionary of stable refusal identifiers (code). The kernel seeds the common
 * codes (gate.*) at creation and the domain registers its business codes via registerErrorCodes. Codes stay
 * stable while sentences (reason) change; the catalog's errorCodes dictionary and per-command errors derive
 * from here. A refusal carrying an unregistered code still stands (no double refusal) — only an audit trace is left.
 */
export function registerErrorCodes(codes: Record<string, ErrorCodeDefinition>): void {
  assertOpenFor(defaultKernelState, 'registerErrorCodes')
  for (const [code, def] of Object.entries(codes)) {
    if (defaultKernelState.errorCodes.has(code)) throw new Error(`Error code registered twice: ${code}`)
    defaultKernelState.errorCodes.set(code, frozenCopyOf({ ...def }))
  }
}

export const errorCodeOf = (code: string): ErrorCodeDefinition | undefined => defaultKernelState.errorCodes.get(code)

/** The full registered error-code dictionary — published by the catalog (REST·MCP, same source).
 * A fresh outer record of the frozen definitions */
export const allErrorCodes = (): Record<string, ErrorCodeDefinition> =>
  Object.fromEntries([...defaultKernelState.errorCodes.entries()])

// ===== undo =====

/** Undo-policy registration — one policy per event type, both kinds explicit: 'supported' names the
 * handler that plans the compensation, 'unavailable' carries a stable code and a concrete reason the
 * catalog publishes as-is. The kernel never guesses a reversal from payload field names — what is not
 * declared supported is unavailable. Handler references resolve at the seal (registration order free). */
export function registerUndoPolicies(policies: Record<string, EventUndoPolicy>): void {
  assertOpenFor(defaultKernelState, 'registerUndoPolicies')
  for (const [type, policy] of Object.entries(policies)) {
    if (defaultKernelState.undoPolicies.has(type)) throw new Error(`Undo policy registered twice: ${type}`)
    if (policy.kind === 'supported') {
      if (!policy.handlerId) throw new Error(`A supported undo policy needs a handlerId: ${type}`)
    } else if (policy.kind === 'unavailable') {
      if (!policy.code?.trim() || !policy.reason?.trim())
        throw new Error(`An unavailable undo policy needs a stable code and a concrete reason: ${type}`)
      if (policy.category !== undefined && !(UNDO_UNAVAILABLE_CATEGORIES as readonly string[]).includes(policy.category))
        throw new Error(`Unknown unavailable-undo category for ${type}: '${String(policy.category)}' — one of ${UNDO_UNAVAILABLE_CATEGORIES.join('·')}`)
    } else {
      throw new Error(`Unknown undo policy kind for ${type}: ${String((policy as { kind?: string }).kind)}`)
    }
    defaultKernelState.undoPolicies.set(type, frozenCopyOf({ ...policy }) as EventUndoPolicy)
  }
}

/** Undo-handler registration — the domain's compensation planner. `compensationCommand` names the
 * one registered command the handler plans with (existence is resolved at the seal — registration
 * order is free). plan() is read-only and runs inside one consistent read snapshot (preview) or
 * inside the execution transaction (execute). */
export function registerUndoHandler(handler: UndoHandler): void {
  assertOpenFor(defaultKernelState, `registerUndoHandler ${handler.id}`)
  if (!handler.id?.trim() || !handler.version?.trim() || typeof handler.plan !== 'function')
    throw new Error('An undo handler needs id, version and a plan function')
  if (!handler.compensationCommand?.trim())
    throw new Error(`An undo handler needs compensationCommand — the registered command it plans with: ${handler.id}`)
  if (defaultKernelState.undoHandlers.has(handler.id)) throw new Error(`Undo handler registered twice: ${handler.id}`)
  defaultKernelState.undoHandlers.set(handler.id, frozenCopyOf({ ...handler }) as UndoHandler)
}

/** The app-wide default origin-read gate — one registration serves every undo policy that declares
 * no mayRead of its own (a policy-level hook wins where present). Undo answers never read without a
 * decision: policies without mayRead AND no default gate fail the boot. The kernel does not interpret
 * read scopes — the gate is the app's business judgment. */
export function registerUndoReadGate(gate: UndoMayRead): void {
  assertOpenFor(defaultKernelState, 'registerUndoReadGate')
  if (defaultKernelState.undoReadGate) throw new Error('The default undo read gate is registered twice — one gate per assembly')
  if (typeof gate !== 'function') throw new Error('The default undo read gate must be a function')
  defaultKernelState.undoReadGate = gate
}

export const undoPolicyOf = (type: string): EventUndoPolicy | undefined => defaultKernelState.undoPolicies.get(type)
export const undoHandlerOf = (id: string): UndoHandler | undefined => defaultKernelState.undoHandlers.get(id)
/** The registered default origin-read gate, when one exists — policies without their own mayRead fall back to it */
export const undoReadGateOf = (): UndoMayRead | undefined => defaultKernelState.undoReadGate ?? undefined
/** All registered undo policies — a fresh record, published by the catalog document */
export const allUndoPolicies = (): Record<string, EventUndoPolicy> => Object.fromEntries([...defaultKernelState.undoPolicies.entries()])

// ===== catalog release =====

/** Registers the served catalog release declaration — the app-declared compatibility version plus the
 * change list of this release (what catalogChanges serves and the release validator checks). */
export function registerCatalogRelease(release: CatalogRelease): void {
  assertOpenFor(defaultKernelState, 'registerCatalogRelease')
  assertUnset(defaultKernelState.catalogRelease, 'registerCatalogRelease')
  if (!release.catalogVersion?.trim() || !SEMVER_RE.test(release.catalogVersion))
    throw new Error(`catalogRelease.catalogVersion must be semver: ${String(release.catalogVersion)}`)
  defaultKernelState.catalogRelease = frozenCopyOf({ ...release })
}
