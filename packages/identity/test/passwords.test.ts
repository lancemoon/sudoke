/** Password hashing alone: the forms that are stored somewhere already keep verifying, and what is no hash never does. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { scryptSync } from 'node:crypto'
import { hashPassword, hashPasswordAsync, storePasswordHash, verifyPassword, verifyPasswordAsync } from '../src/index.js'

/** What kernel 0.14.0 answered for this password (hashPassword), taken from a run of that code */
const FROM_0_14 = 'scrypt$15$8$3$ffbc5bcd4e1deb9406bca57ff71cdfb0$babd22043e9a6e60b5581cc4a224f3af3cd88e25aba5f5f4207911b652d8d72b'
const upTo011 = (password: string) => `${'ab'.repeat(16)}:${scryptSync(password, 'ab'.repeat(16), 32).toString('hex')}`

test('a hash names its cost and is salted; the forms of earlier kernels keep verifying — sync and async agree', async () => {
  for (const [password, stored] of [['pw', hashPassword('pw')], ['pw', await hashPasswordAsync('pw')], ['correct horse 0.14', FROM_0_14], ['pw', upTo011('pw')]]) {
    if (!stored.includes(':')) assert.match(stored, /^scrypt\$15\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{64}$/)
    assert.equal(verifyPassword(password, stored), true)
    assert.equal(await verifyPasswordAsync(password, stored), true)
    assert.equal(verifyPassword('no', stored), false)
    assert.equal(await verifyPasswordAsync('no', stored), false)
  }
  assert.notEqual(hashPassword('pw'), hashPassword('pw'))
})

test('what is no hash never verifies, never throws, and is not stored as one', async () => {
  const [, , , , salt, key] = hashPassword('pw').split('$')
  for (const bad of [undefined, null, '', '!provider-managed', 'nothex:zz', `${salt}:abcd`, `scrypt$15$8$3$${salt}`, `scrypt$15$8$3$${salt}$abcd`, `scrypt$30$8$1$${salt}$${key}`, `scrypt$0$8$1$${salt}$${key}`]) {
    assert.equal(verifyPassword('pw', bad), false, String(bad))
    assert.equal(await verifyPasswordAsync('pw', bad), false, String(bad))
    await assert.rejects(() => storePasswordHash('u', bad as never), /nothing was stored/, String(bad))
  }
})
