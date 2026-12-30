/**
 * The undo scope guide's example, as printed — a compensation that reads the record it undoes gets that record's sequence. The scene is the one the guide
 * tells: two updates, both undone, the later one first. The other ways to find the record, which an app may have, are run as well: they are why the guide
 * and the upgrade page insist on the sequence, and one of them answers ok and writes a wrong value.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf, db, executeCommand, executeUndo, GateError, previewUndo, PROTOCOL_VERSION, readLatestDomainEvent, registerAppProjector, registerCommand,
  registerErrorCodes, registerEventContracts, registerFieldUndo, registerRoles, registerStorage, registerUndoPolicies, registerUndoReadGate, resetKernelForTests, sealRegistries,
  type ExecutionSuccess, type Identity, type UndoPreview,
} from '../src/index.js'
import { ensureUser, registerAccounts } from './accounts.js'
import { runnableExamples, writeExamples } from './docs-examples.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'

const EXAMPLE = 'undo-by-sequence.ts'
const printed = runnableExamples().get(EXAMPLE)!
/** The line of the example that finds the record */
const BY_SEQUENCE = 'await readDomainEvent(updateSeq)'

const noteText = async () => ((await db.prepare("SELECT text FROM notes WHERE id = 'n1'").get()) as { text: string }).text

/** An app with notes, whose undo is what `undo` registers */
async function withNotes(undo: () => Promise<void>, scene: (notes: { update: (text: string) => Promise<number>; preview: (seq: number) => Promise<UndoPreview>; undo: (seq: number) => Promise<number>; text: () => Promise<string> }) => Promise<void>): Promise<void> {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  try {
    registerAccounts()
    registerRoles(['clerk'])
    await db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL); INSERT INTO notes VALUES ('n1', '')`)
    registerEventContracts({ 'note.updated': z.strictObject({ id: z.string(), before: z.string(), after: z.string() }) })
    registerAppProjector({
      initTables: [],
      preservedTables: [{ table: 'notes', reason: 'the test makes the note by hand' }],
      rules: (on) => on('note.updated', async (p) => void (await db.prepare('UPDATE notes SET text = ? WHERE id = ?').run(p.after, p.id)), { writes: ['notes'] }),
    })
    registerCommand({
      name: 'note.update', version: '1.0.0', allowedRoles: ['clerk'], scope: 'none', description: 'd', example: 'e',
      input: z.strictObject({ id: z.string(), text: z.string() }), output: z.null(),
      execute: async (i) => ({ events: [{ type: 'note.updated', aggregate_type: 'note', aggregate_id: i.id, payload: { id: i.id, before: await noteText(), after: i.text } }], result: null }),
    })
    registerUndoReadGate(async () => {})
    await undo()
    sealRegistries()

    const me: Identity = { userId: await ensureUser('clerk@t.dev', 'Clerk', 'clerk'), name: 'Clerk', role: 'clerk', scopes: [] }
    const seqOf = (res: { ok: boolean }) => (assert.ok(res.ok, JSON.stringify(res)), (res as ExecutionSuccess).operation!.seq)
    const preview = async (sourceSeq: number) => (await previewUndo({ sourceSeq }, me)) as UndoPreview
    await scene({
      text: noteText, preview,
      update: async (to) => seqOf(await executeCommand('note.update', { id: 'n1', text: to, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('note.update')!, protocolVersion: PROTOCOL_VERSION } }, me)),
      undo: async (sourceSeq) => seqOf(await executeUndo({ sourceSeq, expectedPlanHash: (await preview(sourceSeq)).planHash!, acceptLosses: true }, me)),
    })
  } finally {
    storage.close()
  }
}

/** The example, with another way to find the record in place of the printed one */
const example = (finding = BY_SEQUENCE) => async (): Promise<void> => {
  assert.ok(printed.includes(BY_SEQUENCE), 'the example finds its record this way')
  const code = printed.replace(BY_SEQUENCE, finding).replace('readDomainEvent,', 'readDomainEvent, readLatestDomainEvent,')
  await writeExamples(new Map([[EXAMPLE, code]])).load(EXAMPLE)
  registerUndoPolicies({ 'note.updated': { kind: 'supported', handlerId: 'note-update-undo' } })
}

test('undone one after the other, two updates leave the text from before both, and each undo can be undone', () =>
  withNotes(example(), async ({ update, preview, undo, text }) => {
    const [first, second] = [await update('long'), await update('short')]
    assert.equal((await preview(first)).status, 'blocked', 'the later one first')
    await undo(second)
    assert.equal(await text(), 'long')
    assert.deepEqual((await preview(first)).changes.map((c) => [c.before, c.after]), [['long', '']])
    const undone = await undo(first)
    assert.equal(await text(), '')
    await undo(undone)
    assert.equal(await text(), 'long')
  }))

test('a compensation that looks for the latest record answers ok and writes a value the preview did not show', () =>
  withNotes(example("await readLatestDomainEvent('note.updated', id)"), async ({ update, preview, undo, text }) => {
    const [first, second] = [await update('long'), await update('short')]
    await undo(second)
    assert.deepEqual((await preview(first)).changes.map((c) => c.after), [''])
    await undo(first)
    assert.equal(await text(), 'short')
  }))

test('one that looks for the latest record in effect cannot undo an undo', () =>
  withNotes(example("(await readDomainEventsAfter(0, { aggregateIds: [id], types: ['note.updated'], inEffect: true })).at(-1)"), async ({ update, preview, undo, text }) => {
    const [first, second] = [await update('long'), await update('short')]
    await undo(second)
    const undone = await undo(first)
    assert.equal(await text(), '')
    assert.deepEqual((await preview(undone)).status, 'available')
    await assert.rejects(undo(undone), /note\.no_such_update/)
  }))

test('a declared field undo is blocked by a command that only takes back the latest record', () =>
  withNotes(async () => {
    registerErrorCodes({ 'note.not_the_latest': { description: 'Only the last change can be put back', recovery: 'refresh' } })
    registerCommand({
      name: 'note.put_back', version: '1.0.0', allowedRoles: ['clerk'], scope: 'none', description: 'd', example: 'e',
      input: z.strictObject({ id: z.string(), text: z.string() }), output: z.null(),
      precondition: async (i) => {
        const latest = (await readLatestDomainEvent('note.updated', i.id))?.payload as { before: string } | undefined
        if (latest?.before !== i.text) throw new GateError(5, 'precondition', 'Only the last change can be put back', { code: 'note.not_the_latest' })
      },
      execute: async (i) => ({ events: [{ type: 'note.updated', aggregate_type: 'note', aggregate_id: i.id, payload: { id: i.id, before: await noteText(), after: i.text } }], result: null }),
    })
    registerFieldUndo({
      id: 'note-undo', version: '1.0.0', command: 'note.put_back',
      events: { 'note.updated': { fields: { text: (p) => p.before }, input: (e) => ({ id: e.aggregateId, text: e.payload.before }) } },
      current: async (id) => (await db.prepare('SELECT text FROM notes WHERE id = ?').get(id)) as { text: string },
    })
  }, async ({ update, preview, undo }) => {
    const [first, second] = [await update('long'), await update('short')]
    await undo(second)
    const { status, blockers } = await preview(first)
    assert.deepEqual([status, blockers.map((b) => b.code)], ['blocked', ['note.not_the_latest']])
  }))
