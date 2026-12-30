import { atStage } from './hook-mark.js'
import { GateError, type Identity, type RecoveryAction } from './types.js'
import { assertOpenFor, assertUnset, defaultKernelState } from './state.js'
import { checkedHook } from './table-check.js'

/**
 * App-specific policy contract — the kernel knows no business model (S-01).
 * Business-target interpretation, hierarchy inheritance and scope decisions belong to the app policy;
 * the gate guarantees the registered policy is invoked, then executes or refuses accordingly.
 *
 * Registration is required only when a scope decision is actually needed: the catalog consistency check
 * fails an assembly that registers scope-bearing commands or queries without a policy (authorize·delegationCovers
 * would be unreachable), while an app that declares no scope anywhere assembles with none —
 * scopesFor then contributes an empty scope list (resolveScopes).
 *
 * Read-side helpers some apps also need (a list query's row filter, event target attribution) are app-owned
 * extensions of this interface, not kernel contract — the kernel never invokes them.
 */

/** App-policy scope refusal — a sentence plus a stable code (registered in the domain error-code registry).
 * Returning a plain string makes the kernel stamp the common code (policy.denied) instead */
export interface PolicyRefusal {
  reason: string
  code: string
  recovery?: RecoveryAction
}

export interface AppPolicy {
  /** Compute the identity's access scope — role→scope rules (e.g. managers only cover assigned targets) are app-defined.
   * Async: policies commonly read assignment tables through the storage port */
  scopesFor(role: string, userId: string): Promise<string[]>
  /** Does the identity's assigned scope cover this request's business target? — null to allow, a sentence or sentence+code to refuse (stage 3 of commands and queries).
   * A query call that names no target asks with `targetId` undefined: allow it ("your whole range") or refuse it ("pick one") */
  authorize(identity: Identity, scopeKind: string, targetId: string | undefined): Promise<string | PolicyRefusal | null>
  /** Do the delegation-scope targets (only entries attached to this command or query) cover the request's target? (stage 2) */
  delegationCovers(targetId: string, scopeTargets: string[]): Promise<boolean>
}

/** Register the app policy — the assembly layer calls this once at boot */
export function registerAppPolicy(p: AppPolicy): void {
  assertOpenFor(defaultKernelState, 'registerAppPolicy')
  assertUnset(defaultKernelState.policy, 'registerAppPolicy')
  defaultKernelState.policy = p
}

/** Scope resolution — an unregistered policy contributes no scopes (scope-free apps need no policy) */
export async function resolveScopes(role: string, userId: string): Promise<string[]> {
  const { policy } = defaultKernelState
  return policy ? atStage(3, () => checkedHook(() => policy.scopesFor(role, userId))) : []
}

/** The registered app policy — required the moment a scope decision is needed (scoped commands,
 * delegation targets). The consistency check fails such assemblies at boot; this throw is the defensive
 * backstop, never the first line. */
export function appPolicy(): AppPolicy {
  const p = defaultKernelState.policy
  if (!p)
    throw new GateError(
      3,
      'policy',
      'No app policy registered, so scope cannot be decided — check policy registration in the assembly layer',
      { code: 'policy.unregistered' },
    )
  return p
}

/** The policy's two judgments as the kernel asks for them — each at its stage, so that a policy that breaks the rule for
 * hooks (hook-mark.ts) is refused there. Internal: not exported through index.ts */
export const policyRefusalFor = (identity: Identity, scopeKind: string, targetId: string | undefined): Promise<string | PolicyRefusal | null> =>
  atStage(3, () => checkedHook(() => appPolicy().authorize(identity, scopeKind, targetId)))
export const delegationTargetsCover = (targetId: string, scopeTargets: string[]): Promise<boolean> => atStage(2, () => checkedHook(() => appPolicy().delegationCovers(targetId, scopeTargets)))
