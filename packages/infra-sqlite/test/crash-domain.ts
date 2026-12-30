/**
 * The minimal domain the crash tests assemble — shared by the test (parent) and the process it kills
 * (crash-child.ts), so both sides read and write the same ledger and read model on one SQLite file.
 *
 * `crashPoint` makes a hook hang forever INSIDE the write transaction (the kill lands while the write
 * lock is held): 'execute:<name>' hangs item.create's execute before any event is appended,
 * 'project:<value>' hangs the projection rule of an item.created / item.renamed whose name / toName is
 * <value> (after the event row is appended, before commit — live writes, undo compensations and
 * replays all run the same rules).
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  commandRevisionOf,
  db,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerFieldUndo,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  registerUndoTouches,
  resetKernelForTests,
  sealRegistries,
} from '@sudoke/kernel'
import type { Identity, StoragePort } from '@sudoke/kernel'
import { sqliteStorage } from '../src/index.js'
import { ensureUser, registerAccounts } from '../../kernel/test/accounts.js'

export const crashPoint = { value: '' }

/** Announces the hang on stdout (the parent waits for this line), then never resolves */
async function hangHere(at: string): Promise<never> {
  process.stdout.write(`HANG ${at}\n`)
  return new Promise<never>(() => {})
}

export const withContract = (name: string, input: Record<string, unknown>) => ({
  ...input,
  contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION },
})

export async function assembleCrashDomain(dataDir: string): Promise<{ port: StoragePort & { close?: () => void }; identity: Identity }> {
  resetKernelForTests()
  const port = sqliteStorage({ dataDir }) as StoragePort & { close?: () => void }
  registerStorage(port)
  registerAccounts()
  registerRoles(['clerk'])
  registerEventContracts({
    'item.created': z.strictObject({ id: z.string(), name: z.string() }),
    'item.renamed': z.strictObject({ id: z.string(), fromName: z.string(), toName: z.string() }),
  })
  await db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, name TEXT NOT NULL)')
  const readItem = async (id: string) => ((await db.prepare('SELECT id, name FROM items WHERE id = ?').get(id)) as { id: string; name: string } | undefined) ?? null
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        if (crashPoint.value === `project:${p.name}`) await hangHere(crashPoint.value)
        await db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(p.id, p.name)
      })
      on('item.renamed', async (p) => {
        if (crashPoint.value === `project:${p.toName}`) await hangHere(crashPoint.value)
        await db.prepare('UPDATE items SET name = ? WHERE id = ?').run(p.toName, p.id)
      })
    }),
  })
  registerCommand({
    name: 'item.create',
    description: 'Create an item',
    example: 'item.create {"name":"x"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ name: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i: { name: string }) => {
      if (crashPoint.value === `execute:${i.name}`) await hangHere(crashPoint.value)
      const id = randomUUID()
      return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
    },
  })
  registerCommand({
    name: 'item.rename',
    description: 'Rename an item',
    example: 'item.rename {"id":"…","toName":"y"}',
    allowedRoles: ['clerk'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string(), toName: z.string().min(1) }).strict(),
    output: z.object({ id: z.string(), name: z.string() }),
    execute: async (i: { id: string; toName: string }) => {
      const it = await readItem(i.id)
      return {
        events: [{ type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName: it!.name, toName: i.toName } }],
        result: { id: i.id, name: i.toName },
      }
    },
  })
  registerUndoReadGate(async () => {})
  registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'crash tests undo renames only' } })
  registerFieldUndo({
    id: 'item-rename-undo',
    version: '1.0.0',
    command: 'item.rename',
    events: { 'item.renamed': { fields: { name: (p: { fromName: string }) => p.fromName }, input: (e) => ({ id: e.aggregateId, toName: (e.payload as { fromName: string }).fromName }) } },
    current: async (id) => {
      const it = await readItem(id)
      return it ? { name: it.name } : null
    },
  })
  registerUndoTouches({ 'item.created': '*' })
  sealRegistries()
  const userId = await ensureUser('clerk@crash.test', 'Clerk', 'clerk')
  return { port, identity: { userId, name: 'Clerk', role: 'clerk', scopes: ['*'] } }
}
