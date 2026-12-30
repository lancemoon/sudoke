/**
 * The way of the passwords out of the ledger (README, "Moving the passwords out of the ledger"), from what a 0.14 app left to a database without an old
 * hash, as scenes both engines run. Apps take it on live data, and its last step cannot be undone. So what is asked at every step is: does everybody get in with
 * the newest password and nobody with an older one? Every order of the steps, the changes and the rebuilds is in migration-orders.ts.
 */
import assert from 'node:assert/strict'
import { scryptSync } from 'node:crypto'
import * as kernel from '@sudoke/kernel'
import {
  clearOldPasswords, copyPasswordsToVault, dropOldPasswordHashes, ensureIdentityTables, ensureUser, findPasswordHashes, hashPasswordAsync, login, passwordMigrationStatus, removeEmptyPasswords, settleAccountsWithoutPassword,
  type OldPasswordFields, type PasswordCounts,
} from '../src/index.js'
import { assembleApp, OLD_FIELDS, USERS_OF_0_14, type App, type AppOptions } from './app.js'
import type { OpenedStore } from './scenes.js'

type Scene = (name: string, fn: (s: OpenedStore) => Promise<void>) => void
const { db } = kernel

/** As kernels up to 0.11 made a hash */
export const olderHash = (password: string): string => `${'ab'.repeat(16)}:${scryptSync(password, 'ab'.repeat(16), 32).toString('hex')}`
/** Both forms, written down here a second time: the package's own search must not be what proves that it found all */
const OLD_FORMS = [/scrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+/, /(?<![0-9a-zA-Z])[0-9a-f]{32}:[0-9a-f]{64}/]
/** Every table the kernel and this package keep, but for the one that is the place of a hash */
const TABLES = ['events', 'attempts', 'idempotency', 'delegations', 'users']

const countsOf = ({ accounts, inVault, none, withoutRow, onlyInUsers, leftInUsers, unrecognised }: PasswordCounts): PasswordCounts => ({ accounts, inVault, none, withoutRow, onlyInUsers, leftInUsers, unrecognised })
const status = () => passwordMigrationStatus(OLD_FIELDS)
/** 'done', 'may' or 'no' for each step */
const stepsIn = async (): Promise<string> => (await status()).steps.map((s) => (s.done ? 'done' : s.mayProceed ? 'may' : 'no')).join(' ')
const reasonOf = async (step: number): Promise<string> => (await status()).steps[step - 1].reason

const STEP_2: AppOptions = { passwords: 'step2', readOldPasswords: true }

/** `emptied`: what the engine leaves in users.password when it is cleared. SQLite cannot take NOT NULL back from the column that 0.14 made; on Postgres the package has */
export function migrationScenes(scene: Scene, { emptied }: { emptied: '' | null }): void {
  /** What a 0.14 app left: its table and its events. Three accounts were made by its first script, so no event tells of them */
  const left = async (s: OpenedStore) => {
    let app = assembleApp(s.open(), { passwords: 'event' })
    await db.exec(USERS_OF_0_14(app.table('users')))
    await db
      .prepare(`INSERT INTO ${app.table('users')} (id, email, name, role, password) VALUES ('seed', 'seed@t.dev', 'Seed', 'admin', ?), ('old', 'old@t.dev', 'Old', 'clerk', ?), ('ext', 'ext@t.dev', 'Ext', 'clerk', '')`)
      .run(await hashPasswordAsync('seed-pw'), olderHash('old-pw'))
    /** The password of today by name, and those that no longer count */
    const now = new Map([['seed', 'seed-pw'], ['old', 'old-pw']])
    const before: Array<[name: string, password: string]> = []
    const f = {
      get app(): App { return app },
      seed: (await kernel.loadIdentity('seed'))!,
      now,
      deploy: (options: AppOptions) => void (app = assembleApp(s.open(), options)),
      register: async (name: string, more: object = {}): Promise<string> => {
        const made = await app.run('account.register', { email: `${name}@t.dev`, name, role: 'admin', ...more }, f.seed)
        assert.ok(made.ok, JSON.stringify(made) + made.cause)
        now.set(name, made.result.temporaryPassword)
        return made.result.userId
      },
      change: async (name: string, id: string, newPassword: string) => {
        const res = await app.run('account.changePassword', { currentPassword: now.get(name), newPassword }, (await kernel.loadIdentity(id))!)
        assert.ok(res.ok, `${name}: ${JSON.stringify(res)}`)
        before.push([name, now.get(name)!])
        now.set(name, newPassword)
      },
      remove: async (name: string, id: string) => {
        assert.ok((await app.run('account.removePassword', { userId: id }, f.seed)).ok)
        before.push([name, now.get(name)!])
        now.delete(name)
      },
      /** Who does not get in with the password of today, and who with an older one, by one of the two logins */
      loginsBy: async (by: (email: string, password: string) => Promise<unknown>) => {
        const [out, withOld]: [string[], string[]] = [[], []]
        for (const [name, password] of now) if (!(await by(`${name}@t.dev`, password))) out.push(name)
        for (const [name, password] of before) if (await by(`${name}@t.dev`, password)) withOld.push(name)
        return { out, withOld }
      },
      settle: (userIds: unknown, more: object = {}) => app.run('account.settle', { userIds, ...more }, f.seed),
      allIsWell: async (when: string) => assert.deepEqual(await f.loginsBy(login), { out: [], withOld: [] }, when),
      inVault: async (id: string): Promise<string | undefined> => (await app.rows('user_credentials')).find((r) => r.user_id === id)?.password_hash,
      setColumn: (id: string, password: string) => db.prepare(`UPDATE ${app.table('users')} SET password = ? WHERE id = ?`).run(password, id),
    }
    return f
  }

  scene('the whole way: the status leads through it, after every step everybody gets in, and no old hash is left', async (s) => {
    const f = await left(s)
    const mina = await f.register('mina')
    await f.change('mina', mina, 'mina-1')
    const joon = await f.register('joon', { requestKey: 'r1' })
    const nara = await f.register('nara')
    await f.remove('nara', nara)
    // the ledger has a hash of the older form as well
    f.deploy({ passwords: 'event', hash: olderHash })
    await f.register('opa')
    const temporary = f.now.get('joon')!
    assert.ok(JSON.stringify(await f.app.rows('idempotency')).includes(temporary), 'an unmarked output was stored for a resend')

    assert.equal(await stepsIn(), 'may no no no')
    assert.deepEqual(countsOf(await status()), { accounts: 7, inVault: 0, none: 0, withoutRow: 7, onlyInUsers: 5, leftInUsers: 5, unrecognised: 0 })
    await assert.rejects(() => copyPasswordsToVault(OLD_FIELDS), { code: 'STORAGE_NOT_PREPARED' }, 'step 3 before step 1')

    // 1. the vault
    await ensureIdentityTables()
    assert.equal(await stepsIn(), 'done may no no')
    assert.match(await reasonOf(2), /list it in the projector/)
    assert.deepEqual(await f.loginsBy(f.app.loginOf014), { out: [], withOld: [] }, 'the version before runs on it')

    // 2. the version that writes the vault alone. Its login reads the old column for whoever has no row, and writes nothing for them
    f.deploy(STEP_2)
    assert.equal(await stepsIn(), 'done done may no')
    assert.match(await reasonOf(2), /cannot tell.*removePassword.*still runs/)
    await f.allIsWell('in step 2')
    assert.deepEqual(await f.app.rows('user_credentials'), [])
    const users = async () => (await f.app.rows('users')).sort((a, b) => (a.id < b.id ? -1 : 1))
    const column = (await users()).map((r) => [r.id, r.password])
    await f.change('joon', joon, 'joon-1')
    const yuri = await f.register('yuri')
    await f.allIsWell('after changes in step 2')
    assert.deepEqual((await users()).filter((r) => r.id !== yuri).map((r) => [r.id, r.password]), column, 'nothing goes into the old column')
    const st = await status()
    assert.deepEqual(countsOf(st), { accounts: 8, inVault: 2, none: 0, withoutRow: 6, onlyInUsers: 4, leftInUsers: 5, unrecognised: 0 })
    assert.deepEqual([st.unsettled, st.events], [5, [{ type: 'user.registered', holding: 4, hidden: 0 }, { type: 'user.passwordChanged', holding: 1, hidden: 0 }]], 'nara has none, and that is not written down yet')
    assert.match(await reasonOf(3), /Once the last instance of the version before is gone: 4 accounts have their password in users\.password.*1 account has no row in the vault and no hash in users\.password, while an event that names it holds a password\. Either .*rebuildProjections there and copyPasswordsToVault again.*settleAccountsWithoutPassword in a command/)

    // 3. the copy: whoever has no row gets one. Only of nara an event says that there was a password once, so somebody has to say that there is none
    const vault = await f.app.rows('user_credentials')
    assert.deepEqual(await copyPasswordsToVault(OLD_FIELDS), { written: 5, accounts: 8, inVault: 6, none: 1, withoutRow: 1, onlyInUsers: 0, leftInUsers: 5, unrecognised: 0, undecided: [nara] })
    assert.deepEqual([(await status()).undecided, (await status()).unsettled, await stepsIn()], [[nara], 1, 'done done may no'])
    assert.deepEqual((await f.settle([nara])).result, { written: 1, alreadyThere: 0 })
    const copied = await f.app.rows('user_credentials')
    for (const row of vault) assert.deepEqual(copied.find((r) => r.user_id === row.user_id), row, 'what is there stays')
    for (const _ of [1, 2]) assert.equal((await copyPasswordsToVault(OLD_FIELDS)).written, 0)
    assert.deepEqual(await f.app.rows('user_credentials'), copied, 'however often')
    assert.equal(await stepsIn(), 'done done done may')
    assert.match(await reasonOf(4), /Every account that has a password has a row in the vault\. To do, and it cannot be undone: deploy a version whose events no longer have the password.*5 event\(s\) hold a password: dropOldPasswordHashes.*5 row\(s\) of users\.password are not empty: clearOldPasswords$/)
    await f.allIsWell('after step 3')
    assert.deepEqual([await f.inVault('ext'), await f.inVault(nara)], ['', ''])

    // 4. the version whose events have no such field, and the old hashes go: out of the ledger and what is kept of its operations, then out of the column
    f.deploy({ passwords: 'vault' })
    assert.deepEqual(await kernel.verifyEventTranslations(), [])
    await f.allIsWell('in step 4')
    await f.change('mina', mina, 'mina-4')
    await f.register('late')
    const found = await findPasswordHashes()
    assert.deepEqual([found.events.map((e) => [e.type, e.rows]), found.users.rows], [[['user.passwordChanged', 1], ['user.registered', 4]], 5])
    const cleaned = await f.app.run('history.clean', {}, f.seed)
    assert.ok(cleaned.ok, JSON.stringify(cleaned) + cleaned.cause)
    assert.equal(cleaned.result.storedResults, 1)
    assert.equal(await stepsIn(), 'done done done may')
    assert.deepEqual(await clearOldPasswords(OLD_FIELDS), { cleared: 5, unrecognised: 0 })
    assert.deepEqual(await clearOldPasswords(OLD_FIELDS), { cleared: 0, unrecognised: 0 })
    assert.equal(await stepsIn(), 'done done done done')
    assert.equal((await findPasswordHashes()).rows, 0)
    await f.allIsWell('after step 4')
    for (const table of TABLES) for (const form of [...OLD_FORMS, new RegExp(temporary)]) assert.doesNotMatch(JSON.stringify(await f.app.rows(table)), form, table)
    assert.equal((await f.app.rows('users')).find((r) => r.id === 'seed')!.password, emptied)
    assert.equal((await f.loginsBy(f.app.loginOf014)).out.length, f.now.size, '0.14 can log nobody in')

    // and the ledger still tells of every account: only the three nobody registered are not in it
    const registered = async () => (await users()).filter((r) => !['seed', 'old', 'ext'].includes(r.id)).map(({ password: _, ...r }) => r)
    const accounts = await registered()
    assert.equal(accounts.length, 6)
    await kernel.rebuildProjections()
    assert.deepEqual(await registered(), accounts)
    f.now.delete('seed')
    f.now.delete('old')
    await f.allIsWell('after a replay')
  })

  scene('a password that is taken away is gone at once and for good: before the copy, after it, and by 0.14 the day before', async (s) => {
    const f = await left(s)
    const [mina, joon, opa] = [await f.register('mina'), await f.register('joon'), await f.register('opa')]
    await f.remove('opa', opa)
    await ensureIdentityTables()
    f.deploy(STEP_2)
    await f.remove('mina', mina)
    await f.setColumn(mina, (await f.app.rows('users')).find((r) => r.id === joon)!.password) // as if the app's event had left the column alone
    assert.equal(await f.inVault(mina), '')
    await f.allIsWell('before the copy')
    assert.deepEqual((await copyPasswordsToVault(OLD_FIELDS)).undecided, [opa])
    assert.ok((await f.settle([opa])).ok)
    await f.remove('joon', joon)
    await kernel.rebuildProjections()
    f.now.delete('seed') // no event tells of these two
    f.now.delete('old')
    await f.allIsWell('after it')
    await copyPasswordsToVault(OLD_FIELDS)
    await f.allIsWell('after another')
    assert.deepEqual([await f.inVault(mina), await f.inVault(joon), await f.inVault(opa)], ['', '', ''])
  })

  scene('a login on its way while the password is taken away, or changed, brings nothing back', async (s) => {
    const f = await left(s)
    const [mina, joon] = [await f.register('mina'), await f.register('joon')]
    await ensureIdentityTables()
    f.deploy(STEP_2)
    const onTheWay = [login('mina@t.dev', f.now.get('mina')!), login('joon@t.dev', f.now.get('joon')!)]
    await f.remove('mina', mina)
    await f.change('joon', joon, 'joon-1')
    await Promise.all(onTheWay)
    await f.allIsWell('afterwards')
  })

  scene('the copy asks for no turn in the write lane, writes nothing but rows that are not there, and leaves alone what is set beside it', async (s) => {
    const f = await left(s)
    const mina = await f.register('mina')
    await ensureIdentityTables()
    const written: string[] = []
    let turns = 0
    const port = s.open()
    const sql = { ...port.sql, prepare: (text: string) => (/^\s*(INSERT|UPDATE|DELETE)/.test(text) && written.push(text.trim().slice(0, 6)), port.sql.prepare(text)), exec: async (text: string) => { written.push(text); await port.sql.exec(text) } }
    assembleApp(new Proxy(port, { get: (on, name) => (name === 'sql' ? sql : name === 'immediate' ? (turns++, on.immediate) : Reflect.get(on, name)) }), STEP_2)
    const later = await hashPasswordAsync('set meanwhile')
    const [{ written: rows }] = await Promise.all([
      copyPasswordsToVault(OLD_FIELDS),
      s.open().sql.prepare(`INSERT INTO ${f.app.table('user_credentials')} (user_id, password_hash, updated_at) VALUES (?, ?, 'x') ON CONFLICT (user_id) DO UPDATE SET password_hash = excluded.password_hash`).run(mina, later),
    ])
    assert.ok(rows === 3 || rows === 4)
    assert.deepEqual([[...new Set(written)], turns], [['INSERT'], 0])
    assert.equal(await f.inVault(mina), later)
  })

  scene('twenty thousand accounts: logins and commands go on beside the copy', async (s) => {
    const f = await left(s)
    const numbers = f.app.port.kernelSchema === undefined ? 'WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 20000)' : 'WITH g(n) AS (SELECT generate_series(1, 20000))'
    await db.exec(`INSERT INTO ${f.app.table('users')} (id, email, name, role, password) ${numbers} SELECT 'b' || n, 'b' || n || '@t.dev', 'B', 'clerk', '${olderHash('bulk')}' FROM g`)
    await ensureIdentityTables()
    f.deploy(STEP_2)
    let done = false
    const copy = copyPasswordsToVault(OLD_FIELDS).finally(() => (done = true))
    const waits: number[] = []
    do {
      const from = performance.now()
      const [session, res] = await Promise.all([login('b20000@t.dev', 'bulk'), f.app.run('account.add', { userId: `n${waits.length}`, role: 'clerk' }, f.seed)])
      assert.ok(session && res.ok, JSON.stringify(res))
      waits.push(performance.now() - from)
    } while (!done)
    assert.ok(Math.max(...waits) < 4_000, 'nobody waited until the limit of the write lane')
    const { written, accounts, onlyInUsers } = await copy
    assert.ok(written >= 20_003 && onlyInUsers === 0 && accounts >= 20_003, JSON.stringify({ written, accounts, onlyInUsers }))
  })

  scene('an account whose password 0.14 took away: the copy leaves it open, the status names it, somebody settles it, and step 4 goes on', async (s) => {
    const f = await left(s)
    const mina = await f.register('mina')
    await f.remove('mina', mina)
    await ensureIdentityTables()
    f.deploy(STEP_2)
    for (const _ of [1, 2]) assert.deepEqual((await copyPasswordsToVault(OLD_FIELDS)).undecided, [mina])
    assert.equal(await f.inVault(mina), undefined)
    f.deploy({ passwords: 'vault' })
    const refusals = [await clearOldPasswords(OLD_FIELDS).then(() => '', (e) => e.message as string), (await f.app.run('history.clean', {}, f.seed)).reason as string]
    for (const refusal of refusals) {
      assert.match(refusal, /1 account has no row in the vault and no hash in users\.password.*Nothing was changed/)
      assert.ok(!refusal.includes(mina), 'numbers, and nobody by name')
    }
    // the status names it on this version as well, and it can be settled here
    assert.deepEqual((await status()).undecided, [mina])
    assert.deepEqual((await f.settle([mina])).result, { written: 1, alreadyThere: 0 })
    const { kind, payload } = (await kernel.readLedger({})).at(-1)!
    assert.ok(kind === 'audit' && JSON.stringify(payload).includes(mina) && JSON.stringify(payload).includes('seed'), 'the ledger tells who decided about whom')
    assert.ok((await f.app.run('history.clean', {}, f.seed)).ok)
    await clearOldPasswords(OLD_FIELDS)
    assert.equal(await stepsIn(), 'done done done done')
    await f.allIsWell('at the end')
  })

  scene('settling writes only where there is no row, all of it with the command, and refuses what cannot be meant', async (s) => {
    const f = await left(s)
    const [mina, joon] = [await f.register('mina'), await f.register('joon')]
    for (const name of ['mina', 'joon']) await f.remove(name, name === 'mina' ? mina : joon)
    await ensureIdentityTables()
    f.deploy(STEP_2)
    const rows = async () => (await f.app.rows('user_credentials')).sort((a, b) => (a.user_id < b.user_id ? -1 : 1))
    const refused = async (ids: unknown, why: RegExp) => {
      const before = await rows()
      const res = await f.settle(ids)
      assert.deepEqual([res.ok, res.code, res.recovery.action], [false, 'gate.schema_invalid', 'fix_input'])
      assert.match(res.reason, why)
      assert.deepEqual(await rows(), before)
    }
    await refused([], /a list of one or more account ids/)
    await refused([mina, ''], /a text that is not empty/)
    await refused([mina, 'nobody', 'nor-this'], /2 of the 3 ids belong to no account/)
    await refused([mina, 'old'], /1 account has a password in users\.password that is not in the vault yet\. copyPasswordsToVault/)
    for (const wrong of [undefined, null, mina, [1], [mina, undefined], { length: 1 }]) await assert.rejects(() => settleAccountsWithoutPassword(wrong as never), /Nothing was written/)
    assert.deepEqual(await rows(), [])
    assert.equal((await f.settle([mina], { fail: true })).ok, false)
    assert.deepEqual(await rows(), [], 'rolled back with its command')
    await copyPasswordsToVault(OLD_FIELDS)
    await f.allIsWell('after the copy') // which makes the older hash anew
    const seeds = await f.inVault('seed')
    assert.deepEqual((await f.settle([mina, 'seed', mina, 'old'])).result, { written: 1, alreadyThere: 2 }, 'a password in the vault stays')
    const settled = await rows()
    assert.deepEqual((await f.settle([mina, 'seed'])).result, { written: 0, alreadyThere: 2 })
    assert.deepEqual([await rows(), await f.inVault('seed')], [settled, seeds])
    // more than one statement takes
    await db.exec(`${f.app.port.kernelSchema === undefined ? `INSERT INTO users (id, email, name, role, password) WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 1201)` : `INSERT INTO ${f.app.table('users')} (id, email, name, role, password) WITH g(n) AS (SELECT generate_series(1, 1201))`} SELECT 'b' || n, 'b' || n || '@t.dev', 'B', 'clerk', '' FROM g`)
    const many = Array.from({ length: 1201 }, (_, i) => `b${i + 1}`)
    assert.equal((await f.settle([...many, 'nobody'])).ok, false)
    assert.deepEqual(await rows(), settled)
    assert.deepEqual((await f.settle([...many, joon])).result, { written: 1202, alreadyThere: 0 })
    // an app that does not declare the vault is told so
    f.deploy({ passwords: 'event' })
    await assert.rejects(() => settleAccountsWithoutPassword([mina]), /Not declared as a table outside the ledger/)
  })

  scene('step 4 is refused while the old places matter: to this process, to a rebuild, to an account', async (s) => {
    const f = await left(s)
    await f.register('mina')
    await ensureIdentityTables()
    const before = [await f.app.rows('users'), await f.app.rows('events')]
    const refused = async (why: RegExp, drop = why) => {
      await assert.rejects(() => clearOldPasswords(OLD_FIELDS), why)
      const res = await f.app.run('history.clean', {}, f.seed)
      assert.equal(res.ok, false)
      assert.match(res.reason, drop)
      assert.deepEqual([await f.app.rows('users'), (await f.app.rows('events')).filter((r) => r.kind === 'domain')], [before[0], before[1].filter((r) => r.kind === 'domain')])
    }
    f.deploy(STEP_2)
    await refused(/still reads users\.password \(readOldPasswords\)/)
    f.deploy({ passwords: 'vault' })
    await refused(/3 accounts have their password in users\.password and no row in the vault: run copyPasswordsToVault/)
    await copyPasswordsToVault(OLD_FIELDS)
    f.deploy({ passwords: 'step2' })
    await refused(/1 event\(s\) are still read with a password.*a rebuild would write it into the column again/, /names 'passwordHash', which its present contract declares/)
    f.deploy({ passwords: 'vault' })
    assert.deepEqual(await clearOldPasswords(OLD_FIELDS), { cleared: 3, unrecognised: 0 })
    assert.ok((await f.app.run('history.clean', {}, f.seed)).ok)
    await f.allIsWell('afterwards')
    await assert.rejects(() => dropOldPasswordHashes({ events: [1] }, OLD_FIELDS), /only inside a command's execute/)
  })

  scene('a version of step 2 whose events are read without the password already is told apart: a rebuild would empty the column', async (s) => {
    const f = await left(s)
    await f.register('mina')
    await ensureIdentityTables()
    f.deploy({ passwords: 'vault', readOldPasswords: true })
    assert.equal(await stepsIn(), 'done may no no')
    assert.match(await reasonOf(2), /1 event\(s\) hold a password and are read without it in this version\. That belongs to step 4/)
    await kernel.rebuildProjections()
    assert.equal((await copyPasswordsToVault(OLD_FIELDS)).written, 0)
    assert.match(await reasonOf(3), /1 account has no row in the vault and no hash in users\.password.*rebuildProjections/)
  })

  scene('only the named fields count: the hash of a PIN in an event is in nobody\'s way, and a name that cannot be meant is refused', async (s) => {
    const f = await left(s)
    await f.register('mina')
    assert.ok((await f.app.run('link.share', { pin: '1234' }, f.seed)).ok)
    await ensureIdentityTables()
    f.deploy(STEP_2)
    await copyPasswordsToVault(OLD_FIELDS)
    f.deploy({ passwords: 'vault' })
    assert.ok((await f.app.run('history.clean', {}, f.seed)).ok)
    await clearOldPasswords(OLD_FIELDS)
    assert.equal(await stepsIn(), 'done done done done')
    assert.deepEqual((await findPasswordHashes()).events.map((e) => e.type), ['link.shared'], 'who searches everywhere finds it')
    for (const [wrong, why] of [
      [undefined, /the fields are missing/], [{}, /the fields are missing/], [{ 'user.registered': ['passwordHash'] }, /the fields are missing/], [{ fields: { 'user.registred': ['passwordHash'] } }, /no event type 'user\.registred'/],
      [{ fields: { 'user.registered': [] } }, /needs a list/], [{ fields: { 'user.registered': 'passwordHash' } }, /needs a list/], [{ fields: { 'user.registered': ['a..b'] } }, /needs a list/],
    ] as const)
      for (const asks of [passwordMigrationStatus, copyPasswordsToVault, clearOldPasswords]) await assert.rejects(() => asks(wrong as unknown as OldPasswordFields), why)
  })

  scene('paths are spelled as the kernel spells them', async (s) => {
    const f = await left(s)
    const registered = (await f.register('mina'), (await kernel.readLedger({ kind: 'domain' }))[0].seq)
    await ensureIdentityTables()
    const holding = async (payload: object, path: string) => {
      await db.prepare(`UPDATE ${f.app.table('events')} SET payload = ? WHERE seq = ?`).run(JSON.stringify(payload), registered)
      return (await passwordMigrationStatus({ fields: { 'user.registered': [path] } })).events[0].holding
    }
    for (const [payload, path, n] of [
      [{ login: { hash: 'h' } }, 'login.hash', 1], [{ login: { hash: '' } }, 'login.hash', 0], [{ login: { hash: null } }, 'login.hash', 0], [{ login: 'h' }, 'login.hash', 0], [{ hash: 'h' }, 'login.hash', 0],
      [{ logins: [{ a: 1 }, { hash: 'h' }] }, 'logins[].hash', 1], [{ logins: [{ a: 1 }, { hash: 'h' }] }, 'logins[1].hash', 1], [{ logins: [{ a: 1 }, { hash: 'h' }] }, 'logins[0].hash', 0],
      [{ by: { x: { hash: 'h' } } }, 'by.*.hash', 1], [{ by: { x: { hash: 'h' } } }, '*.*.hash', 1], [{ 'a.b': 'h' }, 'a.b', 1],
    ] as const)
      assert.equal(await holding(payload, path), n, `${JSON.stringify(payload)} ${path}`)
  })

  scene('the hash of the empty password: found by a pass of its own, before the copy or after it, and nobody gets in with nothing any more', async (s) => {
    const f = await left(s)
    const [mina, joon] = [await f.register('mina'), await f.register('joon')]
    f.deploy({ passwords: 'event', hash: () => olderHash('') })
    const nobody = await f.register('unset') // what 0.14 made of a variable that was not set
    await f.setColumn(mina, olderHash(''))
    await assert.rejects(() => removeEmptyPasswords(), { code: 'STORAGE_NOT_PREPARED' })
    await ensureIdentityTables()
    f.deploy(STEP_2)
    assert.ok(await login('mina@t.dev', ''), 'until then it is as it was')
    const { checked, removed } = await removeEmptyPasswords()
    assert.deepEqual([checked, removed.sort()], [5, [mina, nobody].sort()])
    assert.equal(await login('mina@t.dev', ''), null)
    // a copy leaves the word of the vault alone, and one that was made before the pass is put right by it
    await copyPasswordsToVault(OLD_FIELDS)
    assert.deepEqual([await f.inVault(mina), await f.inVault(nobody)], ['', ''])
    await db.prepare(`UPDATE ${f.app.table('user_credentials')} SET password_hash = ? WHERE user_id = ?`).run(olderHash(''), joon)
    assert.deepEqual(await removeEmptyPasswords(), { checked: 3, removed: [joon] })
    assert.deepEqual([await login('joon@t.dev', ''), await f.inVault(joon)], [null, ''])
    assert.ok(await login('seed@t.dev', 'seed-pw'))
    assert.deepEqual((await removeEmptyPasswords()).removed, [])
    assert.equal(await stepsIn(), 'done done done may')
  })

  scene('what is no hash in users.password is counted by itself, and said before it is wiped', async (s) => {
    const f = await left(s)
    await f.setColumn('ext', '!provider-managed')
    await f.setColumn('old', `scrypt$99$8$1$${'ab'.repeat(16)}$${'cd'.repeat(32)}`) // a cost nobody computes
    await ensureIdentityTables()
    f.deploy(STEP_2)
    assert.equal((await status()).unrecognised, 2)
    const { inVault, none, unrecognised } = await copyPasswordsToVault(OLD_FIELDS)
    assert.deepEqual([inVault, none, unrecognised], [1, 2, 2])
    assert.equal(await f.inVault('ext'), '')
    assert.match(await reasonOf(4), /3 row\(s\) of users\.password are not empty: clearOldPasswords\. 2 of them hold something that is no password hash this package knows\. It was not copied and goes as well, so look at it first/)
    f.deploy({ passwords: 'vault' })
    assert.deepEqual(await clearOldPasswords(OLD_FIELDS), { cleared: 3, unrecognised: 2 })
  })

  scene('a vault with a column more is used as it is', async (s) => {
    const f = await left(s)
    await db.exec(`CREATE TABLE ${f.app.table('user_credentials')} (user_id TEXT PRIMARY KEY, password_hash TEXT NOT NULL, updated_at TEXT NOT NULL, copied_from TEXT)`)
    f.deploy(STEP_2)
    assert.equal(await stepsIn(), 'done done may no')
    for (const _ of [1, 2]) await ensureIdentityTables()
    const mina = await f.register('mina')
    await copyPasswordsToVault(OLD_FIELDS)
    await f.change('mina', mina, 'mina-1')
    await f.allIsWell('with it')
  })

  scene('findPasswordHashes: both forms, every place, no value — and a revision is no hash', async (s) => {
    const f = await left(s)
    await f.register('mina', { requestKey: 'r1' })
    f.deploy({ passwords: 'event', hash: olderHash })
    await f.register('opa', { requestKey: 'r2' })
    const [{ seq }] = await kernel.readLedger({ kind: 'audit' })
    const plant = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args)
    await plant(`UPDATE ${f.app.table('events')} SET payload = ? WHERE seq = ?`, JSON.stringify({ command: 'x', input: { h: olderHash('x') } }), seq)
    await plant(`INSERT INTO ${f.app.table('attempts')} (ts, result, command, payload) VALUES ('2026-01-01T00:00:00.000Z', 'refused', 'x', ?)`, JSON.stringify({ input: { h: await hashPasswordAsync('x') } }))
    await plant(`UPDATE ${f.app.table('idempotency')} SET result_json = ? WHERE request_key = 'r2'`, JSON.stringify({ result: { h: olderHash('x') } }))
    const events = (await kernel.readLedger({ kind: 'domain' })).map((r) => r.seq)
    const found = await findPasswordHashes()
    assert.deepEqual(found, {
      rows: 9,
      events: [{ type: 'user.registered', rows: 2, at: events }],
      audits: { rows: 1, at: [seq] },
      attempts: { rows: 1, at: [1] },
      storedResults: { rows: 1, at: [{ userId: 'seed', command: 'account.register', requestKey: 'r2' }] },
      users: { rows: 4, at: ['seed', 'old', ...(await f.app.rows('users')).filter((r) => ['mina', 'opa'].includes(r.name)).map((r) => r.id)].sort() },
    })
    assert.match(JSON.stringify(await f.app.rows('events')), /"r2:[0-9a-f]{64}/, 'every event names a revision')
  })

  scene('a new app has nothing to move', async (s) => {
    const app = assembleApp(s.open())
    await ensureIdentityTables()
    const id = await ensureUser('admin@t.dev', 'Admin', 'admin', 'admin-pw')
    await ensureUser('clock@t.dev', 'Clock', 'clerk')
    assert.ok((await app.run('account.register', { email: 'm@t.dev', name: 'M', role: 'clerk' }, (await kernel.loadIdentity(id))!)).ok)
    const st = await passwordMigrationStatus({ fields: {} })
    assert.deepEqual([st.steps.map((step) => step.done), st.withoutRow, st.unsettled], [[true, true, true, true], 1, 0], 'an account that never had a password needs no row')
    assert.deepEqual(await clearOldPasswords({ fields: {} }), { cleared: 0, unrecognised: 0 })
  })
}
