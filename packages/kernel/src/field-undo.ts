/**
 * Declared field undo — the kernel's generic undo planner for ordinary state changes.
 *
 * A domain DECLARES instead of writing a handler: which existing command compensates, where each
 * event keeps the prior value of each field it changed, how to read the target's current values.
 * registerFieldUndo turns the declaration into an ordinary UndoHandler plus 'supported' policies, so
 * the plan travels the exact same path a hand-written handler does (permission gates, preview, plan
 * hash, execution-time re-derivation, one-compensation guard, idempotency, audit). Nothing in the undo
 * core or the storage port changes.
 *
 * The plan rules (one target per operation):
 *  - legacy rows (no operation envelope) are refused — the grouping cannot be proven
 *  - several events on the target: the EARLIEST event's prior value and input win per field·key (the
 *    operation's before-state); events on more than one target are undo.plan_invalid
 *  - target gone (current() → null) blocks with undo.target_missing
 *  - conflicts are SEQUENCE-based and FIELD-scoped: a later event on the same target that touches a
 *    field this undo would restore blocks with undo.later_change, even when the value round-tripped.
 *    A later operation that was undone does not count, and neither does the compensation that undid it;
 *    one that was restored counts again (operation-effect.ts).
 *    What an event touches comes from the declarations: registerFieldUndo's `fields`, and
 *    registerUndoTouches for everything else ('*' = every field, [] = none). An undeclared event type
 *    touches every field — a missing declaration fails safe (blocks) instead of undoing over it.
 *  - fields: '*' (a creation, compensated by a delete): any later field change blocks; later
 *    no-field events ([] — notes and other attached records) do not block but are reported as losses
 *    (undo.attached_lost, counted per event type) — they vanish with the target, so the user confirms.
 *  - a prior value, or a value of the input, that was erased from the event blocks with undo.content_erased: the null in its place
 *    is not what was there. Whether one is needed is told by whether the declared functions read it.
 *  - the kernel never guesses a reversal from payload field names: where the prior value lives is
 *    declared, per field.
 */
import { markedPathsOf, placeTest, ROOT } from './contract-marks.js'
import { countsAfter, operationIdOf, undoChainOf } from './operation-effect.js'
import { eventContractOf, registerUndoHandler, registerUndoPolicies } from './registry.js'
import { assertOpenFor, defaultKernelState } from './state.js'
import { canonicalJson } from './canonical.js'
import { storageOf } from './storage.js'
import { GateError } from './types.js'
import type { Identity, Role, SourceEvent, SourceOperation, UndoMayRead, UndoPlan, UndoPlanLoss } from './types.js'

/** What one event type declares for the generic planner */
export interface FieldUndoEvent {
  /** field → the prior value the event recorded (a display value: string·number·boolean·null or an
   * array of those). '*' declares a creation: the compensation removes the target as a whole. */
  fields: Record<string, (payload: any, event: SourceEvent) => unknown> | '*'
  /** The compensation command's business input for this event (the contract is added by the kernel). The payload
   * is the event type's own contract — typed loosely here, exactly like the one `fields` receives */
  input: (event: Omit<SourceEvent, 'payload'> & { payload: any }) => Record<string, unknown>
}

export interface FieldUndoDeclaration {
  /** Handler id — one per compensation command */
  id: string
  version: string
  /** The EXISTING command that restores (rename back with the rename command, delete a creation) */
  command: string
  events: Record<string, FieldUndoEvent>
  /** The target's current display values by field — null when the target no longer exists */
  current: (aggregateId: string, identity: Identity) => Promise<Record<string, unknown> | null>
  /** What a person reads as the target's name in a '*' change — defaults to the aggregate id */
  label?: (current: Record<string, unknown>, aggregateId: string) => string
  /** Display target in the change list — defaults to `<aggregateType>:<aggregateId>` */
  target?: (aggregateType: string, aggregateId: string) => string
  /** Passed through to the generated policies·handler (same meaning as on hand-written ones) */
  mayRead?: UndoMayRead
  roles?: readonly Role[]
  mayPreview?: (source: SourceOperation, identity: Identity) => Promise<void>
}

const touchesOf = (type: string): '*' | readonly string[] => defaultKernelState.undoFieldTouches.get(type) ?? '*'

function declareTouches(type: string, touches: '*' | readonly string[]): void {
  if (defaultKernelState.undoFieldTouches.has(type))
    throw new Error(`Undo field-touch declared twice for event type: ${type} — declare each event type once`)
  if (touches !== '*' && (!Array.isArray(touches) || touches.some((f) => typeof f !== 'string' || !f.trim())))
    throw new Error(`Undo field-touch for ${type} must be '*' or an array of field names`)
  defaultKernelState.undoFieldTouches.set(type, touches === '*' ? '*' : Object.freeze([...touches]))
}

/** Declares which fields event types OUTSIDE registerFieldUndo touch — the conflict map the generic
 * planner reads. '*' = every field (deletes, restores, other lifecycle events), [] = none (append-only
 * side records such as notes). Undeclared event types count as '*'. */
export function registerUndoTouches(touches: Record<string, '*' | readonly string[]>): void {
  assertOpenFor(defaultKernelState, 'registerUndoTouches')
  for (const [type, t] of Object.entries(touches)) declareTouches(type, t)
}

const planInvalid = (why: string) =>
  new GateError(8, 'execute', `The declared field undo cannot plan this operation — ${why}`, { code: 'undo.plan_invalid' })

const blocked = (code: string, reason: string): UndoPlan => ({ command: '', input: {}, changes: [], blockers: [{ code, reason }] })

/** The payload of an event some content was erased from, as the declared functions get it: equal to the recorded one, and
 * `onRead` learns when they look at a place that was erased */
function watchingBlanks(e: SourceEvent, onRead: () => void): SourceEvent {
  const erased = (e.contentErased ?? []).flatMap(({ paths }) => paths)
  if (erased.length === 0) return e
  // a translated payload may have the value under another name than it was erased by: there the marks of today say where
  const contract = e.recordedVersion !== undefined && eventContractOf(e.type)
  const places = contract ? [...erased, ...markedPathsOf(contract).personal] : erased
  if (places.includes(ROOT)) return { ...e, payload: new Proxy({}, { get: (_, key) => void (typeof key === 'string' && onRead()) }) }
  const erasedAt = placeTest(places)
  const copyOf = (value: unknown, place: string): unknown => {
    if (!value || typeof value !== 'object') return value
    const copy: object = Array.isArray(value) ? [] : {}
    for (const [key, member] of Object.entries(value)) {
      const at = Array.isArray(value) ? `${place}[${key}]` : place ? `${place}.${key}` : key
      const found = erasedAt(at)
      const inside = copyOf(member, at)
      const gone = found === 'around' || (found === 'value' && member === null)
      Object.defineProperty(copy, key, { enumerable: true, configurable: true, ...(gone ? { get: () => (onRead(), inside) } : { value: inside, writable: true }) })
    }
    return copy
  }
  return { ...e, payload: copyOf(e.payload, '') }
}

/** Registers the generic planner for the declared event types: one UndoHandler (id·version·command)
 * and one 'supported' policy per event type. */
export function registerFieldUndo(decl: FieldUndoDeclaration): void {
  assertOpenFor(defaultKernelState, `registerFieldUndo ${decl.id}`)
  const types = Object.keys(decl.events ?? {})
  if (types.length === 0) throw new Error(`registerFieldUndo ${decl.id} declares no event types`)
  if (typeof decl.current !== 'function') throw new Error(`registerFieldUndo ${decl.id} needs current()`)
  for (const [type, e] of Object.entries(decl.events)) {
    if (typeof e.input !== 'function') throw new Error(`registerFieldUndo ${decl.id}: ${type} needs input()`)
    if (e.fields !== '*') {
      const fns = Object.values(e.fields ?? {})
      if (fns.length === 0 || fns.some((fn) => typeof fn !== 'function'))
        throw new Error(`registerFieldUndo ${decl.id}: ${type} needs '*' or at least one field → prior-value function`)
    }
  }
  for (const [type, e] of Object.entries(decl.events)) declareTouches(type, e.fields === '*' ? '*' : Object.keys(e.fields))

  const targetOf = decl.target ?? ((aggregateType: string, aggregateId: string) => `${aggregateType}:${aggregateId}`)

  registerUndoHandler({
    id: decl.id,
    version: decl.version,
    compensationCommand: decl.command,
    ...(decl.mayPreview ? { mayPreview: decl.mayPreview } : {}),
    plan: async (source, identity) => {
      if (source.legacy)
        return blocked('undo.legacy_operation_unknown', 'a legacy row cannot prove its operation grouping — which writes belonged together is unknown')
      let erasedIn: number | undefined
      const events = [...source.events].sort((a, b) => a.seq - b.seq).map((e) => watchingBlanks(e, () => (erasedIn ??= e.seq)))
      const contentErased = () => blocked('undo.content_erased', `a value this undo needs was erased from the event (seq ${erasedIn}) — what was there before the operation is no longer known`)
      for (const e of events) if (!decl.events[e.type]) throw planInvalid(`event type '${e.type}' is not declared in '${decl.id}'`)
      const { aggregateType, aggregateId } = events[0]
      if (events.some((e) => e.aggregateId !== aggregateId || e.aggregateType !== aggregateType))
        throw planInvalid('one operation changed more than one target — a declared field undo covers exactly one')

      const whole = events.some((e) => decl.events[e.type].fields === '*')
      // the fields this undo restores, each with the value BEFORE the operation (its earliest event)
      const prior = new Map<string, unknown>()
      if (!whole)
        for (const e of events)
          for (const [field, priorOf] of Object.entries(decl.events[e.type].fields as Record<string, (p: unknown, ev: SourceEvent) => unknown>))
            if (!prior.has(field)) prior.set(field, priorOf(e.payload, e))

      if (erasedIn !== undefined) return contentErased()

      const current = await decl.current(aggregateId, identity)
      if (!current) return blocked('undo.target_missing', `${targetOf(aggregateType, aggregateId)} no longer exists — restore it first`)

      const maxSeq = events[events.length - 1].seq
      const later = (await storageOf().domainEventRowsAfter(maxSeq, { aggregateIds: [aggregateId] })).filter((e) => (e.aggregate_type ?? '') === aggregateType)
      const counts = countsAfter(maxSeq)
      const attached = new Map<string, number>()
      for (const e of later) {
        const t = touchesOf(e.type)
        const conflict = t === '*' || (whole ? t.length > 0 : t.some((f) => prior.has(f)))
        // what the event touches is asked first: it is free, the net effect costs the engine a lookup
        if (!(conflict || whole) || !(await counts(e))) continue
        if (conflict) {
          // it counts, so if it was undone it was restored as well: then its last restoration is what can be undone
          const restored = (await undoChainOf(operationIdOf(e)))?.undoNext
          return blocked(
            'undo.later_change',
            `a later '${e.type}' (seq ${e.seq}${restored ? `, undone and restored by seq ${restored.seq}` : ''}) changed ${t === '*' ? 'this target' : `[${t.join(', ')}]`} after this operation — undo ${restored ? `seq ${restored.seq}` : 'that one'} first`,
          )
        }
        attached.set(e.type, (attached.get(e.type) ?? 0) + 1)
      }

      // the compensation input — every event's input merged in sequence order; on a shared key the
      // EARLIEST event wins, the same rule as the prior values (an operation renaming twice restores
      // the name from before the operation, not the intermediate one)
      const input: Record<string, unknown> = {}
      for (const e of events)
        for (const [k, v] of Object.entries(decl.events[e.type].input(e))) if (!(k in input)) input[k] = v
      if (erasedIn !== undefined) return contentErased()

      const target = targetOf(aggregateType, aggregateId)
      if (whole) {
        const losses: UndoPlanLoss[] = [...attached.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([type, count]) => ({ code: 'undo.attached_lost', reason: `later '${type}' records on this target are removed with it`, count }))
        return {
          command: decl.command,
          input,
          dependsOn: { current: canonicalJson(current), attached: String([...attached.values()].reduce((sum, n) => sum + n, 0)) },
          changes: [{ target, field: 'existence', before: decl.label ? decl.label(current, aggregateId) : aggregateId, after: null }],
          ...(losses.length > 0 ? { losses } : {}),
        }
      }
      const fields = [...prior.keys()].sort()
      return {
        command: decl.command,
        input,
        dependsOn: Object.fromEntries(fields.map((f) => [`field:${f}`, canonicalJson(current[f] ?? null)])),
        changes: fields.map((f) => ({ target, field: f, before: current[f] ?? null, after: prior.get(f) ?? null })),
      }
    },
  })
  registerUndoPolicies(
    Object.fromEntries(
      types.map((t) => [
        t,
        { kind: 'supported' as const, handlerId: decl.id, ...(decl.mayRead ? { mayRead: decl.mayRead } : {}), ...(decl.roles ? { roles: decl.roles } : {}) },
      ]),
    ),
  )
}
