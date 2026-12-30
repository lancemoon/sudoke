/**
 * The Worker of the README, as printed: it compiles under strict settings, is assembled before there is a request or a secret, and signs somebody in. The Workers runtime is not
 * here, only its shape: a module with `fetch(request, env, ctx)`. And what the README says of `fetch_types`. Same gating as the other Postgres suites.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { assemblyDiagnostics } from '@sudoke/kernel'
import { identitySchemaSql } from '@sudoke/identity'
import { compileProblems, runnableExamples, writeExamples } from '../../kernel/test/docs-examples.js'
import { kernelSchemaSql, requestPostgresStorage } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'

const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
const schema = `${BASE_SCHEMA}_readme_${process.pid}`
test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  if (!admin) return
  await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  await admin.end({ timeout: 5 })
})

const examples = runnableExamples([fileURLToPath(new URL('../README.md', import.meta.url))])
/** What the README leaves to the app, and the one name the platform's types bring along */
const given = {
  'assembly.ts': `
import { registerAppProjector, registerRoles, registerUndoReadGate } from '@sudoke/kernel'
import { identityOutsideTables } from '@sudoke/identity'
export function registerApp(): void {
  registerRoles(['admin'])
  registerAppProjector({ initTables: [], preservedTables: [{ table: 'users', reason: 'r' }], outsideTables: [...identityOutsideTables], rules: () => {} })
  registerUndoReadGate(async () => {})
}`,
  'routes.ts': `
import { db } from '@sudoke/kernel'
import { ensureUser, identityFromToken, login } from '@sudoke/identity'
export async function handle(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (pathname === '/seed') return Response.json(await ensureUser('admin@example.com', 'Admin', 'admin', 'pw'))
  if (pathname === '/login') return Response.json(await login('admin@example.com', 'pw'))
  if (pathname === '/tags') return Response.json(await db.prepare('SELECT cardinality(?::text[]) AS n').get(['a', 'b']))
  return Response.json(await identityFromToken(request.headers.get('authorization') ?? undefined))
}`,
  'workers.d.ts': 'interface ExecutionContext { waitUntil(promise: Promise<unknown>): void }',
}
const { dir, load } = writeExamples(new Map([...[...examples].map(([name, code]) => [name, code.replace("'sudoke'", `'${schema}'`)] as const), ...Object.entries(given)]))

test('the Worker of the README compiles under strict settings', () => {
  assert.deepEqual([...examples.keys()], ['worker.ts'])
  assert.deepEqual(compileProblems(dir, ['worker.ts', 'workers.d.ts']), [])
})

maybe('it is assembled and sealed without a secret and a connection, and the first request brings both', async () => {
  await admin!.unsafe(`${kernelSchemaSql(schema)}; ${identitySchemaSql(schema)}`)
  const { default: worker } = await load('worker.ts')
  assert.deepEqual(assemblyDiagnostics(), [])
  const env = { HYPERDRIVE: { connectionString: PG_URL! }, APP_JWT_SECRET: 'of-the-worker'.repeat(3) }
  const closing: Array<Promise<unknown>> = []
  const ask = async (path: string, headers: Record<string, string> = {}) => ((await worker.fetch(new Request(`http://app${path}`, { headers }), env, { waitUntil: (p: Promise<unknown>) => void closing.push(p) })) as Response).json() as Promise<any>
  const id = await ask('/seed')
  const [{ token }, tags] = await Promise.all([ask('/login'), ask('/tags')])
  assert.deepEqual(tags, { n: 2 })
  assert.equal((await ask('/me', { authorization: `Bearer ${token}` })).userId, id)
  await Promise.all(closing)
  assert.equal(closing.length, 4)
})

maybe('fetch_types: false — an array parameter fails and an array column is a text, which is why the example leaves it out', async () => {
  const under = <T>(options: object, work: (sql: ReturnType<typeof requestPostgresStorage>['sql']) => Promise<T>) => {
    const storage = requestPostgresStorage({ url: PG_URL!, jwtSecret: 's', schema, ensureSchema: false, options })
    return storage.withRequestConnection({}, () => work(storage.sql))
  }
  const count = (value: string[]) => (sql: ReturnType<typeof requestPostgresStorage>['sql']) => sql.prepare('SELECT cardinality(?::text[]) AS n').get(value) as Promise<{ n: number }>
  const column = async (sql: ReturnType<typeof requestPostgresStorage>['sql']) => ((await sql.prepare("SELECT ARRAY['a', 'b'] AS tags").get()) as { tags: unknown }).tags
  for (const value of [[], ['a']]) {
    assert.equal((await under({}, count(value))).n, value.length)
    await assert.rejects(under({ fetch_types: false }, count(value)), { code: '22P02' })
  }
  assert.deepEqual([await under({}, column), await under({ fetch_types: false }, column)], [['a', 'b'], '{a,b}'])
})
