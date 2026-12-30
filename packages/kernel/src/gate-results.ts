/**
 * The gate's response vocabulary — the success/refusal result shapes and the error→refusal
 * mapping every gate path speaks. Refusals are first-class results: the code·recovery contract
 * is assembled in exactly one place (refusalMeta), so audit rows and responses can never drift.
 *
 * Internal module, with two exceptions: index.ts hands out the result types, and refusalShapeOf and toGateError as
 * surface tools.
 */
import { idleRefusal } from './idle-end.js'
import { recordIncident, withCause } from './incidents.js'
import { errorCodeOf } from './registry.js'
import { GateError } from './types.js'
import { notPreparedRefusal } from './unprepared.js'
import type { ContractResponseMeta, RecoveryHint } from './types.js'

/** Success shape — the result·events of execution, with the replayed/dry-run markers */
export interface ExecutionSuccess {
  ok: true
  result?: unknown
  events?: string[]
  /** dryRun:true request — passed validation (1~7) but execution (8) was skipped */
  dryRun?: boolean
  /** Same requestKey resent — the stored result was returned as-is */
  replayed?: boolean
  /** Batch execution — per-command results; each item that wrote events carries its own `operation`
   * (batch items are separate operations — there is no batch-level operation) */
  results?: unknown[]
  /** Current contract revisions — see ContractResponseMeta */
  meta?: ContractResponseMeta
  /** The contract that PRODUCED a replayed result — distinguished from `meta` (what is true now).
   * Old idempotency rows that predate producer tracking answer { unknown: true } */
  producedBy?: { commandName?: string; commandVersion?: string; commandRevision?: string; protocolVersion?: string } | { unknown: true }
  /** The operation this write recorded — present only when at least one event was written (an
   * event-free success and a dry-run carry none). `operation.seq` is the operation's FIRST ledger
   * sequence: pass it as sourceSeq to undo status·preview·execute. Never search the ledger for the
   * seq of a write you just made. Stored results replayed by requestKey answer the SAME pointer;
   * idempotency rows stored before this field answer without one */
  operation?: { id: string; seq: number }
  /** On a replayed result: the places where a field is missing, because the command's output marks it as secret or because its content was
   * erased since —
   * `['temporaryCode', 'sheets[].code']`, or `['(root)']` for the whole result. The first answer had them. In a batch each
   * item of `results` carries its own */
  omitted?: string[]
}

/** Refusal shape — a first-class result; the code·recovery contract is always machine-usable */
export interface ExecutionRefusal {
  ok: false
  stage: number
  stageName: string
  reason: string
  /** Stable error code — stays stable even as the sentence (reason) changes. An identifier of the registry (errorCodes) */
  code?: string
  /** Next-step guidance — an action classification (refresh·fix_input·reauthenticate·retry·stop) plus an optional query */
  recovery?: RecoveryHint
  /** Marks a warning refusal that can be overridden with a force:true retry */
  canForce?: boolean
  /** Which command (index) failed in a batch */
  index?: number
  /** The refusal stands for an unexpected error: quote this number to whoever runs the app. The audit row and one
   * line on the standard error carry the same one */
  incident?: string
  /** The unexpected error itself, for code in the same process — NOT enumerable, so JSON and spreads never carry it.
   * Its text may hold connection strings and row values: log it where that is acceptable, never answer with it */
  readonly cause?: unknown
}

/** One attempt's outcome — success and refusal are the two shapes every surface distinguishes by ok */
export type ExecutionResult = ExecutionSuccess | ExecutionRefusal

/** Common fallback codes for what an app hook throws without a registered code — a refusal without a code
 * breaks the machine-usable contract, so every refusal carries one (the domain-declared code remains the
 * good path) */
const STAGE_FALLBACK_CODES: Record<number, string> = {
  3: 'policy.denied',
  5: 'gate.precondition_error',
  6: 'gate.invariant_error',
  8: 'gate.execution_failed',
}

/** What the caller is told when something unexpected was thrown. Fixed on purpose: the thrown text is not the
 * domain's word to the caller (incidents.ts) */
const SEE_INCIDENT = 'The operator finds the details under this incident number'
const UNEXPECTED_REASONS: Record<string, string> = {
  'policy.denied': `Whether you may read this could not be judged because of an unexpected error, so it stays closed. ${SEE_INCIDENT}`,
  'gate.precondition_error': `An unexpected error stopped the precondition check. ${SEE_INCIDENT}`,
  'gate.invariant_error': `An unexpected error stopped the check of this command's rules. ${SEE_INCIDENT}`,
  'gate.execution_failed': `An unexpected error stopped the request. ${SEE_INCIDENT}`,
  'query.execution_failed': `An unexpected error stopped the query. ${SEE_INCIDENT}`,
  'query.params_invalid': `An unexpected error stopped the reading of the parameters. ${SEE_INCIDENT}`,
}

/** The reason and the incident number of an unexpected error — recorded on the standard error by this call, so it is
 * made once per error, where the error becomes a refusal */
export const unexpected = (err: unknown, about: { refusal: string; stage: number; command?: string; query?: string }) => ({
  reason: UNEXPECTED_REASONS[about.refusal],
  incident: recordIncident(err, about),
})

/** Maps anything thrown to a refusal; refusalShapeOf turns it into the answer. An unexpected error is recorded on the
 * standard error by this call, under the incident number the answer carries, so call it once per error. It writes no
 * audit record: only what passes the gate has one.
 *
 * `stage` names where a HOOK was asked (3 a read hook, 5 a precondition,
 * 6 an invariant); everything the kernel does itself — reading accounts, stored results, the app policy's
 * answer — passes 8: a storage failure there is an execution failure, never a verdict about permissions.
 * A GateError keeps its own stage either way. A sentence travels only with a code beside it: a coded GateError
 * is what the domain says to the caller, anything else is an unexpected error and its text stays inside.
 * A database that is not prepared for this version has a refusal of its own, stage 8 wherever it was met (unprepared.ts), and so has a
 * write the engine ended because it idled in its turn (idle-end.ts).
 * `stageName` counts only for a stage number outside STAGE_NAMES. `command` names what was running, for the operator:
 * a command, or a word of the surface's own such as 'rest.contract'. */
export const toGateError = (err: unknown, stage: number, stageName: string, command: string): GateError => {
  const code = STAGE_FALLBACK_CODES[stage] ?? 'gate.execution_failed'
  if (err instanceof GateError) {
    if (err.code) return err
    // a read hook that says no without naming a code has still said no
    if (code === 'policy.denied') return new GateError(err.stage, err.stageName, err.message, { code, recovery: err.recovery })
  }
  const named = notPreparedRefusal(err) ?? idleRefusal(err)
  if (named) return named
  const at = err instanceof GateError ? err : { stage, stageName, recovery: undefined }
  const { reason, incident } = unexpected(err, { refusal: code, stage: at.stage, command })
  return withCause(Object.assign(new GateError(at.stage, at.stageName, reason, { code, recovery: at.recovery }), { incident }), err)
}

/** Hands the incident of one refusal to another that is built from it (a prefix, an undo blocker) */
export const withIncidentOf = (refusal: GateError, from: { incident?: string; cause?: unknown }): GateError =>
  from.incident === undefined ? refusal : withCause(Object.assign(refusal, { incident: from.incident }), from.cause)

/** Assembles the machine-usable contract of a refusal — merges the error-code definition (recovery action·force-ability)
 * with throw-site hints (query). An unregistered code is still carried; recovery·canForce stay empty (the audit leaves an unregistered trace). */
export function refusalMeta(err: GateError): Pick<ExecutionRefusal, 'code' | 'recovery' | 'canForce' | 'incident'> {
  const def = err.code ? errorCodeOf(err.code) : undefined
  const action = err.recovery?.action ?? def?.recovery
  const query = err.recovery?.query
  const recovery: RecoveryHint | undefined = action || query ? { ...(action ? { action } : {}), ...(query ? { query } : {}) } : undefined
  return {
    ...(err.code ? { code: err.code } : {}),
    ...(recovery ? { recovery } : {}),
    ...(def?.canForce ? { canForce: true } : {}),
    ...(err.incident !== undefined ? { incident: err.incident } : {}),
  }
}

/** Copies a refusal with a reason prefix — audit and response carry the same sentence stating which batch item failed.
 * The error code·recovery hints and the incident are copied too (the machine-usable contract survives the prefix). */
export const withPrefix = (refusal: GateError, prefix: string) =>
  prefix
    ? withIncidentOf(new GateError(refusal.stage, refusal.stageName, `${prefix}${refusal.message}`, { code: refusal.code, recovery: refusal.recovery }), refusal)
    : refusal

/** The refusal response shape of a GateError (code·recovery·force-ability assembled) — the one place a refusal
 * becomes an answer: JSON-ready, with the recovery its code is registered with. `index` marks the batch item that
 * failed. The cause of an unexpected error is on it for code in the same process, not enumerable */
export function refusalShapeOf(err: GateError, index?: number): ExecutionRefusal {
  const shape = { ok: false as const, ...(index === undefined ? {} : { index }), stage: err.stage, stageName: err.stageName, reason: err.message, ...refusalMeta(err) }
  return err.incident === undefined ? shape : withCause(shape, err.cause)
}
