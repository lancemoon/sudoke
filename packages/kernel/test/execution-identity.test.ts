/**
 * Whose range a hook sees (I5) — permissions are judged with the account, role, delegation and assigned range of the
 * moment of execution, and the code of the command is part of the execution: `invariants` and `execute` read
 * `identity.scopes` to decide what they touch. So they are handed the range the policy was asked about, not the one the
 * request arrived with.
 *
 * The assignments are rows of a table here, changed between the start of the request (the identity below is built once)
 * and its execution. Whether a changed range REFUSES is execution-recheck.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import type { ExecutionSuccess, Identity, UndoPreview } from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

const { commandRevisionOf, db, executeBatch, executeCommand, executeUndo, previewUndo, PROTOCOL_VERSION } = kernel

async function assemble(policy = true) {
  kernel.resetKernelForTests()
  const storage = sqliteOperationStorage()
  kernel.registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE assignments (user_id TEXT, team TEXT, PRIMARY KEY (user_id, team)); CREATE TABLE tasks (id TEXT PRIMARY KEY)')
  kernel.registerRoles(['clerk'])

  /** Every place that was handed an identity, in order, with the range it saw */
  const seen: Array<[where: string, scopes: string[]]> = []
  const saw = (where: string, identity: Identity) => void seen.push([where, [...identity.scopes]])
  let asked = 0
  if (policy)
    kernel.registerAppPolicy({
      scopesFor: async (_role, userId) => {
        asked++
        return ((await db.prepare('SELECT team FROM assignments WHERE user_id = ? ORDER BY team').all(userId)) as Array<{ team: string }>).map((r) => r.team)
      },
      authorize: async (identity, _scope, target) => (saw('authorize', identity), target !== undefined && identity.scopes.includes(target) ? null : 'Not your team'),
      delegationCovers: async () => false,
    })

  const task = z.strictObject({ id: z.string() })
  const assigned = z.strictObject({ userId: z.string(), teams: z.array(z.string()) })
  kernel.registerEventContracts({ 'team.assigned': assigned, 'task.opened': task, 'task.closed': task })
  kernel.registerAppProjector({
    initTables: ['assignments', 'tasks'],
    preservedTables: [],
    rules: (on) => {
      on('team.assigned', async (p) => {
        await db.prepare('DELETE FROM assignments WHERE user_id = ?').run(p.userId)
        for (const team of p.teams) await db.prepare('INSERT INTO assignments VALUES (?, ?)').run(p.userId, team)
      }, { writes: ['assignments'] })
      on('task.opened', async (p) => void (await db.prepare('INSERT INTO tasks VALUES (?)').run(p.id)), { writes: ['tasks'] })
      on('task.closed', async (p) => void (await db.prepare('DELETE FROM tasks WHERE id = ?').run(p.id)), { writes: ['tasks'] })
    },
  })
  const common = { example: 'e', allowedRoles: ['clerk'], version: '1.0.0', output: z.null() }
  const event = (type: string, id: string, payload: Record<string, unknown>) => ({ events: [{ type, aggregate_type: 'x', aggregate_id: id, payload }], result: null })
  kernel.registerCommand({ ...common, name: 'team.assign', description: 'd', scope: 'none', input: assigned, execute: async (i) => event('team.assigned', i.userId, i) })
  const observed = (type: string) => ({
    invariants: async (_i: unknown, identity: Identity) => saw('invariants', identity),
    execute: async (i: { id: string }, identity: Identity) => (saw('execute', identity), event(type, i.id, { id: i.id })),
  })
  kernel.registerCommand({ ...common, name: 'task.open', description: 'd', scope: 'none', input: task, ...observed('task.opened') })
  kernel.registerCommand({ ...common, name: 'task.close', description: 'd', scope: 'none', input: task, ...observed('task.closed') })
  if (policy) kernel.registerCommand({ ...common, name: 'task.openIn', description: 'd', scope: 'team', targetOf: (i) => i.team, input: z.strictObject({ id: z.string(), team: z.string() }), ...observed('task.opened') })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoHandler({
    id: 'task-open-undo', version: '1.0.0', compensationCommand: 'task.close',
    plan: async ({ events }) => ({ command: 'task.close', input: { id: events[0].aggregateId }, changes: [{ target: `task:${events[0].aggregateId}`, field: 'existence', before: 'open', after: null }] }),
  })
  const never = { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }
  kernel.registerUndoPolicies({ 'task.opened': { kind: 'supported', handlerId: 'task-open-undo' }, 'task.closed': never, 'team.assigned': never })
  kernel.sealRegistries()

  const userId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const me: Identity = { userId, name: 'Clerk', role: 'clerk', scopes: ['A', 'B'] }
  const withContract = (name: string, input: Record<string, unknown>) => ({ ...input, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name)!, protocolVersion: PROTOCOL_VERSION } })
  return {
    storage, me, seen, withContract,
    /** The assignments as they are from now on */
    assign: (...teams: string[]) => {
      storage.raw.prepare('DELETE FROM assignments').run()
      for (const team of teams) storage.raw.prepare('INSERT INTO assignments VALUES (?, ?)').run(userId, team)
    },
    run: async (name: string, input: Record<string, unknown>) => {
      const res = await executeCommand(name, withContract(name, input), me)
      assert.ok(res.ok, JSON.stringify(res))
      return res as ExecutionSuccess
    },
    /** What was seen since the last call, and how often the policy was asked for a range */
    take: () => {
      const out = { seen: seen.splice(0), asked }
      asked = 0
      return out
    },
  }
}

test('a command without a scope: its hooks see the assignments of now — B taken away, C given', async () => {
  const f = await assemble()
  f.assign('A', 'C')
  await f.run('task.open', { id: 't1' })
  assert.deepEqual(f.take(), { seen: [['invariants', ['A', 'C']], ['execute', ['A', 'C']]], asked: 1 })
  f.storage.close()
})

test('a scoped command: the hooks see the range the policy approved at the execution, and it is computed once', async () => {
  const f = await assemble()
  f.assign('A', 'C')
  await f.run('task.openIn', { id: 't1', team: 'A' })
  assert.deepEqual(f.take(), {
    seen: [
      ['authorize', ['A', 'B']], // before the transaction, with what the request arrived with
      ['authorize', ['A', 'C']],
      ['invariants', ['A', 'C']],
      ['execute', ['A', 'C']],
    ],
    asked: 1,
  })
  f.storage.close()
})

test('a dry run: the invariants see what they would see in the execution', async () => {
  const f = await assemble()
  f.assign('C')
  await f.run('task.open', { id: 't1', dryRun: true })
  assert.deepEqual(f.take(), { seen: [['invariants', ['C']]], asked: 1 })
  f.storage.close()
})

test('a batch: an item sees the assignments the items before it left', async () => {
  const f = await assemble()
  f.assign('A', 'B')
  const items: Array<[string, Record<string, unknown>]> = [
    ['task.open', { id: 't1' }],
    ['team.assign', { userId: f.me.userId, teams: ['A', 'C'] }],
    ['task.open', { id: 't2' }],
    ['task.openIn', { id: 't3', team: 'A' }],
  ]
  const res = await executeBatch(items.map(([name, input]) => ({ name, input: f.withContract(name, input) })), f.me)
  assert.ok(res.ok, JSON.stringify(res))
  assert.deepEqual(f.take(), {
    seen: [
      ['authorize', ['A', 'B']], // the static checks of item 3
      ['invariants', ['A', 'B']], ['execute', ['A', 'B']],
      ['invariants', ['A', 'C']], ['execute', ['A', 'C']],
      ['authorize', ['A', 'C']], ['invariants', ['A', 'C']], ['execute', ['A', 'C']],
    ],
    asked: 4,
  })
  f.storage.close()
})

test('an undo: the hooks of the compensation see the assignments of now', async () => {
  const f = await assemble()
  f.assign('A', 'B')
  const sourceSeq = (await f.run('task.open', { id: 't1' })).operation!.seq
  const { planHash } = (await previewUndo({ sourceSeq }, f.me)) as UndoPreview
  f.assign('C')
  f.take()
  const res = await executeUndo({ sourceSeq, expectedPlanHash: planHash! }, f.me)
  assert.ok(res.ok, JSON.stringify(res))
  // the planner's trial run of the checks, then the run itself; the range is computed for the plan and again for the command
  assert.deepEqual(f.take(), { seen: [['invariants', ['C']], ['invariants', ['C']], ['execute', ['C']]], asked: 2 })
  f.storage.close()
})

test('an assembly without a policy has no ranges, and its commands run', async () => {
  const f = await assemble(false)
  await f.run('task.open', { id: 't1' })
  assert.deepEqual(f.take(), { seen: [['invariants', []], ['execute', []]], asked: 0 })
  f.storage.close()
})
