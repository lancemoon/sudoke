/**
 * Redelivery — what stands between a stored success and the caller who asks for it again. A resend of a
 * keyed request never re-runs the work, but it is a fresh READ of its outcome: the RECORDED producer
 * material (role·scope·normalized target·session requirement, stored with every result) is re-proved
 * against the CURRENT account, delegation and app policy before the result leaves. One rule for every
 * replay site — the first probe, the probe after the static checks, the settlement of a concurrent
 * retry, removed commands, batch items, undo.
 *
 * Internal module: not exported through index.ts.
 */
import { responseMetaOf } from './catalog.js'
import { refuse, recordAttempt } from './gate-audit.js'
import { toGateError, type ExecutionRefusal, type ExecutionSuccess } from './gate-results.js'
import { asHooks } from './hook-mark.js'
import {
  assertAssuranceAllows,
  assertLiveRoleAllows,
  assertRecordedDelegationCovers,
  assuranceRefusal,
  judgedIdentityOf,
  liveIdentityOf,
  policyRefusalGateError,
  unprovableRefusal,
} from './permissions.js'
import { policyRefusalFor } from './policy.js'
import { lookupCommand } from './registry.js'
import { GateError, type Identity } from './types.js'

/** The recorded rights decide whether the current identity may still see a stored result: the recorded
 * role must still match, the rights material must exist (its absence is unprovable — a row predating
 * rights tracking — never a read of "no restriction"), the current delegation must still cover the
 * recorded command×target, scoped commands are re-authorized by the CURRENT app policy against the
 * recorded normalized target, and a session-assurance requirement recorded with the result must be
 * met by the CURRENT session (a result produced on a strongly authenticated session is not handed to
 * a weaker one; a row without the record was produced under no requirement). Throws a stage-3
 * GateError on refusal. */
async function verifyRecordedRights(name: string, current: Identity, producedBy: unknown): Promise<void> {
  // the assignment scopes (business targets) are RE-COMPUTED for the verdict — currentIdentityOf
  // preserves the request-start scopes, but a redelivery is judged like any fresh read: an assignment
  // revoked mid-request must refuse the replay exactly as it refuses a new request (the same refresh
  // reauthorize applies before execution)
  const judged = await judgedIdentityOf(current)
  const by = producedBy as { role?: string; rights?: { scope: string; target?: string } } | { unknown: true } | undefined
  if (!by || !('role' in by) || by.role !== current.role)
    throw new GateError(
      3,
      'policy',
      `The stored result was produced under a different role (current: '${current.role}') — a redelivery is returned only while the recorded rights still match`,
      { code: 'gate.role_denied' },
    )
  const rights = 'rights' in (by ?? {}) ? (by as { rights?: { scope: string; target?: string; assurances?: string[] } }).rights : undefined
  if (!rights)
    throw unprovableRefusal('The stored result predates rights tracking — the right cannot be re-proven, so the result is refused')
  if (Array.isArray(rights.assurances) && !(current.session?.assurance !== undefined && rights.assurances.includes(current.session.assurance)))
    throw assuranceRefusal(rights.assurances, current, 'The stored result')
  // a still-valid delegation may have been NARROWED: the current command×target range is judged on
  // the recorded material (delegation validity itself was re-read by the caller via currentIdentityOf)
  if (current.delegation) await assertRecordedDelegationCovers(current.delegation, name, rights.scope, rights.target, 3)
  // scoped commands: the CURRENT app policy judges the recorded normalized target with CURRENT scopes
  if (rights.scope !== 'none') {
    if (rights.target === undefined)
      throw unprovableRefusal('The stored result carries no recorded target — the right cannot be re-proven, so the result is refused')
    const refusal = await policyRefusalFor(judged, rights.scope, rights.target)
    // a replay verdict keeps the ERROR-CODE default guidance — the policy's momentary recovery hint
    // never travels with a stored result's re-proof (review F1)
    if (refusal) throw policyRefusalGateError(refusal)
  }
}

/** Re-reads the live identity (inactive accounts never receive stored results), then re-proves the
 * recorded rights of one stored result. */
async function assertReplayRights(name: string, identity: Identity, producedBy: unknown): Promise<void> {
  const current = await liveIdentityOf(identity, () =>
    new GateError(3, 'policy', 'User is inactive at replay time — stored results are not returned to inactive accounts', { code: 'auth.relogin_required' }))
  // a STILL-REGISTERED command's LIVE role grant: the account role may be unchanged while the
  // definition narrowed its allowedRoles since — a redelivery respects the CURRENT permission set
  // (a removed command has no live definition; its recorded material remains the only basis)
  const def = lookupCommand(name)
  if (def) {
    assertLiveRoleAllows(def, current.role, `Role no longer allowed for this command — allowed: [${def.allowedRoles.join('/')}] (current: ${current.role})`)
    // …and its LIVE session requirement (declared or tightened since the result was stored)
    assertAssuranceAllows(def, current, 'The stored result of this command')
  }
  await verifyRecordedRights(name, current, producedBy)
}

/** Hands out the stored success of a single command — rights re-proved (throws the stage-3 refusal
 * otherwise), the attempt audited as 'replay', the current contract revisions attached. */
export async function redeliver(name: string, identity: Identity, rawInput: unknown, stored: ExecutionSuccess): Promise<ExecutionSuccess> {
  await assertReplayRights(name, identity, stored.producedBy)
  await recordAttempt('replay', name, identity, rawInput)
  return { ...stored, meta: responseMetaOf(lookupCommand(name)?.name, identity) }
}

/** Hands out the stored success of a whole batch — EVERY item's recorded rights are re-proved, a removed
 * command's item included (a batch redelivery is a fresh read of every item). A refusal is built and
 * audited here, marked with the item that failed. */
export async function redeliverBatch(
  items: { name: string }[],
  identity: Identity,
  stored: ExecutionSuccess,
): Promise<ExecutionSuccess | ExecutionRefusal> {
  const perItem = (stored.producedBy as { items?: unknown[] } | undefined)?.items
  if (!Array.isArray(perItem) || perItem.length !== items.length)
    return await refuse(
      'batch',
      identity,
      items,
      unprovableRefusal('The stored batch predates per-item rights tracking — the rights cannot be re-proven, so the result is refused'),
    )
  for (let i = 0; i < items.length; i++) {
    try {
      const command = String((perItem[i] as { commandName?: string })?.commandName ?? items[i]?.name)
      await asHooks({ command }, () => assertReplayRights(command, identity, perItem[i]))
    } catch (err) {
      return await refuse('batch', identity, items, toGateError(err, 8, 'execute', items[i]?.name ?? 'batch'), { index: i, prefix: `#${i} ${items[i]?.name ?? ''}: ` })
    }
  }
  await recordAttempt('replay', 'batch', identity, items)
  return { ...stored, meta: responseMetaOf(undefined, identity), results: (stored.result as { results?: unknown[] } | undefined)?.results }
}
