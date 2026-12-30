/**
 * The accounts of the kernel's own tests — an identity source written by hand, as an app with accounts of its own writes one. The
 * kernel's tests need somebody to act and no password, so they do not use @sudoke/identity: that the kernel works
 * without it is part of what they prove.
 *
 * With a storage that speaks SQL the accounts are in a table `users` of the test's own, which tests edit to demote or deactivate
 * somebody; the memory fixture carries a map instead.
 */
import { randomUUID } from 'node:crypto'
import { db, registerIdentitySource, storageOf } from '../src/index.js'
import type { IdentityAccount, IdentitySource } from '../src/index.js'
import type { MemoryStorageFixture } from './memory-storage.js'

const inMemory = (): Map<string, IdentityAccount> | undefined => (storageOf() as Partial<MemoryStorageFixture>).accounts
const table = (): string => {
  const { kernelSchema } = storageOf()
  return kernelSchema === undefined ? 'users' : `"${kernelSchema}".users`
}

/** What registerAccounts registers. A test replaces `accountById` to let the reading fail */
export const accountSource: IdentitySource = {
  accountById: async (userId) => {
    const memory = inMemory()
    if (memory) return memory.get(userId)
    const row = (await db.prepare(`SELECT id, name, role, status FROM ${table()} WHERE id = ?`).get(userId)) as { id: string; name: string; role: string; status: string } | null | undefined
    return row ? { id: row.id, name: row.name, role: row.role, active: row.status === 'active' } : undefined
  },
}

/** Beside registerStorage in every assembly that is going to be called by somebody */
export const registerAccounts = (): void => registerIdentitySource(accountSource)

/** The id of the account with this e-mail address, made when there is none */
export async function ensureUser(email: string, name: string, role: string): Promise<string> {
  const id = randomUUID()
  const memory = inMemory()
  if (memory) {
    memory.set(id, { id, name, role, active: true })
    return id
  }
  await db.exec(`CREATE TABLE IF NOT EXISTS ${table()} (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active')`)
  const byEmail = () => db.prepare(`SELECT id FROM ${table()} WHERE email = ?`).get(email) as Promise<{ id: string } | null | undefined>
  const existing = await byEmail()
  if (existing) return existing.id
  await db.prepare(`INSERT INTO ${table()} (id, email, name, role) VALUES (?, ?, ?, ?)`).run(id, email, name, role)
  return id
}
