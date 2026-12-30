/**
 * An app may wrap the storage port, and a wrapper that treats every member like a statement breaks on those that are none: what takes a function, what answers at once, what is a value.
 * The storage port page lists them. Here the list is held against the types, so that a new member has to be put into it, and against the shipped engine: a queue
 * that goes by the list works, and one that does not stands still.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  commandRevisionOf, db, executeCommand, PROTOCOL_VERSION, readAttempts, registerAppProjector, registerCommand, registerEventContracts, registerRoles, registerStorage,
  registerUndoPolicies, registerUndoReadGate, resetKernelForTests, sealRegistries, verifyProjectionTables, type Identity, type StoragePort,
} from '../src/index.js'
import type { AttemptLogCapability, ContentRewriteCapability, OperationLedgerCapability, SqlDialect, TableActivityCapability } from '../src/storage.js'
import { ensureUser, registerAccounts } from './accounts.js'
import { REPO } from './packages.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

// ===== the kinds of members, by their types =====

type Method = (...args: any[]) => unknown
type TakesFunction<T> = { [K in keyof T]-?: NonNullable<T[K]> extends (...args: infer A) => unknown ? (Extract<A[number], Method> extends never ? never : K) : never }[keyof T] & string
type AtOnce<T> = { [K in keyof T]-?: NonNullable<T[K]> extends (...args: any[]) => infer R ? (R extends Promise<unknown> ? never : K) : never }[keyof T] & string
type NoFunction<T> = { [K in keyof T]-?: NonNullable<T[K]> extends Method ? never : K }[keyof T] & string
/** The members of a kind, those of the objects within the port under `object.member` */
type Everywhere<Port extends string, Sql extends string, Ledger extends string, Log extends string, Activity extends string, Rewrite extends string> =
  Port | `sql.${Sql}` | `operationLedger.${Ledger}` | `attemptLog.${Log}` | `tableActivity.${Activity}` | `contentRewrite.${Rewrite}`

/** Each list names every member of its kind: one that is missing here, or too many, does not compile */
const TAKES_FUNCTION: Record<Everywhere<TakesFunction<StoragePort>, TakesFunction<SqlDialect>, TakesFunction<OperationLedgerCapability>, TakesFunction<AttemptLogCapability>, TakesFunction<TableActivityCapability>, TakesFunction<ContentRewriteCapability>>, 'transaction' | 'none'> = {
  immediate: 'transaction', rebuild: 'transaction', 'operationLedger.readSnapshot': 'transaction',
  'tableActivity.observe': 'none', 'tableActivity.unobserved': 'none', withConnection: 'none',
}
const AT_ONCE: Record<Everywhere<AtOnce<StoragePort>, AtOnce<SqlDialect>, AtOnce<OperationLedgerCapability>, AtOnce<AttemptLogCapability>, AtOnce<TableActivityCapability>, AtOnce<ContentRewriteCapability>>, true> = {
  'sql.prepare': true, jwtSecret: true, schemaSql: true, close: true,
}
const NO_FUNCTION: Record<Everywhere<NoFunction<StoragePort>, NoFunction<SqlDialect>, NoFunction<OperationLedgerCapability>, NoFunction<AttemptLogCapability>, NoFunction<TableActivityCapability>, NoFunction<ContentRewriteCapability>>, true> = {
  kernelSchema: true, 'attemptLog.outsideWriteLane': true, sql: true, operationLedger: true, attemptLog: true, tableActivity: true, contentRewrite: true,
}

test('the storage port page lists the members a wrapper has to treat apart, all of them and no others', () => {
  const page = readFileSync(join(REPO, 'packages/kernel/docs/storage-port.md'), 'utf8')
  const section = /### A wrapper that passes every call through something\n([\s\S]*?)\n\nOn platforms/.exec(page)![1]
  const listed = [...section.matchAll(/^\| (`[^|]+) \|/gm)].flatMap(([, names]) => [...names.matchAll(/`([^`]+)`/g)].map(([, name]) => name))
  assert.deepEqual(listed.sort(), [...Object.keys(TAKES_FUNCTION), ...Object.keys(AT_ONCE), ...Object.keys(NO_FUNCTION)].sort())
})

test('the shipped engine is what the types say', async () => {
  const port = sqliteOperationStorage()
  const at = (name: string): unknown => name.split('.').reduce<any>((object, member) => object?.[member], port)
  for (const name of Object.keys(NO_FUNCTION)) assert.notEqual(typeof at(name), 'function', name)
  assert.ok(port.jwtSecret() instanceof Uint8Array)
  assert.equal(typeof (port.sql.prepare('SELECT 1') as unknown as { then?: unknown }).then, 'undefined')
  port.close()
})

// ===== a queue around the port =====

type Line = <T>(call: () => Promise<T>) => Promise<T>
function newLine(): Line {
  let last: Promise<unknown> = Promise.resolve()
  return (call) => {
    const run = last.then(call)
    last = run.catch(() => {})
    return run
  }
}

/** One statement at a time on each connection, the way an app has written it: a line for the database, and one for each transaction. `apart` are the members that take a
 * function and get no turn */
function inLine(real: StoragePort, apart: readonly string[]): StoragePort {
  const transaction = new AsyncLocalStorage<{ open: boolean; line: Line }>()
  const common = newLine()
  const lineOfCaller = (): Line => {
    const own = transaction.getStore()
    return own?.open ? own.line : common
  }
  /** The function a transaction is given, with a line of its own for what it asks */
  const inTransaction = (fn: Method) => async () => {
    const own = { open: true, line: newLine() }
    try {
      return await transaction.run(own, fn)
    } finally {
      own.open = false
    }
  }
  const wrapped = (object: any, path = ''): any =>
    Object.fromEntries(
      Object.entries(object).map(([member, value]) => {
        const name = path + member
        if (name === 'sql.prepare') return [member, (text: string) => wrapped((value as Method)(text), 'statement.')]
        if (name in NO_FUNCTION) return [member, value !== null && typeof value === 'object' ? wrapped(value, `${name}.`) : value]
        if (name in AT_ONCE || apart.includes(name) || typeof value !== 'function') return [member, value]
        const isTransaction = (TAKES_FUNCTION as Record<string, string>)[name] === 'transaction'
        return [member, (...args: unknown[]) => lineOfCaller()(async () => value(...(isTransaction ? args.map((arg) => (typeof arg === 'function' ? inTransaction(arg as Method) : arg)) : args)))]
      }),
    )
  return wrapped(real)
}

/** An app on such a port, with one item in its ledger and one refusal inside of a command. Answers what the table check says */
async function useThrough(apart: readonly string[]): Promise<unknown> {
  resetKernelForTests()
  const real = sqliteOperationStorage()
  registerStorage(inLine(real, apart))
  registerAccounts()
  registerRoles(['clerk'])
  await db.exec('CREATE TABLE items (id TEXT)')
  registerEventContracts({ 'item.made': z.strictObject({ id: z.string() }) })
  registerAppProjector({ initTables: ['items'], preservedTables: [], rules: (on) => on('item.made', async (p) => void (await db.prepare('INSERT INTO items VALUES (?)').run(p.id)), { writes: ['items'] }) })
  registerUndoReadGate(async () => {})
  registerUndoPolicies({ 'item.made': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  const me: Identity = { userId: await ensureUser('clerk@t.dev', 'Clerk', 'clerk'), name: 'Clerk', role: 'clerk', scopes: [] }
  registerCommand({
    name: 'item.make', version: '1.0.0', allowedRoles: ['clerk'], scope: 'none', description: 'd', example: 'e', input: z.strictObject({ id: z.string() }), output: z.null(),
    execute: async (i) => {
      assert.equal((await executeCommand('item.unknown', {}, me)).ok, false)
      return { events: [{ type: 'item.made', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id } }], result: null }
    },
  })
  sealRegistries()
  const made = await executeCommand('item.make', { id: 'a', contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.make')!, protocolVersion: PROTOCOL_VERSION } }, me)
  assert.ok(made.ok, JSON.stringify(made))
  assert.deepEqual((await readAttempts()).map((a) => a.command), ['item.unknown'])
  let timer: NodeJS.Timeout | undefined
  const checked = await Promise.race([verifyProjectionTables(), new Promise((resolve) => (timer = setTimeout(resolve, 1000, 'still waiting')))])
  clearTimeout(timer)
  real.close()
  return checked
}

test('a queue that goes by the list works, and one that gives an observation a turn never comes to its end', async () => {
  const noTurn = Object.entries(TAKES_FUNCTION).filter(([, kind]) => kind === 'none').map(([name]) => name)
  assert.deepEqual(await useThrough(noTurn), [])
  assert.equal(await useThrough([]), 'still waiting')
})
