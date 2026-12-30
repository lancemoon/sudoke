/**
 * The accounts — the `users` table as the kernel's identity port wants it, and the first account of an app.
 *
 * Internal module, except the source, the status values and ensureUser.
 */
import { randomUUID } from 'node:crypto'
import type { IdentitySource } from '@sudoke/kernel'
import { api } from './kernel.js'
import { hashPasswordAsync } from './passwords.js'
import { columnsOf, located, onTables, writeHash } from './tables.js'

const { db, storageOf } = api

/** User status values — a closed set. The name 'deprecated' is kept for stored-data compatibility.
 * Judged fail-closed: any value other than 'active' counts as inactive (an unknown status must never widen permissions). */
export const USER_STATUS_ACTIVE = 'active' as const
export const USER_STATUS_DEPRECATED = 'deprecated' as const
export type UserStatus = typeof USER_STATUS_ACTIVE | typeof USER_STATUS_DEPRECATED

export interface UserRow {
  id: string
  email: string
  name: string
  role: string
  status: string
}

const userBy = (column: 'id' | 'email', value: string): Promise<UserRow | undefined> =>
  onTables(async () => ((await db.prepare(`SELECT id, email, name, role, status FROM ${located('users')} WHERE ${column} = ?`).get(value)) as UserRow | null | undefined) ?? undefined)
export const userByEmail = (email: string): Promise<UserRow | undefined> => userBy('email', email)

/** The identity source over the `users` table. registerIdentity registers it; an app that proves who somebody is by itself and only keeps its
 * accounts here registers it alone: `registerIdentitySource(usersSource)` */
export const usersSource: IdentitySource = Object.freeze({
  accountById: async (userId: string) => {
    const user = await userBy('id', userId)
    return user && { id: user.id, name: user.name, role: user.role, active: user.status === USER_STATUS_ACTIVE }
  },
})

/** The first account of an app, and one no person signs in to (a scheduled job): answers the id of the account with this e-mail address, and
 * creates it when there is none. An existing account is left as it is, its password too. Without a password (undefined) nobody can
 * log in to it; an empty one is refused, because it is what an unset variable gives.
 *
 * It writes past the gate, because nobody is there yet who could pass it. That makes it a step of the operator, like the
 * schema: call it from a seed or at boot, not inside a command. Accounts after the first are created by
 * commands. Several processes may call it at once. */
export async function ensureUser(email: string, name: string, role: string, password?: string): Promise<string> {
  const existing = await userByEmail(email)
  if (existing) return existing.id
  const hash = password === undefined ? undefined : await hashPasswordAsync(password)
  return onTables(() =>
    storageOf().immediate(async () => {
      const raced = await userByEmail(email) // created meanwhile: the write lane is ours now, so this look is the last word
      if (raced) return raced.id
      const id = randomUUID()
      const row: Record<string, string> = { id, email, name, role, status: USER_STATUS_ACTIVE }
      if ((await columnsOf('users')).get('password')?.required) row.password = '' // a SQLite file of kernel 0.14 (tables.ts)
      const columns = Object.keys(row)
      await db.prepare(`INSERT INTO ${located('users')} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row))
      if (hash !== undefined) await writeHash(db, id, hash)
      return id
    }),
  )
}
