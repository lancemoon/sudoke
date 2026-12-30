/**
 * Assembly completion — the check-then-seal step between "the app registered its contracts" and "the
 * kernel executes". It sits above every registry on purpose: the registries only record what the app
 * declares, and this module judges the whole of it at once (registration order cannot know what comes
 * later). Every execution entry point (executeCommand·executeBatch·executeQuery·the undo calls) and
 * the explicit seal come through completeAssembly — there is no path that seals without the check.
 */
import type { ZodType } from 'zod'
import { attemptLogErrors } from './attempts.js'
import { computeCatalogRevisions } from './catalog.js'
import { unreadableContractErrors } from './contract-check.js'
import { markedPathsOf } from './contract-marks.js'
import { fingerprintShape, readingEachOnce } from './contract-shape.js'
import type { ContractShape } from './contract-tree.js'
import { collectDiagnostics, printDiagnostics } from './diagnostics.js'
import { eventTranslationErrors } from './event-translations.js'
import { identitySourceErrors } from './identity.js'
import { outsideLedgerErrors, projectionTableErrors } from './projection-tables.js'
import { SEMVER_RE } from './releases.js'
import { defaultKernelState, sealFor } from './state.js'
import { tableCheckErrors } from './table-check.js'

/** Where one event contract drops undeclared fields without a word: the paths of its objects that are neither
 * strict (refuse them) nor open on purpose (`z.looseObject`, `.catchall(…)`: record them). Read off the contract
 * tree, so every wrapper, union and list is looked through the way the published contract is. */
function silentObjectsOf(shape: ContractShape | null | undefined, path = ''): string[] {
  if (!shape || typeof shape === 'string') return []
  const under = (inner: ContractShape | null | undefined, step = '') => silentObjectsOf(inner, path + step)
  const field = (name: string) => (path ? `.${name}` : name)
  return [
    ...(shape.object?.unknownKeys === 'strip' && !shape.object.catchall ? [path || '(root)'] : []),
    ...Object.entries(shape.object?.fields ?? {}).flatMap(([name, f]) => under(f.shape, field(name))),
    ...under(shape.object?.catchall, field('*')),
    ...under(shape.array?.shape, '[]'),
    ...(shape.tuple?.items ?? []).flatMap((item, i) => under(item, `[${i}]`)),
    ...under(shape.tuple?.rest, '[]'),
    ...under(shape.record?.value, field('*')),
    ...under(shape.map?.value, field('*')),
    ...under(shape.set, '[]'),
    ...[shape.nullable, shape.optional, shape.nonoptional, shape.readonly, shape.lazy].flatMap((s) => under(s)),
    ...[shape.default?.shape, shape.prefault?.shape, shape.catch?.shape, shape.effects?.shape].flatMap((s) => under(s)),
    ...[shape.pipe?.in, shape.pipe?.out, ...(shape.union ?? []), shape.intersection?.left, shape.intersection?.right].flatMap((s) => under(s)),
  ]
}

/** The event contracts in which `pathsOf` finds something, with the paths: `item.created: owner, lines[]; …`. One list for
 * all of them, in the order of their names: registration order says nothing about an assembly. */
function eventContractsWith(pathsOf: (contract: ZodType) => string[]): string {
  const PATHS_SHOWN = 5 // a recursive contract repeats itself at every depth
  return [...defaultKernelState.eventContracts]
    .map(([type, contract]) => [type, [...new Set(pathsOf(contract))]] as const)
    .filter(([, paths]) => paths.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([type, paths]) => `${type}: ${[...paths.slice(0, PATHS_SHOWN), ...(paths.length > PATHS_SHOWN ? ['…'] : [])].join(', ')}`)
    .join('; ')
}

/** An event is read by every replay and every reader, and stays in each backup, so a secret must never get into one. A personal mark is welcome: it says which fields of
 * the event are about a person */
function secretEventContractErrors(): string[] {
  const found = eventContractsWith((contract) => markedPathsOf(contract).secret)
  if (!found) return []
  return [
    `Event contracts hold fields marked secret: [${found}] — an event is handed to every projection rule and every reader of the ledger, and a secret in it would be in each backup. Keep the value in a table outside the ledger (outsideTables, written through outsideLedger) and put only a reference to it into the event`,
  ]
}

/** An undeclared field of an event is not recorded, and a contract that neither refuses nor admits it lets that
 * happen in silence: the command believes it recorded something, and the projection rule reads `undefined`. */
function silentEventContractErrors(): string[] {
  const found = eventContractsWith((contract) => silentObjectsOf(fingerprintShape(contract)))
  if (!found) return []
  return [
    `Event contracts drop undeclared fields without a word: [${found}] — make each of these objects strict (.strict() or z.strictObject(…)), so that a stray field is refused, or z.looseObject(…), to record it on purpose`,
  ]
}

/**
 * Catalog consistency check — called after app assembly to find contradictions between
 * transition tables (descriptions) and commands (execution permissions). A table's roles are
 * catalog-exposed descriptions, so they must not claim more than allowedRoles; registration order
 * cannot know command order, so everything is cross-checked here at once.
 * An empty array means consistent — the list of contradictions is returned so the assembly layer can fail the boot.
 */
export function catalogConsistencyErrors(): string[] {
  const s = defaultKernelState
  const errors: string[] = []
  for (const [machine, rules] of s.machines) {
    for (const rule of rules) {
      const def = s.commands.get(rule.command)
      if (!def) {
        errors.push(`Transition table references an unregistered command: ${machine} → '${rule.command}'`)
        continue
      }
      if (def.transition && (def.transition.machine !== machine || def.transition.command !== rule.command))
        errors.push(
          `Transition table and command transition declaration disagree: ${machine}/${rule.command} ↔ ${def.name}'s ${def.transition.machine}/${def.transition.command}`,
        )
      const overstated = rule.roles.filter((r) => !def.allowedRoles.includes(r))
      if (overstated.length)
        errors.push(
          `Transition table roles exceed execution permissions: ${machine}/${rule.command} — roles beyond execution permission [${overstated.join(', ')}] (execution permission: [${def.allowedRoles.join('/')}])`,
        )
    }
  }
  // Command self-containment checks — so the catalog never lies to agents (description·example·scope pairing)
  for (const def of s.commands.values()) {
    if (!def.description || def.description.trim().length === 0)
      errors.push(`Command description is empty: ${def.name} — the baseline of a self-describing catalog`)
    if (!def.example)
      errors.push(`Missing usage example: ${def.name} — the catalog carries a real call; set example to one concrete invocation, e.g. example: 'POST /api/commands/${def.name} {"field":"value"}'`)
    if (def.scope !== 'none' && typeof def.targetOf !== 'function')
      errors.push(`Command with scope '${def.scope}' has no targetOf: ${def.name} — delegation·policy checks cannot find the target`)
    // Declared business error codes must exist in the registry — otherwise the catalog promises something it does not have
    for (const code of def.errors ?? [])
      if (!s.errorCodes.has(code)) errors.push(`Command declares an unregistered error code: ${def.name} → '${code}'`)
    // A command declaring a transition must have at least one of its own rules in that machine — otherwise stage 7 always refuses
    if (!def.transition) continue
    const rules = s.machines.get(def.transition.machine)
    if (!rules)
      errors.push(`Command references an unregistered transition machine: ${def.name} → '${def.transition.machine}'`)
    else if (!rules.some((r) => r.command === def.transition!.command))
      errors.push(`Transition machine has no rule for this command: ${def.name} → '${def.transition.machine}' (stage 7 always refuses)`)
  }
  // The same pairing for queries. A row check without a scope would never run: there is no scope kind to ask about
  for (const q of s.queries.values()) {
    const scope = q.scope ?? 'none'
    if (scope !== 'none' && typeof q.targetOf !== 'function')
      errors.push(`Query with scope '${scope}' has no targetOf: ${q.name} — delegation·policy checks cannot find the target`)
    if (scope === 'none' && q.targetOfRow) errors.push(`Query declares targetOfRow without a scope: ${q.name} — its rows would never be checked`)
    if (q.rowsOf && !q.targetOfRow) errors.push(`Query declares rowsOf without targetOfRow: ${q.name} — nothing would look at the rows`)
  }
  // Scoped commands and queries need the app policy — authorize·delegationCovers are invoked for them, so an assembly
  // registering them without a policy promises scope protection it cannot deliver. Scope-free apps legitimately
  // assemble with no policy.
  if (!s.policy) {
    const scoped = [...s.commands.values()].filter((d) => d.scope !== 'none').map((d) => d.name)
    if (scoped.length > 0)
      errors.push(`Commands with a scope require a registered app policy (registerAppPolicy): [${scoped.join(', ')}]`)
    const scopedQueries = [...s.queries.values()].filter((q) => (q.scope ?? 'none') !== 'none').map((q) => q.name)
    if (scopedQueries.length > 0)
      errors.push(`Queries with a scope require a registered app policy (registerAppPolicy): [${scopedQueries.join(', ')}]`)
  }
  // Undo declarations must resolve — both modes. What is declared must exist; the catalog must not lie.
  for (const [type, policy] of s.undoPolicies) {
    if (!s.eventContracts.has(type)) errors.push(`Undo policy references an unregistered event type: ${type}`)
    if (policy.kind === 'supported' && !s.undoHandlers.has(policy.handlerId))
      errors.push(`Undo policy references an unregistered handler: ${type} → '${policy.handlerId}'`)
    if (policy.kind === 'unavailable' && !s.errorCodes.has(policy.code))
      errors.push(`Unavailable undo policy references an unregistered error code: ${type} → '${policy.code}'`)
  }
  for (const id of s.undoHandlers.keys())
    if (![...s.undoPolicies.values()].some((p) => p.kind === 'supported' && p.handlerId === id))
      errors.push(`Undo handler is referenced by no policy: ${id} — a dead registration is a defect`)
  for (const type of s.eventVersions.keys())
    if (!s.eventContracts.has(type)) errors.push(`Event version references an unregistered event type: ${type}`)
  errors.push(...eventTranslationErrors())
  for (const type of s.undoFieldTouches.keys())
    if (!s.eventContracts.has(type)) errors.push(`Undo field-touch declaration references an unregistered event type: ${type}`)
  errors.push(...unreadableContractErrors(), ...silentEventContractErrors(), ...secretEventContractErrors())
  // the contract regime — undo coverage, declared versions, storage capability. Failing here
  // fails the boot (completeAssembly) — never a partial feature that quietly does less.
  {
    const missingPolicies = [...s.eventContracts.keys()].filter((t) => !s.undoPolicies.has(t))
    if (missingPolicies.length > 0)
      errors.push(`an undo policy is required for every registered event type — missing: [${missingPolicies.join(', ')}]`)
    const badVersions = [...s.commands.values()].filter((d) => d.version !== undefined && !SEMVER_RE.test(d.version)).map((d) => d.name)
    if (badVersions.length > 0) errors.push(`valid semver command versions are required: [${badVersions.join(', ')}]`)
    const versionless = [...s.commands.values()].filter((d) => d.version === undefined).map((d) => d.name)
    if (versionless.length > 0)
      errors.push(`a declared version is required on every command — missing: [${versionless.join(', ')}]`)
    const versionlessQueries = [...s.queries.values()].filter((q) => q.version === undefined).map((q) => q.name)
    if (versionlessQueries.length > 0)
      errors.push(`a declared version is required on every query — missing: [${versionlessQueries.join(', ')}]`)
    const badQueryVersions = [...s.queries.values()].filter((q) => q.version !== undefined && !SEMVER_RE.test(q.version)).map((q) => q.name)
    if (badQueryVersions.length > 0)
      errors.push(`valid semver query versions are required: [${badQueryVersions.join(', ')}]`)
    // (the release catalogVersion is semver-checked at registration time — no duplicate check here)
    // the DECLARED compensation command must exist — the kernel checks plan-entry rights against it
    // before the planner runs, so a dangling declaration would break every preview of this handler
    const unregisteredCompensations = [...s.undoHandlers.values()]
      .filter((h) => !s.commands.has(h.compensationCommand))
      .map((h) => `${h.id} → '${h.compensationCommand}'`)
    if (unregisteredCompensations.length > 0)
      errors.push(`an undo handler's compensationCommand must be a registered command — dangling: [${unregisteredCompensations.join(', ')}]`)
    // the OPERATION-level read gate is a declared decision too — unavailable and mixed branches answer
    // operation facts, so every policy (not only supported handlers) must state who may read them:
    // its own mayRead hook, or the app-wide default gate registered once (registerUndoReadGate)
    const readless = [...s.undoPolicies.entries()].filter(([, p]) => typeof p.mayRead !== 'function').map(([t]) => t)
    if (readless.length > 0 && !s.undoReadGate)
      errors.push(
        `every undo policy needs a mayRead hook (or the app-wide default gate — registerUndoReadGate) — origin-read rights are a declared decision, never a default allow — missing: [${readless.join(', ')}]`,
      )
    // an event type the projector has no rule for can never be written: the first command that emits it
    // fails while executing. Judged once a projector is registered — apps may ask for the errors before that
    if (s.projector) {
      const ruleless = [...s.eventContracts.keys()].filter((t) => !s.projector!.rules.has(t))
      if (ruleless.length > 0)
        errors.push(
          `every registered event type needs a projection rule — the first event of that type would fail its command (when no read table changes, register an empty rule with writes: []) — missing: [${ruleless.join(', ')}]`,
        )
    }
    if (!s.storage?.operationLedger)
      errors.push('the registered storage engine does not provide the operation-ledger capability — the kernel requires it')
    errors.push(...attemptLogErrors(s.storage?.attemptLog))
    // the three table lists, what the rules declare and the engine that will resolve the names, against each other
    errors.push(...projectionTableErrors(), ...outsideLedgerErrors(), ...tableCheckErrors())
  }
  return errors
}

/** Completes an unsealed assembly — every execution entry point (executeCommand·executeBatch·executeQuery)
 * and the explicit seal (sealRegistries) come through here: the catalog consistency check runs, then the
 * registries seal. Contradictions are an assembly defect — a process-level error, not a refusal — so they
 * surface at boot no matter which path fires first. Sealing without the check exists only as this
 * function's internal last step (sealFor); there is no public unchecked seal. Both entry paths are
 * idempotent. */
export function completeAssembly(): void {
  if (!defaultKernelState.sealed) readingEachOnce(checkAndSeal)
}

function checkAndSeal(): void {
  const errors = catalogConsistencyErrors()
  // the seal is the last moment a projector or an identity source can arrive, so only here is the absence of one an error: without a
  // projector every command that emits an event would fail while executing, without a source nobody could call it
  if (!defaultKernelState.projector && defaultKernelState.eventContracts.size > 0)
    errors.push('event types are registered, but no projector (registerAppProjector) — no command could write them')
  errors.push(...identitySourceErrors())
  if (errors.length > 0)
    throw new Error(`Catalog inconsistencies — assembly defect, execution refused: ${errors.join(' / ')}`)
  const diagnostics = collectDiagnostics()
  printDiagnostics(diagnostics)
  // Content revisions are computed once, over the sealed content — registration order no longer matters
  // here, and the same content yields the same revision on every boot (nothing time- or path-derived).
  defaultKernelState.revisions = computeCatalogRevisions()
  defaultKernelState.diagnostics = diagnostics
  sealFor(defaultKernelState)
}

/** Seals the kernel — the explicit seal runs the SAME catalog consistency check as the first execution:
 * a contradictory assembly fails here as a process error, a consistent one seals. Idempotent — calling on
 * an already-sealed kernel is a no-op. (Delegates to completeAssembly — the check-then-seal logic lives in
 * exactly one place; there is no public path that seals without the check. Lives beside completeAssembly,
 * not in state.ts, so the state module stays a value-free bottom of the module graph.) */
export function sealRegistries(): void {
  completeAssembly()
}
