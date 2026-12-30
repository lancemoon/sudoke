/** The README's examples, as printed: they compile under strict settings, and the app they make up signs people in. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandRevisionOf, db, executeCommand, PROTOCOL_VERSION, rebuildProjections } from '@sudoke/kernel'
import { compileProblems, runnableExamples, writeExamples } from '../../kernel/test/docs-examples.js'

const examples = runnableExamples([fileURLToPath(new URL('../README.md', import.meta.url))])
const { dir, load } = writeExamples(examples)

test('every example compiles under strict settings', () => {
  assert.deepEqual([...examples.keys()].sort(), ['accounts.ts', 'app.ts', 'settle.ts'])
  assert.deepEqual(compileProblems(dir, [...examples.keys()]), [])
})

test('the quick start: the first account signs in, makes another one, and that one signs in', async () => {
  Object.assign(process.env, { APP_DATA_DIR: join(dir, 'data'), APP_JWT_SECRET: 'of-the-readme'.repeat(3), APP_ADMIN_PASSWORD: 'first-pw' })
  const { loginRoute, callerOf } = await load('app.ts')
  const signIn = (email: string, password: string): Promise<Response> => loginRoute(new Request('http://app/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }))
  const as = async (res: Response) => callerOf(new Request('http://app/', { headers: { authorization: `Bearer ${((await res.json()) as { token: string }).token}` } }))
  assert.equal((await signIn('admin@example.com', 'wrong')).status, 401)
  const admin = await as(await signIn('admin@example.com', 'first-pw'))
  assert.equal(admin.role, 'admin')
  const contract = { commandVersion: '1.0.0', commandRevision: commandRevisionOf('account.register')!, protocolVersion: PROTOCOL_VERSION }
  const made = (await executeCommand('account.register', { email: 'mina@example.com', name: 'Mina', role: 'clerk', contract }, admin)) as { ok: boolean; result: { temporaryPassword: string } }
  assert.ok(made.ok, JSON.stringify(made))
  assert.equal((await as(await signIn('mina@example.com', made.result.temporaryPassword))).name, 'Mina')
  // the command of the migration, on somebody who has a row already
  const { accountSettle } = await load('settle.ts')
  assert.deepEqual((await accountSettle.execute({ userIds: [admin.userId] }, admin)).result, { written: 0, alreadyThere: 1 })
  // the table is kept in a rebuild, for the first account's sake, and the rule meets the rows it wrote
  await db.prepare("UPDATE users SET name = 'wrong' WHERE email = 'mina@example.com'").run()
  const users = async () => ((await db.prepare('SELECT * FROM users ORDER BY email').all()) as object[]).map((r) => ({ ...r }))
  const [before] = await users()
  await rebuildProjections()
  const [first, second, ...others] = await users()
  assert.deepEqual([first, (second as { name: string }).name, others], [before, 'Mina', []])
  assert.equal((await as(await signIn('admin@example.com', 'first-pw'))).role, 'admin')
  assert.equal((await as(await signIn('mina@example.com', made.result.temporaryPassword))).name, 'Mina')
})
