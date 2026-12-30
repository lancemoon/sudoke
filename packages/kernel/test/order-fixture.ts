/** The scoped order domain of the refusal scenes — refusal-classification.test.ts here, and the MCP surface's in packages/mcp */
import { z } from 'zod'
import {
  commandRevisionOf,
  executeCommand,
  PROTOCOL_VERSION,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerRoles,
  registerStorage,
  registerUndoPolicies,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type CommandDefinition,
  type Identity,
} from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

export type Refusal = { ok: boolean; stage?: number; stageName?: string; code?: string; reason?: string; recovery?: { action?: string; query?: string }; index?: number }

export const contract = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })

/** A scoped order domain on the memory fixture — hooks are swapped per test */
export async function assembleOrders(over: { policyFails?: () => boolean; create?: Partial<CommandDefinition>; more?: () => void; undo?: () => void } = {}) {
  resetKernelForTests()
  const storage = memoryStorage()
  registerStorage(storage)
  registerAccounts()
  registerRoles(['clerk', 'boss'])
  registerAppPolicy({
    scopesFor: async () => ['*'],
    authorize: async () => {
      if (over.policyFails?.()) throw new TypeError('assignment table unreachable')
      return null
    },
    delegationCovers: async (target, targets) => targets.includes(target),
  })
  registerEventContracts({ 'order.placed': z.strictObject({ id: z.string() }) })
  registerErrorCodes({
    'order.hidden': { description: 'The order belongs to another customer', recovery: 'stop' },
    'order.stale': { description: 'The list moved on', recovery: 'refresh', canForce: true },
  })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => on('order.placed', async () => {}, { writes: [] }) })
  registerCommand({
    name: 'order.place', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'customer', version: '1.0.0',
    input: z.object({ customer: z.object({ id: z.string() }) }).strict(),
    targetOf: (i: { customer: { id: string } }) => i.customer.id,
    output: z.null(),
    execute: async (i: { customer: { id: string } }) => ({ events: [{ type: 'order.placed', aggregate_type: 'order', aggregate_id: i.customer.id, payload: { id: i.customer.id } }], result: null }),
    ...over.create,
  })
  if (over.undo) over.undo()
  else {
    registerUndoReadGate(async () => {})
    registerUndoPolicies({ 'order.placed': { kind: 'unavailable', code: 'undo.unavailable', reason: 'r' } })
  }
  over.more?.()
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: ['*'] }
  return { storage, me, place: (input: Record<string, unknown>, who: Identity = me) => executeCommand('order.place', { ...input, contract: contract('order.place') }, who) as Promise<Refusal> }
}
