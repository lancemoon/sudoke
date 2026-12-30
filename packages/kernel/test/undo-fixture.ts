import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  readDomainEventsAfter,
  registerAppPolicy,
  registerAppProjector,
  registerCommand,
  registerErrorCodes,
  registerEventContracts,
  registerEventTranslations,
  registerEventVersions,
  registerQuery,
  registerRoles,
  registerStorage,
  registerFieldUndo,
  registerUndoHandler,
  registerUndoPolicies,
  registerUndoTouches,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  registerKernelOptions,
  registerAppProtocol,
  type KernelOptions,
  catalogConsistencyErrors,
  type Identity,
} from '../src/index.js'
import { GateError, type SourceOperation, type UndoPlan } from '../src/types.js'
import { db } from '../src/storage.js'
import { sqliteOperationStorage, type SqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

/**
 * The kernel-test undo domain — a minimal item store proving the undo CONTRACT (not business breadth):
 * rename (field change), delete+restore (lifecycle with snapshot and losses), renameAndTag (a
 * multi-event operation compensated by ONE command), notes (append-only, eventVersion 2, unavailable).
 * Assembles on the SQLite operation-storage adapter (the kernel's single contract regime).
 *
 * The read model is a REAL SQL table (through the kernel's db handle) — projections roll back with the
 * transaction, exactly like a shipped app's projector; an in-memory Map would survive rollbacks and
 * fake the atomicity proofs. Commands stay pure (SELECT only) — the projector owns every mutation.
 *
 * Conflict semantics the fixture planner implements (seq-based, never value-based): a later same-field
 * rename or a later lifecycle event for the same aggregate is a hard blocker — even when the value
 * happens to be back to the original. One that was undone since is none (readDomainEventsAfter, inEffect). Unrelated changes (other items, notes) are not blockers; what
 * the plan depends on is declared through dependsOn tokens (name + note count), which is exactly what
 * the undo.plan_changed race exercises.
 */
export interface FixtureItem {
  id: string
  name: string
  tags: string[]
  notes: string[]
}

export interface UndoFixture {
  storage: SqliteOperationStorage
  item: (id: string) => FixtureItem | undefined
  /** Targets the app policy refuses (P1-3 repro: the policy, not the catalog, decides the target) */
  deny: Set<string>
  /** UserIds whose history reading is revoked with an ARBITRARY domain code (R2-1 repro) */
  revokeHistory: Set<string>
  /** UserIds refused by the handler's mayPreview ONLY — mayRead still passes (separates the
   * plan-specific gate from the operation-level gate in ordering tests) */
  revokePreview: Set<string>
  identity: Identity
  outsider: Identity
  /** a role that may READ history but runs no commands (allowedRoles stays clerk-only) — separates
   * the origin-read gate from the compensation-command role gate in tests */
  auditor: Identity
  noHistory: Identity
  /** the LIVE assignment scopes (starts ['*']) — flip to model a mid-flight assignment revocation */
  liveScopes: string[]
}

interface ItemRow {
  id: string
  name: string
  tags: string
  notes: string
}

const toItem = (r: ItemRow): FixtureItem => ({ id: r.id, name: r.name, tags: JSON.parse(r.tags), notes: JSON.parse(r.notes) })

export async function assembleUndoDomain(
  opts: {
    storage?: SqliteOperationStorage
    /** omit command names (the removed-command replay test re-assembles without one of them) */
    omit?: string[]
    /** replace item.create's input schema (the breaking-change replay test) */
    createInput?: z.ZodTypeAny
    /** the undo handler's version (the P2-5 repro bumps ONLY this) */
    handlerVersion?: string
    /** register item.scale — a coerce+transform input (the MCP double-normalization regression) */
    withScaleCommand?: boolean
    /** post-process every successful plan the handler produces — also receives the resolved source
     * (malformed-plan regressions, and observations of what the planner was told) */
    tweakPlan?: (plan: UndoPlan, source: SourceOperation) => UndoPlan
    /** plan the delete-compensation as item.noop — a registered command that writes NO events
     * (the empty-compensation regression: a no-op success would leave no linkage) */
    compensationNoop?: boolean
    /** register item.mixed — one atomic operation emitting a SUPPORTED event (item.renamed) and an
     * UNAVAILABLE one (item.noted): status must judge the whole operation, not the selected row */
    withMixedCommand?: boolean
    /** item.rename's allowedRoles (default ['clerk']) — a re-assembly narrows them to model a role
     * grant revoked on the DEFINITION while the account role stays (redelivery regression) */
    renameAllowedRoles?: readonly string[]
    /** item.restore's target field: 'id' (default) or 'nodeId' — a target field DIFFERENT from the
     * event aggregate id (the redelivery-rights regression: input field names are not rights material) */
    restoreInputUses?: 'id' | 'nodeId'
    /** what the policy's authorize returns for a DENIED target — a plain string, or an object with a
     * code and (optionally) a recovery hint (the replay-recovery regression: fresh executions carry
     * the hint, replay verdicts keep the error-code default) */
    denyRefusal?: { asString?: boolean; code?: string; recovery?: import('../src/types.js').RecoveryAction }
    /** register the origin-read gate ONCE app-wide (registerUndoReadGate) instead of attaching the
     * same mayRead to every policy — exercises the default-gate fallback (behavior must be identical) */
    useDefaultReadGate?: boolean
    /** declare rename and create through the kernel's GENERIC field undo (registerFieldUndo) instead
     * of the hand-written planner — rename compensates through item.rename, create through item.delete
     * ('*'); item.tagged becomes unavailable (it rides renameAndTag), and the conflict map is declared
     * with registerUndoTouches (deleted·restored '*', noted []). delete keeps its hand-written handler. */
    fieldUndo?: boolean
    /** with fieldUndo: replace the declared conflict map (the undeclared-event-fails-safe test) */
    fieldUndoTouches?: Record<string, '*' | readonly string[]>
    /** kernel options declared by the assembly (registerKernelOptions) */
    kernelOptions?: KernelOptions
    /** app protocol lines (registerAppProtocol) */
    protocol?: readonly string[]
  } = {},
): Promise<UndoFixture> {
  resetKernelForTests()
  const storage = opts.storage ?? sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  if (opts.kernelOptions) registerKernelOptions(opts.kernelOptions)
  if (opts.protocol) registerAppProtocol(opts.protocol)
  await db.exec("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, name TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '[]')")
  await db.exec('DELETE FROM items') // a re-assembled storage (replay tests) starts the read model clean; the ledger stays
  registerRoles([...new Set(['clerk', 'outsider', 'auditor', ...(opts.renameAllowedRoles ?? [])])])
  const restoreField = opts.restoreInputUses === 'nodeId' ? 'nodeId' : 'id'
  registerEventContracts({
    'item.created': z.strictObject({ id: z.string(), name: z.string() }),
    'item.renamed': z.strictObject({ id: z.string(), fromName: z.string(), toName: z.string() }),
    'item.tagged': z.strictObject({ id: z.string(), tag: z.string() }),
    'item.deleted': z.strictObject({ id: z.string(), name: z.string(), tags: z.array(z.string()) }),
    ...(restoreField === 'nodeId'
      ? { 'item.restored': z.strictObject({ nodeId: z.string(), name: z.string() }) }
      : { 'item.restored': z.strictObject({ id: z.string(), name: z.string() }) }),
    'item.noted': z.strictObject({ id: z.string(), note: z.string() }),
    ...(opts.withScaleCommand ? { 'item.scaled': z.strictObject({ scaled: z.number() }) } : {}),
  })
  registerEventVersions({ 'item.noted': 2 })
  registerEventTranslations({ 'item.noted': { 1: (p) => p } })
  registerErrorCodes({
    'item.create_not_reversible': { description: 'Creation undo is not supported — delete the item instead', recovery: 'stop' },
    'item.restore_not_reversible': { description: 'Undoing a restore is not supported — delete the item again', recovery: 'stop' },
    'item.note_not_reversible': { description: 'Notes are append-only', recovery: 'stop' },
    'item.later_rename': { description: 'A later rename exists for this item', recovery: 'stop' },
    'item.later_lifecycle': { description: 'A later lifecycle event exists for this item', recovery: 'stop' },
    'item.already_exists': { description: 'The item already exists', recovery: 'stop' },
    'item.not_found': { description: 'No such item', recovery: 'stop' },
    'item.missing': { description: 'The item no longer exists', recovery: 'stop' },
    'item.history_denied': { description: 'This identity may not read history', recovery: 'stop' },
    'item.tag_not_reversible': { description: 'Tags are removed with the untag flow, not undo', recovery: 'stop' },
    'access.revoked': { description: 'Access was revoked after the fact — arbitrary spelling on purpose (R2-1)', recovery: 'stop' },
    'item.command_removed': { description: 'The compensation command was removed from the assembly (re-assembly without it)', recovery: 'stop' },
  })
  const deny = new Set<string>()
  const revokeHistory = new Set<string>()
  const revokePreview = new Set<string>()
  /** The LIVE assignment scopes the policy answers scopesFor with — tests flip this to model an
   * assignment revoked AFTER a success (the replay must re-read it, never trust the request-start copy) */
  const liveScopes: string[] = ['*']
  registerAppPolicy({
    scopesFor: async () => [...liveScopes],
    // target-level business refusal — the catalog-visible role says clerk, the policy says not this one;
    // plus the assignment-scope rule: a target outside the CURRENT scopes is refused for THIS caller
    authorize: async (identity, _scope, target) => {
      if (target && deny.has(target)) {
        if (opts.denyRefusal?.asString) return 'This target is off-limits for this caller'
        return {
          reason: 'This target is off-limits for this caller',
          code: opts.denyRefusal?.code ?? 'item.target_denied',
          ...(opts.denyRefusal?.recovery ? { recovery: opts.denyRefusal.recovery } : {}),
        }
      }
      if (target !== undefined && !(identity.scopes.includes('*') || identity.scopes.includes(target)))
        return { reason: 'Target outside the current assignment scopes', code: 'policy.denied' }
      return null
    },
    // a target-scoped delegation entry covers exactly its listed targets (denials still come from authorize)
    delegationCovers: async (target, targets) => targets.includes(target),
  })
  const readItem = async (id: string): Promise<FixtureItem | undefined> => {
    const r = (await db.prepare('SELECT id, name, tags, notes FROM items WHERE id = ?').get(id)) as ItemRow | undefined
    return r ? toItem(r) : undefined
  }
  registerAppProjector({
    initTables: ['items'],
    preservedTables: [],
    rules: (on) => on.tables({ writes: ['items'] }, () => {
      on('item.created', async (p) => {
        await db.prepare("INSERT OR REPLACE INTO items (id, name, tags, notes) VALUES (?, ?, '[]', '[]')").run(p.id, p.name)
      })
      on('item.renamed', async (p) => {
        await db.prepare('UPDATE items SET name = ? WHERE id = ?').run(p.toName, p.id)
      })
      on('item.tagged', async (p) => {
        const it = (await readItem(p.id))!
        await db.prepare('UPDATE items SET tags = ? WHERE id = ?').run(JSON.stringify([...it.tags, p.tag]), p.id)
      })
      on('item.deleted', async (p) => {
        await db.prepare('DELETE FROM items WHERE id = ?').run(p.id)
      })
      on('item.restored', async (p) => {
        if (p.name === 'BOOM_PROJECTION') throw new Error('projection failed on purpose — rollback proof')
        const id = (p as { id?: string; nodeId?: string }).id ?? (p as { nodeId?: string }).nodeId
        await db.prepare("INSERT OR REPLACE INTO items (id, name, tags, notes) VALUES (?, ?, '[]', '[]')").run(id, p.name)
      })
      on('item.noted', async (p) => {
        const it = (await readItem(p.id))!
        await db.prepare('UPDATE items SET notes = ? WHERE id = ?').run(JSON.stringify([...it.notes, p.note]), p.id)
      }),
      on('item.scaled', async () => {
        // the projection table holds business rows only — the scale probe event needs no row
      })
    }),
  })

  const requireItem = async (id: string) => {
    if (!(await readItem(id))) throw new GateError(5, 'precondition', 'No such item', { code: 'item.not_found' })
  }
  const omit = new Set(opts.omit ?? [])
  const commands: Array<Parameters<typeof registerCommand>[0]> = [
    {
      name: 'item.create',
      description: 'Create an item',
      example: 'item.create {"name":"x"}',
      allowedRoles: ['clerk'],
      destructive: false,
      scope: 'none',
      version: '1.0.0',
      input: opts.createInput ?? z.object({ name: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), name: z.string() }),
      execute: async (i) => {
        const id = randomUUID()
        return {
          events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }],
          result: { id, name: i.name },
        }
      },
    },
    {
      name: 'item.rename',
      description: 'Rename an item',
      example: 'item.rename {"id":"…","toName":"y"}',
      allowedRoles: [...(opts.renameAllowedRoles ?? ['clerk'])],
      scope: 'item',
      targetOf: (i) => i.id,
      version: '1.0.0',
      input: z.object({ id: z.string(), toName: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), name: z.string() }),
      precondition: async (i) => requireItem(i.id),
      execute: async (i) => {
        const fromName = (await readItem(i.id))!.name
        const e = { type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName, toName: i.toName } }
        return { events: [e], result: { id: i.id, name: i.toName } }
      },
    },
    {
      name: 'item.renameAndTag',
      description: 'Rename an item and attach a tag in one atomic operation',
      example: 'item.renameAndTag {"id":"…","toName":"y","tag":"t"}',
      allowedRoles: ['clerk'],
      scope: 'none',
      version: '1.0.0',
      input: z.object({ id: z.string(), toName: z.string().min(1), tag: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), name: z.string(), tags: z.array(z.string()) }),
      precondition: async (i) => requireItem(i.id),
      execute: async (i) => {
        const it = (await readItem(i.id))!
        return {
          events: [
            { type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName: it.name, toName: i.toName } },
            { type: 'item.tagged', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, tag: i.tag } },
          ],
          result: { id: i.id, name: i.toName, tags: [...it.tags, i.tag] },
        }
      },
    },
    {
      name: 'item.delete',
      description: 'Delete an item (the event carries the snapshot)',
      example: 'item.delete {"id":"…"}',
      allowedRoles: ['clerk'],
      scope: 'none',
      version: '1.0.0',
      input: z.object({ id: z.string() }).strict(),
      output: z.object({ id: z.string() }),
      precondition: async (i) => requireItem(i.id),
      execute: async (i) => {
        const it = (await readItem(i.id))!
        return {
          events: [{ type: 'item.deleted', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, name: it.name, tags: it.tags } }],
          result: { id: i.id },
        }
      },
    },
    {
      name: 'item.restore',
      description: 'Restore a deleted item from the snapshot (the undo compensation for item.delete)',
      example: 'item.restore {"id":"…","name":"x"}',
      allowedRoles: ['clerk'],
      scope: 'item',
      targetOf: (i) => (i as Record<string, string | undefined>)[restoreField],
      version: '1.0.0',
      input: restoreField === 'nodeId'
        ? z.object({ nodeId: z.string(), name: z.string().min(1) }).strict()
        : z.object({ id: z.string(), name: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), name: z.string() }),
      precondition: async (i) => {
        if (await readItem((i as Record<string, string>)[restoreField]))
          throw new GateError(5, 'precondition', 'Item already exists', { code: 'item.already_exists' })
      },
      execute: async (i) => {
        const id = (i as Record<string, string>)[restoreField]
        const payload = restoreField === 'nodeId' ? { nodeId: id, name: i.name } : { id, name: i.name }
        return {
          events: [{ type: 'item.restored', aggregate_type: 'item', aggregate_id: id, payload }],
          result: { id, name: i.name },
        }
      },
    },
    {
      name: 'item.note',
      description: 'Append a note (append-only, event format version 2)',
      example: 'item.note {"id":"…","note":"n"}',
      allowedRoles: ['clerk'],
      scope: 'none',
      version: '1.0.0',
      input: z.object({ id: z.string(), note: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), notes: z.array(z.string()) }),
      precondition: async (i) => requireItem(i.id),
      execute: async (i) => {
        const it = (await readItem(i.id))!
        return {
          events: [{ type: 'item.noted', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, note: i.note } }],
          result: { id: i.id, notes: [...it.notes, i.note] },
        }
      },
    },
    ...(opts.withScaleCommand
      ? [
          {
            name: 'item.scale',
            description: 'Scale a number (coerce + transform input — the double-normalization regression)',
            example: 'item.scale {"value":2}',
            allowedRoles: ['clerk'],
            scope: 'none',
            version: '1.0.0',
            input: z.object({ value: z.coerce.number().transform((v) => v * 100) }).strict(),
            output: z.object({ scaled: z.number() }),
            execute: async (i: { value: number }) => ({
              events: [{ type: 'item.scaled', aggregate_type: 'item', aggregate_id: 'scale-1', payload: { scaled: i.value } }],
              result: { scaled: i.value },
            }),
          } as Parameters<typeof registerCommand>[0],
        ]
      : []),
    ...(opts.compensationNoop
      ? [
          {
            name: 'item.noop',
            description: 'Succeeds without events (the empty-compensation regression)',
            example: 'item.noop {}',
            allowedRoles: ['clerk'],
            scope: 'none',
            version: '1.0.0',
            input: z.object({}).strict(),
            output: z.object({ done: z.boolean() }),
            execute: async () => ({ events: [], result: { done: true } }),
          } as Parameters<typeof registerCommand>[0],
        ]
      : []),
    ...(opts.withMixedCommand
      ? [
          {
            name: 'item.mixed',
            description: 'Rename and note in ONE operation — a supported event beside an unavailable one (per-operation status regression)',
            example: 'item.mixed {"id":"…","toName":"y","note":"n"}',
            allowedRoles: ['clerk'],
            scope: 'none',
            version: '1.0.0',
            input: z.object({ id: z.string(), toName: z.string().min(1), note: z.string().min(1) }).strict(),
            output: z.object({ id: z.string(), name: z.string(), notes: z.array(z.string()) }),
            precondition: async (i) => requireItem(i.id),
            execute: async (i) => {
              const it = (await readItem(i.id))!
              return {
                events: [
                  { type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName: it.name, toName: i.toName } },
                  { type: 'item.noted', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, note: i.note } },
                ],
                result: { id: i.id, name: i.toName, notes: [...it.notes, i.note] },
              }
            },
          } as Parameters<typeof registerCommand>[0],
        ]
      : []),
  ]
  // fieldUndo-only shapes the generic planner must judge: one operation renaming the SAME item twice
  // (the earliest event's prior value is the operation's before-state) and one renaming TWO items
  // (a declared field undo covers exactly one target)
  if (opts.fieldUndo)
    commands.push(
      {
        name: 'item.renameTwice',
        description: 'Rename an item twice in one atomic operation',
        example: 'item.renameTwice {"id":"…","first":"x","second":"y"}',
        allowedRoles: ['clerk'],
        scope: 'none',
        version: '1.0.0',
        input: z.object({ id: z.string(), first: z.string().min(1), second: z.string().min(1) }).strict(),
        output: z.object({ id: z.string(), name: z.string() }),
        precondition: async (i) => requireItem(i.id),
        execute: async (i) => {
          const fromName = (await readItem(i.id))!.name
          return {
            events: [
              { type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName, toName: i.first } },
              { type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName: i.first, toName: i.second } },
            ],
            result: { id: i.id, name: i.second },
          }
        },
      },
      {
        name: 'item.renamePair',
        description: 'Rename two items in one atomic operation',
        example: 'item.renamePair {"id":"…","otherId":"…","toName":"y"}',
        allowedRoles: ['clerk'],
        scope: 'none',
        version: '1.0.0',
        input: z.object({ id: z.string(), otherId: z.string(), toName: z.string().min(1) }).strict(),
        output: z.object({ ok: z.boolean() }),
        precondition: async (i) => {
          await requireItem(i.id)
          await requireItem(i.otherId)
        },
        execute: async (i) => {
          const events = []
          for (const id of [i.id, i.otherId])
            events.push({ type: 'item.renamed', aggregate_type: 'item', aggregate_id: id, payload: { id, fromName: (await readItem(id))!.name, toName: i.toName } })
          return { events, result: { ok: true } }
        },
      },
    )
  for (const def of commands) if (!omit.has(def.name)) registerCommand(def)
  registerQuery({
    name: 'item.list',
    description: 'List items',
    clientScoped: false,
    version: '1.0.0',
    output: z.array(z.object({ id: z.string(), name: z.string() })),
    handler: async () => (await db.prepare('SELECT id, name FROM items ORDER BY name').all()) as { id: string; name: string }[],
  })
  // the OPERATION-level read gate: revoked-history and NoHistory identities and outsiders learn
  // NOTHING about any operation. Attached per policy by default, or registered ONCE app-wide
  // (registerUndoReadGate) with the useDefaultReadGate option — both must behave identically.
  const mayRead = async (_source: SourceOperation, identity: Identity) => {
    if (revokeHistory.has(identity.userId))
      throw new GateError(3, 'policy', 'History reading revoked', { code: 'access.revoked' })
    if (identity.name === 'NoHistory') throw new GateError(3, 'policy', 'This identity may not read history', { code: 'item.history_denied' })
    if (identity.role === 'outsider') throw new GateError(3, 'policy', 'Outsiders read no item history', { code: 'item.history_denied' })
  }
  const readGate = opts.useDefaultReadGate ? {} : { mayRead }
  if (opts.useDefaultReadGate) registerUndoReadGate(mayRead)
  // a removed compensation command takes its handler with it (the declaration would dangle) — the
  // events it compensated answer unavailable; STORED compensations are re-proven through the recorded
  // envelope, which is exactly what the removed-command replay tests exercise (a removed command
  // leaves no re-provable material → the stored result is refused, never handed out)
  const renameUndoGone = omit.has('item.rename')
  const deleteUndoGone = omit.has('item.restore')
  const renamePolicy = renameUndoGone
    ? { kind: 'unavailable' as const, code: 'item.command_removed', reason: 'the compensation command was removed from the assembly', ...readGate }
    : { kind: 'supported' as const, handlerId: 'item-rename-undo', ...readGate }
  const deletePolicy = deleteUndoGone
    ? { kind: 'unavailable' as const, code: 'item.command_removed', reason: 'the compensation command was removed from the assembly', ...readGate }
    : { kind: 'supported' as const, handlerId: 'item-delete-undo', ...readGate }
  const fieldUndo = opts.fieldUndo === true
  registerUndoPolicies({
    // roles-scoped exposure: the creation policy is catalog-visible to clerks only (exposure ≠ read rights)
    ...(fieldUndo
      ? {
          'item.tagged': { kind: 'unavailable' as const, code: 'item.tag_not_reversible', reason: 'remove the tag with the untag flow', category: 'irreversible' as const, ...readGate },
        }
      : {
          'item.created': { kind: 'unavailable' as const, code: 'item.create_not_reversible', reason: 'creation undo is not supported — delete the item instead', ...readGate, roles: ['clerk'] },
          'item.renamed': renamePolicy,
          'item.tagged': renamePolicy,
        }),
    // one handler per compensation command — the handlers share the planner; policies route by event
    // type (renamed·tagged compensate through item.rename, deleted through item.restore)
    'item.deleted': deletePolicy,
    'item.restored': { kind: 'unavailable', code: 'item.restore_not_reversible', reason: 'undoing a restore is not supported — delete the item again', ...readGate },
    'item.noted': { kind: 'unavailable', code: 'item.note_not_reversible', reason: 'notes are append-only', ...readGate },
    ...(opts.withScaleCommand ? { 'item.scaled': { kind: 'unavailable' as const, code: 'item.note_not_reversible', reason: 'scaling is not reversible', ...readGate } } : {}),
  })

  // "related changes after the original" — judged through the kernel's domain ledger read path
  // (readDomainEventsAfter), never a direct events-table query: inside a preview's read snapshot and
  // inside the execution transaction it observes the caller's point in time. inEffect: a later change that was
  // undone since is none, or undoing it would leave the earlier one locked for good
  const countLater = async (id: string, afterSeq: number, types: string[]): Promise<number> =>
    (await readDomainEventsAfter(afterSeq, { aggregateIds: [id], types, inEffect: true })).length
  const block = (code: string, reason: string) => ({ command: '', input: {}, changes: [], blockers: [{ code, reason }] })
  // the shared planner wrapper — one handler per DECLARED compensation command (the kernel refuses a
  // plan naming anything else); mayPreview stays as the optional refinement hook
  const handlerOf = (id: string, compensationCommand: string) => ({
    id,
    version: opts.handlerVersion ?? '1.0.0',
    compensationCommand,
    mayPreview: async (_source: SourceOperation, identity: Identity) => {
      if (revokePreview.has(identity.userId))
        throw new GateError(3, 'policy', 'This identity may not plan compensations', { code: 'item.history_denied' })
      if (revokeHistory.has(identity.userId))
        throw new GateError(3, 'policy', 'History reading revoked', { code: 'access.revoked' }) // arbitrary code — no _denied suffix
      if (identity.name === 'NoHistory')
        throw new GateError(3, 'policy', 'This identity may not read history', { code: 'item.history_denied' })
    },
    plan: async (source: SourceOperation) => {
      const p = await planOf(source)
      // blocked plans answer as-is; successful plans pass through the test's post-processor when given
      return (p.blockers ?? []).length > 0 || !opts.tweakPlan ? p : opts.tweakPlan(p, source)
    },
  })
  if (fieldUndo) {
    const { mayPreview } = handlerOf('unused', 'unused')
    const current = async (id: string) => {
      const it = await readItem(id)
      return it ? { name: it.name } : null
    }
    registerFieldUndo({
      id: 'item-rename-field-undo',
      version: opts.handlerVersion ?? '1.0.0',
      command: 'item.rename',
      events: {
        'item.renamed': { fields: { name: (p: { fromName: string }) => p.fromName }, input: (e) => ({ id: e.aggregateId, toName: (e.payload as { fromName: string }).fromName }) },
      },
      current,
      mayPreview,
      ...readGate,
    })
    registerFieldUndo({
      id: 'item-create-field-undo',
      version: '1.0.0',
      command: 'item.delete',
      events: { 'item.created': { fields: '*', input: (e) => ({ id: e.aggregateId }) } },
      current,
      label: (c) => String(c.name),
      mayPreview,
      ...readGate,
    })
    registerUndoTouches(opts.fieldUndoTouches ?? { 'item.tagged': ['tags'], 'item.deleted': '*', 'item.restored': '*', 'item.noted': [] })
  } else if (!renameUndoGone) registerUndoHandler(handlerOf('item-rename-undo', 'item.rename'))
  if (!deleteUndoGone) registerUndoHandler(handlerOf('item-delete-undo', opts.compensationNoop ? 'item.noop' : 'item.restore'))

  const planOf = async (source: SourceOperation): Promise<UndoPlan> => {
    const maxSeq = Math.max(...source.events.map((e) => e.seq))
    const deleted = source.events.find((e) => e.type === 'item.deleted')
      const renamed = source.events.filter((e) => e.type === 'item.renamed')
      if (deleted) {
        const id = deleted.aggregateId
        const payload = deleted.payload as { name?: string; tags?: string[] }
        const later = await countLater(id, maxSeq, ['item.restored', 'item.deleted'])
        if (later > 0) return block('item.later_lifecycle', 'a later lifecycle event exists for this item — the deletion cannot be undone in place')
        const exists = await readItem(id)
        if (exists) return block('item.already_exists', 'the item exists again — a restore already happened')
        if (source.legacy && payload.name === undefined)
          return block('undo.snapshot_missing', 'the legacy delete row carries no name snapshot — the prior state cannot be proven')
        const tags = payload.tags ?? []
        if (opts.compensationNoop)
          return {
            command: 'item.noop',
            input: {},
            dependsOn: { [`exists:${id}`]: 'absent' },
            changes: [{ target: `item:${id}`, field: 'existence', before: 'absent', after: 'present' }],
            preserved: ['every other item'],
          }
        return {
          command: 'item.restore',
          input: restoreField === 'nodeId' ? { nodeId: id, name: payload.name ?? '(unknown)' } : { id, name: payload.name ?? '(unknown)' },
          dependsOn: { [`exists:${id}`]: 'absent' },
          changes: [{ target: `item:${id}`, field: 'existence', before: 'absent', after: 'present' }],
          preserved: ['every other item'],
          ...(tags.length > 0 ? { losses: [{ code: 'item.tags_lost', reason: 'tags attached before the deletion are not restored', count: tags.length }] } : {}),
        }
      }
      if (renamed.length > 0) {
        const id = renamed[0].aggregateId
        if (source.legacy) return block('undo.legacy_operation_unknown', 'a legacy rename cannot prove its operation grouping — which writes belonged together is unknown')
        const later = await countLater(id, maxSeq, ['item.renamed'])
        if (later > 0) return block('item.later_rename', 'a later rename exists for this item — the field moved on after this change (sequence decides, not the value)')
        const item = await readItem(id)
        if (!item) return block('item.missing', 'the item no longer exists')
        const fromName = (renamed[0].payload as { fromName: string }).fromName
        const tagged = source.events.some((e) => e.type === 'item.tagged')
        return {
          command: 'item.rename',
          input: { id, toName: fromName },
          dependsOn: { [`name:${id}`]: item.name, [`notes:${id}`]: String(item.notes.length) },
          changes: [{ target: `item:${id}`, field: 'name', before: item.name, after: fromName }],
          ...(tagged ? { losses: [{ code: 'item.tag_kept', reason: 'the tag added beside the rename stays after the name is restored' }] } : {}),
        }
      }
    return block('undo.legacy_operation_unknown', 'no undoable event in this operation')
  }

  const inconsistencies = catalogConsistencyErrors()
  if (inconsistencies.length > 0) throw new Error(`test domain is inconsistent: ${inconsistencies.join(' / ')}`)
  sealRegistries()

  const clerkId = await ensureUser('clerk@t.dev', 'Clerk', 'clerk')
  const outsiderId = await ensureUser('outsider@t.dev', 'Outsider', 'outsider')
  const auditorId = await ensureUser('auditor@t.dev', 'Auditor', 'auditor')
  const noHistoryId = await ensureUser('nohistory@t.dev', 'NoHistory', 'clerk')
  return {
    storage,
    deny,
    revokeHistory,
    revokePreview,
    item: (id: string) => {
      const r = storage.raw.prepare('SELECT id, name, tags, notes FROM items WHERE id = ?').get(id) as ItemRow | undefined
      return r ? toItem(r) : undefined
    },
    identity: { userId: clerkId, name: 'Clerk', role: 'clerk', scopes: ['*'] },
    outsider: { userId: outsiderId, name: 'Outsider', role: 'outsider', scopes: ['*'] },
    auditor: { userId: auditorId, name: 'Auditor', role: 'auditor', scopes: ['*'] },
    noHistory: { userId: noHistoryId, name: 'NoHistory', role: 'clerk', scopes: ['*'] },
    liveScopes,
  }
}
