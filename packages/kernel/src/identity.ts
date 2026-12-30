/**
 * Identity — who an id stands for NOW, and what may be done under it. How somebody proved to be that id (a password, a
 * token) is not the kernel's: a surface, or a package such as @sudoke/identity, finds that out and hands over the id.
 *
 * The accounts are the app's too. The kernel asks for one through a port of its own, the identity source, and it asks at every
 * request and once more inside the transaction of every write, so that a role that was taken away counts from the next
 * moment on. Delegations are the kernel's: the table is read here, and here is decided whether one is in force.
 */
import { atStage } from './hook-mark.js'
import { withCause } from './incidents.js'
import { resolveScopes } from './policy.js'
import { assertOpenFor, assertUnset, defaultKernelState } from './state.js'
import { storageOf } from './storage.js'
import { checkedHook } from './table-check.js'
import { GateError, type Identity } from './types.js'
import { notPreparedRefusal } from './unprepared.js'

/** An account as the kernel needs it */
export interface IdentityAccount {
  id: string
  name: string
  /** One of the registered roles. An account with any other is nobody */
  role: string
  /** Only `true` is an identity: a source that maps a status answers false for everything it does not know */
  active: boolean
}

/** The identity port — where accounts come from: the app's own table, an identity provider's, @sudoke/identity */
export interface IdentitySource {
  /** The account behind a user id as it is now, undefined for none.
   *
   *  - It is asked often, also inside the transaction of a write. It reads, and like every hook it does not write through `db`.
   *  - An answer kept from earlier hides a change of role until it expires, from the check at the moment of execution as well.
   *  - When the accounts cannot be read it throws: the caller is told to retry. `undefined` would tell everybody to sign in
   *    again. An error with the code 'STORAGE_NOT_PREPARED' says that its tables are missing, and its text goes to the operator */
  accountById(userId: string): Promise<IdentityAccount | null | undefined>
}

/** Register the identity source — the assembly layer calls this once at boot */
export function registerIdentitySource(source: IdentitySource): void {
  assertOpenFor(defaultKernelState, 'registerIdentitySource')
  assertUnset(defaultKernelState.identitySource, 'registerIdentitySource')
  if (typeof source?.accountById !== 'function') throw new Error('registerIdentitySource takes { accountById(userId) }, a function that answers the account behind a user id')
  defaultKernelState.identitySource = source
}

/** What the seal has against an assembly without a source. One that publishes nothing but public queries needs none */
export function identitySourceErrors(): string[] {
  const { identitySource, commands, queries } = defaultKernelState
  if (identitySource || (commands.size === 0 && [...queries.values()].every((q) => q.public))) return []
  return ['no identity source (registerIdentitySource), but there are commands or queries that ask who the caller is — register the one of @sudoke/identity, or your own { accountById } that answers the account behind a user id']
}

/** Common unauthenticated refusal — the canonical stage-1 (identify) response. MCP identify rejections and REST 401s share this shape
 * (a missing or invalid token signals reauthentication via code·recovery on every surface). */
export const unauthenticated = (reason: string) => ({
  ok: false as const,
  stage: 1,
  stageName: 'identify',
  reason,
  code: 'auth.token_invalid',
  recovery: { action: 'reauthenticate' as const },
})

/** A failure to READ an account is not a verdict about the caller. It leaves as this error — retry, the storage
 * error as its (non-enumerable) cause — so that no surface mistakes a database that is down for "sign in again". One that is not
 * prepared for this version is answered as such: there a retry does not help. */
const accountUnreadable = (cause: unknown): GateError =>
  cause instanceof GateError
    ? cause
    : notPreparedRefusal(cause) ??
      withCause(new GateError(1, 'identify', 'The account could not be read right now — nothing was executed; try again', { code: 'gate.execution_failed', recovery: { action: 'retry' } }), cause)

function registeredSource(): IdentitySource {
  const { identitySource } = defaultKernelState
  if (!identitySource) throw new Error('No identity source registered — call registerIdentitySource in the assembly layer before anybody is identified')
  return identitySource
}

/** Tells the operator about an account that is nobody because of its role: to its owner it looks like an account that does
 * not exist. Once for each role, and without a word about whose it is */
function tellUnknownRole(role: unknown): void {
  const told = defaultKernelState.unknownRolesTold
  const name = String(role)
  if (told.has(name)) return
  told.add(name)
  console.error(JSON.stringify({ code: 'identity.role_not_registered', role: name, hint: 'The identity source answered an account with a role that registerRoles does not list — whoever has it is refused as nobody', ts: new Date().toISOString() }))
}

/** The account behind an id if it is somebody. Fail closed: active says so in as many words, and the role is one the assembly
 * knows. A query that names no roles would otherwise be open to a role nobody ever thought of */
async function accountOf(source: IdentitySource, userId: string): Promise<IdentityAccount | null> {
  const account = await atStage(1, () => checkedHook(() => source.accountById(userId)))
  if (!account || account.active !== true) return null
  if (defaultKernelState.roles.has(account.role)) return account
  tellUnknownRole(account.role)
  return null
}

/** What a delegation in force adds to the identity of its owner — null for one that is not: another owner's (the id
 * alone proves nothing, so a wrongly-minted token wearing someone else's delegation stops here), revoked, expired, unknown,
 * or a row that cannot be read as a delegation at all (an end date that is no date, scopes that are no list of
 * names). Fail closed: a damaged row covers nothing, and retrying would not mend it. The scopes are those of the row, as they are
 * written: the gate and the query entry select the entries, and what a target means is left to the app policy. */
async function delegationInForce(delegationId: string, ownerId: string): Promise<Pick<Identity, 'act' | 'delegation'> | null> {
  const d = await storageOf().delegationById(delegationId)
  if (!d || d.subject_id !== ownerId || d.revoked_at) return null
  if (!(new Date(d.expires_at).getTime() > Date.now())) return null // also NaN
  try {
    const scopes: unknown = JSON.parse(d.scopes)
    if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === 'string')) return null
    return { act: d.name, delegation: { id: d.id, name: d.name, scopes } }
  } catch {
    return null
  }
}

/** Account → identity: null for an account that does not exist, is not active or has a role that is not registered. With
 * `delegationId` it is the identity of the agent that acts under that delegation: the owner's rights, narrowed to its scopes, and null when it is
 * not this owner's or not in force. A caller that proved a delegation has to pass it, because without it the answer is the owner.
 *
 * Role and scope are re-read on every
 * request (assignment changes apply immediately). Role→scope rules belong to the app policy — the kernel
 * knows neither role vocabulary ('manager' etc.) nor assignment tables. When the account or its
 * scopes cannot be read it throws a GateError (retry, the storage error as its cause): whatever is built on this function, a token
 * check or a resolver, never turns an outage into "nobody". */
export async function loadIdentity(userId: string, options: { delegationId?: string } = {}): Promise<Identity | null> {
  const source = registeredSource()
  try {
    const agent = options.delegationId === undefined ? {} : await delegationInForce(options.delegationId, userId)
    const account = agent && (await accountOf(source, userId))
    if (!account) return null
    return { userId: account.id, name: account.name, role: account.role, scopes: await resolveScopes(account.role, account.id), ...agent }
  } catch (cause) {
    throw accountUnreadable(cause)
  }
}

/**
 * Execution-time identity recheck — asks the identity source and the delegations table again.
 * Returns an identity reflecting role changes, deactivations, delegation revocations and expiries
 * that happened between identification and actual execution; null when invalid (unknown user,
 * inactive, a role that is not registered, revoked or expired delegation, or a delegation not owned by this account). scopes (the
 * assignment scopes) are handed back as they came in: computing them is the app policy's work, and the gate
 * does it on top of this for every execution and redelivery (judgedIdentityOf). session (the surface-supplied
 * session attributes) keeps its request-time value for good: the source knows accounts, not sessions, so there is
 * nothing to re-read it from — the surface that authenticated the request owns its freshness.
 */
export async function currentIdentityOf(identity: Identity): Promise<Identity | null> {
  const source = registeredSource()
  try {
    const account = await accountOf(source, identity.userId)
    const agent = account && (identity.delegation ? await delegationInForce(identity.delegation.id, identity.userId) : {})
    if (!agent) return null
    return { userId: account.id, name: account.name, role: account.role, scopes: identity.scopes, ...(identity.session ? { session: identity.session } : {}), ...agent }
  } catch (cause) {
    throw accountUnreadable(cause) // the same answer as at the door: retry, and no engine text in a response or an audit row
  }
}
