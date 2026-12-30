/**
 * An entry of the kernel called from inside a hook, with the table check on (I3) — what the entry writes in a transaction of its
 * own is its business: its rules and hooks are observed by themselves. The hook around it used to be blamed for all of it,
 * so an observer that executed a command, which it may, was reported as writing the ledger. What the hook writes itself is still
 * its own, also beside such a call and into the same table.
 *
 * And the record of a refusal inside a transaction (I8): the command that asked for the refused one may fail afterwards, and what
 * it did is taken back. The refusal happened all the same, so its record stays.
 *
 * Scenes for every engine: nested-entries.test.ts runs them on SQLite, infra-postgres/test/nested-entries.test.ts on Postgres.
 */
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '../src/index.js'
import { ensureUser, registerAccounts } from './accounts.js'

export interface NestedStore {
  port: kernel.StoragePort
  /** An app table's name as this engine spells it */
  table: (name: string) => string
  close: () => Promise<void> | void
}
const BLAMED = 'gate.undeclared_write'

export function nestedEntryScenes(test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<NestedStore>): void {
  const printed: Array<Record<string, any>> = []

  async function assemble(s: NestedStore, hooks: { observer?: (f: Fixture) => Promise<void>; handler?: (f: Fixture) => Promise<unknown>; execute?: (f: Fixture) => Promise<void>; plan?: (f: Fixture) => Promise<void> }, check = true) {
    const [locks, other] = [s.table('locks'), s.table('other')]
    await s.port.sql.exec(`CREATE TABLE ${locks} (id TEXT PRIMARY KEY, n INTEGER); CREATE TABLE ${other} (id TEXT)`)
    kernel.resetKernelForTests()
    printed.length = 0
    if (check) kernel.enableTableCheck()
    kernel.registerStorage(s.port)
    registerAccounts()
    kernel.registerRoles(['clerk'])
    kernel.registerErrorCodes({ 'code.wrong': { description: 'Wrong code', recovery: 'fix_input' } })
    kernel.registerEventContracts({ 'account.locked': z.strictObject({ id: z.string() }), 'account.strayed': z.strictObject({ id: z.string() }) })
    const lock = (id: string) => kernel.db.prepare(`INSERT INTO ${locks} (id, n) VALUES (?, 1) ON CONFLICT (id) DO UPDATE SET n = ${locks}.n + 1`).run(id)
    kernel.registerAppProjector({
      initTables: [locks], preservedTables: [], outsideTables: [{ table: other, reason: 'nobody writes it here' }],
      rules: (on) => {
        on('account.locked', async (p) => void (await lock(p.id)), { writes: [locks] })
        on('account.strayed', async (p) => void (await lock(p.id)), { writes: [] })
      },
    })
    const command = (name: string, execute: kernel.CommandDefinition<any>['execute']) =>
      kernel.registerCommand({ name, description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0', errors: ['code.wrong'], input: z.strictObject({ id: z.string() }), output: z.null(), execute })
    command('code.enter', async () => Promise.reject(new kernel.GateError(8, 'execute', 'Wrong code', { code: 'code.wrong' })))
    command('outer', async () => (await hooks.execute?.(fixture), { events: [], result: null }))
    for (const type of ['account.locked', 'account.strayed'])
      command(type === 'account.locked' ? 'account.lock' : 'account.stray', async ({ id }) => ({ events: [{ type, aggregate_type: 'account', aggregate_id: id, payload: { id } }], result: null }))
    kernel.registerQuery({ name: 'q', description: 'd', version: '1.0.0', callerScoped: false, params: {}, output: z.any(), handler: async () => hooks.handler?.(fixture) })
    kernel.registerUndoReadGate(async () => hooks.plan?.(fixture))
    kernel.registerUndoPolicies(Object.fromEntries(['account.locked', 'account.strayed'].map((t) => [t, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
    if (hooks.observer) kernel.registerRefusalObserver(() => hooks.observer!(fixture))
    kernel.sealRegistries()
    const me: kernel.Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
    const body = (name: string, id: string) => ({ id, contract: { commandVersion: '1.0.0', commandRevision: kernel.commandRevisionOf(name)!, protocolVersion: kernel.PROTOCOL_VERSION } })
    const fixture = {
      me,
      run: (name: string, id = 'a', more: Record<string, unknown> = {}) => kernel.executeCommand(name, { ...body(name, id), ...more }, me),
      batch: (name: string, id = 'a') => kernel.executeBatch([{ name, input: body(name, id) }], me),
      ask: () => kernel.executeQuery('q', {}, me),
      /** A write hidden where the handle cannot see it */
      sneak: () => kernel.db.prepare(`INSERT INTO ${locks} (id, n) VALUES ('sneaked', 0) ON CONFLICT (id) DO UPDATE SET n = 0 RETURNING id`).get(),
      locks: async () => ((await s.port.sql.prepare(`SELECT id, n FROM ${locks} ORDER BY id`).all()) as Array<{ id: string; n: number }>).map((r) => `${r.id}:${r.n}`),
      name: (table: string) => s.table(table),
    }
    return fixture
  }
  type Fixture = { me: kernel.Identity; run: (name: string, id?: string, more?: Record<string, unknown>) => Promise<kernel.ExecutionResult>; batch: (name: string, id?: string) => Promise<kernel.ExecutionResult>; ask: () => Promise<kernel.QueryOutcome>; sneak: () => Promise<unknown>; locks: () => Promise<string[]>; name: (table: string) => string }

  const scene = (name: string, fn: (s: NestedStore) => Promise<void>) =>
    test(name, async () => {
      const { error } = console
      console.error = (line: string) => void (typeof line === 'string' && line.startsWith('{') && printed.push(JSON.parse(line)))
      const s = await open()
      try {
        await fn(s)
      } finally {
        console.error = error
        kernel.resetKernelForTests()
        await s.close()
      }
    })
  const said = () => printed.filter((l) => l.code !== 'assembly.table_check_on')

  scene('a refusal observer that executes a command is not blamed for what the command writes', async (s) => {
    const inner: kernel.ExecutionResult[] = []
    const f = await assemble(s, { observer: async (f) => void inner.push(await f.run('account.lock'), await f.run('account.lock', 'b', { requestKey: 'k' }), await f.batch('account.lock', 'c'), await f.run('nope')) })
    const answer = await f.run('code.enter')
    assert.ok(!answer.ok && answer.code === 'code.wrong')
    assert.deepEqual(inner.map((r) => (r.ok ? 'ok' : r.code)), ['ok', 'ok', 'ok', 'gate.unknown_command'])
    assert.deepEqual(await f.locks(), ['a:1', 'b:1', 'c:1'])
    assert.deepEqual(said(), [])
  })

  scene('nor is a query whose handler executes a command, asks another query, looks at an undo or rebuilds a table', async (s) => {
    let depth = 0
    const f = await assemble(s, {
      handler: async (f) => {
        if (depth++) return void (await f.run('account.lock', 'deeper'))
        const wrote = await f.run('account.lock')
        const asked = await f.ask()
        const seq = wrote.ok && wrote.operation ? wrote.operation.seq : 0
        const undo = await kernel.executeUndo({ sourceSeq: seq, expectedPlanHash: 'x' }, f.me)
        const status = await kernel.undoStatus({ sourceSeqs: [seq] }, f.me)
        await kernel.rebuildProjections()
        return [wrote.ok, asked.ok, undo.ok, status.ok]
      },
    })
    assert.deepEqual(await f.ask(), { ok: true, result: [true, true, false, true] })
    assert.deepEqual(await f.locks(), ['a:1', 'deeper:1'])
    assert.deepEqual(said(), [])
  })

  for (const [when, order] of [
    ['before', async (f: Fixture) => (await f.sneak(), await f.run('account.lock'))],
    ['after', async (f: Fixture) => (await f.run('account.lock'), await f.sneak())],
    ['beside', async (f: Fixture) => Promise.all([f.run('account.lock'), f.sneak()])],
  ] as const)
    scene(`the hook's own undeclared write ${when} such a command is still caught, in the very table the command writes`, async (s) => {
      const asked = await assemble(s, { handler: order, observer: async (f) => void (await order(f)) })
      const answer = await asked.ask()
      assert.ok(!answer.ok)
      assert.equal(answer.code, BLAMED)
      assert.match(answer.reason, new RegExp(`A hook of 'q' changed tables that are not declared outside the ledger: ${asked.name('locks').replace('.', '\\.')} — `), 'its own table, and none of the ledger')
      await asked.run('code.enter')
      assert.deepEqual(said().map((l) => [l.code, l.command, l.errorClass]), [['refusal_observer.failed', 'code.enter', 'GateError']])
    })

  scene('the command inside is held to its own declarations, and the hook around it is not punished for it', async (s) => {
    const f = await assemble(s, { handler: async (f) => f.run('account.stray') })
    const answer = await f.ask()
    assert.ok(answer.ok, JSON.stringify(answer))
    const inner = answer.result as kernel.ExecutionRefusal
    assert.equal(inner.code, BLAMED)
    assert.match(inner.reason, /The projection rule for 'account\.strayed'/)
    assert.deepEqual(await f.locks(), [])
  })

  for (const check of [false, true]) {
    const suffix = check ? ', with the check on' : ''
    const recorded = async () => (await kernel.readAttempts()).map((r) => `${r.command} ${(r.payload as { code?: string }).code}`)
    const fails = () => Promise.reject(new kernel.GateError(8, 'execute', 'Wrong code', { code: 'code.wrong' }))
    scene(`a refusal inside a command is recorded once, whether the command commits or fails${suffix}`, async (s) => {
      let fail = false
      const heard: string[] = []
      const f = await assemble(s, { execute: async (f) => {
        await f.run('nope')
        await f.run('account.lock') // nested: refused, and told apart from the first
        if (fail) await fails()
      }, observer: async () => void heard.push('heard') }, check)
      const inner = ['nope gate.unknown_command', 'account.lock gate.execution_failed']
      assert.ok((await f.run('outer')).ok)
      assert.deepEqual(await recorded(), inner)
      fail = true
      const answer = await f.run('outer', 'a', { requestKey: 'k' })
      assert.ok(!answer.ok && answer.code === 'code.wrong')
      assert.deepEqual(await recorded(), [...inner, ...inner, 'outer code.wrong'], 'there when the outer call returns, in the order it happened')
      const batch = await f.batch('outer')
      assert.ok(!batch.ok && batch.code === 'code.wrong')
      assert.deepEqual((await recorded()).slice(5), [...inner, 'batch code.wrong'])
      assert.equal(heard.length, 8, 'one record for each refusal the observer heard of')
      const rows = await kernel.readAttempts()
      assert.deepEqual(rows.map((r) => r.ts), rows.map((r) => r.ts).sort(), 'with the time of the refusal, not of its second writing')
      assert.deepEqual(said().filter((l) => l.code !== 'error.unclassified'), [])
    })

    scene(`the same in a preview that fails, and once where a preview fails inside a command that goes on${suffix}`, async (s) => {
      let preview = async (_f: Fixture): Promise<unknown> => undefined
      const f = await assemble(s, { plan: async (f) => void (await f.run('nope')), execute: async (f) => void (await preview(f)) }, check)
      const made = await f.run('account.lock')
      assert.ok(made.ok && made.operation)
      const { seq } = made.operation
      // the gate asks for a command and lets the reader pass; the snapshot itself fails afterwards
      const broken = { ...s.port.operationLedger! }
      const look = () => kernel.undoStatus({ sourceSeqs: [seq] }, f.me)
      s.port.operationLedger!.readSnapshot = (fn) => broken.readSnapshot(async () => (await fn(), Promise.reject(new Error('the snapshot broke'))))
      assert.ok(!(await look()).ok)
      assert.deepEqual(await recorded(), ['nope gate.unknown_command'])
      preview = look
      assert.ok((await f.run('outer')).ok)
      assert.deepEqual(await recorded(), ['nope gate.unknown_command', 'nope gate.unknown_command'], 'the command committed: nothing was taken back, so nothing is written twice')
    })
  }

  scene('in a transaction everything belongs to it: a query asked inside execute cannot hide a write from the command', async (s) => {
    const f = await assemble(s, { handler: async (f) => f.sneak() })
    // `account.lock` with a query inside: the hidden write would be committed with the command
    const inTransaction = await s.port.immediate(async () => (await s.port.tableActivity!.observe(async () => f.ask())).written)
    assert.deepEqual(inTransaction, [f.name('locks')])
  })
}
