/**
 * The transition table is true (I10) — callers plan with the published rules, so a command may not end anywhere else than
 * where a rule for it leads. The kernel asks `current` again after the projections, in the same transaction. Which of
 * several destinations is meant is a declaration of the command (`target`), never the accident of a field name.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeBatch,
  executeCommand,
  GateError,
  PROTOCOL_VERSION,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerErrorCodes,
  registerRoles,
  registerStorage,
  registerTransitionMachine,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type CommandDefinition,
  type Identity,
  type TransitionRule,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

type Transition = NonNullable<CommandDefinition['transition']>
interface Refused { ok: boolean; stage?: number; code?: string; reason?: string; recovery?: { action?: string }; index?: number }

const statusOf = async (id: string) => ((await db.prepare('SELECT status FROM docs WHERE id = ?').get(id)) as { status: string } | null | undefined)?.status

/** Documents with a status. `doc.move` writes the status it is told to write (`writes`), whatever the table says —
 * which is exactly what the kernel must notice */
async function assemble(rules: Array<Pick<TransitionRule, 'from' | 'to'>>, transition: Partial<Transition> = {}) {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE docs (id TEXT PRIMARY KEY, status TEXT)')
  registerRoles(['clerk'])
  registerErrorCodes({ 'doc.gone': { description: 'gone', recovery: 'refresh' } })
  registerEventContracts({ 'doc.moved': z.object({ id: z.string(), status: z.string().nullable() }).strict() })
  registerAppProjector({
    initTables: ['docs'],
    preservedTables: [],
    rules: (on) =>
      on('doc.moved', async (e) => {
        await db.prepare('DELETE FROM docs WHERE id = ?').run(e.id)
        if (e.status !== null) await db.prepare('INSERT INTO docs VALUES (?, ?)').run(e.id, e.status)
      }, { writes: ['docs'] }),
  })
  const moved = (id: string, status: string | null) => ({ type: 'doc.moved', aggregate_type: 'doc', aggregate_id: id, payload: { id, status } })
  const base = { description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none' as const, version: '1.0.0' }
  registerCommand({
    ...base,
    name: 'doc.move',
    input: z.object({ id: z.string(), writes: z.string().nullable().optional(), to: z.string().optional(), decision: z.string().optional() }).strict(),
    output: z.null(),
    transition: { machine: 'doc', command: 'doc.move', current: async (i) => ({ id: i.id, status: (await statusOf(i.id)) ?? '(none)' }), ...transition },
    execute: async (i) => ({ events: i.writes === undefined ? [] : [moved(i.id, i.writes)], result: null }),
  })
  registerCommand({
    ...base,
    name: 'doc.create',
    input: z.object({ status: z.string() }).strict(),
    output: z.object({ id: z.string() }),
    transition: { machine: 'doc', command: 'doc.create', current: async (_i, made) => (made ? { id: made.id, status: (await statusOf(made.id)) ?? '(none)' } : { id: null, status: '(none)' }) },
    execute: async (i) => ({ events: [moved('new', i.status)], result: { id: 'new' } }),
  })
  registerTransitionMachine('doc', [
    ...rules.map((r) => ({ ...r, command: 'doc.move', roles: ['clerk'] })),
    { from: '(none)', to: 'draft', command: 'doc.create', roles: ['clerk'] },
  ])
  registerUndoReadGate(async () => {})
  registerUndoPolicies({ 'doc.moved': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  sealRegistries()
  await db.prepare("INSERT INTO docs VALUES ('d', 'draft')").run()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const contract = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name)!, protocolVersion: PROTOCOL_VERSION })
  const events = () => (storage.raw.prepare("SELECT count(*) AS n FROM events WHERE kind = 'domain'").get() as { n: number }).n
  return {
    storage, me, contract, events,
    run: (name: string, input: Record<string, unknown>) => executeCommand(name, { ...input, contract: contract(name) }, me) as Promise<Refused>,
    move: (input: Record<string, unknown>) => executeCommand('doc.move', { id: 'd', ...input, contract: contract('doc.move') }, me) as Promise<Refused>,
  }
}

test('a command that ends in a status no rule leads to is refused, and nothing of it stays', async () => {
  const f = await assemble([{ from: 'draft', to: 'approved' }])
  const res = await f.move({ writes: 'rejected', requestKey: 'k' })
  assert.deepEqual([res.ok, res.stage, res.code, res.recovery?.action], [false, 8, 'gate.transition_mismatch', 'stop'], JSON.stringify(res))
  assert.match(res.reason!, /'rejected'.*'draft'.*approved/, 'the sentence names what happened and what the table says')
  assert.equal(await statusOf('d'), 'draft')
  assert.equal(f.events(), 0)
  // the refusal is not a stored result: the same key runs once the command is right
  assert.equal((await f.move({ writes: 'approved', requestKey: 'k2' })).ok, true)
  assert.equal(await statusOf('d'), 'approved')
  f.storage.close()
})

test('a command that leaves the status where it was did not make its transition', async () => {
  const f = await assemble([{ from: 'draft', to: 'approved' }])
  assert.equal((await f.move({})).code, 'gate.transition_mismatch')
  f.storage.close()
})

test('an input field that happens to be called `to` means nothing to the kernel', async () => {
  const f = await assemble([{ from: 'draft', to: 'approved' }])
  const res = await f.move({ writes: 'approved', to: 'boss@example.com' })
  assert.equal(res.ok, true, JSON.stringify(res))
  f.storage.close()
})

test('several destinations: any of them without a target, exactly the declared one with it', async () => {
  const rules = [{ from: 'draft', to: 'approved' }, { from: 'draft', to: 'rejected' }, { from: 'approved', to: 'archived' }]
  const open = await assemble(rules)
  assert.equal((await open.move({ writes: 'rejected' })).ok, true)
  open.storage.close()

  const f = await assemble(rules, { target: (i: { decision?: string }) => i.decision })
  const illegal = await f.move({ writes: 'archived', decision: 'archived' })
  assert.deepEqual([illegal.stage, illegal.code], [7, 'gate.transition_denied'], 'judged before anything runs')
  assert.match(illegal.reason!, /'archived'.*approved, rejected/)
  const dry = await f.move({ writes: 'archived', decision: 'archived', dryRun: true })
  assert.equal(dry.code, 'gate.transition_denied', 'a dry run judges the declared target too')
  assert.equal((await f.move({ writes: 'approved', decision: 'rejected' })).code, 'gate.transition_mismatch', 'legal, but not what was asked for')
  assert.equal((await f.move({ writes: 'rejected', decision: 'rejected' })).ok, true)
  f.storage.close()
})

test('a creating command finds what it made through the result', async () => {
  const f = await assemble([{ from: 'draft', to: 'approved' }])
  assert.equal((await f.run('doc.create', { status: 'published' })).code, 'gate.transition_mismatch')
  assert.equal(await statusOf('new'), undefined)
  assert.equal((await f.run('doc.create', { status: 'draft' })).ok, true)
  assert.equal(await statusOf('new'), 'draft')
  f.storage.close()
})

test('a target that cannot be found afterwards is a mismatch, never "no such document" for a write that ran', async () => {
  const gone = { current: async (i: { id: string }) => {
    const status = await statusOf(i.id)
    if (!status) throw new GateError(5, 'precondition', 'No such document', { code: 'doc.gone' })
    return { id: i.id, status }
  } }
  const f = await assemble([{ from: 'draft', to: 'deleted' }], gone)
  const res = await f.move({ writes: null })
  assert.deepEqual([res.stage, res.code], [8, 'gate.transition_mismatch'])
  assert.match(res.reason!, /No such document/)
  assert.equal(await statusOf('d'), 'draft')
  assert.equal((await f.move({ id: 'missing' })).code, 'doc.gone', 'before the run it is what it says')
  f.storage.close()
})

test('in a batch each item is checked where it stands, and one mismatch takes the whole batch back', async () => {
  const f = await assemble([{ from: 'draft', to: 'approved' }, { from: 'approved', to: 'archived' }])
  const item = (writes: string) => ({ name: 'doc.move', input: { id: 'd', writes, contract: f.contract('doc.move') } })
  const refused = (await executeBatch([item('approved'), item('draft')], f.me)) as Refused
  assert.deepEqual([refused.code, refused.index], ['gate.transition_mismatch', 1])
  assert.equal(await statusOf('d'), 'draft')
  assert.equal((await executeBatch([item('approved'), item('archived')], f.me)).ok, true)
  assert.equal(await statusOf('d'), 'archived')
  f.storage.close()
})

test('declaring a target moves no revision: the callers\' contract is the same', async () => {
  const rules = [{ from: 'draft', to: 'approved' }]
  ;(await assemble(rules)).storage.close()
  const without = commandRevisionOf('doc.move')
  ;(await assemble(rules, { target: () => 'approved' })).storage.close()
  assert.equal(commandRevisionOf('doc.move'), without)
})
