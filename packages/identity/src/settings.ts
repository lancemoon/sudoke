/**
 * What the app decides about this package, given once at assembly. Beside the kernel's registrations it is the only state
 * here, and the kernel guards it: it takes one identity source, before the seal.
 *
 * Internal module, except registerIdentity and its options.
 */
import { api, checkKernel } from './kernel.js'
import { isShort, SHORT_SECRET, tokenKey, type TokenSecret } from './secret.js'
import { usersSource } from './users.js'

const { registerAssemblyDiagnostic, registerIdentitySource } = api

export interface IdentityOptions {
  /** What the tokens are signed with. Whoever knows it can sign one for any account, so it comes from the environment of the
   * deployment. The package never takes the secret of the storage by itself: hand over the same value to keep the tokens valid
   * that a kernel up to 0.14 issued — the environment variable the engine gets as `jwtSecret`, or `storageOf().jwtSecret()` where the
   * engine made one up and keeps it in a file.
   *
   * Where the value is not there yet at the assembly (on Workers it comes with a request), a function that answers it: called at the first use, neither here nor at the seal, and
   * not again once the answer was good. While it throws or answers nothing, whatever needs the secret throws a GateError, and the standard error says why */
  secret: TokenSecret
  /** Lifetime of the tokens issueUserToken and login issue, in seconds (default 12 hours, from 60 to 30 days). Only
   * issuance reads it: a token already issued keeps the expiry it carries. */
  userTokenTtlSeconds?: number
  /** For the time of the migration (default false): an account that has no row in the vault is checked against `users.password`, where passwords were up to kernel
   * 0.14. Where there is a row, it alone counts. passwordMigrationStatus says when nobody needs the option any more */
  readOldPasswords?: boolean
}

const TTL = { default: 12 * 60 * 60, min: 60, max: 30 * 24 * 60 * 60 }
const KNOWN: ReadonlyArray<keyof IdentityOptions> = ['secret', 'userTokenTtlSeconds', 'readOldPasswords']

interface Settings {
  /** Throws a GateError where a function was given and has no answer */
  secret: () => Uint8Array
  userTokenTtlSeconds: number
  readOldPasswords: boolean
}
let settings: Settings | undefined

/** Registers this package's accounts (`usersSource`) as the kernel's identity source, and says what tokens are signed with. The assembly
 * layer calls it once, before the seal. */
export function registerIdentity(options: IdentityOptions): void {
  checkKernel()
  const { secret, userTokenTtlSeconds = TTL.default, readOldPasswords = false } = options
  const unknown = Object.keys(options).find((name) => !(KNOWN as readonly string[]).includes(name))
  if (unknown !== undefined) throw new Error(`registerIdentity: unknown option ${unknown} — known options: ${KNOWN.join(', ')}`)
  const key = tokenKey(secret)
  if (!Number.isInteger(userTokenTtlSeconds) || userTokenTtlSeconds < TTL.min || userTokenTtlSeconds > TTL.max)
    throw new Error(`registerIdentity: userTokenTtlSeconds must be an integer from ${TTL.min} to ${TTL.max}: ${String(userTokenTtlSeconds)}`)
  if (typeof readOldPasswords !== 'boolean') throw new Error('registerIdentity: readOldPasswords is true or false')
  registerIdentitySource(usersSource)
  // a function is judged when it answers
  if (typeof secret !== 'function' && isShort(key())) registerAssemblyDiagnostic({ ...SHORT_SECRET, severity: 'warning' })
  settings = { secret: key, userTokenTtlSeconds, readOldPasswords }
}

export function identitySettings(): Settings {
  if (!settings) throw new Error('registerIdentity was not called — call it in the assembly layer, beside registerStorage')
  return settings
}
