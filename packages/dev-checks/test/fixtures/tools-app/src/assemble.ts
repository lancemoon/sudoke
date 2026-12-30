/** A small app for the tests of check:app, check:ledger and db:status, on either engine. FIX_DEFECT gives it one defect at a time:
 *
 *   no_rule            an event type without a projection rule — the seal refuses it
 *   throws             an exception in the assembly
 *   secret_name        an event field named like a secret — a diagnostic
 *   undeclared_write   the rule of item.created also counts, and does not say so
 *   undeclared_read    the rule of item.labelled counts the items there are, and does not say so
 *   preserved_write    items have an owner in a preserved table, and the rule of item.labelled changes it without saying so
 *   hook_writes        item.count tries to write in execute, and swallows the refusal
 *   cascade            a table outside every list hangs on items with ON DELETE CASCADE
 *   filled_column      items has a column the database fills by itself
 *   bad_translation    item.created is in version 2, and the step leaves out what the contract wants
 *   no_storage         the assembly ends before it registers a storage
 *
 * SQLite in FIX_DATA_DIR, or Postgres at FIX_DATABASE_URL in the schema FIX_SCHEMA. FIX_STORAGE makes it an app that has a connection only inside a
 * request: 'request' (requestPostgresStorage; with FIX_WORKER it is not told the address, like on Workers) or 'forwarding' (request-port.ts). Such an
 * app creates no table at its start. */
import { z } from 'zod'
import * as kernel from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { postgresStorage, requestPostgresStorage } from '@sudoke/infra-postgres'
import { requestPort } from './request-port.ts'

const { FIX_DEFECT: defect, FIX_DATABASE_URL: url, FIX_SCHEMA: schema, FIX_DATA_DIR: dataDir, FIX_ENSURE_SCHEMA, FIX_STORAGE: storage, FIX_WORKER: worker } = process.env

export const me: kernel.Identity = { userId: 'u1', name: 'U', role: 'clerk', scopes: [] }

export async function assembleApp(): Promise<void> {
  if (defect === 'no_storage') throw new Error('no storage today')
  const { db } = kernel
  console.log('the app says something at its start')
  kernel.registerStorage(
    storage === 'forwarding' ? requestPort
    : storage === 'request' ? requestPostgresStorage(worker ? { schema, ensureSchema: false, lockKey: 0x53554454 } : { url, schema, jwtSecret: 's', ensureSchema: false, lockKey: 0x53554454 })
    : url ? postgresStorage({ url, schema, jwtSecret: 's', lockKey: 0x53554454, ensureSchema: FIX_ENSURE_SCHEMA !== 'false' })
    : sqliteStorage({ dataDir, jwtSecret: 's' }),
  )
  kernel.registerIdentitySource({ accountById: async (id) => (id === me.userId ? { name: me.name, role: me.role, active: true } : undefined) })
  const table = (name: string) => (url ? `${schema}.${name}` : name)
  if (!storage) await db.exec(`CREATE TABLE IF NOT EXISTS ${table('items')} (id TEXT PRIMARY KEY, name TEXT${defect === 'filled_column' ? `, made TEXT DEFAULT (${url ? 'gen_random_uuid()::text' : 'hex(randomblob(8))'})` : ''})`)
  if (!storage) await db.exec(`CREATE TABLE IF NOT EXISTS ${table('labels')} (id TEXT, label TEXT); CREATE TABLE IF NOT EXISTS ${table('counts')} (n INTEGER)`)
  if (defect === 'cascade') await db.exec(`CREATE TABLE IF NOT EXISTS ${table('hangers')} (item TEXT REFERENCES ${table('items')} (id) ON DELETE CASCADE)`)
  const owned = defect === 'preserved_write'
  if (owned) await db.exec(`CREATE TABLE IF NOT EXISTS ${table('owners')} (id TEXT PRIMARY KEY, label TEXT); INSERT INTO ${table('owners')} VALUES ('by hand', 'no event tells of it') ON CONFLICT (id) DO NOTHING`)
  if (defect === 'throws') throw new Error('boom from the tools fixture')

  kernel.registerRoles(['clerk'])
  kernel.registerEventContracts({
    'item.created': defect === 'bad_translation' ? z.strictObject({ id: z.string(), name: z.string(), size: z.number() }) : z.strictObject({ id: z.string(), name: z.string() }),
    'item.labelled': z.strictObject({ id: z.string(), label: z.string(), ...(defect === 'secret_name' ? { password: z.string().optional() } : {}) }),
    'item.counted': z.strictObject({ id: z.string() }),
  })
  if (defect === 'bad_translation') {
    kernel.registerEventVersions({ 'item.created': 2 })
    kernel.registerEventTranslations({ 'item.created': { 1: (payload) => payload } })
  }
  const count = () => db.prepare(`INSERT INTO ${table('counts')} (n) VALUES (1)`).run()
  kernel.registerAppProjector({
    initTables: ['items', 'labels', 'counts'],
    preservedTables: owned ? [{ table: 'owners', reason: 'the first one is made by hand' }] : [],
    rules: (on) => {
      on('item.created', async (p) => {
        await db.prepare(`INSERT INTO ${table('items')} (id, name) VALUES (?, ?)`).run(p.id, p.name)
        if (defect === 'undeclared_write') await count()
        if (owned) await db.prepare(`INSERT INTO ${table('owners')} VALUES (?, 'new') ON CONFLICT (id) DO UPDATE SET label = excluded.label`).run(p.id)
      }, { writes: owned ? ['items', 'owners'] : ['items'] })
      on('item.labelled', async (p) => {
        const items = defect === 'undeclared_read' ? `${((await db.prepare(`SELECT count(*) AS n FROM ${table('items')}`).get()) as { n: number }).n} ` : ''
        await db.prepare(`INSERT INTO ${table('labels')} (id, label) VALUES (?, ?)`).run(p.id, items + p.label)
        if (owned) await db.prepare(`UPDATE ${table('owners')} SET label = ? WHERE id = ?`).run(p.label, p.id)
      }, { writes: ['labels'] })
      if (defect !== 'no_rule') on('item.counted', async () => void (await count()), { writes: ['counts'] })
    },
  })
  kernel.registerUndoReadGate(async () => {})
  kernel.registerUndoPolicies(Object.fromEntries(['item.created', 'item.labelled', 'item.counted'].map((type) => [type, { kind: 'unavailable' as const, code: 'undo.unavailable', reason: 'r' }])))
  const command = (name: string, type: string, input: z.ZodRawShape) =>
    kernel.registerCommand({
      name, description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.strictObject({ id: z.string(), ...input }), output: z.null(),
      execute: async (payload: { id: string }) => (defect === 'hook_writes' && name === 'item.count' && (await (async () => count())().catch(() => undefined)), { events: [{ type, aggregate_type: 'item', aggregate_id: payload.id, payload }], result: null }),
    })
  command('item.create', 'item.created', { name: z.string() })
  command('item.label', 'item.labelled', { label: z.string() })
  command('item.count', 'item.counted', {})
  kernel.sealRegistries()
}
