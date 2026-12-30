/**
 * A small app with accounts of its own, on whichever engine a test opens. `passwords` says where its account commands put a hash, which is
 * what an app goes through when it moves them out of the ledger:
 *
 *  - 'event'  as up to kernel 0.14: in the event, from where the projection rule writes it into users.password. No vault
 *  - 'step2'  in the vault alone. The event still has its field, with '' in it, and the rule still writes what an old event holds
 *  - 'vault'  the event has no such field any more: a version 2 with a translation, and the rule leaves the column empty
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import * as kernel from '@sudoke/kernel'
import { checkPassword, dropOldPasswordHashes, hashPasswordAsync, identityOutsideTables, issueDelegationToken, login, registerIdentity, removePassword, setPassword, settleAccountsWithoutPassword, verifyPasswordAsync, type IdentityOptions } from '../src/index.js'

export const SECRET = 'identity-test-secret-of-32-bytes-or-more'
/** The table as kernel 0.14 made it, on either engine */
export const USERS_OF_0_14 = (name: string) => `CREATE TABLE ${name} (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
)`

/** Where the events of 'event' have a hash */
export const OLD_FIELDS = { fields: { 'user.registered': ['passwordHash'], 'user.passwordChanged': ['passwordHash'] } }

export interface AppOptions extends Partial<IdentityOptions> {
  passwords?: 'event' | 'step2' | 'vault'
  /** How 'event' makes a hash: kernels up to 0.11 made another one */
  hash?: (password: string) => string | Promise<string>
  /** More to register before the seal */
  more?: () => void
}

export function assembleApp(port: kernel.StoragePort, { passwords = 'vault', hash = hashPasswordAsync, more, ...identity }: AppOptions = {}) {
  kernel.resetKernelForTests()
  kernel.registerStorage(port)
  registerIdentity({ secret: SECRET, ...identity })
  const table = (name: string) => (port.kernelSchema === undefined ? name : `${port.kernelSchema}.${name}`)
  const users = table('users')
  const { db, secret } = kernel
  const inEvent = passwords !== 'vault'
  const hashed = inEvent ? { passwordHash: z.string() } : {}

  kernel.registerRoles(['admin', 'clerk'])
  kernel.registerErrorCodes({ 'account.wrong_password': { description: 'The current password does not match', recovery: 'fix_input' } })
  kernel.registerEventContracts({
    'user.registered': z.strictObject({ userId: z.string(), email: z.string(), name: z.string(), role: z.string(), ...hashed }),
    'user.passwordChanged': z.strictObject({ userId: z.string(), ...hashed }),
    'user.passwordRemoved': z.strictObject({ userId: z.string() }),
    'history.cleaned': z.strictObject({}),
    'link.shared': z.strictObject({ linkId: z.string(), pinHash: z.string() }),
  })
  if (!inEvent) {
    kernel.registerEventVersions({ 'user.registered': 2, 'user.passwordChanged': 2 })
    const without = ({ passwordHash: _, ...rest }: any) => rest
    kernel.registerEventTranslations({ 'user.registered': { 1: without }, 'user.passwordChanged': { 1: without } })
  }
  kernel.registerAppProjector({
    initTables: [users],
    preservedTables: [],
    outsideTables: passwords === 'event' ? [] : [...identityOutsideTables],
    rules: (on) => {
      on('user.registered', async (p: any) => void (await db.prepare(`INSERT INTO ${users} (id, email, name, role, password) VALUES (?, ?, ?, ?, ?)`).run(p.userId, p.email, p.name, p.role, p.passwordHash ?? '')), { writes: [users] })
      on('user.passwordChanged', async (p: any) => void (p.passwordHash && (await db.prepare(`UPDATE ${users} SET password = ? WHERE id = ?`).run(p.passwordHash, p.userId))), { writes: [users] })
      on('user.passwordRemoved', async (p: any) => void (await db.prepare(`UPDATE ${users} SET password = '' WHERE id = ?`).run(p.userId)), { writes: [users] })
      on('history.cleaned', async () => {}, { writes: [] })
      on('link.shared', async () => {}, { writes: [] })
    },
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(kernel.allEventContractTypes().map((type) => [type, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))

  /** The hash goes where this version of the app keeps it; what is answered goes into the event */
  const keep = async (userId: string, password: string) => {
    if (passwords === 'event') return { passwordHash: await hash(password) }
    await setPassword(userId, password)
    return inEvent ? { passwordHash: '' } : {}
  }
  const oldCheck = async (userId: string, password: string) => verifyPasswordAsync(password, ((await db.prepare(`SELECT password FROM ${users} WHERE id = ?`).get(userId)) as { password: string }).password)
  const common = { description: 'd', example: 'e', scope: 'none', version: '1.0.0' }
  kernel.registerCommand({
    ...common, name: 'account.register', allowedRoles: ['admin'],
    input: z.strictObject({ email: z.string(), name: z.string(), role: z.string(), fail: z.boolean().optional() }),
    output: z.strictObject({ userId: z.string(), temporaryPassword: inEvent ? z.string() : secret(z.string()) }),
    execute: async ({ email, name, role, fail }) => {
      const [userId, temporaryPassword] = [randomUUID(), randomBytes(9).toString('base64url')]
      const kept = await keep(userId, temporaryPassword)
      if (fail) throw new kernel.GateError(8, 'execute', 'no', { code: 'account.wrong_password' })
      return { events: [{ type: 'user.registered', aggregate_type: 'user', aggregate_id: userId, payload: { userId, email, name, role, ...kept } }], result: { userId, temporaryPassword } }
    },
  })
  kernel.registerCommand({
    ...common, name: 'account.add', allowedRoles: ['admin'], input: z.strictObject({ userId: z.string(), role: z.string() }), output: z.null(),
    execute: async ({ userId, role }) => ({ events: [{ type: 'user.registered', aggregate_type: 'user', aggregate_id: userId, payload: { userId, email: `${userId}@t.dev`, name: userId, role, ...(inEvent ? { passwordHash: '' } : {}) } }], result: null }),
  })
  kernel.registerCommand({
    ...common, name: 'account.setPassword', allowedRoles: ['admin'], input: z.strictObject({ userId: z.string(), newPassword: secret(z.string()) }), output: z.null(),
    execute: async ({ userId, newPassword }) => ({ events: [{ type: 'user.passwordChanged', aggregate_type: 'user', aggregate_id: userId, payload: { userId, ...(await keep(userId, newPassword)) } }], result: null }),
  })
  kernel.registerCommand({
    ...common, name: 'account.changePassword', allowedRoles: ['admin', 'clerk'],
    input: z.strictObject({ currentPassword: secret(z.string()), newPassword: secret(z.string()) }), output: z.null(),
    invariants: async ({ currentPassword }, me) => {
      if (!(await (passwords === 'event' ? oldCheck : checkPassword)(me!.userId, currentPassword))) throw new kernel.GateError(6, 'invariant', 'The current password does not match', { code: 'account.wrong_password' })
    },
    execute: async ({ newPassword }, me) => ({ events: [{ type: 'user.passwordChanged', aggregate_type: 'user', aggregate_id: me.userId, payload: { userId: me.userId, ...(await keep(me.userId, newPassword)) } }], result: null }),
  })
  kernel.registerCommand({
    ...common, name: 'account.removePassword', allowedRoles: ['admin'], input: z.strictObject({ userId: z.string() }), output: z.null(),
    execute: async ({ userId }) => {
      if (passwords !== 'event') await removePassword(userId) // up to 0.14 the event did it all: its rule empties the column
      return { events: [{ type: 'user.passwordRemoved', aggregate_type: 'user', aggregate_id: userId, payload: { userId } }], result: null }
    },
  })
  kernel.registerCommand({
    ...common, name: 'account.settle', allowedRoles: ['admin'], input: z.strictObject({ userIds: z.array(z.string()), fail: z.boolean().optional() }), output: z.strictObject({ written: z.number(), alreadyThere: z.number() }),
    execute: async ({ userIds, fail }) => {
      const result = await settleAccountsWithoutPassword(userIds)
      if (fail) throw new kernel.GateError(8, 'execute', 'no', { code: 'account.wrong_password' })
      return { events: [], result }
    },
  })
  kernel.registerCommand({
    ...common, name: 'session.open', allowedRoles: ['admin'], input: z.strictObject({ email: z.string(), password: secret(z.string()) }), output: z.boolean(),
    execute: async ({ email, password }) => ({ events: [], result: (await login(email, password)) !== null }),
  })
  kernel.registerCommand({
    ...common, name: 'delegation.token', allowedRoles: ['admin', 'clerk'], input: z.strictObject({ id: z.string() }), output: z.strictObject({ token: secret(z.string()) }),
    // signed inside execute, which is why issuing one does not wait for anything
    execute: async ({ id }, me) => ({ events: [], result: { token: issueDelegationToken({ id, subjectId: me.userId, name: 'bot', scopes: ['*'] }, new Date(Date.now() + 3_600_000)) } }),
  })
  kernel.registerCommand({
    ...common, name: 'history.clean', allowedRoles: ['admin'], input: z.strictObject({}), output: z.looseObject({ events: z.number(), storedResults: z.number() }),
    execute: async () => {
      // by sequence: the accounts of ensureUser have no event, and a target without one is refused as a mistake
      const events = (await kernel.readDomainEventsAfter(0, { types: ['user.registered', 'user.passwordChanged'], limit: 1000 })).map((e) => e.seq)
      const counts = await dropOldPasswordHashes({ events }, OLD_FIELDS)
      return { events: [{ type: 'history.cleaned', aggregate_type: 'system', aggregate_id: '-', payload: {} }], result: { ...counts } }
    },
  })
  kernel.registerCommand({
    ...common, name: 'link.share', allowedRoles: ['admin'], input: z.strictObject({ pin: secret(z.string()) }), output: z.null(),
    // a hash of the same form that is nobody's password, and belongs in the event
    execute: async ({ pin }) => ({ events: [{ type: 'link.shared', aggregate_type: 'link', aggregate_id: 'l', payload: { linkId: 'l', pinHash: await hashPasswordAsync(pin) } }], result: null }),
  })
  kernel.registerQuery({ name: 'roster', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.any(), handler: async () => db.prepare(`SELECT name FROM ${users}`).all() })
  more?.()
  kernel.sealRegistries()

  const run = (name: string, input: Record<string, unknown>, me: kernel.Identity): Promise<any> =>
    kernel.executeCommand(name, { ...input, contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf(name)!, protocolVersion: kernel.PROTOCOL_VERSION } }, me)
  /** The login of kernel 0.14, as its auth.ts had it: users.password and nothing else */
  const loginOf014 = async (email: string, password: string): Promise<boolean> => {
    const user = (await db.prepare(`SELECT * FROM ${users} WHERE email = ?`).get(email)) as { status: string; password: string | null } | null | undefined
    return !!user && user.status === 'active' && (await verifyPasswordAsync(password, user.password))
  }
  const rows = async (name: string): Promise<Array<Record<string, any>>> => ((await db.prepare(`SELECT * FROM ${table(name)}`).all()) as object[]).map((r) => ({ ...r }))
  return { port, table, run, rows, loginOf014 }
}
export type App = ReturnType<typeof assembleApp>
