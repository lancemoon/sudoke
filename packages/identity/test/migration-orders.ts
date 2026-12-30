/**
 * The migration in every order that matters, on both engines: whatever an account has been through before and after the new version came, and wherever a rebuild of the read tables falls. The
 * accounts are all in one database, so each run is a whole migration of eighteen. What a person expects is kept beside it: the password that was set last gets in, and nothing else ever.
 *
 * It holds as long as the version before writes nothing once the new one is out. What happens when it does is the last scene: that is the stated limit, and not a defect.
 */
import assert from 'node:assert/strict'
import crypto, { createHash } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import * as kernel from '@sudoke/kernel'
import { clearOldPasswords, copyPasswordsToVault, ensureIdentityTables, login, passwordMigrationStatus } from '../src/index.js'
import { assembleApp, OLD_FIELDS, USERS_OF_0_14, type App, type AppOptions } from './app.js'
import type { OpenedStore } from './scenes.js'

/** Which hash is asked is what this is about, not how long it takes: a digest of the same inputs in place of scrypt */
async function withQuickHashes(run: () => Promise<void>): Promise<void> {
  const real = crypto.scrypt
  crypto.scrypt = ((password: string, salt: string, length: number, { N, r, p }: crypto.ScryptOptions, done: (err: null, key: Buffer) => void) =>
    queueMicrotask(() => done(null, createHash('sha256').update([password, salt, N, r, p].join('|')).digest().subarray(0, length)))) as typeof crypto.scrypt
  syncBuiltinESMExports()
  try {
    await run()
  } finally {
    crypto.scrypt = real
    syncBuiltinESMExports()
  }
}

const EVENT: AppOptions = { passwords: 'event' }
const STEP_2: AppOptions = { passwords: 'step2', readOldPasswords: true }
const STEP_4: AppOptions = { passwords: 'vault' }
/** What 0.14 did to an account, and what the new version does to it before and after the copy: s sets a password, r takes it away */
const BEFORE = ['s', 'ss', 'sr', 'srs', 'ssr', '']
const SINCE = ['', 's', 'r']

export function orderScenes(scene: (name: string, fn: (s: OpenedStore) => Promise<void>) => void): void {
  const journey = async (s: OpenedStore) => {
    let app: App
    const accounts = new Map<string, { now: string | null; before: string[] }>()
    let n = 0
    const users = () => app.table('users')
    const does = async (id: string, what: string) => {
      const account = accounts.get(id)!
      const boot = (await kernel.loadIdentity('boot'))!
      for (const step of what) {
        const newPassword = `${id}-${++n}`
        // an administrator sets it: what the account had does not matter
        const res = step === 's' ? await app.run('account.setPassword', { userId: id, newPassword }, boot) : await app.run('account.removePassword', { userId: id }, boot)
        assert.ok(res.ok, JSON.stringify(res))
        if (account.now !== null) account.before.push(account.now)
        account.now = step === 's' ? newPassword : null
      }
    }
    return {
      accounts,
      does,
      deploy: (options: AppOptions) => void (app = assembleApp(s.open(), options)),
      begin: async () => {
        app = assembleApp(s.open(), EVENT)
        await kernel.db.exec(USERS_OF_0_14(users()))
        await kernel.db.prepare(`INSERT INTO ${users()} (id, email, name, role, password) VALUES ('first', 'first@t.dev', 'First', 'admin', '')`).run()
        const add = async (userId: string, role: string, by: string) => {
          const made = await app.run('account.add', { userId, role }, (await kernel.loadIdentity(by))!)
          assert.ok(made.ok, JSON.stringify(made))
        }
        // the ledger tells of everybody but the first one, so a rebuild brings them all
        await add('boot', 'admin', 'first')
        await kernel.db.prepare(`DELETE FROM ${users()} WHERE id = 'first'`).run()
        for (const [b] of BEFORE.entries())
          for (const [a] of SINCE.entries()) {
            await add(`u${b}${a}`, 'clerk', 'boot')
            accounts.set(`u${b}${a}`, { now: null, before: [] })
          }
        for (const [id] of accounts) await does(id, BEFORE[Number(id[1])])
      },
      /** The newest password of everybody, and none that anybody had before. `shutOut`: the version of step 4 is out too early, and does not know those who are not copied */
      check: async (when: string, { shutOut = false } = {}) => {
        const wrong: string[] = []
        for (const [id, { now, before }] of accounts) {
          if (now !== null && !(await login(`${id}@t.dev`, now)) && !shutOut) wrong.push(`${id} is shut out`)
          for (const old of before) if (await login(`${id}@t.dev`, old)) wrong.push(`${id} gets in with ${old}`)
        }
        assert.deepEqual(wrong, [], when)
      },
      steps: async () => (await passwordMigrationStatus(OLD_FIELDS)).steps.map((step) => (step.done ? 'done' : step.mayProceed ? 'may' : 'no')).join(' '),
      /** An administrator settles whom the copy left open, and only those that really have no password. Answers how many */
      settle: async (): Promise<number> => {
        const { undecided } = await passwordMigrationStatus(OLD_FIELDS)
        assert.deepEqual(undecided.filter((id) => accounts.get(id)!.now !== null), [], 'nobody who has a password is left open')
        const res = await app.run('account.settle', { userIds: undecided }, (await kernel.loadIdentity('boot'))!)
        assert.ok(res.ok, JSON.stringify(res))
        assert.deepEqual(res.result, { written: undecided.length, alreadyThere: 0 })
        return undecided.length
      },
      clean: async () => app.run('history.clean', {}, (await kernel.loadIdentity('boot'))!),
    }
  }

  scene('the four steps with a rebuild at every point: the newest password gets in, a removed one never again, and nothing is lost', (s) =>
    withQuickHashes(async () => {
      const j = await journey(s)
      await j.begin()
      const rebuild = async (when: string) => {
        await kernel.rebuildProjections()
        await j.check(`${when}, after a rebuild`)
      }
      j.deploy(EVENT)
      await ensureIdentityTables()
      j.deploy(STEP_2)
      await j.check('step 2')
      await rebuild('step 2')
      for (const [id] of j.accounts) await j.does(id, SINCE[Number(id[2])])
      await rebuild('step 2, with changes')
      await copyPasswordsToVault(OLD_FIELDS)
      await rebuild('step 3')
      // sr and ssr, with nothing since: 0.14 took the password away, and an event still holds it
      assert.equal(await j.steps(), 'done done may no')
      assert.equal(await j.settle(), 2)
      await rebuild('step 3, settled')
      assert.equal(await j.steps(), 'done done done may')
      j.deploy(STEP_4)
      await rebuild('step 4')
      for (const [id] of j.accounts) if (id[2] !== '0') await j.does(id, 's')
      await rebuild('step 4, with changes')
      assert.ok((await j.clean()).ok)
      await rebuild('step 4, without the old hashes in the ledger')
      await clearOldPasswords(OLD_FIELDS)
      await rebuild('step 4, without those in the column')
      assert.equal(await j.steps(), 'done done done done')
      assert.equal([...j.accounts.values()].filter(({ now }) => now !== null).length, 15, 'and that was about somebody')
    }))

  scene('the version of step 4 goes out before the copy, and a rebuild empties the column: nothing goes on, and nothing is lost', (s) =>
    withQuickHashes(async () => {
      const j = await journey(s)
      await j.begin()
      await ensureIdentityTables()
      j.deploy(STEP_4)
      const refused = async () => {
        assert.match(await j.steps(), /^done may no no$/)
        await assert.rejects(() => clearOldPasswords(OLD_FIELDS), /accounts have .*Nothing was changed/)
        const res = await j.clean()
        assert.deepEqual([res.ok, res.code], [false, 'gate.execution_failed'])
        assert.match(res.reason, /accounts have .*Nothing was changed/)
      }
      await refused()
      await kernel.rebuildProjections()
      await j.check('too early', { shutOut: true })
      await refused()
      // a copy finds nothing in the column, and must not write down that there never was anything: only of the four that no event tells of
      const { written, none, undecided } = await copyPasswordsToVault(OLD_FIELDS)
      assert.deepEqual([written, none, undecided.length], [4, 4, 15])
      await refused()
      // back to step 2, and everything is there again
      j.deploy(STEP_2)
      await kernel.rebuildProjections()
      await j.check('back in step 2')
      await copyPasswordsToVault(OLD_FIELDS)
      assert.equal(await j.settle(), 6)
      j.deploy(STEP_4)
      await kernel.rebuildProjections()
      await j.check('and in step 4')
      assert.ok((await j.clean()).ok)
      await clearOldPasswords(OLD_FIELDS)
      await j.check('at the end')
      assert.equal(await j.steps(), 'done done done done')
    }))

  scene('… and whoever goes back to step 2 and copies without the rebuild loses nothing either: the copy leaves open what only the events know', (s) =>
    withQuickHashes(async () => {
      const j = await journey(s)
      await j.begin()
      await ensureIdentityTables()
      j.deploy(STEP_4)
      await kernel.rebuildProjections()
      j.deploy(STEP_2)
      // boot and the three that never had a password are not named by an event that holds one; the fifteen others are
      const { inVault, none, withoutRow, undecided } = await copyPasswordsToVault(OLD_FIELDS)
      assert.deepEqual([inVault, none, withoutRow], [0, 4, 15])
      const status = await passwordMigrationStatus(OLD_FIELDS)
      assert.deepEqual([status.unsettled, status.undecided], [15, undecided])
      assert.deepEqual(undecided, [...j.accounts.keys()].filter((id) => !id.startsWith('u5')).sort())
      assert.equal(await j.steps(), 'done done may no')
      j.deploy(STEP_4)
      await assert.rejects(() => clearOldPasswords(OLD_FIELDS), /15 accounts have .*Nothing was changed/)
      const res = await j.clean()
      assert.deepEqual([res.ok, res.code], [false, 'gate.execution_failed'])
      assert.match(res.reason, /15 accounts have .*Nothing was changed/)
      // the rebuild the status asks for, and a second copy: everybody is there, with the newest password
      j.deploy(STEP_2)
      await kernel.rebuildProjections()
      await j.check('back in step 2, rebuilt')
      assert.equal((await copyPasswordsToVault(OLD_FIELDS)).inVault, 9)
      assert.equal(await j.settle(), 6)
      j.deploy(STEP_4)
      await kernel.rebuildProjections()
      assert.ok((await j.clean()).ok)
      await clearOldPasswords(OLD_FIELDS)
      await j.check('at the end')
      assert.equal(await j.steps(), 'done done done done')
    }))

  scene('the limit: what an older version still writes for an account with a row in the vault does not count, a removal included', (s) =>
    withQuickHashes(async () => {
      const j = await journey(s)
      await j.begin()
      await ensureIdentityTables()
      j.deploy(STEP_2)
      await copyPasswordsToVault(OLD_FIELDS)
      await j.settle()
      const [set, removed, was] = [j.accounts.get('u00')!, j.accounts.get('u01')!, j.accounts.get('u20')!]
      const before = [set.now!, removed.now!]
      j.deploy(EVENT) // an instance that lingers, or 0.14 after going back
      await j.does('u00', 's')
      await j.does('u01', 'r')
      await j.does('u20', 's')
      assert.equal(was.before.length, 1, 'its password had been removed before the copy, and somebody settled that')
      j.deploy(STEP_2)
      const gets = async (id: string, password: string) => (await login(`${id}@t.dev`, password)) !== null
      assert.deepEqual([await gets('u00', set.now!), await gets('u00', before[0])], [false, true], 'the newest is refused, the one from before gets in')
      assert.equal(await gets('u01', before[1]), true, 'taken away there, and it still gets in here')
      assert.equal(await gets('u20', was.now!), false, 'set there, and the vault says there is none')
      // nothing tells, and step 4 erases it
      assert.equal(await j.steps(), 'done done done may')
      // the way out is a new password, or a new removal, through the vault
      await j.does('u00', 's')
      await j.does('u01', 's')
      await j.does('u01', 'r')
      await j.does('u20', 's')
      await j.check('set anew')
    }))
}
