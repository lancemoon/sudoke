/**
 * Shared fixtures for the review-regression suites — contract/shape helpers and the undo-domain
 * shortcuts every suite reuses (assembleUndoDomain owns its per-test storage lifecycle). Nothing
 * here depends on file execution order: each test resets the registry or builds its own storage.
 */
import { z } from 'zod'
import {
  PROTOCOL_VERSION,
  allEventContractTypes,
  commandContractShape,
  commandRevisionOf,
  executeCommand,
  lookupQuery,
  queryContractShape,
  registerAppProjector,
  registerQuery,
  registerRoles,
  registerStorage,
  resetKernelForTests,
} from '../src/index.js'
import type { CommandDefinition } from '../src/index.js'
import type { UndoFixture } from './undo-fixture.js'
import { memoryStorage } from './memory-storage.js'

/** A projector with an empty rule for every registered event type — for assemblies that are about contracts, not
 * about tables. Call it after registerEventContracts. */
export const registerEmptyProjector = () =>
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => allEventContractTypes().forEach((type) => on(type, async () => {}, { writes: [] })) })

export const shapePair = (a: z.ZodTypeAny, b: z.ZodTypeAny) => {
  const defOf = (input: z.ZodTypeAny): CommandDefinition<any> => ({
    name: 'probe.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input, output: z.null(), execute: async () => ({ events: [], result: null }),
  })
  return [commandContractShape(defOf(a)), commandContractShape(defOf(b))]
}

export const defOf = (input: z.ZodTypeAny): CommandDefinition<any> => ({
  name: 'demo.go', description: 'x', example: 'x', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
  input, output: z.object({ id: z.string() }), execute: async () => ({ events: [], result: null }),
})

export const lastDomainSeq = (f: UndoFixture) =>
  Number((f.storage.raw.prepare("SELECT seq FROM events WHERE kind = 'domain' ORDER BY seq DESC LIMIT 1").get() as { seq: number }).seq)

export const contractFor = (name: string) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })
export const run = (f: UndoFixture, name: string, input: Record<string, unknown>) => executeCommand(name, { ...input, contract: contractFor(name) }, f.identity)

export async function makeRenamed(f: UndoFixture): Promise<{ id: string; seq: number }> {
  const created = await run(f, 'item.create', { name: 'PRIVATE-VALUE' })
  const id = (created as { result: { id: string } }).result.id
  await run(f, 'item.rename', { id, toName: 'B' })
  return { id, seq: lastDomainSeq(f) }
}

export async function queryContractShapeOf(params: Record<string, z.ZodTypeAny>): Promise<unknown> {
  // the wrapper a release manifest carries — built by the real builder over a registered query
  resetKernelForTests()
  registerStorage(memoryStorage())
  registerRoles(['clerk'])
  registerQuery({
    name: 'demo.list', description: 'List', callerScoped: false, version: '1.0.0',
    params, output: z.null(), handler: async () => null,
  })
  return queryContractShape(lookupQuery('demo.list')!)
}
