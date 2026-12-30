/**
 * The gate's checks — each stage as one function over one definition and one input. Single commands,
 * batch items and undo compensations all call these; there is no second implementation of a stage.
 *
 * WHEN a check runs is the caller's sequence (gate.ts·undo-plan.ts·undo.ts). WHAT it judges is here:
 *
 *   once per request, before the transaction   quickPermissionCheck (2 delegation · 3 role and session) ·
 *                                              checkContract · validateStatic (2 delegation · 3 policy · 4 schema)
 *   inside the write transaction               reauthorize (2·3 again, against the live identity) ·
 *                                              validateDynamic (5 precondition · 6 invariants · 7 transition)
 *
 * Stage 1 (identify) happens in the surface before entry; stages 8·9 are execution-core.ts.
 *
 * Internal module: not exported through index.ts.
 */
import { commandRevisionOf, PROTOCOL_VERSION } from './catalog.js'
import { issueText } from './contract-marks.js'
import { isZodError } from './contract-shape.js'
import { toGateError } from './gate-results.js'
import { atStage, isForbiddenWrite } from './hook-mark.js'
import {
  assertAssuranceAllows,
  assertLiveRoleAllows,
  delegationAllowsRecorded,
  executingIdentityOf,
  judgedIdentityOf,
  policyRefusalGateError,
} from './permissions.js'
import { policyRefusalFor } from './policy.js'
import { transitionRulesOf } from './registry.js'
import { checkedHook } from './table-check.js'
import { GateError, type CommandDefinition, type ContractMeta, type Identity } from './types.js'
import { delegationScopeEntries, roleAllowsCommand } from './visibility.js'

// ===== the contract =====

/** The contract check — the write is refused before execution when the caller's contract view is
 * stale. The revision match is exact: within one MAJOR, description·warning·behavior changes must be
 * re-confirmed too. Only THIS command's revision matters — other commands changing never refuses here
 * (their revisions did not move). */
export function checkContract(def: CommandDefinition<any>, contract: ContractMeta | undefined, malformed: boolean): void {
  if (malformed || !contract)
    throw new GateError(
      4,
      'schema',
      'This kernel requires the command contract — send contract:{commandVersion,commandRevision,protocolVersion} beside the business input (read them from the catalog)',
      { code: 'gate.contract_required' },
    )
  const diffs: string[] = []
  if (contract.commandVersion !== (def.version ?? ''))
    diffs.push(`commandVersion ${contract.commandVersion} → ${def.version ?? '(undeclared)'}`)
  if (contract.commandRevision !== (commandRevisionOf(def.name) ?? '')) diffs.push('commandRevision changed')
  if (contract.protocolVersion !== PROTOCOL_VERSION) diffs.push(`protocolVersion ${contract.protocolVersion} → ${PROTOCOL_VERSION}`)
  if (diffs.length > 0)
    throw new GateError(
      4,
      'schema',
      `The command contract changed since this request was built (${diffs.join(', ')}) — read the catalog status and what changed, re-learn the fields, then resend with the current contract`,
      { code: 'gate.contract_changed', recovery: { action: 'refresh' } },
    )
}

// ===== stages 2~4 — static: once per request, independent of state changes =====

/** The business target a permission check judges (undefined for scope:'none'). targetOf is promised the
 * PARSED input. Where only the raw one exists — the schema failed, or has not run yet — the extractor may
 * meet a shape it was never promised (a missing nested object): that reads as "no target", so the schema
 * refusal that follows is what the caller gets. A write through `db` is a defect whatever the shape. On a parsed input a throwing extractor is a domain defect
 * and surfaces as one. */
function targetIdOf(def: CommandDefinition<any>, input: unknown, shape: 'parsed' | 'raw'): string | undefined {
  if (def.scope === 'none') return undefined
  try {
    return def.targetOf?.(input as any)
  } catch (err) {
    if (shape === 'parsed' || isForbiddenWrite(err)) throw err
    return undefined
  }
}

/** Delegation scope check — the acting radius of an agent token (stage 2).
 * Scope syntax (kernel contract): '*' | 'commandName' | 'commandName:target' — what a target refers to is
 * defined by the app policy. Target restrictions reflect only 'entries attached to this command', so target
 * ranges of other commands never mix in (G-05). Entry selection and target logic are shared with the catalog
 * visibility derivation and the verdict on recorded material (permissions.ts) — one predicate, no drift. */
async function assertDelegationAllows(def: CommandDefinition<any>, name: string, targetId: string | undefined, identity: Identity, prefix: string): Promise<void> {
  if (identity.delegation && !(await delegationAllowsRecorded(identity.delegation, name, def.scope, targetId)))
    throw new GateError(2, 'delegation', `${prefix} — this token's scopes: ${identity.delegation.scopes.join(', ')}`, {
      code: 'gate.delegation_denied',
    })
}

/** The role predicate is shared with the catalog visibility derivation (visibility.ts) */
function assertRoleAllows(def: CommandDefinition<any>, identity: Identity): void {
  if (!roleAllowsCommand(def, identity.role))
    throw new GateError(3, 'policy', `Only roles [${def.allowedRoles.join('/')}] may run this command (current role: ${identity.role})`, {
      code: 'gate.role_denied',
    })
}

/** Static checks (2~4) — once per request, and must pass before replay of retries. A compensation passes
 * the identical checks (no bypass lane). Answers the schema-parsed input. */
export async function validateStatic(def: CommandDefinition<any>, name: string, rawInput: unknown, identity: Identity): Promise<any> {
  // 4 schema is parsed first so permission decisions (2~3) read the *normalized* input — targetOf promises the
  // parsed shape, and normalization (trim·default·transform) must not split what policy approved from what runs.
  // Stage precedence is unchanged: a parse failure is held back and surfaces as stage 4 only after 2~3 passed
  // (until then the raw value stands in for target extraction).
  let parsed: any
  let schemaFailure: unknown
  try {
    parsed = def.input.parse(rawInput)
  } catch (err) {
    schemaFailure = err
  }
  const targetId = schemaFailure === undefined ? targetIdOf(def, parsed, 'parsed') : targetIdOf(def, rawInput, 'raw')

  // 2 delegation — agent (act) tokens move only inside the intersection of delegation scopes (command × target)
  await assertDelegationAllows(def, name, targetId, identity, 'Out of delegation scope')

  // 3 policy: role × scope — business interpretation of scope (hierarchy·inheritance included) is left to the app policy (S-01)
  assertRoleAllows(def, identity)
  // session assurance — the declared requirement against the session this request arrived on (the
  // surface filled identity.session; the kernel tests membership only)
  assertAssuranceAllows(def, identity)
  if (def.scope !== 'none') {
    const refusal = await policyRefusalFor(identity, def.scope, targetId)
    if (refusal) throw policyRefusalGateError(refusal, '', { carryRecovery: true })
  }

  // 4 schema — the held-back parse failure (ZodError → contract refusal; anything else propagates as-is)
  if (schemaFailure !== undefined) {
    if (isZodError(schemaFailure)) throw new GateError(4, 'schema', issueText(def.input, schemaFailure), { code: 'gate.schema_invalid' })
    throw schemaFailure
  }
  return parsed
}

/** Permission precheck without schema parsing — runs before the contract is compared, with a requestKey and without: an
 * identity that may not run the command is told that first, in the published stage order, and not which contract is current. The
 * delegation target is read off the raw body (a plain field read in practice). A body it cannot be read from may be written for
 * an older contract, so a delegation limited to targets is then judged by its entries alone, and validateStatic judges the target.
 * The app-policy scope check (parsed-input dependent) is left to validateStatic too. */
export async function quickPermissionCheck(def: CommandDefinition<any>, name: string, input: unknown, identity: Identity): Promise<void> {
  const targetId = targetIdOf(def, input, 'raw')
  const targetUnread = def.scope !== 'none' && targetId === undefined
  if (!targetUnread || !identity.delegation || delegationScopeEntries(identity.delegation.scopes, name).length === 0)
    await assertDelegationAllows(def, name, targetId, identity, 'Out of delegation scope')
  assertRoleAllows(def, identity)
  assertAssuranceAllows(def, identity)
}

// ===== inside the transaction — live permissions, then stages 5~7 =====

/**
 * Execution-time permission recheck — refuses just before execution when user status·role·delegation·business scope
 * changed after the request started (token verification·static checks). In a batch, an earlier command that changes
 * scope state (e.g. an assignment) is also caught here. The account is asked for again through the identity source and the
 * delegation read again from its table; business interpretation of scope still belongs to the app policy. targetOf sees the schema-parsed
 * input — the same normalized value the static checks and execution act on. Returns the identity the execution goes on
 * with, hooks and audit alike: account, role, delegation and assignment scopes of now, the session of the request.
 */
export async function reauthorize(def: CommandDefinition<any>, name: string, input: any, identity: Identity): Promise<Identity> {
  const current = await executingIdentityOf(identity)
  const targetId = targetIdOf(def, input, 'parsed')
  // 2 delegation — re-decides with the scopes of the currently valid delegation
  await assertDelegationAllows(def, name, targetId, current, 'Delegation recheck failed at execution time')
  // 3 role·scope. Role predicate shared with visibility.ts
  assertLiveRoleAllows(def, current.role, `Role recheck failed at execution time — allowed: [${def.allowedRoles.join('/')}] (current: ${current.role})`)
  // (session assurance is not re-read here: it is the request's own attribute, carried unchanged by
  // currentIdentityOf, and was judged in the static checks — there is no newer value to consult)
  // the assignment scopes are computed here, once: the policy judges them and the hooks receive them. A command without a
  // scope has nothing to judge, but its hooks read identity.scopes all the same
  const judged = await judgedIdentityOf(current)
  if (def.scope !== 'none') {
    const refusal = await policyRefusalFor(judged, def.scope, targetId)
    if (refusal) throw policyRefusalGateError(refusal, 'Scope recheck failed at execution time — ', { carryRecovery: true })
  }
  return judged
}

/**
 * Dynamic checks (5~7) — depend on current state, so they run just before execution.
 * In a batch, when an earlier command changes state, later commands are re-checked against the changed state (bank-balance analogy).
 * Answers where the transition table lets this run end (undefined for a command without a transition) — runCommand
 * holds the run to it.
 */
export async function validateDynamic(def: CommandDefinition<any>, input: any, identity: Identity): Promise<TransitionPromise | undefined> {
  // 5 preconditions
  try {
    await atStage(5, () => checkedHook(() => def.precondition?.(input)))
  } catch (err) {
    throw toGateError(err, 5, 'precondition', def.name)
  }
  // 6 invariants
  try {
    await atStage(6, () => checkedHook(() => def.invariants?.(input, identity)))
  } catch (err) {
    throw toGateError(err, 6, 'invariant', def.name)
  }
  // 7 state transition — enforced against the registry's transition table. An unregistered table is a refusal (no silent pass)
  if (!def.transition) return undefined
  const { machine, command, current, target } = def.transition
  const { status } = await atStage(7, () => checkedHook(() => current(input)))
  const legal = transitionRulesOf(machine).filter((r) => r.command === command && r.from === status).map((r) => r.to)
  if (legal.length === 0)
    throw new GateError(7, 'transition', `This command cannot run from current status '${status}'`, { code: 'gate.transition_denied' })
  const wanted = atStage(7, () => target?.(input))
  if (wanted === undefined) return { from: status, to: legal }
  if (!legal.includes(wanted))
    throw new GateError(7, 'transition', `'${wanted}' is not a valid target from status '${status}' (valid: ${legal.join(', ')})`, {
      code: 'gate.transition_denied',
    })
  return { from: status, to: [wanted] }
}

/** What stage 7 allowed: the status the run starts from and those it may end in */
export interface TransitionPromise {
  from: string
  to: readonly string[]
}

/** The other half of stage 7, after the projections and inside the same transaction: the table is published, and callers
 * plan with it, so a run that ended elsewhere is a defect of the command and does not commit. The result is
 * handed to `current` because a creating command has no other way to find what it just made. */
export async function assertTransitionHappened(def: CommandDefinition<any>, input: any, result: unknown, promised: TransitionPromise): Promise<void> {
  const mismatch = (what: string) =>
    new GateError(
      8,
      'execute',
      `${def.name} ${what}, but from '${promised.from}' the transition table '${def.transition!.machine}' leads to: ${promised.to.join(', ')} — nothing was written (defect in the command or its table)`,
      { code: 'gate.transition_mismatch' },
    )
  let status: string
  try {
    status = (await checkedHook(() => def.transition!.current(input, result))).status
  } catch (err) {
    // the domain's "no such target" would tell the caller to pick another one, about a run that was legal
    if (err instanceof GateError && err.code && !isForbiddenWrite(err)) throw mismatch(`left no status to read (${err.message})`)
    throw err
  }
  if (!promised.to.includes(status)) throw mismatch(`ended in status '${status}'`)
}
