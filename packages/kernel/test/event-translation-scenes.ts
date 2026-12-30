/**
 * Translation scenes — an app whose events changed their shape, run on every shipped engine (the kernel's test adapter over
 * SQLite, and Postgres). What a reader gets depends on the version the engine kept beside the payload, so a scene that holds
 * on one engine says nothing about the other.
 *
 * The app is assembled twice on one ledger, as it is in life: the first generation writes a name as one text, the second
 * one splits it. Its projection rules, its undo and its queries know the new shape and nothing else.
 */
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  eventPayloadBefore,
  executeCommand,
  executeUndo,
  previewUndo,
  PROTOCOL_VERSION,
  readDomainEvent,
  readDomainEventsAfter,
  readLatestDomainEvent,
  readLedger,
  rebuildProjections,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerEventTranslations,
  registerEventVersions,
  registerFieldUndo,
  registerRoles,
  registerStorage,
  registerUndoHandler,
  registerUndoPolicies,
  registerUndoReadGate,
  registerUndoTouches,
  resetKernelForTests,
  sealRegistries,
  verifyEventTranslations,
  verifyProjectionTables,
} from '../src/index.js'
import type { ExecutionSuccess, Identity, ProjectContext, SourceEvent, UndoPreview } from '../src/index.js'
import type { SceneStore } from './undo-scenes.js'
import { ensureUser, registerAccounts } from './accounts.js'

const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
const text = z.string()
const split = (full: string) => ({ givenName: full.split(' ')[0], familyName: full.split(' ').slice(1).join(' ') })

/** What the second generation hands to its readers, as they got it */
export interface Seen {
  rules: Array<{ type: string; payload: any; ctx: ProjectContext }>
  before: any[]
  sources: SourceEvent[]
}

/** The app of one generation on a ledger that may hold the events of the other */
export async function assembleClients({ port, table }: SceneStore, generation: 1 | 2) {
  resetKernelForTests()
  registerStorage(port)
  registerAccounts()
  registerRoles(['clerk'])
  const clients = table('clients')
  await db.exec(`CREATE TABLE IF NOT EXISTS ${clients} (id TEXT PRIMARY KEY, given TEXT NOT NULL, family TEXT NOT NULL)`)
  const seen: Seen = { rules: [], before: [], sources: [] }

  const old = generation === 1
  const name = old ? { fullName: text } : { givenName: text, familyName: text }
  const nameOf = (i: { given: string; family: string }) => (old ? { fullName: `${i.given} ${i.family}` } : { givenName: i.given, familyName: i.family })
  /** The shape of its own generation, and no other */
  const read = (p: any) => {
    const n = old ? split(p.fullName) : { givenName: p.givenName, familyName: p.familyName }
    assert.ok(typeof n.givenName === 'string' && typeof n.familyName === 'string', `not the shape of generation ${generation}: ${JSON.stringify(p)}`)
    return n
  }
  registerEventContracts({
    'client.created': z.strictObject({ id: text, ...name }),
    'client.renamed': z.strictObject({ id: text, from: z.strictObject(name), to: z.strictObject(name) }),
    'client.deleted': z.strictObject({ id: text, ...name }),
    'client.restored': z.strictObject({ id: text }),
  })
  if (!old) {
    registerEventVersions({ 'client.created': 2, 'client.renamed': 2, 'client.deleted': 2 })
    const whole = ({ fullName, ...rest }: any) => ({ ...rest, ...split(fullName) })
    registerEventTranslations({
      'client.created': { 1: whole },
      'client.renamed': { 1: (p) => ({ ...p, from: split(p.from.fullName), to: split(p.to.fullName) }) },
      'client.deleted': { 1: whole },
    })
  }
  registerErrorCodes({ 'client.no_undo': { description: 'This is not undone', recovery: 'stop' } })

  const insert = async (id: string, p: any) => {
    const { givenName, familyName } = read(p)
    await db.prepare(`INSERT INTO ${clients} (id, given, family) VALUES (?,?,?)`).run(id, givenName, familyName)
  }
  registerAppProjector({
    initTables: ['clients'],
    preservedTables: [],
    rules: (on) =>
      on.tables({ writes: ['clients'] }, () => {
        const rule = (type: string, apply: (p: any, ctx: ProjectContext) => Promise<unknown>) =>
          on(type, async (payload, ctx) => {
            seen.rules.push({ type, payload, ctx })
            await apply(payload, ctx)
          })
        rule('client.created', (p) => insert(p.id, p))
        rule('client.renamed', (p) => {
          const { givenName, familyName } = read(p.to)
          return db.prepare(`UPDATE ${clients} SET given = ?, family = ? WHERE id = ?`).run(givenName, familyName, p.id)
        })
        rule('client.deleted', (p) => (read(p), db.prepare(`DELETE FROM ${clients} WHERE id = ?`).run(p.id)))
        rule('client.restored', async (p, ctx) => {
          const deleted = await eventPayloadBefore('client.deleted', p.id, ctx)
          seen.before.push(deleted)
          await insert(p.id, deleted)
        })
      }),
  })
  const rows = async () => ((await db.prepare(`SELECT id, given, family FROM ${clients} ORDER BY id`).all()) as Array<Record<string, string>>).map((r) => ({ ...r }))
  const present = async (id: string) => (await db.prepare(`SELECT given, family FROM ${clients} WHERE id = ?`).get(id)) as { given: string; family: string }

  const command = (name: string, fields: Record<string, z.ZodType>, type: string, payloadOf: (i: any) => Promise<object>) =>
    registerCommand({
      name, description: name, example: name, allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.strictObject({ id: text, ...fields }), output: z.null(),
      execute: async (i: any) => ({ events: [{ type, aggregate_type: 'client', aggregate_id: i.id, payload: { id: i.id, ...(await payloadOf(i)) } }], result: null }),
    })
  const names = { given: text, family: text }
  command('client.create', names, 'client.created', async (i) => nameOf(i))
  command('client.rename', names, 'client.renamed', async (i) => ({ from: nameOf(await present(i.id)), to: nameOf(i) }))
  command('client.delete', {}, 'client.deleted', async (i) => nameOf(await present(i.id)))
  command('client.restore', {}, 'client.restored', async () => ({}))

  registerUndoReadGate(async (source) => void seen.sources.push(...source.events))
  registerFieldUndo({
    id: 'client-rename-undo', version: '1.0.0', command: 'client.rename',
    current: async (id) => ({ ...(await present(id)) }),
    events: {
      'client.renamed': {
        fields: { given: (p) => read(p.from).givenName, family: (p) => read(p.from).familyName },
        input: (e) => ({ id: e.aggregateId, given: read(e.payload.from).givenName, family: read(e.payload.from).familyName }),
      },
    },
  })
  registerUndoHandler({
    id: 'client-delete-undo', version: '1.0.0', compensationCommand: 'client.restore',
    plan: async (source) => {
      const [{ aggregateId, payload }] = source.events
      const { givenName, familyName } = read(payload)
      return { command: 'client.restore', input: { id: aggregateId }, changes: [{ target: `client:${aggregateId}`, field: 'existence', before: null, after: `${familyName}, ${givenName}` }] }
    },
  })
  registerUndoPolicies({
    'client.deleted': { kind: 'supported', handlerId: 'client-delete-undo' },
    'client.created': { kind: 'unavailable', code: 'client.no_undo', reason: 'Delete the client' },
    'client.restored': { kind: 'unavailable', code: 'client.no_undo', reason: 'Delete the client again' },
  })
  registerUndoTouches({ 'client.created': '*', 'client.deleted': '*', 'client.restored': '*' })
  sealRegistries()

  const me: Identity = { userId: await ensureUser('clerk@t.dev', 'Clerk', 'clerk'), name: 'Clerk', role: 'clerk', scopes: [] }
  const written = (res: { ok: boolean }): number => {
    assert.ok(res.ok, JSON.stringify(res))
    return (res as ExecutionSuccess).operation!.seq
  }
  return {
    port, me, seen, rows,
    run: async (name: string, input: Record<string, unknown>) => written(await executeCommand(name, { ...input, contract: contractOf(name) }, me)),
    preview: async (sourceSeq: number) => (await previewUndo({ sourceSeq }, me)) as UndoPreview,
    undo: async (sourceSeq: number) => {
      const p = (await previewUndo({ sourceSeq }, me)) as UndoPreview
      assert.ok(p.planHash, JSON.stringify(p))
      return written(await executeUndo({ sourceSeq, expectedPlanHash: p.planHash }, me))
    },
  }
}
type Clients = Awaited<ReturnType<typeof assembleClients>>

export function eventTranslationScenes(engine: string, test: (name: string, fn: () => Promise<void>) => void, open: () => Promise<SceneStore>): void {
  const scene = (name: string, fn: (store: SceneStore) => Promise<void>) =>
    test(`${engine} translation: ${name}`, async () => {
      const store = await open()
      try {
        await fn(store)
      } finally {
        await store.close()
      }
    })

  const firstHalf = async (f: Clients) => {
    await f.run('client.create', { id: 'a', given: 'Ada', family: 'Lovelace' })
    await f.run('client.create', { id: 'b', given: 'Bob', family: 'van Dam' })
    await f.run('client.rename', { id: 'a', given: 'Ada', family: 'King' })
    await f.run('client.delete', { id: 'b' })
  }
  const secondHalf = async (f: Clients) => {
    await f.run('client.restore', { id: 'b' })
    await f.run('client.create', { id: 'c', given: 'Cleo', family: 'Fox' })
    await f.run('client.rename', { id: 'c', given: 'Cleo', family: 'Wolf' })
  }
  /** Both generations have written, the second one is running */
  const mixed = async (store: SceneStore): Promise<Clients> => {
    await firstHalf(await assembleClients(store, 1))
    const f = await assembleClients(store, 2)
    await secondHalf(f)
    return f
  }

  scene('events of two versions rebuild the tables that events of the new version alone would', async (store) => {
    const other = await open()
    let expected: unknown
    try {
      const f = await assembleClients(other, 2)
      await firstHalf(f)
      await secondHalf(f)
      expected = await f.rows()
    } finally {
      await other.close()
    }
    const f = await mixed(store)
    const live = await f.rows()
    assert.deepEqual(live, expected)
    const stored = await f.port.domainRows()
    f.seen.rules.length = 0
    await rebuildProjections()
    assert.deepEqual(await f.rows(), expected)
    assert.deepEqual(
      f.seen.rules.map(({ type, ctx }) => [type, ctx.eventVersion, ctx.recordedVersion]),
      [
        ['client.created', 2, 1], ['client.created', 2, 1], ['client.renamed', 2, 1], ['client.deleted', 2, 1],
        ['client.restored', 1, undefined], ['client.created', 2, undefined], ['client.renamed', 2, undefined],
      ],
      'the version of the shape it gets, and the recorded one where that is another',
    )
    f.seen.rules.length = 0
    await rebuildProjections({ table: 'clients' })
    assert.deepEqual(await f.rows(), expected, 'one group alone')
    assert.equal(f.seen.rules[0].ctx.recordedVersion, 1)
    if (f.port.tableActivity) assert.deepEqual(await verifyProjectionTables(), [])
    assert.deepEqual(await f.port.domainRows(), stored, 'no reader and no replay touched a stored row')
  })

  scene('a rule that reads an earlier event gets it in the present shape, live and in a replay', async (store) => {
    const f = await mixed(store)
    const inShape = { id: 'b', givenName: 'Bob', familyName: 'van Dam' }
    assert.deepEqual(f.seen.before, [inShape], 'live')
    await rebuildProjections()
    assert.deepEqual(f.seen.before, [inShape, inShape], 'replayed')
  })

  scene('every public read answers the present shape and both versions', async (store) => {
    const f = await mixed(store)
    const [first] = await f.port.domainRows()
    const was = { payload: { id: 'a', givenName: 'Ada', familyName: 'Lovelace' }, eventVersion: 2, recordedVersion: 1 }
    const pick = (r: any) => ({ payload: r.payload, eventVersion: r.eventVersion, ...('recordedVersion' in r ? { recordedVersion: r.recordedVersion } : {}) })
    assert.deepEqual(pick(await readDomainEvent(first.seq)), was)
    assert.deepEqual(pick(await readLatestDomainEvent('client.created', 'a')), was)
    assert.deepEqual(pick((await readDomainEventsAfter(0))[0]), was)
    assert.deepEqual(pick((await readDomainEventsAfter(0, { inEffect: true }))[0]), was)
    assert.deepEqual(pick((await readLedger({ kind: 'domain' }))[0]), was)
    assert.deepEqual(pick(await readLatestDomainEvent('client.created', 'c')), { payload: { id: 'c', givenName: 'Cleo', familyName: 'Fox' }, eventVersion: 2 })
    assert.deepEqual(pick((await readLedger({ kind: 'domain', ascending: false, limit: 2 }))[1]), { payload: { id: 'c', givenName: 'Cleo', familyName: 'Fox' }, eventVersion: 2 })
    const [audit] = await readLedger({ kind: 'audit' })
    assert.ok(!('eventVersion' in audit), 'an audit record is no event')
    assert.deepEqual((await f.port.domainRows())[0], first)
  })

  scene('an operation of the old version is undone: declared fields', async (store) => {
    const f1 = await assembleClients(store, 1)
    await f1.run('client.create', { id: 'a', given: 'Ada', family: 'Lovelace' })
    const renamed = await f1.run('client.rename', { id: 'a', given: 'Ada', family: 'King' })
    const f = await assembleClients(store, 2)
    const p = await f.preview(renamed)
    assert.deepEqual([p.status, p.changes.find((c) => c.field === 'family')], ['available', { target: 'client:a', field: 'family', before: 'King', after: 'Lovelace' }])
    assert.deepEqual([f.seen.sources[0].eventVersion, f.seen.sources[0].recordedVersion], [2, 1])
    assert.deepEqual((f.seen.sources[0].payload as { from: unknown }).from, { givenName: 'Ada', familyName: 'Lovelace' }, 'the read gate gets it too')
    await f.undo(renamed)
    assert.deepEqual(await f.rows(), [{ id: 'a', given: 'Ada', family: 'Lovelace' }])
  })

  scene('an operation of the old version is undone: a handler written by hand', async (store) => {
    const f1 = await assembleClients(store, 1)
    await f1.run('client.create', { id: 'b', given: 'Bob', family: 'van Dam' })
    const deleted = await f1.run('client.delete', { id: 'b' })
    const f = await assembleClients(store, 2)
    assert.equal((await f.preview(deleted)).changes[0].after, 'van Dam, Bob')
    await f.undo(deleted)
    assert.deepEqual(await f.rows(), [{ id: 'b', given: 'Bob', family: 'van Dam' }])
  })

  scene('the check reads the whole ledger and finds nothing wrong with it', async (store) => {
    const f = await mixed(store)
    const stored = await f.port.ledgerRows(0, 1000, true)
    assert.deepEqual(await verifyEventTranslations(), [])
    assert.deepEqual(await f.port.ledgerRows(0, 1000, true), stored)
  })
}
