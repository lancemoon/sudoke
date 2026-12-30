/**
 * The execution core — what actually runs inside the caller's write transaction: the ledger
 * append (with the operation envelope) and the one command pipeline (execute → output contract →
 * events → projections → the promised status → in-transaction success audit). Single commands, batch items and undo
 * compensations all pass through here — there is no bypass lane. Always called inside a
 * transaction opened by the gate entry points.
 *
 * Internal module: not exported through index.ts (no public unchecked execution).
 */
import { randomUUID } from 'node:crypto'
import { commandRevisionOf } from './catalog.js'
import { issueText } from './contract-marks.js'
import { recordSuccess } from './gate-audit.js'
import { assertTransitionHappened, type TransitionPromise } from './gate-checks.js'
import { withKernelWork } from './kernel-work.js'
import { DEFAULT_EVENT_VERSION } from './operation-meta.js'
import { applyDomainEvent } from './projections.js'
import { eventContractOf, eventVersionOf } from './registry.js'
import { storageOf } from './storage.js'
import { checkedHook } from './table-check.js'
import { GateError } from './types.js'
import type { CommandDefinition, DomainEvent, EventOperationMeta, Identity } from './types.js'

/** Ledger append (domain event) — gate-internal only, never exported: there is no public API for writing
 * the ledger, so events reach it only through command execution. The format contract is checked here:
 * unregistered types and violations are never written (exception → stage-8 refusal·rollback). A read
 * does not check: what was recorded in an older version is translated (event-translations.ts), and the contract is the
 * source of truth for what is written *now*. What is recorded is the RESULT of the contract — declared fields, defaults and transforms
 * applied — never the object the command built: a stray field that got in
 * (a token, a whole row) would stay in the ledger, unknown to every contract. The operation context, when present and the engine carries the operation-ledger
 * capability, rides beside the payload as the kernel-written envelope. */
async function appendEvent(e: DomainEvent, op?: OperationContext): Promise<{ seq: number; ts: string; eventVersion?: number; recorded: DomainEvent }> {
  const contract = eventContractOf(e.type)
  if (!contract)
    throw new GateError(8, 'execute', `No event contract registered for type: ${e.type} — register it with registerEventContracts`, {
      code: 'gate.event_contract_violation',
    })
  const checked = contract.safeParse(e.payload)
  if (!checked.success)
    throw new GateError(
      8,
      'execute',
      `Event violates its format contract: ${e.type} — ${issueText(contract, checked.error)}`,
      { code: 'gate.event_contract_violation' },
    )
  const recorded: DomainEvent = { ...e, payload: JSON.parse(JSON.stringify(checked.data)) }
  const ts = new Date().toISOString()
  const capability = storageOf().operationLedger
  let seq: number
  let eventVersion: number | undefined
  if (op && capability) {
    eventVersion = eventVersionOf(e.type)
    const meta: EventOperationMeta = {
      operationId: op.operationId,
      ...(op.batchId ? { batchId: op.batchId } : {}),
      commandName: op.commandName,
      ...(op.commandVersion ? { commandVersion: op.commandVersion } : {}),
      ...(op.commandRevision ? { commandRevision: op.commandRevision } : {}),
      ...(eventVersion !== undefined ? { eventVersion } : {}),
      ...(op.undo ? { undoOfOperationId: op.undo.sourceOperationId, undoSourceSeq: op.undo.sourceSeq, undoHandlerVersion: op.undo.handlerVersion } : {}),
      ...(op.policyTarget !== undefined ? { policyTarget: op.policyTarget } : {}),
    }
    seq = await capability.appendDomainRowWithMeta(recorded, ts, meta)
  } else {
    seq = await storageOf().appendDomainRow(recorded, ts)
  }
  return { seq, ts, recorded, ...(eventVersion !== undefined ? { eventVersion } : {}) }
}

/** The operation context one command run carries onto its events — the envelope the operation-ledger
 * engines persist beside the payload. Shared by single commands, batch items (each its own operation,
 * grouped by batchId) and undo compensations (the undo fields link back to the source operation). */
export interface OperationContext {
  operationId: string
  batchId?: string
  commandName: string
  commandVersion?: string
  commandRevision?: string
  undo?: { sourceOperationId: string; sourceSeq: number; handlerVersion: string }
  /** the normalized policy target this execution was authorized against — stamped by runCommand */
  policyTarget?: string
}

/** The operation one command run writes as — a fresh id and the producing contract, plus the batch it
 * belongs to or the operation it compensates */
export const operationOf = (def: CommandDefinition<any>, extra: Pick<OperationContext, 'batchId' | 'undo'> = {}): OperationContext => {
  const commandRevision = commandRevisionOf(def.name)
  return {
    operationId: 'op_' + randomUUID(),
    commandName: def.name,
    ...(def.version ? { commandVersion: def.version } : {}),
    ...(commandRevision ? { commandRevision } : {}),
    ...extra,
  }
}

/** What one command run produced — the result, the written event types, and the operation pointer:
 * present ONLY when at least one event was written (an event-free success and a dry-run carry none).
 * `seq` is the operation's FIRST ledger sequence — the anchor a caller passes as undo's sourceSeq. */
export interface CommandRun {
  result: unknown
  eventTypes: string[]
  operation?: { id: string; seq: number }
}

/** Command execution (event append + projection apply + audit) — always called inside a transaction.
 * Exported for undo.ts (the compensation runs the same pipeline — there is no bypass lane), never
 * through index.ts (no public unchecked execution). */
export async function runCommand(
  def: CommandDefinition<any>,
  name: string,
  input: any,
  rawInput: unknown,
  identity: Identity,
  op: OperationContext,
  /** what validateDynamic answered for this input */
  promised: TransitionPromise | undefined,
  /** what the success audit says besides, asked for when it is written */
  auditExtra: () => Record<string, unknown>,
) {
  const { out: { events, result }, done } = await checkedHook(() => withKernelWork(op.operationId, () => def.execute(input, identity)))
  // Output contract — the result shape is checked before commit (the same place as the event contract).
  // A violation is a stage-8 refusal with a full rollback.
  const checked = def.output.safeParse(result)
  if (!checked.success)
    throw new GateError(
      8,
      'execute',
      `Command output violates its contract: ${name} — ${issueText(def.output, checked.error)}`,
      { code: 'gate.output_contract_violation' },
    )
  const eventTypes: string[] = []
  // The operation pointer this run answers with — set from the FIRST appended event's seq (undo
  // resolves any seq of an operation to the whole, so the first seq alone identifies it). Engines
  // without the operation-ledger capability return a seq too — the pointer needs no envelope.
  let operation: { id: string; seq: number } | undefined
  // the normalized policy target this execution was authorized against — recorded on the envelope so
  // later rights checks read the material instead of guessing it from aggregate ids or field names
  const policyTarget = def.scope !== 'none' ? def.targetOf?.(input as never) : undefined
  for (const e of events) {
    // Replay and live produce the same state (I3): the timestamp is fixed once for storage and projection, the
    // format version is resolved the way replay resolves it, and the rule receives the payload AS RECORDED —
    // plain JSON, where a Date is its text and an undefined member does not exist — never the richer object
    // the command happened to build
    const { seq, ts, eventVersion, recorded } = await appendEvent(e, { ...op, ...(policyTarget !== undefined ? { policyTarget } : {}) })
    if (!operation) operation = { id: op.operationId, seq }
    await applyDomainEvent(recorded, { seq, ts, eventVersion: eventVersion ?? DEFAULT_EVENT_VERSION })
    eventTypes.push(e.type)
  }
  if (promised) await assertTransitionHappened(def, input, result, promised)
  // The success audit is part of the business transaction — a failed insert propagates and rolls the whole
  // command back (stage-8 refusal). It is the one record of an attempt that is in the ledger. It names the operation, so that
  // the record belonging to an event can be found, and the one of an erasure from the note on a row.
  await recordSuccess(name, identity, rawInput, { ...auditExtra(), ...(operation || done.length > 0 ? { operationId: op.operationId } : {}), ...(done.length > 0 ? { kernelWork: done } : {}) })
  return { result, eventTypes, ...(operation ? { operation } : {}) }
}
