/**
 * Everything of this package that touches a database, as scenes both engines run (sqlite.test.ts · postgres.test.ts).
 */
import assert from 'node:assert/strict'
import crypto, { scryptSync } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { decodeJwt, SignJWT } from 'jose'
import * as kernel from '@sudoke/kernel'
import {
  checkPassword, ensureIdentityTables, ensureUser, hashPasswordAsync, identityFromToken, issueDelegationToken, issueUserToken,
  login, passwordMigrationStatus, registerIdentity, setPassword, storePasswordHash, usersSource, verifyPassword, verifyPasswordAsync,
} from '../src/index.js'
import { assembleApp, OLD_FIELDS, SECRET, USERS_OF_0_14, type App, type AppOptions } from './app.js'
import { migrationScenes, olderHash } from './migration-scenes.js'
import { orderScenes } from './migration-orders.js'

export interface OpenedStore {
  /** The adapter on this store, opened once more at each call like another process does */
  open(): kernel.StoragePort
  close(): Promise<void> | void
}
type Test = (name: string, fn: () => Promise<void>) => void

const HOUR = 3_600_000
const { db } = kernel

/** The JSON lines on the standard error while `run` ran */
async function printedBy(run: () => Promise<unknown>): Promise<Array<Record<string, any>>> {
  const lines: Array<Record<string, any>> = []
  const { error } = console
  console.error = (line: string) => void lines.push(JSON.parse(line))
  try {
    await run()
  } finally {
    console.error = error
  }
  return lines
}

/** What the engines do not have in common: `emptied` is what an account without a password has in users.password once it was cleared, in the table that 0.14 made */
export interface EngineTruth {
  emptied: '' | null
}

/** How much scrypt computes while `run` runs, in blocks: what takes the time of a login, without a clock */
async function workOf(run: () => Promise<unknown>): Promise<number> {
  const real = crypto.scrypt
  let work = 0
  crypto.scrypt = ((password: string, salt: string, length: number, options: crypto.ScryptOptions, done: (err: Error | null, key: Buffer) => void) => {
    work += options.N! * options.r! * options.p!
    real(password, salt, length, options, done)
  }) as typeof crypto.scrypt
  syncBuiltinESMExports()
  try {
    await run()
  } finally {
    crypto.scrypt = real
    syncBuiltinESMExports()
  }
  return work
}

/** The adapter with a list of the statements that are asked through `db`, for a test that counts them */
function recorded(port: kernel.StoragePort): { port: kernel.StoragePort; statementsOf(run: () => Promise<unknown>): Promise<string[]> } {
  let asked: string[] = []
  const { sql } = port
  const spy: kernel.SqlDialect = {
    ...sql,
    prepare: (text) => {
      const { get, all, run } = sql.prepare(text)
      const of = <T>(call: (...args: any[]) => T) => (...args: any[]) => (asked.push(text.replace(/\s+/g, ' ').trim()), call(...args))
      return { get: of(get), all: of(all), run: of(run) }
    },
  }
  return {
    port: new Proxy(port, { get: (on, name) => (name === 'sql' ? spy : Reflect.get(on, name)) }),
    statementsOf: async (run) => {
      asked = []
      await run()
      return asked
    },
  }
}

export function identityScenes(engine: string, test: Test, store: () => Promise<OpenedStore>, truth: EngineTruth): void {
  const scene = (name: string, fn: (s: OpenedStore) => Promise<void>) =>
    test(`${engine}: ${name}`, async () => {
      const s = await store()
      try {
        await fn(s)
      } finally {
        await s.close()
      }
    })
  /** The app on a new store with its tables, an administrator and somebody who registered */
  const started = async (s: OpenedStore, options: AppOptions = {}) => {
    const app = assembleApp(s.open(), options)
    await ensureIdentityTables()
    const adminId = await ensureUser('admin@t.dev', 'Admin', 'admin', 'admin-pw')
    const admin = (await kernel.loadIdentity(adminId))!
    const made = await app.run('account.register', { email: 'mina@t.dev', name: 'Mina', role: 'clerk' }, admin)
    assert.ok(made.ok, JSON.stringify(made))
    const { userId, temporaryPassword } = made.result
    return { app, admin, userId, temporaryPassword, mina: (await kernel.loadIdentity(userId))! }
  }
  const set = (app: App, assignment: string, id: string) => db.prepare(`UPDATE ${app.table('users')} SET ${assignment} WHERE id = ?`).run(id)
  const delegate = (app: App, d: { id: string; subjectId: string; scopes?: string[]; expiresAt?: Date; revokedAt?: string }) =>
    db
      .prepare(`INSERT INTO ${app.table('delegations')} (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(d.id, d.subjectId, 'Agent', JSON.stringify(d.scopes ?? ['*']), new Date().toISOString(), (d.expiresAt ?? new Date(Date.now() + HOUR)).toISOString(), d.revokedAt ?? null)
  const bearer = async (userId: string) => `Bearer ${await issueUserToken(userId)}`

  // ——— login and passwords

  scene('login — the right pair answers a token that identifies the account; anything else answers null', async (s) => {
    const { app, userId, temporaryPassword } = await started(s)
    const ok = (await login('mina@t.dev', temporaryPassword))!
    assert.deepEqual(ok.user, { id: userId, email: 'mina@t.dev', name: 'Mina', role: 'clerk' })
    assert.equal((await identityFromToken(`Bearer ${ok.token}`))?.userId, userId)
    for (const [email, password] of [[undefined, undefined], ['mina@t.dev', undefined], ['mina@t.dev', 12], [{ $ne: null }, 'pw'], ['nobody@t.dev', 'pw'], ['mina@t.dev', 'wrong'], ['mina@t.dev', '']] as const)
      assert.equal(await login(email as never, password as never), null, JSON.stringify([email, password]))
    // fail closed: only the explicitly active status, and only a role the assembly knows
    for (const status of ['deprecated', 'mystery', 'ACTIVE']) {
      await set(app, `status = '${status}'`, userId)
      assert.equal(await login('mina@t.dev', temporaryPassword), null, status)
      assert.equal(await identityFromToken(`Bearer ${ok.token}`), null, status)
    }
    await set(app, `status = 'active', role = 'intern'`, userId)
    const lines = await printedBy(async () => assert.equal(await login('mina@t.dev', temporaryPassword), null))
    assert.deepEqual(lines.map((l) => [l.code, l.role]), [['identity.role_not_registered', 'intern']])
  })

  scene('a password changes with the command that changes it, and is in the vault alone', async (s) => {
    const { app, admin, mina, temporaryPassword } = await started(s)
    assert.equal((await app.run('account.changePassword', { currentPassword: 'wrong', newPassword: 'new-pw' }, mina)).code, 'account.wrong_password')
    assert.ok(await login('mina@t.dev', temporaryPassword))
    assert.ok((await app.run('account.changePassword', { currentPassword: temporaryPassword, newPassword: 'new-pw' }, mina)).ok)
    assert.equal(await login('mina@t.dev', temporaryPassword), null)
    assert.ok(await login('mina@t.dev', 'new-pw'))
    // refused after the hash was written: the vault takes part in the transaction
    const vault = await app.rows('user_credentials')
    assert.equal((await app.run('account.register', { email: 'x@t.dev', name: 'X', role: 'clerk', fail: true }, admin)).ok, false)
    assert.deepEqual(await app.rows('user_credentials'), vault)
    assert.equal(vault.length, 2)
    assert.ok(vault.every((r) => r.password_hash.startsWith('scrypt$') && !Number.isNaN(Date.parse(r.updated_at))))
    const elsewhere = JSON.stringify([await app.rows('events'), await app.rows('attempts'), await app.rows('idempotency'), await app.rows('users')])
    for (const word of ['scrypt$', temporaryPassword, 'new-pw', 'admin-pw']) assert.ok(!elsewhere.includes(word), word)
    // a replay empties and fills the accounts, and leaves the passwords alone
    await db.prepare(`DELETE FROM ${app.table('users')} WHERE email = 'admin@t.dev'`).run() // no event tells of the first account
    await kernel.rebuildProjections()
    assert.deepEqual(await app.rows('user_credentials'), vault)
    assert.ok(await login('mina@t.dev', 'new-pw'))
  })

  scene('under the table check: what is written is what is declared', async (s) => {
    const { app, admin } = await started(s, { more: kernel.enableTableCheck })
    const made = await app.run('account.register', { email: 'joon@t.dev', name: 'Joon', role: 'clerk' }, admin)
    assert.ok(made.ok, JSON.stringify(made))
    assert.ok(await login('joon@t.dev', made.result.temporaryPassword))
    assert.deepEqual(await kernel.verifyProjectionTables(), [])
  })

  scene('checkPassword and an account without a password', async (s) => {
    const { app, userId, temporaryPassword } = await started(s)
    assert.equal(await checkPassword(userId, temporaryPassword), true)
    for (const wrong of ['', undefined, null, 'x']) assert.equal(await checkPassword(userId, wrong as never), false)
    const robot = await ensureUser('clock@t.dev', 'Clock', 'clerk')
    assert.equal(await checkPassword(robot, ''), false)
    assert.equal(await login('clock@t.dev', ''), null)
    assert.equal((await kernel.loadIdentity(robot))?.name, 'Clock', 'somebody all the same, for a surface that knows it otherwise')
    await setPassword(robot, 'now it has one')
    assert.ok(await login('clock@t.dev', 'now it has one'))
    assert.equal((await app.rows('user_credentials')).length, 3)
  })

  scene('an assembly that does not declare the vault cannot write to it, and is told what to add', async (s) => {
    assembleApp(s.open(), { passwords: 'event' })
    await ensureIdentityTables()
    await assert.rejects(() => setPassword('u', 'pw'), /Not declared as a table outside the ledger: user_credentials/)
    await ensureUser('admin@t.dev', 'Admin', 'admin', 'admin-pw')
    assert.ok(await login('admin@t.dev', 'admin-pw'), 'the first account does not depend on it')
  })

  scene('an empty password is stored nowhere: not for the first account, not by a command, not as a hash', async (s) => {
    const app = assembleApp(s.open())
    await ensureIdentityTables()
    const isRefused = (err: kernel.GateError) => err.code === 'gate.schema_invalid' && /password is empty/.test(err.message)
    // nothing a person can see: blanks, control characters, zero-width and direction marks, fillers, variation selectors, tags
    for (const empty of ['', ' ', '\n', '\u00a0\u3000', '\u200b', '\u200c\u200d\u2060\ufeff', ' \u200b\t', '\u00ad', '\u034f', '\u3164\u115f', '\u202e\u2066', '\ufe0f', '\u2800', '\ufffa', '\u0000', '\u{e0020}']) {
      await assert.rejects(() => ensureUser('admin@t.dev', 'Admin', 'admin', empty), isRefused) // what an unset variable gives
      await assert.rejects(() => setPassword('u', empty), isRefused)
      await assert.rejects(() => hashPasswordAsync(empty), isRefused)
    }
    assert.deepEqual([await app.rows('users'), await app.rows('user_credentials')], [[], []])
    // one that can be seen is not judged, whatever is around it
    for (const visible of ['a', '\u200b.\u200b', ' 1', '\u0600', '\u{1f468}\u200d\u{1f469}']) assert.ok(await verifyPasswordAsync(visible, await hashPasswordAsync(visible)), JSON.stringify(visible))
    const adminId = await ensureUser('admin@t.dev', 'Admin', 'admin', 'pw')
    assert.equal(await ensureUser('admin@t.dev', 'Admin', 'admin', ''), adminId, 'the account is there: nothing is stored, and the app boots')
    const res = await app.run('account.changePassword', { currentPassword: 'pw', newPassword: '' }, (await kernel.loadIdentity(adminId))!)
    assert.deepEqual([res.ok, res.code, res.recovery.action], [false, 'gate.schema_invalid', 'fix_input'])
    // a hash that was made of one long ago is not judged at a login
    await db.prepare(`UPDATE ${app.table('user_credentials')} SET password_hash = ?`).run(olderHash(''))
    assert.ok(await login('admin@t.dev', ''))
  })

  scene('a refused login does the same work whoever it was: unknown, not in force, without a password, an old hash, or a wrong one', async (s) => {
    for (const readOldPasswords of [false, true]) {
      const { app, userId } = await started(s, { readOldPasswords })
      await ensureUser('clock@t.dev', 'Clock', 'clerk')
      const old = await ensureUser('old@t.dev', 'Old', 'clerk')
      await db.prepare(`DELETE FROM ${app.table('user_credentials')} WHERE user_id = ?`).run(old)
      await db.prepare(`INSERT INTO ${app.table('user_credentials')} (user_id, password_hash, updated_at) VALUES (?, ?, '')`).run(old, olderHash('old-pw'))
      const off = await ensureUser('off@t.dev', 'Off', 'clerk', 'off-pw')
      await set(app, `status = 'deprecated'`, off)
      const work = await workOf(() => login('mina@t.dev', 'wrong'))
      assert.equal(work, 2 ** 15 * 8 * 3, 'one verification at the present cost')
      for (const [who, password] of [['nobody', 'x'], ['off', 'off-pw'], ['off', 'x'], ['clock', 'x'], ['clock', ''], ['old', 'x'], ['mina', '']])
        assert.equal(await workOf(async () => assert.equal(await login(`${who}@t.dev`, password), null)), work, `${who} ${password}`)
      assert.equal(await workOf(() => checkPassword(userId, 'wrong')), work)
      await db.exec(`DELETE FROM ${app.table('user_credentials')}`)
      await db.exec(`DELETE FROM ${app.table('users')}`)
    }
  })

  scene('a login asks one statement whoever it is, and one more for somebody who is let in, also while the old passwords are read', async (s) => {
    const { port, statementsOf } = recorded(s.open())
    const app = assembleApp(port)
    const [users, vault] = [app.table('users'), app.table('user_credentials')]
    await ensureIdentityTables()
    for (const who of ['kept', 'off', 'old', 'both']) await ensureUser(`${who}@t.dev`, who, 'clerk', `${who}-pw`)
    await ensureUser('none@t.dev', 'none', 'clerk')
    await db.exec(`UPDATE ${users} SET status = 'deprecated' WHERE email = 'off@t.dev'`)
    // 'old' has its password in users.password alone, 'both' one from before there
    const old = (await app.rows('users')).find((r) => r.email === 'old@t.dev')!.id
    await db.prepare(`UPDATE ${users} SET password = (SELECT password_hash FROM ${vault} WHERE user_id = ?) WHERE id = ?`).run(old, old)
    await db.prepare(`DELETE FROM ${vault} WHERE user_id = ?`).run(old)
    await db.prepare(`UPDATE ${users} SET password = ? WHERE email = 'both@t.dev'`).run(await hashPasswordAsync('from before'))
    for (const readOldPasswords of [false, true]) {
      assembleApp(port, { readOldPasswords })
      const asks = async (who: string, password: string, isLetIn: boolean) => {
        const asked = await statementsOf(async () => assert.equal((await login(`${who}@t.dev`, password)) !== null, isLetIn, `${who} ${password}`))
        assert.equal(asked.length, isLetIn ? 2 : 1, `${who} ${password}, readOldPasswords ${readOldPasswords}: ${asked.length} statements: ${asked.join(' ; ')}`)
        return asked
      }
      const refused = await asks('kept', 'wrong', false)
      for (const [who, password] of [['nobody', 'x'], ['off', 'off-pw'], ['off', 'x'], ['none', 'x'], ['none', ''], ['old', 'x'], ['both', 'x'], ['both', 'from before']])
        assert.deepEqual(await asks(who, password, false), refused, `${who} ${password}`)
      for (const who of ['kept', 'both']) assert.equal((await asks(who, `${who}-pw`, true))[0], refused[0])
      assert.equal((await asks('old', 'old-pw', readOldPasswords))[0], refused[0])
      assert.equal((await statementsOf(async () => assert.equal(await checkPassword(old, 'old-pw'), readOldPasswords))).length, 1)
    }
  })

  scene('users.password may go, and come back, while the process that reads it runs', async (s) => {
    const { app, admin } = await started(s, { readOldPasswords: true })
    const old = await ensureUser('old@t.dev', 'Old', 'clerk')
    const [users, vault, hash] = [app.table('users'), app.table('user_credentials'), await hashPasswordAsync('old-pw')]
    const fill = () => db.prepare(`UPDATE ${users} SET password = ? WHERE id = ?`).run(hash, old)
    await db.prepare(`DELETE FROM ${vault} WHERE user_id = ?`).run(old)
    await fill()
    assert.ok(await login('old@t.dev', 'old-pw'))
    await db.exec(`ALTER TABLE ${users} DROP COLUMN password`)
    assert.equal(await login('old@t.dev', 'old-pw'), null)
    assert.equal(await checkPassword(old, 'old-pw'), false)
    assert.ok(await login('admin@t.dev', 'admin-pw'))
    assert.equal(await checkPassword(admin.userId, 'admin-pw'), true)
    // in a command nothing may fail on the way: it would end the transaction
    assert.equal((await app.run('session.open', { email: 'admin@t.dev', password: 'admin-pw' }, admin)).result, true)
    await db.exec(`ALTER TABLE ${users} ADD COLUMN password TEXT`)
    await fill()
    assert.ok(await login('old@t.dev', 'old-pw'))
  })

  scene('a row of the vault that holds nothing is still a row, and checkPassword needs no account', async (s) => {
    const app = assembleApp(s.open(), { readOldPasswords: true })
    const vault = app.table('user_credentials')
    await db.exec(USERS_OF_0_14(app.table('users')))
    await db.exec(`CREATE TABLE ${vault} (user_id TEXT PRIMARY KEY, password_hash TEXT, updated_at TEXT)`) // a DDL of the app's own
    await ensureIdentityTables()
    const id = await ensureUser('a@t.dev', 'A', 'clerk')
    await db.prepare(`UPDATE ${app.table('users')} SET password = ? WHERE id = ?`).run(await hashPasswordAsync('pw'), id)
    assert.ok(await login('a@t.dev', 'pw'))
    await db.prepare(`INSERT INTO ${vault} (user_id, password_hash) VALUES (?, NULL)`).run(id)
    assert.equal(await login('a@t.dev', 'pw'), null)
    assert.equal(await checkPassword(id, 'pw'), false)
    // in `execute` the password of a new account is set before the event that makes the account is applied
    await db.prepare(`INSERT INTO ${vault} (user_id, password_hash) VALUES ('to-come', ?)`).run(await hashPasswordAsync('new'))
    assert.equal(await checkPassword('to-come', 'new'), true)
  })

  scene('a login makes a hash anew that was made at a lower cost, in the vault alone, and never the other way round', async (s) => {
    const { app, userId, temporaryPassword } = await started(s)
    const stored = async () => (await app.rows('user_credentials')).find((r) => r.user_id === userId)!
    const put = (hash: string) => db.prepare(`UPDATE ${app.table('user_credentials')} SET password_hash = ? WHERE user_id = ?`).run(hash, userId)
    const others = async () => [await app.rows('events'), await app.rows('attempts'), await app.rows('idempotency'), await app.rows('users')]
    const before = await others()
    const cheap = (password: string) => `scrypt$14$8$1$${'cd'.repeat(16)}$${scryptSync(password, 'cd'.repeat(16), 32).toString('hex')}`
    for (const hash of [olderHash('p1'), cheap('p1'), olderHash('')]) {
      const password = hash === olderHash('') ? '' : 'p1'
      await put(hash)
      assert.equal(await login('mina@t.dev', 'wrong'), null)
      assert.equal((await stored()).password_hash, hash, 'a login that fails changes nothing')
      assert.ok(await login('mina@t.dev', password))
      const now = (await stored()).password_hash
      assert.match(now, /^scrypt\$15\$8\$3\$/)
      assert.ok(verifyPassword(password, now))
      assert.ok(await login('mina@t.dev', password))
      assert.equal((await stored()).password_hash, now, 'once')
    }
    const dear = `scrypt$16$8$3$${'ef'.repeat(16)}$${scryptSync('p2', 'ef'.repeat(16), 32, { N: 2 ** 16, r: 8, p: 3, maxmem: 2 ** 28 }).toString('hex')}`
    await put(dear)
    assert.ok(await login('mina@t.dev', 'p2'))
    assert.equal((await stored()).password_hash, dear, 'one that was made at a higher cost stays')
    assert.deepEqual(await others(), before)
    assert.equal(await login('mina@t.dev', temporaryPassword), null)
  })

  scene('what a login writes never decides over the login: a vault it may not write, a command around it, a change beside it', async (s) => {
    const { app, admin, userId } = await started(s)
    const row = async () => (await app.rows('user_credentials')).find((r) => r.user_id === userId)
    const old = () => db.prepare(`UPDATE ${app.table('user_credentials')} SET password_hash = ? WHERE user_id = ?`).run(olderHash('p1'), userId)
    await old()
    // inside a command: with the handle of the vault, in the transaction of the command
    const lines = await printedBy(async () => assert.deepEqual((await app.run('session.open', { email: 'mina@t.dev', password: 'p1' }, admin)).result, true))
    assert.deepEqual(lines, [])
    assert.ok((await row())!.password_hash.startsWith('scrypt$'))
    // a password that is set, or taken away, while the login computes stays so
    for (const beside of [await hashPasswordAsync('beside'), '']) {
      await old()
      await Promise.all([login('mina@t.dev', 'p1'), db.prepare(`UPDATE ${app.table('user_credentials')} SET password_hash = ? WHERE user_id = ?`).run(beside, userId)])
      assert.equal((await row())!.password_hash, beside)
    }
    // a vault that refuses the write
    await old()
    const port = s.open()
    const { sql } = port
    const readOnly = { ...sql, prepare: (text: string) => (/^(INSERT|UPDATE)/.test(text) ? { ...sql.prepare(text), run: async () => { throw Object.assign(new Error('permission denied for table user_credentials: hunter2'), { code: '42501' }) } } : sql.prepare(text)) }
    assembleApp(new Proxy(port, { get: (on, name) => (name === 'sql' ? readOnly : Reflect.get(on, name)) }))
    const said = await printedBy(async () => {
      for (const _ of [1, 2]) assert.ok(await login('mina@t.dev', 'p1'))
    })
    assert.deepEqual(said.map((l) => [l.code, l.errorCode, JSON.stringify(l).includes('hunter2')]), [['identity.vault_not_updated', '42501', false]])
    assert.equal((await row())!.password_hash, olderHash('p1'))
  })

  // ——— the first account

  scene('ensureUser — one account for an e-mail address, whoever asks first and however often', async (s) => {
    const app = assembleApp(s.open())
    await ensureIdentityTables()
    const ids = await Promise.all(Array.from({ length: 4 }, (_, i) => ensureUser('admin@t.dev', `Admin ${i}`, 'admin', `pw-${i}`)))
    assert.equal(new Set(ids).size, 1)
    const [row, ...others] = await app.rows('users')
    assert.equal(others.length, 0)
    const winner = Number(row.name.slice(6))
    assert.ok(await login('admin@t.dev', `pw-${winner}`), 'the name and the password are of the same call')
    assert.equal(await ensureUser('admin@t.dev', 'Other', 'clerk', 'other'), ids[0])
    assert.deepEqual(await app.rows('users'), [row], 'an existing account stays as it is')
    assert.equal(await login('admin@t.dev', 'other'), null)
  })

  // ——— tokens

  scene('user tokens — their lifetime, and every header that is no identity', async (s) => {
    const { app, userId } = await started(s)
    const token = await issueUserToken(userId)
    const life = (t: string) => decodeJwt(t).exp! - decodeJwt(t).iat!
    assert.equal(life(token), 43_200)
    for (const header of [undefined, '', token, `bearer ${token}`, 'Bearer not-a-jwt', `Bearer ${await issueUserToken('no-such-user')}`]) assert.equal(await identityFromToken(header), null, String(header).slice(0, 12))
    assert.equal((await identityFromToken(`Bearer ${token}`))?.userId, userId)
    const sign = (payload: object, key: string, alg = 'HS256', exp: string | number = '1h') => new SignJWT({ ...payload }).setProtectedHeader({ alg }).setIssuedAt().setExpirationTime(exp).sign(new TextEncoder().encode(key))
    assert.ok(await identityFromToken(`Bearer ${await sign({ sub: userId }, SECRET)}`), 'the control')
    for (const [why, forged] of [
      ['another secret', await sign({ sub: userId }, 'not-the-secret')],
      ['expired', await sign({ sub: userId }, SECRET, 'HS256', Math.floor(Date.now() / 1000) - 60)],
      ['another algorithm', await sign({ sub: userId }, SECRET.repeat(4), 'HS512')],
      ['no subject', await sign({}, SECRET)],
      ['an empty delegation', await sign({ sub: userId, del: '' }, SECRET)],
      ['a delegation that is null', await sign({ sub: userId, del: null }, SECRET)],
    ] as const)
      assert.equal(await identityFromToken(`Bearer ${forged}`), null, why)
    // the token carries only the id: a role taken away applies to the next request
    await set(app, `role = 'admin'`, userId)
    assert.equal((await identityFromToken(`Bearer ${token}`))?.role, 'admin')

    assembleApp(s.open(), { userTokenTtlSeconds: 1800 })
    assert.equal(life(await issueUserToken(userId)), 1800)
    assert.ok(await identityFromToken(`Bearer ${token}`), 'a token already issued keeps the expiry it carries')
  })

  scene('agent tokens — signed inside execute, the stored row decides, and every stale one is refused', async (s) => {
    const { app, admin, userId, mina } = await started(s)
    await delegate(app, { id: 'del-ok', subjectId: userId, scopes: ['read:roster'] })
    const { token } = (await app.run('delegation.token', { id: 'del-ok' }, mina)).result
    const agent = (await identityFromToken(`Bearer ${token}`))!
    assert.deepEqual([agent.userId, agent.act, agent.delegation], [userId, 'Agent', { id: 'del-ok', name: 'Agent', scopes: ['read:roster'] }], "the row's scopes, not the wider ones in the token")
    assert.ok(((await kernel.executeQuery('roster', {}, agent)) as { ok: boolean }).ok)
    const of = (id: string, subjectId = userId, expiresAt = new Date(Date.now() + HOUR)) => issueDelegationToken({ id, subjectId, name: 'Agent', scopes: ['*'] }, expiresAt)
    await delegate(app, { id: 'del-foreign', subjectId: admin.userId })
    await delegate(app, { id: 'del-revoked', subjectId: userId, revokedAt: new Date().toISOString() })
    await delegate(app, { id: 'del-expired', subjectId: userId, expiresAt: new Date(Date.now() - 1000) })
    const [head, body, signature] = token.split('.')
    const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), del: undefined })).toString('base64url')
    for (const [why, stale] of [
      ['wrong owner', of('del-foreign')],
      ['revoked', of('del-revoked')],
      ['expired row', of('del-expired')],
      ['expired token', of('del-ok', userId, new Date(Date.now() - 60_000))],
      ['unknown delegation', of('del-missing')],
      ['the delegation cut out of a signed token', `${head}.${altered}.${signature}`],
    ])
      assert.equal(await identityFromToken(`Bearer ${stale}`), null, why)
    await set(app, `status = 'deprecated'`, userId)
    assert.equal(await identityFromToken(`Bearer ${token}`), null, 'the owner is inactive')
  })

  scene('tokens and the hash that kernel 0.14 made are valid under the same secret', async (s) => {
    // from a run of the 0.14.0 code with jwtSecret 'compat-0.14-secret'; the user token was issued with the clock at 2099-12-31T12:00Z
    const USER = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTAuMTQiLCJpYXQiOjQxMDI0MDE2MDAsImV4cCI6NDEwMjQ0NDgwMH0.kUbtksCiTyTsj9XjTustHlDlG-r7x4W4EpbfsrE6xDQ'
    const AGENT =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTAuMTQiLCJhY3QiOiJuaWdodC1ydW5uZXIiLCJkZWwiOiJkZWwtMC4xNCIsInNjb3BlcyI6WyJpdGVtLmNyZWF0ZSJdLCJpYXQiOjE3OTgyNDMzMzIsImV4cCI6NDEwMjQ0NDgwMH0.L3-z1W93OOK2XiHeD8oFKl3Ht8lCxSZpuVG_q_Czdxs'
    const HASH = 'scrypt$15$8$3$ffbc5bcd4e1deb9406bca57ff71cdfb0$babd22043e9a6e60b5581cc4a224f3af3cd88e25aba5f5f4207911b652d8d72b'
    const app = assembleApp(s.open(), { secret: 'compat-0.14-secret', readOldPasswords: true })
    await db.exec(USERS_OF_0_14(app.table('users')))
    await ensureIdentityTables()
    await db.prepare(`INSERT INTO ${app.table('users')} (id, email, name, role, password) VALUES ('user-0.14', 'a@t.dev', 'A', 'clerk', ?)`).run(HASH)
    await delegate(app, { id: 'del-0.14', subjectId: 'user-0.14', scopes: ['item.create'] })
    assert.equal((await identityFromToken(`Bearer ${USER}`))?.userId, 'user-0.14')
    assert.deepEqual((await identityFromToken(`Bearer ${AGENT}`))?.delegation, { id: 'del-0.14', name: 'Agent', scopes: ['item.create'] })
    assert.ok(await login('a@t.dev', 'correct horse 0.14'))
    assembleApp(s.open(), { secret: new TextEncoder().encode('compat-0.14-secret') })
    assert.ok(await identityFromToken(`Bearer ${USER}`), 'the same secret as bytes, as storageOf().jwtSecret() answers it')
    assembleApp(s.open(), { secret: 'another' })
    assert.equal(await identityFromToken(`Bearer ${USER}`), null)
  })

  // ——— registration and tables

  scene('registerIdentity refuses what it cannot work with, and what is used before it says so', async (s) => {
    kernel.resetKernelForTests()
    for (const secret of [undefined, '', new Uint8Array(0), 5]) assert.throws(() => registerIdentity({ secret } as never), /secret is missing or empty/)
    for (const userTokenTtlSeconds of [0, 59, 31 * 86_400, '12h']) assert.throws(() => registerIdentity({ secret: 's', userTokenTtlSeconds } as never), /from 60 to 2592000/)
    assert.throws(() => registerIdentity({ secret: 's', ttl: 5 } as never), /unknown option ttl/)
    registerIdentity({ secret: 's' })
    assert.throws(() => registerIdentity({ secret: 's' }), /called twice/)
    assembleApp(s.open())
    assert.throws(() => registerIdentity({ secret: 's' }), /sealed/)
  })

  scene('a short secret is accepted, and the boot says so', async (s) => {
    const found = (secret: string | Uint8Array) => {
      kernel.resetKernelForTests()
      registerIdentity({ secret })
      return kernel.assemblyDiagnostics().map((d) => d.code)
    }
    for (const secret of ['x', 'y'.repeat(31), new Uint8Array(31)]) assert.deepEqual(found(secret), ['identity.short_secret'])
    for (const secret of ['y'.repeat(32), 'é'.repeat(16), new Uint8Array(32)]) assert.deepEqual(found(secret), [])
    const lines = await printedBy(async () => void assembleApp(s.open(), { secret: 'tiny-secret' }))
    assert.deepEqual(lines.map((l) => l.code), ['identity.short_secret'])
    assert.ok(!JSON.stringify([lines, kernel.assemblyDiagnostics()]).includes('tiny'))
  })

  scene('the secret as a function: asked at the first use, kept once it is good, and a missing one never looks like a wrong password', async (s) => {
    const { userId, mina, temporaryPassword } = await started(s) // under the same secret as a value
    const header = await bearer(userId)
    let [answer, calls]: [() => unknown, number] = [() => assert.fail('asked at the assembly'), 0]
    const { port, statementsOf } = recorded(s.open())
    const app = assembleApp(port, { secret: (() => (calls++, answer())) as () => string })
    assert.deepEqual(kernel.assemblyDiagnostics(), [])
    assert.equal(await identityFromToken(undefined), null, 'a request without a token: there is nothing to check')
    assert.equal(calls, 0)

    const isDefect = (err: kernel.GateError) => {
      const { code, recovery } = kernel.refusalShapeOf(err)
      return err instanceof kernel.GateError && code === 'gate.execution_failed' && recovery?.action === 'stop' && !/hunter2/.test(`${err.stack} ${String(err.cause)}`)
    }
    const defects: Array<[RegExp, () => unknown]> = [
      [/it threw \(SyntaxError\)/, () => JSON.parse('hunter2')], // the text of this error quotes what it was given
      [/answered nothing/, () => undefined],
      [/answered nothing/, () => null],
      [/is empty/, () => ''],
      [/is empty/, () => new Uint8Array(0)],
      [/neither text nor bytes/, () => ({ secret: 'hunter2' })],
      [/a promise/, () => Promise.resolve('hunter2')],
      [/a promise/, () => Promise.reject(new Error('hunter2'))], // nor may it end the process as a rejection nobody handled
    ]
    const said: string[] = []
    for (const [why, defect] of defects) {
      answer = defect
      const at: number = calls
      const lines = await printedBy(async () => {
        for (const password of [temporaryPassword, 'wrong']) assert.deepEqual(await statementsOf(() => assert.rejects(() => login('mina@t.dev', password), isDefect)), [], 'before anything is asked about the account')
        for (const token of [header, 'Bearer forged']) await assert.rejects(() => identityFromToken(token), isDefect)
        await assert.rejects(() => issueUserToken(userId), isDefect)
        assert.equal((await app.run('delegation.token', { id: 'd' }, mina)).code, 'gate.execution_failed')
      })
      assert.equal(calls - at, 6, 'every use asks again')
      for (const line of lines) {
        assert.equal(line.code, 'identity.secret_unavailable')
        assert.match(line.hint, /registerIdentity/)
        assert.match(line.hint, why)
      }
      said.push(...lines.map((l) => l.hint))
      assert.ok(!JSON.stringify(lines).includes('hunter2'))
    }
    assert.deepEqual([said.length, new Set(said).size], [5, 5], 'one line for each cause, not for each request')

    answer = () => SECRET
    const at = calls
    const lines = await printedBy(async () => {
      assert.equal((await identityFromToken(header))?.userId, userId)
      answer = () => 'another one, that nobody asks for any more'
      assert.equal(await login('mina@t.dev', 'wrong'), null)
      assert.equal((await identityFromToken(`Bearer ${(await login('mina@t.dev', temporaryPassword))!.token}`))?.userId, userId)
    })
    assert.deepEqual([calls - at, lines], [1, []])
  })

  scene('a short secret from a function is judged when it is asked for: said once, and no finding of the assembly', async (s) => {
    assembleApp(s.open(), { secret: () => 'tiny-secret' })
    const issue = async () => void (await issueUserToken('u'), await issueUserToken('u'))
    const lines = await printedBy(issue)
    assert.deepEqual([lines.map((l) => l.code), kernel.assemblyDiagnostics()], [['identity.short_secret'], []])
    assert.match(lines[0].hint, /shorter than 32 bytes/)
    assert.ok(!JSON.stringify(lines).includes('tiny'))
    assembleApp(s.open(), { secret: () => new Uint8Array(32) })
    assert.deepEqual(await printedBy(issue), [])
    kernel.resetKernelForTests()
    assert.throws(() => registerIdentity({ secret: (async () => 'x') as never }), /secret is an async function/)
  })

  scene('the accounts alone — an app that signs people in by itself registers the source and nothing else', async (s) => {
    kernel.resetKernelForTests()
    kernel.registerStorage(s.open())
    kernel.registerIdentitySource(usersSource)
    kernel.registerRoles(['admin'])
    await ensureIdentityTables()
    const id = await ensureUser('admin@t.dev', 'Admin', 'admin')
    assert.equal((await kernel.loadIdentity(id))?.role, 'admin')
  })

  scene('tables that are missing are named to the operator, and nobody is told to sign in again or to retry', async (s) => {
    const app = assembleApp(s.open())
    const me = { userId: 'u', name: 'U', role: 'clerk', scopes: [] }
    const isNotPrepared = (err: kernel.GateError) => err instanceof kernel.GateError && err.code === 'gate.storage_not_prepared'
    const lines = await printedBy(async () => {
      await assert.rejects(() => login('mina@t.dev', 'pw'), isNotPrepared)
      await assert.rejects(async () => identityFromToken(await bearer('u')), isNotPrepared)
      assert.equal((await app.run('delegation.token', { id: 'd' }, me)).code, 'gate.storage_not_prepared')
      await assert.rejects(() => ensureUser('admin@t.dev', 'A', 'admin'), { code: 'STORAGE_NOT_PREPARED' })
      await assert.rejects(() => passwordMigrationStatus(OLD_FIELDS), { code: 'STORAGE_NOT_PREPARED' })
    })
    assert.equal(lines.length, 1)
    assert.match(lines[0].hint, app.port.kernelSchema === undefined ? /call ensureIdentityTables\(\)/ : /ensureIdentityTables\(\).*identitySchemaSql\(/)
    await ensureIdentityTables()
    await ensureUser('admin@t.dev', 'A', 'admin', 'pw')
    assert.ok(await login('admin@t.dev', 'pw'), 'the same process goes on')
  })

  scene('ensureIdentityTables — repeatable, by several at once, and never on a table of the app', async (s) => {
    const app = assembleApp(s.open())
    await Promise.all([1, 2, 3].map(() => ensureIdentityTables()))
    await ensureUser('admin@t.dev', 'A', 'admin', 'pw')
    const before = [await app.rows('users'), await app.rows('user_credentials')]
    await ensureIdentityTables()
    assert.deepEqual([await app.rows('users'), await app.rows('user_credentials')], before)
    await db.exec(`DROP TABLE ${app.table('user_credentials')}`)
    await db.exec(`CREATE TABLE ${app.table('user_credentials')} (id TEXT, note TEXT)`)
    await assert.rejects(() => ensureIdentityTables(), /holds a table named user_credentials that is not the one of @sudoke\/identity/)
  })

  // ——— moving the passwords out of the ledger: migration-scenes.ts

  migrationScenes(scene, truth)
  orderScenes(scene)

  scene('an account is added to the table of 0.14 without a password, first account included', async (s) => {
    const app = assembleApp(s.open())
    await db.exec(USERS_OF_0_14(app.table('users')))
    await ensureIdentityTables()
    await ensureUser('admin@t.dev', 'Admin', 'admin', 'admin-pw')
    await ensureUser('clock@t.dev', 'Clock', 'clerk')
    assert.deepEqual((await app.rows('users')).map((r) => r.password), [truth.emptied, truth.emptied])
    assert.ok(await login('admin@t.dev', 'admin-pw'))
    await assert.rejects(() => storePasswordHash('x', 'plain text'), /nothing was stored/)
  })
}
