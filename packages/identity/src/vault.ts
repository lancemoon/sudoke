/**
 * The vault — password hashes in a table outside the ledger. An event is kept for good, handed to every rule and reader and copied
 * into every backup, so a hash has no place in one: a command that creates an account or changes a password records THAT it did, and
 * puts the hash here, in the same transaction.
 *
 * Which hash counts is one rule, also while passwords from before are still in `users.password` (migration.ts): the row of the vault where the account has one, whatever it says,
 * "no password" included. Only an account without a row is asked for in the old column, and only with `readOldPasswords`. The two are never compared, so nothing that
 * happens to the old column changes what an account with a row answers.
 *
 * Internal module, except setPassword, storePasswordHash, removePassword and checkPassword.
 */
import type { SqlDialect } from '@sudoke/kernel'
import { api } from './kernel.js'
import { hashAgain, hashPasswordAsync, isBelowCurrentCost, isPasswordHash, verifyAtFullCost } from './passwords.js'
import { identitySettings } from './settings.js'
import { located, onTables, VAULT, writeHash } from './tables.js'
import type { UserRow } from './users.js'

const { db, outsideLedger, registriesSealed } = api

/** Stores the hash of a password, for an app that has made it already (hashPasswordAsync). Whatever is not such a hash is refused, a
 * password in the wrong place above all. Where it may be called: see setPassword */
export async function storePasswordHash(userId: string, hash: string): Promise<void> {
  if (!isPasswordHash(hash)) throw new Error('storePasswordHash takes what hashPassword or hashPasswordAsync answers — nothing was stored')
  await writeHash(outsideLedger(VAULT), userId, hash)
}

/** Sets or replaces the password of an account. For the `execute` of the app's commands: it is committed with the command or rolled back with
 * it. The projector has to list the vault (`outsideTables: [...identityOutsideTables]`), and the command marks the field the
 * password came in as `secret(…)`. It does not ask who may do this, nor for the old password (checkPassword): that is the
 * command's to decide. An empty password is refused; how long one has to be is the command's schema to say. */
export async function setPassword(userId: string, password: string): Promise<void> {
  await storePasswordHash(userId, await hashPasswordAsync(password))
}

/** Takes the password of an account away: nobody can log in to it until setPassword gives it one. Called like setPassword. The row stays and says so. Deleting it instead
 * would leave no trace, and with `readOldPasswords` the hash in `users.password` would count again */
export async function removePassword(userId: string): Promise<void> {
  await writeHash(outsideLedger(VAULT), userId, '')
}

interface PasswordInForce {
  hash: string | null
  /** The vault has a row for the account, so `hash` is what that says */
  inVault: boolean
}

/** What the two places say about one account, as columns of a statement over `FROM ${NO_COLUMN} … LEFT JOIN <vault> v`. `id` is SQL for the id of the account */
const placesFor = (id: string): string =>
  `v.user_id AS row_of, v.password_hash AS kept, ${identitySettings().readOldPasswords ? `(SELECT password FROM ${located('users')} WHERE id = ${id})` : 'NULL'} AS old`
/** Stands in for the column `users.password` where the table has none, after an app has dropped it: a name that a subquery does not find in its own table is looked for around it, and there it is
 * NULL. So the statement is right with the column and without it. Nobody has to ask the catalog before, and nothing fails, which inside a command would end the transaction. It is why `password`
 * has no table before it above */
const NO_COLUMN = '(SELECT CAST(NULL AS TEXT) AS password) no_column'

interface Places {
  row_of: string | null
  kept: string | null
  old: string | null
}
const inForce = ({ row_of, kept, old }: Places): PasswordInForce => (row_of === null ? { hash: old, inVault: false } : { hash: kept, inVault: true })

/** What a login has to know, in one statement: the account with this e-mail address, and the password that counts for it. It always answers a row, and looks into the same tables in the same way for an
 * address nobody has (as for the id ''), so neither the statements nor their number tell who has an account, or where its password is */
export async function accountWithPassword(email: string): Promise<{ user: UserRow | undefined; stored: PasswordInForce }> {
  const id = "COALESCE(u.id, '')"
  const row = await onTables(async () =>
    (await db
      .prepare(`SELECT u.id, u.email, u.name, u.role, u.status, ${placesFor(id)} FROM ${NO_COLUMN} LEFT JOIN ${located('users')} u ON u.email = ? LEFT JOIN ${located(VAULT)} v ON v.user_id = ${id}`)
      .get(email)) as { [Column in keyof UserRow]: string | null } & Places)
  const { id: userId, email: address, name, role, status } = row
  return { user: userId === null ? undefined : ({ id: userId, email: address, name, role, status } as UserRow), stored: inForce(row) }
}

/** The same for an id, whether there is an account or not yet */
async function passwordInForce(userId: string): Promise<PasswordInForce> {
  const old = identitySettings().readOldPasswords ? [userId] : []
  return onTables(async () => inForce((await db.prepare(`SELECT ${placesFor('?')} FROM ${NO_COLUMN} LEFT JOIN ${located(VAULT)} v ON v.user_id = ?`).get(...old, userId)) as Places))
}

/** Whether this is the password of the account — for a command that asks for the current one. False for an account without a password. It
 * says nothing about whether the account is active */
export async function checkPassword(userId: string, password: string): Promise<boolean> {
  if (typeof password !== 'string') return false
  return verifyAtFullCost(password, (await passwordInForce(userId)).hash)
}

/** The question of a login, with what accountWithPassword found: for `undefined`, an account that may not log in, it takes the same time and the answer is no. A yes is a function that makes the hash anew where
 * that is due, for when the account turns out to be somebody */
export async function provePassword(userId: string | undefined, password: string, { hash, inVault }: PasswordInForce): Promise<(() => Promise<void>) | null> {
  if (!(await verifyAtFullCost(password, userId === undefined ? null : hash)) || userId === undefined || hash === null) return null
  return async () => {
    if (inVault && isBelowCurrentCost(hash)) await makeAnew(userId, password, hash)
  }
}

/** Replaces a hash in the vault that was made at a lower cost than today's. It is the same password, so no event tells of it. For an account without a row nothing is written: that is
 * the copy's to do (copyPasswordsToVault).
 *
 * One statement, that changes the row only if it still holds the hash that was proven: a password that is set or taken away at the same moment stays so. The login does not depend on it:
 * what could not be written is written at the next one. */
async function makeAnew(userId: string, password: string, proven: string): Promise<void> {
  try {
    const hash = await hashAgain(password)
    await vaultInLogin().prepare(`UPDATE ${located(VAULT)} SET password_hash = ?, updated_at = ? WHERE user_id = ? AND password_hash = ?`).run(hash, new Date().toISOString(), userId, proven)
  } catch (err) {
    tellNotWritten(err)
  }
}

/** A login is mostly outside a command, where `db` writes. Inside one only the handle of the vault does, and an app has that once its projector lists the vault */
function vaultInLogin(): SqlDialect {
  if (registriesSealed())
    try {
      return outsideLedger(VAULT)
    } catch {
      // not listed: the app does not write the vault in commands
    }
  return db
}

/** What was said already, by the code of the error: a right that is missing is missing at every login */
const told = new Set<string>()
function tellNotWritten(err: unknown): void {
  const errorCode = String((err as { code?: unknown } | null)?.code ?? 'none').slice(0, 40)
  if (told.has(errorCode)) return
  told.add(errorCode)
  console.error(JSON.stringify({ code: 'identity.vault_not_updated', errorCode, hint: `A login was right, and its hash, made at a lower cost than today's, could not be made anew in ${VAULT}. It is tried again at the next login. The role of the app needs UPDATE on the table`, ts: new Date().toISOString() }))
}
