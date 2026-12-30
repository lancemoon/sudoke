/**
 * Recording attempts — one shape for every gate attempt (ok·dry-run·refused·replay) and two places. The SUCCESS audit is a
 * row of the ledger, written inside the business transaction (execution-core), where a failed insert rolls the command
 * back. Everything else is recorded beside the ledger (attempts.ts) after the fact, by a guarded write that never changes
 * the answer. A refusal has a single exit, which makes "a refusal without its record" structurally impossible, and which
 * tells the app's refusal observer.
 *
 * Internal module: not exported through index.ts.
 */
import { z } from 'zod'
import { appendAttempt, type AttemptResult } from './attempts.js'
import { storageEndedIdle } from './idle-end.js'
import { keptOf, ROOT } from './contract-marks.js'
import { maskSecrets } from './ledger.js'
import { tellObserver } from './refusal-observer.js'
import { storageOf } from './storage.js'
import { storageWasBusy, writeAgainIfRolledBack, type LaneTime } from './write-turn.js'
import { errorCodeOf, lookupCommand } from './registry.js'
import { REQUEST_OPTIONS } from './request-options.js'
import { refusalMeta, refusalShapeOf, withIncidentOf, withPrefix } from './gate-results.js'
import type { ExecutionRefusal, ExecutionResult } from './gate-results.js'
import { GateError } from './types.js'
import type { Identity } from './types.js'
import { storageWasNotPrepared, tellNotPrepared } from './unprepared.js'

/** Audit subject — for human access act/del are blanks; for agent access the acting subject is recorded */
const auditSubjectOf = (identity: Identity) => ({
  userId: identity.userId,
  name: identity.name,
  role: identity.role,
  act: identity.act ?? null,
  del: identity.delegation?.id ?? null,
  // the session assurance the request was judged under — recorded only when the surface supplied one
  ...(identity.session?.assurance !== undefined ? { assurance: identity.session.assurance } : {}),
})

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** What an undo request consists of. Its judgment is undo.ts's; this is what a record of it goes by */
const UNDO_REQUEST = z.strictObject({ sourceSeq: z.number(), expectedPlanHash: z.string(), acceptLosses: z.boolean() })
const BATCH_ITEM = ['name', 'input']

/** The part of a record that says what was sent */
export interface RecordedInput {
  /** The input: what the contract of the command declares, without what it marks as secret and without what is named like one.
   * Of a batch the list of its items, each `{ name, input }` with the members below where they apply */
  input?: unknown
  /** The places of the input the contract says nothing about, such as a mistyped field. Their values are not kept */
  undeclaredFields?: string[]
  /** There is no `input`, because there is no contract to say what may be kept of it: the command does not exist, or no longer */
  inputNotKept?: 'no_contract'
}

/** So much of a list that comes from the caller */
const MOST_NAMED = 20
const LONGEST_NAME = 100
const namedIn = (places: readonly string[]): Pick<RecordedInput, 'undeclaredFields'> => {
  if (places.length === 0) return {}
  const named = places.slice(0, MOST_NAMED).map((place) => (place.length > LONGEST_NAME ? `${place.slice(0, LONGEST_NAME)}…` : place))
  return { undeclaredFields: places.length > MOST_NAMED ? [...named, `… ${places.length - MOST_NAMED} more`] : named }
}

/** The input as it is recorded: only what a contract knows, because of anything else nobody can tell whether it is a secret.
 * The items of a batch go by the contracts of their own commands. */
export function recordedInputOf(command: string, rawInput: unknown): RecordedInput {
  const { input, undeclared, inputNotKept } = declaredInputOf(command, rawInput)
  return inputNotKept ? { inputNotKept } : { input: maskSecrets(input), ...namedIn(undeclared) }
}

function declaredInputOf(command: string, rawInput: unknown): Pick<RecordedInput, 'input' | 'inputNotKept'> & { undeclared: string[] } {
  const contract = lookupCommand(command)?.input ?? (command === 'undo' ? UNDO_REQUEST : undefined)
  // what is sent as a batch need not be a list — it is refused, and recorded
  if (command === 'batch' && (!contract || Array.isArray(rawInput))) return { input: Array.isArray(rawInput) ? rawInput.map(recordedItemOf) : recordedItemOf(rawInput), undeclared: [] }
  if (!contract) return { inputNotKept: 'no_contract', undeclared: [] }
  const { value, undeclared } = keptOf(contract, rawInput, 'secret', { keep: REQUEST_OPTIONS, declaredOnly: true })
  return { input: value, undeclared }
}

/** One item of a batch. The places it names begin at the item: `input.<path>`, or a member an item does not have */
function recordedItemOf(item: unknown): unknown {
  if (!isRecord(item)) return { inputNotKept: 'no_contract' }
  const { name } = item
  const isName = name === null || typeof name !== 'object'
  const { undeclared, ...own } = lookupCommand(name as string) ? declaredInputOf(name as string, item['input']) : { inputNotKept: 'no_contract', undeclared: [] }
  const members = Object.keys(item).filter((key) => !BATCH_ITEM.includes(key) || (key === 'name' && !isName))
  return { ...(isName ? { name } : {}), ...own, ...namedIn([...members, ...undeclared.map((place) => (place === ROOT ? 'input' : `input${place.startsWith('[') ? '' : '.'}${place}`))]) }
}

/** The record of one attempt — the common ok·dry-run·refused·replay shape (subject and recorded input included). Refusals also carry the error code·recovery·force-ability
 * and the incident number of an unexpected error
 * — an unregistered code leaves a trace (no double refusal). */
const recordOf = (command: string, identity: Identity, result: 'ok' | AttemptResult, rawInput: unknown, refusal?: GateError) => ({
  command,
  subject: auditSubjectOf(identity),
  result,
  ...recordedInputOf(command, rawInput),
  ...(refusal
    ? {
        stage: refusal.stage,
        stageName: refusal.stageName,
        reason: refusal.message,
        ...refusalMeta(refusal),
        ...(refusal.code && !errorCodeOf(refusal.code) ? { codeUnregistered: true } : {}),
      }
    : {}),
})

/** The success audit — gate-internal only, never exported. `extra` adds tracked context: the undo success carries its
 * source operation (one record a side), and any success how long it held the write lane (write-turn.ts), what the kernel did for it
 * (kernel-work.ts) and the operation it wrote. */
export async function recordSuccess(command: string, identity: Identity, rawInput: unknown, extra: Record<string, unknown>): Promise<void> {
  await storageOf().appendAuditRow(JSON.stringify({ ...recordOf(command, identity, 'ok', rawInput), ...extra }))
}

/** Records a refusal·replay·dry-run — the one guarded helper. The caller's result
 * always wins over the recording: on failure (disk·lock) a single stderr JSON line carries the diagnosis —
 * a stable code, the kind of attempt, the command, the stage, a limited error classification; never the raw
 * input, never the error text (messages may embed input values). stdout is never touched (MCP stdio owns it).
 * The success audit is NOT routed here: it lives inside the business transaction, where a failed insert
 * rolls the command back (stage-8 refusal — I8's split guarantee). Answers the record, if it could be put together. */
export async function recordAttempt(
  kind: AttemptResult,
  command: string,
  identity: Identity,
  rawInput: unknown,
  refusal?: GateError,
  lane?: LaneTime,
): Promise<string | undefined> {
  const ts = new Date().toISOString()
  let record: string | undefined
  const again = async (): Promise<void> => void (await write())
  /** Answers whether it was written */
  const write = async (): Promise<boolean> => {
    try {
      record ??= JSON.stringify({ ...recordOf(command, identity, kind, rawInput, refusal), ...lane?.recorded() })
      await appendAttempt(ts, kind, command, record)
      return true
    } catch (err) {
      // the open transaction takes nothing more and will be rolled back (idle-end.ts): the record is written after it
      if (storageEndedIdle(err) && writeAgainIfRolledBack(again)) return false
      // the request itself may have needed no storage: then this is where the operator learns of it
      if (storageWasNotPrepared(err)) tellNotPrepared(err)
      console.error(
        JSON.stringify({
          code: 'audit.write_failed',
          auditKind: kind,
          command,
          ...(refusal ? { stage: refusal.stage } : {}),
          errorClass: err instanceof Error ? err.constructor.name : typeof err,
          // no turn, or no free connection, in time; or no table to write to: not defects of the app's code
          ...(storageWasBusy(err) ? { errorCode: 'STORAGE_BUSY' } : storageWasNotPrepared(err) ? { errorCode: 'STORAGE_NOT_PREPARED' } : {}),
          ts: new Date().toISOString(),
        }),
      )
      return false
    }
  }
  if (await write()) writeAgainIfRolledBack(again)
  return record
}

/** Records one refusal, tells the observer, and answers the canonical shape */
async function recordRefusal(command: string, identity: Identity, rawInput: unknown, err: GateError, { index, lane }: { index?: number; lane?: LaneTime } = {}): Promise<ExecutionRefusal> {
  const record = await recordAttempt('refused', command, identity, rawInput, err, lane)
  const refusal = refusalShapeOf(err, index)
  await tellObserver(() => {
    const { input, undeclaredFields, inputNotKept }: RecordedInput = record === undefined ? {} : JSON.parse(record)
    return { command, refusal, input, ...(undeclaredFields ? { undeclaredFields } : {}), ...(inputNotKept ? { inputNotKept } : {}), identity }
  })
  return refusal
}

/** Concurrent-retry settlement audit — a settled replay is a redelivery (kind 'replay'), a settled key
 * conflict is a refusal; both are attempts under I8 and never pass silently. */
export async function auditSettled(command: string, identity: Identity, rawInput: unknown, settled: ExecutionResult, lane: LaneTime): Promise<void> {
  if (settled.ok) {
    await recordAttempt('replay', command, identity, rawInput)
    return
  }
  await recordRefusal(
    command,
    identity,
    rawInput,
    withIncidentOf(
      new GateError(settled.stage ?? 8, settled.stageName ?? 'execute', settled.reason ?? 'settled refusal', {
        ...(settled.code ? { code: settled.code } : {}),
        ...(settled.recovery ? { recovery: settled.recovery } : {}),
      }),
      settled,
    ),
    { lane },
  )
}

/** Refusal assembly — the single exit every refusal passes through: the attempt is recorded (masked input,
 * code·recovery carried), the observer is told, and the canonical ExecutionRefusal is
 * built in one place. A batch prefix states which item failed in the audited sentence; index marks it in
 * the response, and `lane` tells how long a request that had its turn to write held it. Routing every refusal through here is what makes 'a refusal without its audit' structurally
 * impossible rather than a matter of discipline at ~10 call sites. */
export async function refuse(
  command: string,
  identity: Identity,
  rawInput: unknown,
  err: GateError,
  opts: { index?: number; prefix?: string; lane?: LaneTime } = {},
): Promise<ExecutionRefusal> {
  const marked = opts.prefix ? withPrefix(err, opts.prefix) : err
  return recordRefusal(command, identity, rawInput, marked, opts)
}
