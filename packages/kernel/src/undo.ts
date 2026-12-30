/**
 * Undo (restore) — the kernel's common compensation contract.
 *
 * Undo is a NEW WRITE, never a rewrite: the original ledger rows stay untouched, the compensation is one
 * registered command that re-enters the full gate (schema·policy·preconditions·invariants·transitions·
 * output·event contracts), and the compensation events carry the undo linkage on their envelope.
 *
 * Shape of the flow:
 *  - previewUndo({sourceSeq}) — resolves the exact source operation (any event row of an operation
 *    resolves to the WHOLE operation; partial undo does not exist), checks origin-read and
 *    compensation-execution permissions for the CURRENT identity, runs the domain planner read-only
 *    inside one consistent read snapshot, and answers with the common preview shape plus a server-keyed
 *    plan hash. Statuses are judged for the current user against current state — "a handler exists" and
 *    "this call can run now" are different questions.
 *  - executeUndo({sourceSeq, expectedPlanHash, acceptLosses, requestKey}) — re-derives the plan INSIDE
 *    one write-lock transaction (state·permission·contract may have moved since the preview), refuses on
 *    drift (undo.plan_changed), demands explicit loss confirmation (undo.confirmation_required), guards
 *    one successful compensation per source operation, runs the compensation through the shared gate
 *    pipeline (runCommand — no bypass lane, no nested transaction), and commits compensation events·
 *    linkage·idempotency·audit atomically.
 *  - undoStatus({sourceSeqs}) — the bundle lookup (support·processing state per exact seq).
 *
 * Whose rights: the execution reads account, delegation and assignment scopes again inside its transaction. Preview and
 * status are reads, judged like a query by the identity the surface built for this request.
 *
 * Legacy rows (written before the operation envelope existed) are addressed by their exact seq; the
 * ledger can no longer prove their operation grouping, so the planner decides what it can still justify
 * and the kernel answers undo.legacy_operation_unknown / undo.snapshot_missing for the rest. Undoing an
 * undo compensates the compensation — the compensation operation itself is a normal operation.
 */
import { completeAssembly } from './assembly.js'
import { unauthenticated } from './identity.js'
import { responseMetaOf } from './catalog.js'
import { operationOf, runCommand } from './execution-core.js'
import { auditSettled, refuse, recordAttempt } from './gate-audit.js'
import { reauthorize, validateDynamic } from './gate-checks.js'
import { refusalShapeOf, toGateError, withIncidentOf } from './gate-results.js'
import type { ExecutionRefusal, ExecutionResult, ExecutionSuccess } from './gate-results.js'
import { producerOf, replayOrReject, settleConcurrentRetry, storableResultOf, storeIdempotency } from './idempotency.js'
import { undoChainOf, type UndoChain } from './operation-effect.js'
import { operationMetaOf } from './operation-meta.js'
import {
  assertAssuranceAllows,
  assertLiveRoleAllows,
  assertRecordedDelegationCovers,
  executingIdentityOf,
  judgedIdentityOf,
  liveIdentityOf,
  policyRefusalGateError,
  unprovableRefusal,
} from './permissions.js'
import { policyRefusalFor } from './policy.js'
import { lookupCommand } from './registry.js'
import { dryRunAsked, malformedOption, requestKeyOf } from './request-options.js'
import { storageOf } from './storage.js'
import { atEntry } from './table-check.js'
import { GateError } from './types.js'
import type { Identity, SourceOperation, UndoPreview } from './types.js'
import { capability, computePreview, MIXED_POLICIES_REASON, readGateAndConsensus, resolveSource } from './undo-plan.js'
import { inWriteTurn, keepingAttempts, LaneTime, turnNeverCame } from './write-turn.js'

/** The pseudo-command undo attempts are recorded under (audit·idempotency) */
const UNDO_COMMAND = 'undo'

/** The maximum sourceSeqs one undoStatus call accepts — a larger bundle is a stage-4 INPUT refusal
 * (gate.schema_invalid), never a silent truncation; the caller pages. */
export const UNDO_STATUS_MAX_SEQS = 100

/** Revalidates the right to SEE a stored undo result — a redelivery is a fresh READ of a past outcome.
 * The account must be valid NOW, and the permission view must still hold. Two shapes:
 *  - not yet compensated: the preview pipeline is re-derived read-only and its PERMISSION refusal
 *    (the internal flag, independent of error-code spelling) refuses the redelivery;
 *  - a compensation is stored: its RECORDED envelope decides — commandName and recorded target are
 *    re-checked against the current role·delegation·policy, whatever the CURRENT policy consensus
 *    says (supported·unavailable·mixed alike — the policy may have moved since the compensation
 *    was stored). When the compensation command itself was removed, no material can re-prove the
 *    rights — the stored result is refused clearly, never handed out and never re-run as new work.
 * Business blockers (a later change, an unavailable policy, plan defects) never hide a result the
 * caller already owns. Never re-runs the original business schemas; the stored hash already pins
 * the request identity. */
async function assertUndoReadRights(sourceSeq: number, identity: Identity): Promise<void> {
  const current = await liveIdentityOf(identity, () =>
    new GateError(3, 'policy', 'Identity invalid at replay time — log in again', { code: 'auth.relogin_required' }))
  // the CURRENT assignment scopes — a redelivery is judged with live assignments (the same refresh
  // verifyReplayRights and reauthorize apply)
  const judged = await judgedIdentityOf(current)
  const computed = await computePreview(sourceSeq, judged)
  if (computed.permissionRefusal) throw computed.permissionRefusal

  // A STORED compensation re-proves on its RECORDED envelope whatever the CURRENT policy consensus
  // says — the policy may have flipped unavailable or mixed since the compensation was stored, and a
  // consensus-first answer would hand the stored result to an identity whose rights no longer hold.
  // The stored fact (the compensation exists), not the preview's status, decides whether this step runs.
  const compSeq = (await capability().compensationsOf(computed.operationId))[0]
  if (compSeq !== undefined) {
    const row = await storageOf().domainEventRowBySeq(compSeq)
    const meta = row ? operationMetaOf(row) : undefined
    const def = meta?.commandName ? lookupCommand(meta.commandName) : undefined
    if (!def || !row)
      throw new GateError(
        3,
        'policy',
        'The compensation command no longer exists — the stored result cannot be re-proven for this caller, so it is refused (never re-run)',
        { code: 'gate.unknown_command' },
      )
    // the recorded material decides — role against the live definition, delegation against the
    // RECORDED target (never a synthetic input object replayed through the business targetOf: input
    // field names are not rights material, and a command whose target field differs from the event
    // aggregate would extract nothing)
    assertLiveRoleAllows(def, current.role, `Only roles [${def.allowedRoles.join('/')}] may read this stored undo result (current role: ${current.role})`)
    assertAssuranceAllows(def, current, 'This stored undo result')
    if (current.delegation) await assertRecordedDelegationCovers(current.delegation, def.name, def.scope, meta?.policyTarget, 2)
    if (def.scope !== 'none') {
      // the normalized target recorded at write time — never guessed from the aggregate id or field
      // names; a compensation envelope predating target recording cannot be re-proven, so it refuses
      const target = meta?.policyTarget
      if (target === undefined)
        throw unprovableRefusal('The stored compensation carries no recorded target — the right cannot be re-proven, so the result is refused')
      const refusal = await policyRefusalFor(judged, def.scope, target)
      // a replay verdict keeps the ERROR-CODE default guidance (review F1 — same rule as verifyReplayRights)
      if (refusal) throw policyRefusalGateError(refusal)
    }
  }
}

/** Wraps a computation in the engine's consistent read snapshot — a preview is one point-in-time
 * view, never a collage of reads from different moments. Every engine that passes the boot check
 * provides the capability (see capability()'s defense note). */
async function withReadSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  return keepingAttempts(() => capability().readSnapshot(fn))
}

// ===== the request — judged here once, so every transport refuses the same input the same way =====

const membersOf = (input: unknown): Record<string, unknown> => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw malformedOption('the undo request', 'an object', input)
  return input as Record<string, unknown>
}

/** Any whole number is a question about the ledger — one no event has is answered "not found". Text is not: what a
 * URL carries has to be turned into a number by the surface that read it. */
function sourceSeqOf(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw malformedOption('sourceSeq', 'a ledger sequence (an integer, e.g. operation.seq of a write response)', value)
  return value as number
}

/** The idempotent identity of an undo request plus its key — a different source, plan or confirmation is a
 * different request (and the same key with a different one of those is an input conflict, never a replay). */
function undoRequestOf(input: unknown): { request: { sourceSeq: number; expectedPlanHash: string; acceptLosses: boolean }; requestKey?: string } {
  const { sourceSeq, expectedPlanHash, acceptLosses, requestKey, dryRun } = membersOf(input)
  if (dryRunAsked(dryRun))
    throw new GateError(4, 'schema', 'dryRun is not supported for undo — nothing was executed; use the undo preview, which judges the same plan without writing', {
      code: 'gate.option_not_supported',
    })
  const seq = sourceSeqOf(sourceSeq)
  if (typeof expectedPlanHash !== 'string' || !expectedPlanHash) throw malformedOption('expectedPlanHash', 'the planHash an undo preview answered', expectedPlanHash)
  if (acceptLosses !== undefined && acceptLosses !== null && typeof acceptLosses !== 'boolean') throw malformedOption('acceptLosses', 'true or false', acceptLosses)
  const key = requestKeyOf(requestKey)
  return { request: { sourceSeq: seq, expectedPlanHash, acceptLosses: acceptLosses === true }, ...(key !== undefined ? { requestKey: key } : {}) }
}

// ===== preview =====

/** Preview one undo — a read-only judgment for the current identity; never a promise that a later
 * execution will pass (execution re-derives everything under the lock). */
export async function previewUndo(input: { sourceSeq: number }, identity: Identity | null): Promise<UndoPreview | ExecutionRefusal> {
  completeAssembly()
  if (!identity) return unauthenticated('Login required — undo preview is not public')
  try {
    const sourceSeq = sourceSeqOf(membersOf(input).sourceSeq)
    return (await atEntry({ command: 'undo.preview' }, () => withReadSnapshot(() => computePreview(sourceSeq, identity)))).preview
  } catch (err) {
    return refusalShapeOf(toGateError(err, 8, 'execute', 'undo.preview'))
  }
}

// ===== status =====

/** One row of undoStatus — per-seq support·processing state (the requested seq stays the anchor;
 * the OPERATION behind it is judged as a whole through the shared read gates + consensus). A denied
 * row carries the refusal code and nothing else. */
export interface UndoStatusRow {
  sourceSeq: number
  status: 'supported' | 'unavailable' | 'blocked' | 'already_undone' | 'not_found' | 'denied'
  operationId?: string
  /** With `already_undone`, all three as in UndoPreview: the first undo of the operation, the operation to undo now, and whether
   * the change is in effect again */
  undoneBy?: { id: string; seq: number }
  undoNext?: { id: string; seq: number }
  restored?: boolean
  legacy?: boolean
  handlerId?: string
  code?: string
  reason?: string
}

/** Why an operation is not undone a second time, and what to undo for the effect the caller is after */
const alreadyUndone = (sourceSeq: number, { restored, undoNext }: UndoChain): GateError =>
  new GateError(
    8,
    'execute',
    restored
      ? `This operation (seq ${sourceSeq}) was undone and restored, and an operation is undone only once — to undo the change again, undo seq ${undoNext.seq} instead`
      : `This operation (seq ${sourceSeq}) was undone already — to bring it back, undo seq ${undoNext.seq} instead`,
    { code: 'undo.already_undone' },
  )

/** The answer for one operation, whatever row of it was asked about */
async function operationStatusOf(source: SourceOperation, operationId: string, identity: Identity): Promise<Omit<UndoStatusRow, 'sourceSeq'>> {
  const gated = await readGateAndConsensus(source, identity)
  if (gated.readRefusal) return { status: 'denied', code: gated.readRefusal.code ?? 'policy.denied' }
  const facts = { operationId, legacy: source.legacy }
  const { consensus } = gated
  if (consensus.kind === 'mixed') return { status: 'blocked', ...facts, code: 'undo.operation_mixed_policies', reason: MIXED_POLICIES_REASON }
  if (consensus.kind === 'unavailable') return { status: 'unavailable', ...facts, code: consensus.code, reason: consensus.reason }
  const chain = await undoChainOf(operationId)
  return { status: chain ? 'already_undone' : 'supported', ...facts, ...chain, handlerId: consensus.handlerId }
}

/** Per-seq support·processing state — the list-view companion (buttons are not execution guarantees;
 * what really runs is decided by preview and execution). The shared gates gate the ANSWER: origin-read
 * rights, then — for a supported consensus — the DECLARED compensation command's access check and the
 * handler's hook. A denied identity learns nothing about the operation — not its processing state, not its
 * handler, none of its values (that the sequence exists is no secret: sequences are counted). Several rows of one operation are judged once and answer alike. */
export async function undoStatus(
  input: { sourceSeqs: number[] },
  identity: Identity | null,
): Promise<{ ok: true; results: UndoStatusRow[] } | ExecutionRefusal> {
  completeAssembly()
  if (!identity) return unauthenticated('Login required — undo status is not public')
  try {
    const { sourceSeqs } = membersOf(input)
    if (!Array.isArray(sourceSeqs)) throw malformedOption('sourceSeqs', 'an array of ledger sequences', sourceSeqs)
    // the bundle cap is an input contract — over the limit the WHOLE call refuses (fix the input),
    // never a partial answer that quietly drops the tail
    if (sourceSeqs.length > UNDO_STATUS_MAX_SEQS)
      throw new GateError(
        4,
        'schema',
        `sourceSeqs carries ${sourceSeqs.length} entries — at most ${UNDO_STATUS_MAX_SEQS} per call (page the rest)`,
        { code: 'gate.schema_invalid' },
      )
    const seqs = Array.from(sourceSeqs, sourceSeqOf) // Array.from also visits the holes of a sparse list
    const cap = capability()
    const judgeAll = () => withReadSnapshot(async () => {
      const out: UndoStatusRow[] = []
      const judged = new Map<string, Omit<UndoStatusRow, 'sourceSeq'>>()
      for (const sourceSeq of seqs) {
        const resolved = await resolveSource(cap, sourceSeq)
        if (!resolved) {
          out.push({ sourceSeq, status: 'not_found' })
          continue
        }
        const { source, operationId } = resolved
        const status = judged.get(operationId) ?? (await operationStatusOf(source, operationId, identity))
        judged.set(operationId, status)
        out.push({ sourceSeq, ...status })
      }
      return out
    })
    return { ok: true, results: await atEntry({ command: 'undo.status' }, judgeAll) }
  } catch (err) {
    return refusalShapeOf(toGateError(err, 8, 'execute', 'undo.status'))
  }
}

// ===== execution =====

/** Execute one undo — the write path. Order of checks inside the transaction is fixed (the handover
 * contract): identity·permission recheck → plan re-derivation → plan hash → loss confirmation → the
 * one-compensation guard → the compensation through the full gate pipeline → atomic commit of events·
 * linkage·idempotency·audit. */
export async function executeUndo(
  input: { sourceSeq: number; expectedPlanHash: string; acceptLosses?: boolean; requestKey?: string },
  identity: Identity | null,
): Promise<ExecutionResult> {
  completeAssembly()
  if (!identity) return unauthenticated('Login required — undo execution is not public')
  return atEntry({ command: UNDO_COMMAND }, () => undoThroughGate(input, identity))
}

async function undoThroughGate(input: Parameters<typeof executeUndo>[0], identity: Identity): Promise<ExecutionResult> {
  let request: ReturnType<typeof undoRequestOf>['request']
  let requestKey: string | undefined
  const lane = new LaneTime()
  try {
    ;({ request, requestKey } = undoRequestOf(input))
  } catch (err) {
    return await refuse(UNDO_COMMAND, identity, input, toGateError(err, 4, 'schema', UNDO_COMMAND))
  }
  // `request` is what the idempotency hash covers and what the audit records — scalars only (the compensation
  // input is masked inside runCommand's audit)

  /** A stored undo leaves only after its rights were re-proved (a fresh READ: a downgraded role or a revoked
   * target never receives the old result), audited like every redelivery */
  const redeliverUndo = async (stored: ExecutionSuccess): Promise<ExecutionSuccess> => {
    await assertUndoReadRights(request.sourceSeq, identity)
    await recordAttempt('replay', UNDO_COMMAND, identity, request)
    return { ...stored, meta: responseMetaOf(undefined, identity) }
  }

  try {
    // Replay probe — a stored success is returned as-is (response-loss retries never re-run a compensation)
    const stored = requestKey ? await replayOrReject(identity, UNDO_COMMAND, requestKey, request) : null
    if (stored) return await redeliverUndo(stored)

    const out = await inWriteTurn(lane, async () => {
      // The account, the delegation AND the assignment scopes as they are now: the read gates and the planner below ask
      // before reauthorize does, and they must not be handed the scopes the request arrived with. The refusals are those
      // of any command
      const current = await judgedIdentityOf(await executingIdentityOf(identity))

      const computed = await computePreview(request.sourceSeq, current)
      const { preview, plan, handler, parsedInput, operationId } = computed
      // A permission refusal answers AS the permission refusal it is — its own stage and code (1~3,
      // e.g. gate.role_denied·gate.delegation_denied·a read-gate code), never re-wrapped as a stage-8
      // execution error. Business blockers (a later change, plan defects) stay stage-8 undo refusals.
      if (computed.permissionRefusal) throw computed.permissionRefusal
      if (preview.status === 'already_undone')
        throw alreadyUndone(request.sourceSeq, preview as UndoChain)
      if (preview.status === 'unavailable' || preview.status === 'blocked') {
        const b = preview.blockers[0]
        throw withIncidentOf(
          new GateError(8, 'execute', `This operation cannot be undone: ${b?.reason ?? 'unavailable'}`, { code: b?.code ?? 'undo.unavailable' }),
          b ?? {},
        )
      }
      if (preview.planHash !== request.expectedPlanHash)
        throw new GateError(8, 'execute', 'The undo plan changed since the preview (state·permission·contract moved) — preview again and confirm the new plan hash', {
          code: 'undo.plan_changed',
          recovery: { action: 'refresh' },
        })
      if (preview.losses.length > 0 && !request.acceptLosses)
        throw new GateError(
          8,
          'execute',
          `The plan reports losses — ${preview.losses.map((l) => l.reason).join('; ')} — resend the same plan with acceptLosses:true to confirm them`,
          { code: 'undo.confirmation_required' },
        )
      // Past the guards a compensation exists — narrow the optional internals for the pipeline below
      if (!plan || !handler || parsedInput === undefined)
        throw new GateError(8, 'execute', 'No compensation plan to execute', { code: 'undo.plan_invalid' })

      // The compensation passes the FULL gate pipeline, inside this transaction — same checks as any
      // write, no bypass lane, no nested transaction (runCommand is the shared transaction-internal
      // core). The static checks (schema·delegation·role·policy) are NOT repeated here: computePreview
      // ran them on the same input against the same identity inside this same transaction moments
      // earlier, and nothing between then and here mutates anything (the hash·loss guards are pure), so
      // a repeat would answer identically — its parsed output is threaded through ComputedPlan instead.
      // validateDynamic IS repeated: what it answers (where the transition may end) is what runCommand holds
      // the run to, and it belongs to the REAUTHORIZED identity.
      const def = lookupCommand(plan.command)!
      const reauthed = await reauthorize(def, plan.command, parsedInput, current)
      const promised = await validateDynamic(def, parsedInput, reauthed)
      // One success record that traces the whole attempt: the compensation command, its masked input,
      // and the undo linkage back to the source operation
      const r = await runCommand(
        def,
        def.name,
        parsedInput,
        plan.input,
        reauthed,
        operationOf(def, { undo: { sourceOperationId: operationId, sourceSeq: request.sourceSeq, handlerVersion: handler.version } }),
        promised,
        () => ({ undo: { sourceSeq: request.sourceSeq, operationId, handlerId: handler.id }, ...lane.recorded() }),
      )
      // A successful compensation proves itself through its ledger events — the one-compensation guard
      // and undo status read that linkage. Zero events would leave an unprovable "success" (repeatable
      // with a fresh key), so a no-op compensation is refused whole; nothing commits.
      if (r.eventTypes.length === 0)
        throw new GateError(8, 'execute', 'The compensation command wrote no events — an undo success must leave ledger linkage, so a no-op compensation is refused', {
          code: 'undo.plan_invalid',
        })
      if (requestKey)
        await storeIdempotency(current, UNDO_COMMAND, requestKey, request, storableResultOf(def, r.result), r.eventTypes, producerOf(def.name, def, reauthed.role, parsedInput), r.operation)
      return { ...r, commandName: def.name }
    })

    // The compensation's own operation pointer rides on the success — undoing an undo (compensating the
    // compensation) starts from it, with no ledger search
    return {
      ok: true,
      result: out.result,
      events: out.eventTypes,
      ...(out.operation ? { operation: out.operation } : {}),
      meta: responseMetaOf(out.commandName, identity),
    }
  } catch (err) {
    if (turnNeverCame(err)) return await refuse(UNDO_COMMAND, identity, request, err)
    const settled = requestKey ? await settleConcurrentRetry(identity, UNDO_COMMAND, requestKey, request) : null
    if (settled?.ok) {
      try {
        return await redeliverUndo(settled)
      } catch (rightsErr) {
        return await refuse(UNDO_COMMAND, identity, request, toGateError(rightsErr, 8, 'execute', UNDO_COMMAND), { lane })
      }
    }
    if (settled) {
      await auditSettled(UNDO_COMMAND, identity, request, settled, lane)
      return settled
    }
    return await refuse(UNDO_COMMAND, identity, request, toGateError(err, 8, 'execute', UNDO_COMMAND), { lane })
  }
}
