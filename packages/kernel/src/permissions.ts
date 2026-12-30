/**
 * Shared permission judgments — the primitive decisions every authorization site repeats:
 * re-reading the live identity (inactive accounts are refused everywhere), the judged identity
 * with CURRENT assignment scopes, delegation coverage over RECORDED material, the unprovable-
 * rights refusal and the policy refusal→GateError mapping.
 *
 * What deliberately stays OUT of here: the path differences. Each caller states WHEN it judges
 * (fresh execution vs replay of a stored result) and WHAT material it holds (the schema-parsed
 * current input vs the recorded rights·target) — those decisions live at the call sites, never
 * hidden behind a shared default.
 *
 * Internal module: not exported through index.ts.
 */
import { currentIdentityOf } from './identity.js'
import { delegationTargetsCover, resolveScopes, type PolicyRefusal } from './policy.js'
import { assuranceAllows, delegationScopeEntries, roleAllowsCommand, targetsOfEntries } from './visibility.js'
import { GateError, type CommandDefinition, type Identity } from './types.js'

/** Re-reads the live identity; a caller whose account went inactive gets the caller's exact refusal
 * (the messages differ by moment — execution, replay — so the refusal is passed in, not defaulted) */
export async function liveIdentityOf(identity: Identity, refuseInactive: () => GateError): Promise<Identity> {
  const current = await currentIdentityOf(identity)
  if (!current) throw refuseInactive()
  return current
}

/** The caller of a write, re-read at the moment it runs. One refusal for a command, a batch item and an undo: an agent
 * whose delegation is gone is told so (its owner has to delegate again), a person whose account is inactive has to sign in. */
export function executingIdentityOf(identity: Identity): Promise<Identity> {
  return liveIdentityOf(identity, () =>
    identity.delegation
      ? new GateError(2, 'delegation', 'Delegation is invalid at execution time — revoked, expired, not owned by this account, or the delegating account is inactive', {
          code: 'gate.delegation_denied',
        })
      : new GateError(3, 'policy', 'User is inactive at execution time — log in again', { code: 'auth.relogin_required' }),
  )
}

/** The current account with RE-COMPUTED assignment scopes (currentIdentityOf leaves the ones the request arrived with).
 * A verdict — an execution's scope recheck or a redelivery's re-proof — is judged with it, so an assignment revoked
 * mid-request refuses exactly as a new request would be refused; and what an execution hands to its hooks is the same
 * identity, so that code reading `identity.scopes` acts on the range that was approved. */
export async function judgedIdentityOf(current: Identity): Promise<Identity> {
  // resolveScopes, not appPolicy(): a policy-free assembly (every command scope:'none') is a supported
  // shape and contributes no scopes — demanding the policy here refused every redelivery in such an
  // app as policy.unregistered. Where a scope DECISION is actually needed, the caller still reaches
  // appPolicy().authorize and gets that refusal there.
  return { ...current, scopes: await resolveScopes(current.role, current.userId) }
}

/** Whether a still-valid delegation still covers a RECORDED command×scope×target — the range is
 * judged on the recorded material (never a fresh targetOf over a past input); narrowing a
 * delegation refuses later replays of results it produced. */
export async function delegationAllowsRecorded(
  del: NonNullable<Identity['delegation']>,
  commandName: string,
  scope: string,
  target: string | undefined,
): Promise<boolean> {
  const entries = delegationScopeEntries(del.scopes, commandName)
  if (entries.length === 0) return false
  const targets = targetsOfEntries(entries)
  if (!targets) return true
  if (scope === 'none' || target === undefined) return false
  return await delegationTargetsCover(target, targets)
}

/** Delegation coverage refusal over recorded material — the stage is the caller's (2 at the
 * delegation gate of a fresh pass, 3 inside a replay verdict); the sentence is the same one. */
export function assertRecordedDelegationCovers(
  delegation: NonNullable<Identity['delegation']>,
  commandName: string,
  scope: string,
  target: string | undefined,
  stage: 2 | 3,
): Promise<void> {
  return delegationAllowsRecorded(delegation, commandName, scope, target).then((ok) => {
    if (!ok) throw new GateError(stage, 'delegation', 'The current delegation no longer covers this command and target', { code: 'gate.delegation_denied' })
  })
}

/** Rights material that cannot be re-proven (a row predating rights tracking, a missing recorded
 * target) is REFUSED — never read as "no restriction" */
export function unprovableRefusal(message: string): GateError {
  return new GateError(3, 'policy', message, { code: 'policy.denied' })
}

/** One mapping from the app policy's refusal to a stage-3 GateError — string refusals become
 * policy.denied, object refusals keep their code. `carryRecovery` decides whether the policy's
 * recovery hint travels with the refusal, and the two paths differ ON PURPOSE (review F1): a FRESH
 * execution propagates the policy's guidance (the caller can act on it); a REPLAY verdict does not —
 * a stored result's re-proof keeps the ERROR-CODE definition's default guidance, never the policy's
 * momentary hint, exactly as the pre-refactoring replay paths behaved. */
export function policyRefusalGateError(refusal: string | PolicyRefusal, prefix = '', opts: { carryRecovery?: boolean } = {}): GateError {
  const reason = `${prefix}${typeof refusal === 'string' ? refusal : refusal.reason}`
  if (typeof refusal === 'string') return new GateError(3, 'policy', reason, { code: 'policy.denied' })
  return new GateError(3, 'policy', reason, {
    code: refusal.code,
    ...(opts.carryRecovery && refusal.recovery ? { recovery: { action: refusal.recovery } } : {}),
  })
}

/** Live role grant of a STILL-REGISTERED definition — an unchanged account role can lose the
 * command when the definition narrows allowedRoles; removed commands have no live definition and
 * stay judged on their recorded material only */
export function assertLiveRoleAllows(def: CommandDefinition<any>, role: string, message: string): void {
  if (!roleAllowsCommand(def, role)) throw new GateError(3, 'policy', message, { code: 'gate.role_denied' })
}

/** Session-assurance requirement of a definition against the identity's session (stage 3). The session
 * attributes are the request's own (the kernel cannot re-read them), so this is judged wherever the
 * role grant is judged — fresh execution, the replay-first precheck and every stored-result re-proof:
 * a redelivery is a fresh READ, and a session below the requirement must not read what the command
 * produced. `what` shapes the sentence only. */
export function assertAssuranceAllows(def: { name: string; allowedAssurances?: readonly string[] }, identity: Identity, what = 'This command'): void {
  if (assuranceAllows(def, identity)) return
  throw assuranceRefusal(def.allowedAssurances ?? [], identity, what)
}

/** The stage-3 assurance refusal — the stable code carries the recovery (reauthenticate) */
export function assuranceRefusal(required: readonly string[], identity: Identity, what = 'This command'): GateError {
  const current = identity.session?.assurance
  return new GateError(
    3,
    'policy',
    `${what} requires a session assurance of [${required.join('/')}] (current session: ${current === undefined ? 'none' : `'${current}'`}) — authenticate again at that level, then retry`,
    { code: 'gate.assurance_required' },
  )
}
