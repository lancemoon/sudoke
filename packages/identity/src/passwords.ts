/**
 * Password hashing — scrypt. The stored value names its own cost, so the cost can be raised later while
 * every earlier hash keeps verifying:
 *
 *   scrypt$<log2 N>$<r>$<p>$<salt hex>$<hash hex>     current, and what the kernel wrote from 0.12 to 0.14
 *   <salt hex>:<hash hex>                             kernel ≤ 0.11 — always N=2^14, r=8, p=1
 *
 * The cost is this package's policy, not an option.
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { api } from './kernel.js'

const { GateError } = api

interface ScryptCost {
  ln: number
  r: number
  p: number
}
const CURRENT_COST: ScryptCost = { ln: 15, r: 8, p: 3 }
const LEGACY_COST: ScryptCost = { ln: 14, r: 8, p: 1 }
const KEY_BYTES = 32

const scryptOptions = ({ ln, r, p }: ScryptCost): ScryptOptions => ({ N: 2 ** ln, r, p, maxmem: 256 * r * (2 ** ln + p) })
const encodeHash = ({ ln, r, p }: ScryptCost, salt: string, key: Buffer) => `scrypt$${ln}$${r}$${p}$${salt}$${key.toString('hex')}`
const scryptAsync = (password: string, salt: string, cost: ScryptCost): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password, salt, KEY_BYTES, scryptOptions(cost), (err, key) => (err ? reject(err) : resolve(key))))

/** Reads a stored hash — null for anything that is not one (the placeholder of an account that signs in elsewhere, an
 * empty column, a cost far beyond what this package would ever write) */
function parseHash(stored: string | null | undefined): { cost: ScryptCost; salt: string; known: Buffer } | null {
  const current = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([0-9a-f]+)\$([0-9a-f]+)$/i.exec(stored ?? '')
  if (current) {
    const [ln, r, p] = current.slice(1, 4).map(Number)
    if (ln < 1 || ln > 17 || r < 1 || r > 8 || p < 1 || p > 8) return null
    return { cost: { ln, r, p }, salt: current[4], known: Buffer.from(current[5], 'hex') }
  }
  const [salt, hash] = (stored ?? '').split(':')
  if (!salt || !hash || !/^[0-9a-f]+$/i.test(hash)) return null
  return { cost: LEGACY_COST, salt, known: Buffer.from(hash, 'hex') }
}

/** Whether a stored value is a hash some password could verify against. Not exported by the package */
export const isPasswordHash = (stored: string | null | undefined): stored is string => parseHash(stored)?.known.length === KEY_BYTES

/** What a computation costs: the number of blocks it goes through */
const workOf = ({ ln, r, p }: ScryptCost): number => 2 ** ln * r * p

/** Whether a hash was made at less than the present cost, the oldest form included. One that was made at more stays as it is */
export const isBelowCurrentCost = (stored: string): boolean => {
  const parsed = parseHash(stored)
  return parsed !== null && workOf(parsed.cost) < workOf(CURRENT_COST)
}

const sameKey = (calc: Buffer, known: Buffer) => calc.length === known.length && timingSafeEqual(calc, known)
const newSalt = () => randomBytes(16).toString('hex')

/** Nothing a person can see: white space, control characters, and what Unicode has shown as nothing at all (zero-width spaces and joiners, fillers, direction marks,
 * variation selectors, the byte order mark). The annotation marks and the empty Braille pattern are blank as well and have none of these properties */
const BLANK = /^[\p{White_Space}\p{Cc}\p{Default_Ignorable_Code_Point}\u{FFF9}-\u{FFFB}\u{2800}]*$/u

/** An empty text is what an unset variable or an untouched field gives, and whoever sends an empty field would be let in by it. One of which nothing can be seen is as empty to
 * whoever typed it. So no hash is made of either; how good a password is otherwise is not judged. It
 * is the refusal of an input, with the code of the kernel's: in a command it reaches the caller as "correct the input" */
function assertPassword(password: string): void {
  if (typeof password !== 'string') throw new TypeError(`A password is a text, not ${password === null ? 'null' : typeof password}`)
  if (BLANK.test(password)) throw new GateError(4, 'schema', 'The password is empty, or has nothing in it that can be seen — nothing was stored. For an account that has none, leave it out', { code: 'gate.schema_invalid' })
}

/** Blocks the event loop for the whole computation — prefer hashPasswordAsync wherever it can be awaited. Refuses an empty password, and one of blanks and invisible characters alone */
export function hashPassword(password: string): string {
  assertPassword(password)
  const salt = newSalt()
  return encodeHash(CURRENT_COST, salt, scryptSync(password, salt, KEY_BYTES, scryptOptions(CURRENT_COST)))
}

export async function hashPasswordAsync(password: string): Promise<string> {
  assertPassword(password)
  return hashAgain(password)
}
/** The hash of a password that was just proven to be the one of the account: whatever it is, it goes on working. Not exported by the package */
export async function hashAgain(password: string): Promise<string> {
  const salt = newSalt()
  return encodeHash(CURRENT_COST, salt, await scryptAsync(password, salt, CURRENT_COST))
}

/** A stored value that is not a password hash never verifies — it answers false instead of throwing out of
 * the login path. Blocks the event loop — prefer verifyPasswordAsync wherever it can be awaited. */
export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  const parsed = parseHash(stored)
  return parsed !== null && sameKey(scryptSync(password, parsed.salt, KEY_BYTES, scryptOptions(parsed.cost)), parsed.known)
}

export async function verifyPasswordAsync(password: string, stored: string | null | undefined): Promise<boolean> {
  const parsed = parseHash(stored)
  return parsed !== null && sameKey(await scryptAsync(password, parsed.salt, parsed.cost), parsed.known)
}

/** What stands in for a hash where there is none */
const NOBODYS_SALT = '00'.repeat(16)
/** The same question, at the price of one verification of a present hash whatever is stored, so that the time a refused login takes says nothing about the
 * account: not that there is none, that it is not in force, that it has no password, or that its hash is an old and cheaper one. Not exported by the package */
export async function verifyAtFullCost(password: string, stored: string | null | undefined): Promise<boolean> {
  const parsed = isPasswordHash(stored) ? parseHash(stored) : null
  if (!parsed) {
    await scryptAsync(password, NOBODYS_SALT, CURRENT_COST)
    return false
  }
  if (sameKey(await scryptAsync(password, parsed.salt, parsed.cost), parsed.known)) return true
  const rest = Math.round((workOf(CURRENT_COST) - workOf(parsed.cost)) / workOf(LEGACY_COST))
  if (rest > 0) await scryptAsync(password, NOBODYS_SALT, { ...LEGACY_COST, p: rest })
  return false
}
