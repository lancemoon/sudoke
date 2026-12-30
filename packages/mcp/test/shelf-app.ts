/**
 * A small app whose tool list and answers are pinned (shelf-answers.json): one command of each kind of field, one query with and one
 * without parameters, a public one, a hidden command and a hidden query. Ids are given, so that every answer comes out the same on every
 * run but for what `steady` takes out.
 */
import {
  allErrorCodes, catalogRevisionOf, db, loadIdentity, PROTOCOL_VERSION, protocolPreamble, registerAppPolicy, registerAppProjector, registerCommand, registerErrorCodes, registerEventContracts, registerFieldUndo,
  registerQuery, registerRoles, registerStorage, registerUndoPolicies, registerUndoReadGate, registerUndoTouches, resetKernelForTests, sealRegistries, viewRevisionOf, type Identity,
} from '@sudoke/kernel'
import { z } from 'zod'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'
import { sqliteOperationStorage } from '../../kernel/test/sqlite-operation-storage.js'

const titleOf = async (id: string) => (await db.prepare('SELECT title FROM books WHERE id = ?').get(id)) as { title: string } | undefined

/** `onDefault` runs whenever the default function of `book.add` is called; `more` registers what one test needs beside the rest */
export async function assembleShelf(onDefault: () => void = () => {}, more: () => void = () => {}) {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
  registerRoles(['keeper', 'reader'])
  registerAppPolicy({ scopesFor: async () => ['*'], authorize: async () => null, delegationCovers: async (target, targets) => targets.includes(target) })
  registerErrorCodes({ 'book.kept': { description: 'A book stays once it is there', recovery: 'stop' } })
  registerEventContracts({
    'book.added': z.strictObject({ id: z.string(), title: z.string() }),
    'book.retitled': z.strictObject({ id: z.string(), from: z.string(), to: z.string() }),
  })
  registerAppProjector({
    initTables: ['books'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['books'] }, () => {
      on('book.added', async (p) => void (await db.prepare('INSERT INTO books VALUES (?, ?)').run(p.id, p.title)))
      on('book.retitled', async (p) => void (await db.prepare('UPDATE books SET title = ? WHERE id = ?').run(p.to, p.id)))
    }),
  })
  registerCommand({
    name: 'book.add', description: 'Add a book', example: 'book.add {"id":"b1","title":"Emma"}', allowedRoles: ['keeper'], destructive: false, scope: 'none', version: '1.0.0',
    input: z.object({
      id: z.string().regex(/^b\d+$/).describe('b and a number'),
      title: z.string().trim().min(1).max(80).describe('as on the cover'),
      kind: z.enum(['novel', 'essay']).optional(),
      pages: z.coerce.number().int().positive().default(1),
      labels: z.array(z.string()).default(() => { onDefault(); return [] }).describe('shown on the spine'),
      origin: z.object({ country: z.string().length(2), year: z.number().nullable() }).strict().optional(),
      signed: z.union([z.boolean(), z.literal('unknown')]).optional().meta({ title: 'Signed copy' }),
    }).strict(),
    output: z.object({ id: z.string(), title: z.string() }),
    execute: async (i) => ({ events: [{ type: 'book.added', aggregate_type: 'book', aggregate_id: i.id, payload: { id: i.id, title: i.title } }], result: { id: i.id, title: i.title } }),
  })
  registerCommand({
    name: 'book.changeTitle', description: 'Change a title', example: 'book.changeTitle {"id":"b1","title":"Emma"}', allowedRoles: ['keeper'], scope: 'book', targetOf: (i) => i.id, version: '1.2.0',
    input: z.object({ id: z.string(), title: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), title: z.string() }),
    execute: async (i) => ({ events: [{ type: 'book.retitled', aggregate_type: 'book', aggregate_id: i.id, payload: { id: i.id, from: (await titleOf(i.id))!.title, to: i.title } }], result: { id: i.id, title: i.title } }),
  })
  const quiet = { input: z.object({}).strict(), output: z.null(), execute: async () => ({ events: [], result: null }) }
  registerCommand({ ...quiet, name: 'shelf.close', description: 'Close the shelf', example: 'shelf.close {}', allowedRoles: ['reader'], scope: 'none', version: '1.0.0' })
  registerQuery({
    name: 'books', description: 'Books by title', clientScoped: false, version: '1.0.0', allowedRoles: ['keeper', 'reader'],
    params: { search: z.string().max(40).optional().describe('part of a title'), limit: z.coerce.number().int().max(50).default(20) },
    output: z.array(z.object({ id: z.string(), title: z.string() })),
    handler: async ({ search }) => db.prepare('SELECT id, title FROM books WHERE title LIKE ? ORDER BY title').all(`%${search ?? ''}%`),
  })
  registerQuery({ name: 'openingHours', description: 'When the library is open', clientScoped: false, version: '1.0.0', public: true, output: z.string(), handler: async () => '9 to 5' })
  registerQuery({ name: 'readers', description: 'Who reads', clientScoped: false, version: '1.0.0', allowedRoles: ['reader'], output: z.array(z.string()), handler: async () => [] })
  registerUndoReadGate(async () => {})
  registerUndoPolicies({ 'book.added': { kind: 'unavailable', code: 'book.kept', reason: 'A book stays' } })
  registerFieldUndo({
    id: 'book-title', version: '1.0.0', command: 'book.changeTitle',
    events: { 'book.retitled': { fields: { title: (p) => p.from }, input: (e) => ({ id: e.aggregateId, title: e.payload.from }) } },
    current: async (id) => (await titleOf(id)) ?? null,
  })
  registerUndoTouches({ 'book.added': '*' })
  more()
  sealRegistries()
  const person = async (role: string) => (await loadIdentity(await ensureUser(`${role}@t.dev`, role, role)))!
  return { storage, keeper: await person('keeper'), reader: await person('reader') }
}

/** The catalog answer without the kernel's usage rules and its code dictionary: they are the kernel's to pin. Should the surface change a
 * letter of them, they do not match here, stay in the answer, and the comparison fails */
export const withoutKernelTexts = (text: string): string =>
  text.replace(JSON.stringify(protocolPreamble()), '"<usage rules>"').replace(JSON.stringify(allErrorCodes()), '"<error codes>"')

/** A text of the surface without what differs from run to run, and without the kernel's own versions, which are not this package's to pin */
export const steady = (text: string, me: Identity): string =>
  text
    .replaceAll(me.userId, '<user>')
    .replaceAll(catalogRevisionOf(), '<catalog revision>')
    .replaceAll(viewRevisionOf(me), '<view revision>')
    .replaceAll(PROTOCOL_VERSION, '<protocol version>')
    .replace(/op_[\w-]+/g, '<operation>')
    .replace(/\bu\d+:[\w-]+/g, '<plan>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
