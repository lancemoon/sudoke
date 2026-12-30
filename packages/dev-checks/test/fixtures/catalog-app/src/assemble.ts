/** A small app assembly for the catalog-dump tests — two "domains" (book·loan), one query, real SQLite. */
import { z } from 'zod'
import {
  db,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerIdentitySource,
  registerQuery,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  sealRegistries,
} from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'

export const marker = 'not-a-function'

export async function assembleApp(): Promise<void> {
  // the dump tool must never hand a database address to the assembly
  if (process.env.FIX_DATABASE_URL) throw new Error('FIX_DATABASE_URL reached the assembly')
  registerStorage(sqliteStorage({ dataDir: process.env.FIX_DATA_DIR }))
  registerIdentitySource({ accountById: async () => undefined })
  registerRoles(['librarian', 'member'])
  registerErrorCodes({ 'book.not_found': { description: 'No such book', recovery: 'stop' } })
  registerEventContracts({
    'book.added': z.strictObject({ id: z.string(), title: z.string() }),
    'loan.started': z.strictObject({ bookId: z.string(), memberId: z.string() }),
  })
  await db.exec('CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, title TEXT NOT NULL)')
  registerAppProjector({
    initTables: ['books'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['books'] }, () => {
      on('book.added', async (p) => {
        await db.prepare('INSERT INTO books (id, title) VALUES (?, ?)').run(p.id, p.title)
      })
      on('loan.started', async () => {}, { writes: [] })
    }),
  })
  registerUndoReadGate(async () => {})
  registerUndoPolicies({
    'book.added': { kind: 'unavailable', code: 'book.not_found', reason: 'remove the book instead', category: 'record' },
    'loan.started': { kind: 'unavailable', code: 'book.not_found', reason: 'return the book instead' },
  })
  registerCommand({
    name: 'book.add',
    description: 'Adds a book — </script><b>markup in descriptions stays text</b>',
    example: 'book.add { title }',
    allowedRoles: ['librarian'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ title: z.string().describe('The title'), isbn: z.string().optional() }),
    output: z.object({ id: z.string() }),
    errors: ['book.not_found'],
    execute: async (i: { title: string }) => ({
      events: [{ type: 'book.added', aggregate_type: 'book', aggregate_id: 'b1', payload: { id: 'b1', title: i.title } }],
      result: { id: 'b1' },
    }),
  })
  registerCommand({
    name: 'loan.start',
    description: 'Lends a book to a member',
    example: 'loan.start { bookId, memberId }',
    allowedRoles: ['librarian', 'member'],
    scope: 'none',
    version: '1.1.0',
    input: z.object({ bookId: z.string(), memberId: z.string() }),
    output: z.null(),
    execute: async (i: { bookId: string; memberId: string }) => ({
      events: [{ type: 'loan.started', aggregate_type: 'loan', aggregate_id: i.bookId, payload: i }],
      result: null,
    }),
  })
  registerQuery({
    name: 'books',
    description: 'All books',
    clientScoped: false,
    version: '1.0.0',
    output: z.array(z.object({ id: z.string(), title: z.string() })),
    handler: async () => [],
  })
  sealRegistries()
}

/** registers but never seals — the dump tool must say so instead of answering a half-built catalog */
export async function assembleUnsealed(): Promise<void> {
  registerStorage(sqliteStorage({ dataDir: process.env.FIX_DATA_DIR }))
  registerRoles(['librarian'])
}

/** an assembly that (wrongly) dumps the catalog itself — the tool must refuse the nested run, not chain processes */
export async function assembleRecursive(): Promise<void> {
  const { dumpCatalog } = await import('../../../../catalog-dump.mjs')
  dumpCatalog({ app: process.cwd() })
}
