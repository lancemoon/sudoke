/** The domain of the session-assurance scenes: a vault that asks for a strong session and notes that ask for nothing. The gate's part is proved in
 * session-assurance.test.ts, the MCP surface's in packages/mcp. */
import { z } from 'zod'
import {
  commandRevisionOf,
  db,
  executeCommand,
  loadIdentity,
  PROTOCOL_VERSION,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerQuery,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  resetKernelForTests,
  sealRegistries,
  type Identity,
} from '../src/index.js'
import { sqliteOperationStorage, type SqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

export interface SessionFixture {
  storage: SqliteOperationStorage
  admin: Identity
  user: Identity
}

/** vault.open demands an aal2 session (admins only); note.add demands nothing. `vault` controls the
 * requirement so one test can re-assemble with a different (or no) declaration, or without the command. */
export async function assembleVault(opts: { storage?: SqliteOperationStorage; vault?: readonly string[] | 'none' | 'removed' } = {}): Promise<SessionFixture> {
  resetKernelForTests()
  const storage = opts.storage ?? sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  await db.exec('CREATE TABLE IF NOT EXISTS vault_log (id TEXT PRIMARY KEY)')
  registerRoles(['admin', 'user'])
  registerAppPolicy({ scopesFor: async () => [], authorize: async () => null, delegationCovers: async () => false })
  registerEventContracts({ 'vault.opened': z.strictObject({ id: z.string() }), 'note.added': z.strictObject({ id: z.string() }) })
  registerErrorCodes({ 'demo.undo_unavailable': { description: 'Not undone in this suite', recovery: 'stop' } })
  registerUndoPolicies({
    'vault.opened': { kind: 'unavailable', code: 'demo.undo_unavailable', reason: 'not undone here', mayRead: async () => {} },
    'note.added': { kind: 'unavailable', code: 'demo.undo_unavailable', reason: 'not undone here', mayRead: async () => {} },
  })
  registerAppProjector({
    initTables: ['vault_log'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['vault_log'] }, () => {
      on('vault.opened', async (p) => {
        await db.prepare('INSERT OR IGNORE INTO vault_log (id) VALUES (?)').run(p.id)
      })
      on('note.added', async () => {}, { writes: [] })
    }),
  })
  const vault = opts.vault ?? ['aal2']
  if (vault !== 'removed')
    registerCommand({
      name: 'vault.open',
      description: 'Open the vault (admins, strongly authenticated sessions only)',
      example: 'vault.open {"id":"v1"}',
      allowedRoles: ['admin'],
      ...(vault === 'none' ? {} : { allowedAssurances: vault }),
      scope: 'none',
      version: '1.0.0',
      input: z.object({ id: z.string() }).strict(),
      output: z.object({ id: z.string(), secret: z.string() }),
      execute: async (i: { id: string }) => ({
        events: [{ type: 'vault.opened', aggregate_type: 'vault', aggregate_id: i.id, payload: { id: i.id } }],
        result: { id: i.id, secret: 'the-combination' },
      }),
    })
  registerCommand({
    name: 'note.add',
    description: 'Add a note (no session requirement)',
    example: 'note.add {"id":"n1"}',
    allowedRoles: ['admin', 'user'],
    scope: 'none',
    version: '1.0.0',
    input: z.object({ id: z.string() }).strict(),
    output: z.object({ id: z.string() }),
    execute: async (i: { id: string }) => ({ events: [{ type: 'note.added', aggregate_type: 'note', aggregate_id: i.id, payload: { id: i.id } }], result: { id: i.id } }),
  })
  registerQuery({
    name: 'vault.contents', description: 'What is in the vault', clientScoped: false, version: '1.0.0',
    allowedRoles: ['admin'], allowedAssurances: ['aal2'], output: z.array(z.string()), handler: async () => ['gold'],
  })
  registerQuery({ name: 'notes', description: 'All notes', clientScoped: false, version: '1.0.0', output: z.array(z.string()), handler: async () => [] })
  sealRegistries()
  const adminId = await ensureUser('admin@t.dev', 'Admin', 'admin')
  const userId = await ensureUser('user@t.dev', 'User', 'user')
  return { storage, admin: (await loadIdentity(adminId))!, user: (await loadIdentity(userId))! }
}

export const at = (identity: Identity, assurance: string | undefined): Identity => ({ ...identity, ...(assurance ? { session: { assurance } } : {}) })
export const contractOf = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
export const run = (name: string, input: Record<string, unknown>, identity: Identity) => executeCommand(name, { ...input, contract: contractOf(name) }, identity)
export const domainEvents = (f: SessionFixture) => Number((f.storage.raw.prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'domain'").get() as { c: number }).c)
type Recorded = { result: string; code?: string; subject: { userId: string; assurance?: string } }
const lastOf = (f: SessionFixture, rows: string) => JSON.parse((f.storage.raw.prepare(`SELECT payload FROM ${rows} ORDER BY seq DESC LIMIT 1`).get() as { payload: string }).payload) as Recorded
export const lastAudit = (f: SessionFixture) => lastOf(f, "events WHERE kind = 'audit'")
export const lastAttempt = (f: SessionFixture) => lastOf(f, 'attempts')
