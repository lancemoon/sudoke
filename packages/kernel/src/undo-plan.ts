/**
 * Undo planning — everything that can be answered about one undo WITHOUT writing: which operation a
 * sequence belongs to, whether this identity may learn anything about it, whether its event types agree on
 * one handler, the domain's compensation plan and its validation, the checks a direct call would face, and
 * the server-keyed plan hash. The preview, the status list, the execution and the redelivery check
 * (undo.ts) all read the SAME judgment here — one operation, one conclusion, whatever row was selected.
 *
 * Internal module: not exported through index.ts.
 */
import { canonicalJson } from './canonical.js'
import { commandRevisionOf } from './catalog.js'
import { secretFieldTest } from './contract-marks.js'
import { presentEventOf } from './event-translations.js'
import { validateDynamic, validateStatic } from './gate-checks.js'
import { toGateError } from './gate-results.js'
import { atStage, isForbiddenWrite } from './hook-mark.js'
import { keyedDigestOf } from './idempotency.js'
import { maskSecrets } from './ledger.js'
import { undoChainOf } from './operation-effect.js'
import { operationMetaOf } from './operation-meta.js'
import { lookupCommand, undoHandlerOf, undoPolicyOf, undoReadGateOf } from './registry.js'
import { storageOf, type LedgerRow, type OperationLedgerCapability } from './storage.js'
import { checkedHook } from './table-check.js'
import { GateError } from './types.js'
import type { Identity, SourceOperation, UndoHandler, UndoPlan, UndoPlanChange, UndoPreview } from './types.js'
import { commandAccessRefusalOf } from './visibility.js'

/** One sentence for the one judgment preview and status share */
export const MIXED_POLICIES_REASON = 'The operation mixes event types with different undo handlers — a single compensation cannot cover it'

export function capability(): OperationLedgerCapability {
  const cap = storageOf().operationLedger
  if (!cap)
    // Defense in depth: the assembly check (completeAssembly) already refuses engines without the
    // capability at boot, so every undo entry point reaching here implies it exists. Kept because the
    // port types the field optional — a future entry point added without the boot check must fail
    // loudly here, never degrade to partial undo behavior.
    throw new GateError(
      0,
      'registry',
      'Undo requires the operation-ledger storage capability — the registered engine does not provide it',
      { code: 'undo.storage_capability_missing' },
    )
  return cap
}

/** Resolves the exact source operation behind a sequence — the whole operation, never a substitute row.
 * Undefined when no domain event sits there (audit rows are never undo targets). */
export async function resolveSource(cap: OperationLedgerCapability, sourceSeq: number): Promise<{ source: SourceOperation; operationId: string } | undefined> {
  const row = await storageOf().domainEventRowBySeq(sourceSeq)
  if (!row || row.kind !== 'domain') return undefined
  const meta = operationMetaOf(row)
  if (meta?.operationId) {
    const rows = await cap.eventsOfOperation(meta.operationId)
    return { source: buildSource(rows.length > 0 ? rows : [row], sourceSeq, false), operationId: meta.operationId }
  }
  // Legacy — no envelope: the single selected row is everything the ledger can prove about the grouping
  return { source: buildSource([row], sourceSeq, true), operationId: `legacy:${sourceSeq}` }
}

function buildSource(rows: LedgerRow[], sourceSeq: number, legacy: boolean): SourceOperation {
  const first = operationMetaOf(rows[0])
  return {
    operationId: legacy ? `legacy:${sourceSeq}` : first?.operationId ?? `legacy:${sourceSeq}`,
    sourceSeq,
    legacy,
    ...(first?.commandName ? { commandName: first.commandName } : {}),
    ...(first?.commandVersion ? { commandVersion: first.commandVersion } : {}),
    ...(first?.commandRevision ? { commandRevision: first.commandRevision } : {}),
    // in the present shape: the gates, the handlers and the field declarations know no other
    events: rows.map((r) => ({
      seq: r.seq,
      type: r.type,
      aggregateType: r.aggregate_type ?? '',
      aggregateId: r.aggregate_id ?? '',
      ...presentEventOf(r),
    })),
  }
}

/** DISPLAY values for plan data (before/after) — the change list exists for a person to read in a
 * confirmation dialog, so a value must be exactly what a screen can render as text: string·finite
 * number·boolean·null, or an array of those. Objects are refused even though they are valid JSON:
 * a whole table row (id·parent_id·sort_key and friends) under before/after is the recorded misuse —
 * internals the user cannot judge. A target that appears or disappears whole is expressed as
 * before:null / after:<a name a person reads>; structured values are serialized by the domain into
 * strings first. Anything else is a plan defect caught here (also the hash-round-trip guarantee:
 * these values stringify identically through canonical JSON). */
const displayValueOf = (v: unknown): boolean => {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return true
  if (typeof v === 'number') return Number.isFinite(v)
  if (Array.isArray(v)) return v.every(displayValueOf)
  return false // objects (whole rows included), dates, functions, undefined, symbols, bigints
}

/** Structural plan validation — the plan is machine-consumed (hashed, previewed, executed), so an
 * off-shape plan is a loud defect, never a best-effort interpretation. The same completeness a
 * command's output contract enforces: a malformed plan never reaches the hash, the preview or the
 * execution. A blocked plan (blockers present) needs no compensation command — there is nothing to
 * execute. A plannable command must be exactly the handler's DECLARED compensation command — the
 * kernel judged plan-entry rights against that declaration, so a different name would dodge it. */
function validateUndoPlan(plan: UndoPlan, handler: UndoHandler): void {
  const invalid = (why: string) =>
    new GateError(8, 'execute', `The undo handler returned an invalid plan — ${why}`, { code: 'undo.plan_invalid' })
  if (!plan || typeof plan !== 'object') throw invalid('not an object')
  const hasBlockers = Array.isArray(plan.blockers) && plan.blockers.length > 0
  if (!hasBlockers) {
    if (typeof plan.command !== 'string' || plan.command.length === 0) throw invalid('command missing')
    if (plan.command !== handler.compensationCommand)
      throw invalid(`the plan's command '${plan.command}' is not the handler's declared compensation command '${handler.compensationCommand}'`)
    if (!plan.input || typeof plan.input !== 'object' || Array.isArray(plan.input)) throw invalid('input must be a plain object')
    if (!lookupCommand(plan.command)) throw invalid(`the compensation command is not registered: ${plan.command}`)
  }
  // changes is a REQUIRED member (declare [] when nothing visible changes) — an omitted changes list
  // is a defective plan, not an empty one
  if (!Array.isArray(plan.changes)) throw invalid('changes must be an array (declare [] when nothing visible changes)')
  for (const c of plan.changes ?? []) {
    if (!c || typeof c.target !== 'string' || c.target.length === 0) throw invalid('a change needs a target')
    if (c.field !== undefined && typeof c.field !== 'string') throw invalid('change.field must be a string')
    if (!displayValueOf(c.before) || !displayValueOf(c.after))
      throw invalid('change.before/after must be display values — string·number·boolean·null or arrays of them (a whole row or object is not; show the name a person reads)')
  }
  for (const arr of [plan.losses, plan.blockers] as const)
    for (const e of arr ?? []) {
      if (!e || typeof e.code !== 'string' || !e.code || typeof e.reason !== 'string') throw invalid('losses/blockers entries need code and reason')
      if ('count' in (e as object) && (!Number.isInteger((e as unknown as { count?: unknown }).count) || ((e as unknown as { count: number }).count ?? 0) < 0))
        throw invalid('loss count must be a non-negative integer')
    }
  if (plan.dependsOn !== undefined) {
    if (typeof plan.dependsOn !== 'object' || Array.isArray(plan.dependsOn)) throw invalid('dependsOn must be a record of string tokens')
    for (const v of Object.values(plan.dependsOn)) if (typeof v !== 'string') throw invalid('dependsOn values must be strings')
  }
  if (plan.preserved !== undefined) {
    if (!Array.isArray(plan.preserved)) throw invalid('preserved must be an array')
    for (const p of plan.preserved) if (typeof p !== 'string') throw invalid('preserved entries must be strings')
  }
}

/** Normalized change entries carry secrets in the VALUE under before/after — the shared key-based
 * masking cannot see them (the keys spell before/after, not password). A field that the compensation command's input
 * marks as secret, or that is named like one, masks its values in previews, and so do a field inside of it and a group around it
 * (secretFieldTest). The domain remains responsible for never planning secret restorations; this extends the kernel's
 * existing key rule to the normalized shape. */
const maskChangeValues = (changes: UndoPlanChange[], isSecret: (field: string) => boolean) =>
  changes.map((c) => (c.field && isSecret(c.field) ? { ...c, before: '[masked]', after: '[masked]' } : c))

/** The plan hash — server-keyed (business values may ride inside the plan), domain-separated from the
 * idempotency hash. Covers the source identity, the handler and command contracts, the compensation
 * input, the dependency tokens and the whole change·preserved·loss·blocker projection: any movement
 * moves the hash, and execution demands the exact same hash the preview showed. */
function planHashOf(
  source: SourceOperation,
  handler: UndoHandler,
  plan: UndoPlan,
  commandVersion: string | undefined,
  commandRevision: string | undefined,
): string {
  return (
    'u1:' +
    keyedDigestOf(
      'undo-plan',
      canonicalJson({
        operationId: source.operationId,
        sourceSeq: source.sourceSeq,
        handlerId: handler.id,
        handlerVersion: handler.version,
        command: plan.command,
        commandVersion: commandVersion ?? '',
        commandRevision: commandRevision ?? '',
        input: plan.input,
        dependsOn: plan.dependsOn ?? {},
        changes: plan.changes,
        preserved: plan.preserved ?? [],
        losses: plan.losses ?? [],
        blockers: plan.blockers ?? [],
      }),
    )
  )
}

/** Everything a preview computes — the public projection plus the internals execution re-checks.
 * plan·handler·parsedInput are present only when a compensation is actually planned (status
 * available|warning); the judgment-only answers (unavailable·blocked·already_undone) carry the
 * preview alone. parsedInput is the STATIC-CHECKED, schema-normalized compensation input — execution
 * reuses it instead of re-running the identical static validation inside the same transaction.
 * permissionRefusal is set when a PERMISSION·GATE check refused (origin-read hook, role, delegation,
 * app-policy target — stages 1~3): the redelivery rights check throws on this flag, so the verdict
 * never depends on error-code spelling (codes are domain vocabulary). Business judgments (a later
 * change, plan defects, stages 4~7) set no flag — they never hide a result the caller owns. */
interface ComputedPlan {
  preview: UndoPreview
  plan?: UndoPlan
  handler?: UndoHandler
  parsedInput?: unknown
  operationId: string
  permissionRefusal?: GateError
}

/** The origin-read gates + undo consensus, judged over EVERY event type of the operation — the ONE
 * judgment preview and status share, so ANY event row of one operation answers the SAME conclusion
 * (the status is a per-OPERATION lookup; the seq the caller picked is only the anchor). Three gates
 * run before any state is consulted: the policy's operation-level mayRead (whatever the policy kind),
 * then — for a supported consensus — the DECLARED compensation command's access check, then the
 * handler's plan-specific mayPreview. A refusal from any gate returns as readRefusal — no operation
 * facts travel with it. The consensus mirrors preview's rules: a type without a policy or an
 * unavailable type makes the whole operation unavailable, supported types must agree on ONE handler. */
export async function readGateAndConsensus(
  source: SourceOperation,
  identity: Identity,
): Promise<
  | { readRefusal: GateError }
  | {
      readRefusal?: undefined
      consensus:
        | { kind: 'supported'; handlerId: string }
        | { kind: 'unavailable'; code: string; reason: string }
        | { kind: 'mixed' }
    }
> {
  const types = [...new Set(source.events.map((e) => e.type))]
  for (const type of types) {
    // the policy's own hook decides; policies without one fall back to the app-wide default gate
    const readHook = undoPolicyOf(type)?.mayRead ?? undoReadGateOf()
    if (readHook) {
      try {
        await atStage(3, () => checkedHook(() => readHook(source, identity)))
      } catch (err) {
        return { readRefusal: toGateError(err, 3, 'policy', 'undo.read_gate') }
      }
    }
  }
  const policies = types.map((type) => ({ type, policy: undoPolicyOf(type) }))
  // Reachable even though the boot demands a policy for every REGISTERED event type: a re-assembly
  // may retire an event type entirely (contract and policy both gone) while old ledger rows of it
  // remain — those rows answer "no policy" (same defense-in-depth stance as capability())
  if (policies.some((x) => !x.policy))
    return { consensus: { kind: 'unavailable', code: 'undo.unavailable', reason: 'No undo policy registered for this event type' } }
  const unsupported = policies.find((x) => x.policy?.kind === 'unavailable')
  if (unsupported && unsupported.policy?.kind === 'unavailable')
    return { consensus: { kind: 'unavailable', code: unsupported.policy.code, reason: unsupported.policy.reason } }
  const handlerIds = [...new Set(policies.map((x) => (x.policy as unknown as { handlerId: string }).handlerId))]
  if (handlerIds.length > 1) return { consensus: { kind: 'mixed' } }
  // Compensation-command access — the handler's DECLARED command, judged HERE so preview and status
  // answer the SAME verdict (a status row must not promise a handler to an identity that cannot run
  // the compensation). Before the handler's own hook and before ANY state judgment (already_undone
  // included): an identity that may not run the compensation learns nothing about the operation —
  // not its processing state, not the blockers a plan would have named. A plan cannot dodge this —
  // naming another command is a plan defect (validateUndoPlan). The stage·code-accurate refusal
  // comes from the single derivation in visibility.ts (commandAccessRefusalOf); input-dependent
  // checks (the actual target) stay on the planner's output, through validateStatic in computePreview.
  // Both the handler and its declared command resolve post-seal (the consistency check refuses
  // dangling references).
  const handler = undoHandlerOf(handlerIds[0])!
  const accessRefusal = commandAccessRefusalOf(lookupCommand(handler.compensationCommand)!, identity, 'compensation command')
  if (accessRefusal) return { readRefusal: accessRefusal }
  // Plan-specific read permission (the supported handler's optional hook) — runs AFTER the kernel's
  // compensation-command check, still before any state judgment. ANY refusal here is a permission
  // refusal — whatever its code spells.
  const { mayPreview } = handler
  if (mayPreview) {
    try {
      await atStage(3, () => checkedHook(() => mayPreview.call(handler, source, identity)))
    } catch (err) {
      return { readRefusal: toGateError(err, 3, 'policy', 'undo.read_gate') }
    }
  }
  return { consensus: { kind: 'supported', handlerId: handlerIds[0] } }
}

export async function computePreview(sourceSeq: number, identity: Identity): Promise<ComputedPlan> {
  const cap = capability()
  const resolved = await resolveSource(cap, sourceSeq)
  if (!resolved)
    throw new GateError(0, 'registry', `No domain event at seq ${sourceSeq} (audit rows are never undo targets)`, { code: 'undo.source_not_found' })
  const { source, operationId } = resolved

  // Origin-read rights and the compensation-command verdict FIRST — before ANY branch
  // (unavailable·missing·mixed·supported·already_undone) answers a fact about the operation. The read
  // gates (the policy's operation-level mayRead, then — for a supported consensus — the declared
  // compensation command's access check, then the handler's plan-specific mayPreview) decide whether
  // this identity may learn anything at all, whatever the undo answer would have been. The same
  // shared judgment answers undoStatus — one operation, one conclusion, whatever row was selected.
  // A refusal carries no operation facts — not the id, not the state, not the policy.
  const gated = await readGateAndConsensus(source, identity)
  if (gated.readRefusal) return permissionRefusalOf(sourceSeq, gated.readRefusal, operationId)

  // Policy consensus over EVERY event type of the operation — one operation, one compensation
  if (gated.consensus.kind === 'unavailable')
    return judgmentOnly('unavailable', sourceSeq, operationId, gated.consensus.code, gated.consensus.reason)
  if (gated.consensus.kind === 'mixed')
    return judgmentOnly('blocked', sourceSeq, operationId, 'undo.operation_mixed_policies', MIXED_POLICIES_REASON)
  const handler = undoHandlerOf(gated.consensus.handlerId)!

  // One successful compensation per source operation — checked again inside the execution lock
  const chain = await undoChainOf(operationId)
  if (chain) return { operationId, preview: { status: 'already_undone', sourceSeq, operationId, ...chain, changes: [], preserved: [], losses: [], blockers: [] } }

  const plan = await checkedHook(() => handler.plan(source, identity))
  validateUndoPlan(plan, handler)

  // A blocked plan answers as blocked — no compensation command to resolve or permit
  if ((plan.blockers ?? []).length > 0)
    return {
      operationId,
      preview: { status: 'blocked', sourceSeq, operationId, handlerId: handler.id, changes: [], preserved: [], losses: [], blockers: plan.blockers! },
    }

  // Compensation-execution permission on the planner's ACTUAL input: the identity-level access to the
  // declared command was judged in the shared gates above; visibility alone never means executable.
  // The same static gate checks a direct call would face (delegation·app-policy target·schema), then
  // the read-only dynamic checks (preconditions·invariants·transitions) — so 'available' means a call
  // NOW would pass stages 1~7, not merely that the command exists.
  const def = lookupCommand(plan.command)!
  let parsedInput: unknown
  try {
    parsedInput = await validateStatic(def, plan.command, plan.input, identity)
    await validateDynamic(def, parsedInput, identity)
  } catch (err) {
    // an unclassified error (the storage failed, the policy has a bug) is neither a denial nor a blocker:
    // it stays an execution failure, so nobody reads "not allowed" where the truth is "could not be judged". A hook that
    // wrote is such a bug, with a name
    if (!(err instanceof GateError) || isForbiddenWrite(err)) throw err
    const refusal = toGateError(err, 3, 'policy', plan.command)
    // stages 1~3 are permission·policy refusals (whatever the code spells) — they answer `denied`
    // like every other permission refusal; stage 4 is a planner output defect, stages 5~7 are
    // business judgments against the current state — only the first kind withholds a stored result
    // from its owner
    if (refusal.stage <= 3) return permissionRefusalOf(sourceSeq, refusal, operationId)
    return judgmentOnly('blocked', sourceSeq, operationId, refusal.code ?? 'policy.denied', refusal.message, refusal.incident)
  }

  const commandVersion = def.version ?? ''
  const commandRevision = commandRevisionOf(def.name) ?? ''
  const blockers = plan.blockers ?? []
  const losses = plan.losses ?? []
  // blocked plans returned above — only available|warning remain here
  const status: UndoPreview['status'] = losses.length > 0 ? 'warning' : 'available'
  return {
    operationId,
    handler,
    plan,
    parsedInput,
    preview: {
      status,
      sourceSeq,
      operationId,
      handlerId: handler.id,
      command: { name: plan.command, version: commandVersion, revision: commandRevision },
      // before = the current value, after = the value the execution will set; secrets masked by the
      // shared key rule and, for normalized entries, by the marks and the names in the contract (maskChangeValues)
      changes: maskChangeValues(maskSecrets(plan.changes) as UndoPlanChange[], secretFieldTest(def.input)),
      preserved: plan.preserved ?? [],
      losses,
      blockers,
      ...(status === 'available' || status === 'warning' ? { planHash: planHashOf(source, handler, plan, commandVersion, commandRevision) } : {}),
    },
  }
}

/** A judgment with nothing to execute — no fabricated plan or handler, the preview speaks alone */
const judgmentOnly = (
  status: 'unavailable' | 'blocked',
  sourceSeq: number,
  operationId: string,
  code: string,
  reason: string,
  incident?: string,
): ComputedPlan => ({
  operationId,
  preview: { status, sourceSeq, operationId, changes: [], preserved: [], losses: [], blockers: [{ code, reason, ...(incident !== undefined ? { incident } : {}) }] },
})

/** A PERMISSION refusal — the identity learns that it may not read or compensate this operation, and
 * nothing else: no operation id, no processing state, no policy metadata. The preview status is
 * `denied` — the same vocabulary undoStatus answers with for the same judgment. Whatever the hook's
 * code spells, the redelivery rights check refuses on this shape (the flag, not the spelling). The
 * operationId stays INTERNAL (the redelivery check may still need it) — it never reaches the
 * published preview. */
const permissionRefusalOf = (sourceSeq: number, refusal: GateError, operationId: string): ComputedPlan => ({
  operationId,
  preview: { status: 'denied', sourceSeq, changes: [], preserved: [], losses: [], blockers: [{ code: refusal.code ?? 'policy.denied', reason: refusal.message, ...(refusal.incident !== undefined ? { incident: refusal.incident } : {}) }] },
  permissionRefusal: refusal,
})
