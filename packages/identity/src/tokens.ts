/**
 * Tokens — how a person or an agent proves who they are after the login. A token names an id and nothing that could go stale: account,
 * role, delegation and its scopes are read again at every request, through the kernel (loadIdentity).
 *
 * The form is the one the kernel issued up to 0.14 (HS256 over `sub`, and `act`, `del`, `scopes` for an agent), so those tokens stay valid
 * under the same secret.
 */
import { createHmac } from 'node:crypto'
import type { Identity } from '@sudoke/kernel'
import { jwtVerify, SignJWT } from 'jose'
import { api } from './kernel.js'
import { identitySettings } from './settings.js'
import { USER_STATUS_ACTIVE } from './users.js'
import { accountWithPassword, provePassword } from './vault.js'

const { loadIdentity, toGateError } = api

/** Issues a user token — it lives for the userTokenTtlSeconds option (default 12 hours) */
export async function issueUserToken(userId: string): Promise<string> {
  const { secret, userTokenTtlSeconds } = identitySettings()
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ sub: userId }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt(now).setExpirationTime(now + userTokenTtlSeconds).sign(secret())
}

/** Synchronous HS256 signing — used to issue delegation tokens inside command execution (pure crypto, no await needed). Cross-compatible with jose verification */
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')
function syncSignJWT(payload: Record<string, unknown>, expiresAt: Date, secret: Uint8Array): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64url(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(expiresAt.getTime() / 1000) }))
  const sig = createHmac('sha256', Buffer.from(secret)).update(`${header}.${body}`).digest('base64url')
  return `${header}.${body}.${sig}`
}

/** Delegation token — carries sub (delegator), act (acting subject name), del (delegation id) and scopes. What counts is the row of
 * the delegation; the scopes in the token are for its holder to read. identityFromToken verifies it */
export function issueDelegationToken(d: { id: string; subjectId: string; name: string; scopes: string[] }, expiresAt: Date): string {
  return syncSignJWT({ sub: d.subjectId, act: d.name, del: d.id, scopes: d.scopes }, expiresAt, identitySettings().secret())
}

/** Reads a token back — null when it identifies nobody: missing, forged, expired, revoked, or of an
 * inactive account. When the account cannot be READ it throws instead: "sign in again" is the wrong answer to a
 * database that is down, and screens that believe it sign everybody out. What it throws is a GateError (retry,
 * the storage error as its cause), so a surface can answer it like any refusal. So it does when the app has no secret to check the token with. */
export async function identityFromToken(authHeader: string | undefined): Promise<Identity | null> {
  if (!authHeader?.startsWith('Bearer ')) return null
  const secret = identitySettings().secret() // outside of what is caught below: a secret that is missing says nothing about the token
  const payload = await jwtVerify(authHeader.slice(7), secret, { algorithms: ['HS256'] }).then((verified) => verified.payload, () => null)
  if (typeof payload?.sub !== 'string') return null
  return loadIdentity(payload.sub, payload.del === undefined ? {} : { delegationId: String(payload.del) })
}

/** Password login — null for anything that is not a correct pair of an account in force, malformed input included (the caller answers
 * auth.login_failed; a surface hands over a request body as it came). A login is often the first thing anybody tries: when the
 * database is not prepared it throws that refusal, a GateError, and the operator is told.
 *
 * Without a secret to sign with it throws a GateError as well, before it looks at anything: the pair may be right.
 *
 * A null takes one statement and the time of one verification, whether the account is unknown, not in force, without a password or somebody else's. A login that
 * succeeds may make a hash anew in the vault (vault.ts), and writes nothing to the ledger. */
export async function login(email: string, password: string): Promise<{ token: string; user: { id: string; email: string; name: string; role: string } } | null> {
  if (typeof email !== 'string' || typeof password !== 'string') return null
  identitySettings().secret()
  try {
    const { user, stored } = await accountWithPassword(email)
    const proven = await provePassword(user?.status === USER_STATUS_ACTIVE ? user.id : undefined, password, stored)
    if (!user || !proven) return null
    // a role that is not registered makes nobody of the account, and its token would be refused at the next request
    if (!(await loadIdentity(user.id))) return null
    await proven()
    return { token: await issueUserToken(user.id), user: { id: user.id, email: user.email, name: user.name, role: user.role } }
  } catch (err) {
    throw (err as { code?: unknown } | null)?.code === 'STORAGE_NOT_PREPARED' ? toGateError(err, 8, 'execute', 'login') : err
  }
}
