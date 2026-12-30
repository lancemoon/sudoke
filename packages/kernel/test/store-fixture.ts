/** The chain of stores of the reading scenes — query-scope.test.ts here, and the MCP tool list's in packages/mcp */
import { z } from 'zod'
import {
  loadIdentity,
  registerAppPolicy, registerCommand, registerErrorCodes, registerQuery, registerRoles, registerStorage,
  resetKernelForTests, sealRegistries,
  type Identity, type QueryFrame,
} from '../src/index.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

export interface Seat { id: string; store: string }
export const SEATS: Seat[] = [{ id: 's1', store: 'T1' }, { id: 's2', store: 'T1' }, { id: 's3', store: 'T2' }, { id: 's4', store: 'T3' }]
export const seatShape = z.object({ id: z.string(), store: z.string() }).strict()

export const command = { example: 'e', version: '1.0.0', input: z.object({ store: z.string() }).strict(), output: z.null(), execute: async () => ({ events: [], result: null }) }
export const query = { version: '1.0.0', callerScoped: false, output: z.any() }

/** boss: every store. clerk: T1 and T2. `more` registers what one test needs beside the common queries */
export async function assembleStores(more: () => void = () => {}) {
  resetKernelForTests()
  const storage = sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['boss', 'clerk'])
  registerErrorCodes({
    'store.not_yours': { description: 'Another store', recovery: 'stop' },
    'store.pick_one': { description: 'Name a store', recovery: 'fix_input' },
    'seat.not_found': { description: 'No such seat', recovery: 'fix_input' },
  })
  /** What the policy was asked, in order: "scope kind:target" */
  const asked: string[] = []
  registerAppPolicy({
    scopesFor: async (role) => (role === 'boss' ? ['*'] : ['T1', 'T2']),
    authorize: async (me, scope, target) => {
      asked.push(`${scope}:${target}`)
      if (target === undefined) return scope === 'one-store' ? { reason: 'Name one store', code: 'store.pick_one' } : null
      return me.scopes.includes('*') || me.scopes.includes(target) ? null : { reason: 'Not your store', code: 'store.not_yours' }
    },
    delegationCovers: async (target, targets) => targets.includes(target),
  })
  /** The frames the handlers received, and how often one ran */
  const frames: Array<QueryFrame | undefined> = []
  registerCommand({ ...command, name: 'seat.book', description: 'Book', allowedRoles: ['boss', 'clerk'], scope: 'store', targetOf: (i: { store: string }) => i.store })
  registerCommand({ ...command, name: 'notice.post', description: 'Post', allowedRoles: ['boss', 'clerk'], scope: 'none' })
  // one store or, without a store, the caller's whole range: the handler filters
  registerQuery({
    ...query, name: 'seats', description: 'Seats', callerScoped: true, scope: 'store', output: z.array(seatShape),
    params: { store: z.string().optional() }, targetOf: (p) => p.store, targetOfRow: (row) => (row as Seat).store,
    handler: async ({ store }, me, frame) => {
      frames.push(frame)
      const own = (s: string) => me!.scopes.includes('*') || me!.scopes.includes(s)
      return SEATS.filter((s) => (store ? s.store === store : own(s.store) && (frame?.delegationTargets?.includes(s.store) ?? true)))
    },
  })
  // the target has to be looked up, and the handler does not filter
  registerQuery({
    ...query, name: 'seat', description: 'One seat', scope: 'store', params: { id: z.string().trim() },
    targetOf: async (p) => SEATS.find((s) => s.id === p.id)?.store,
    handler: async ({ id }, _me, frame) => {
      frames.push(frame)
      return SEATS.find((s) => s.id === id) ?? null
    },
  })
  registerQuery({ ...query, name: 'takings', description: 'Takings of one store', scope: 'one-store', params: { store: z.string().optional() }, targetOf: (p) => p.store, handler: async () => 1 })
  registerQuery({ ...query, name: 'notices', description: 'Notices', handler: async () => { frames.push(undefined); return ['hello'] } })
  registerQuery({ ...query, name: 'ping', description: 'Ping', public: true, handler: async () => 'pong' })
  more()
  sealRegistries()
  const person = async (role: 'boss' | 'clerk') => (await loadIdentity(await ensureUser(`${role}@t.dev`, role, role)))!
  const [boss, clerk] = [await person('boss'), await person('clerk')]
  const agent = (scopes: string[], of: Identity = boss): Identity => ({ ...of, act: 'bot', delegation: { id: 'd', name: 'bot', scopes } })
  return { storage, asked, frames, boss, clerk, agent }
}
