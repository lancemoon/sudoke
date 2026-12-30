/**
 * The write kernel (gatekeeper) — the single path every write passes through.
 * 1 identify 2 delegation 3 policy 4 schema (static) 5 preconditions 6 invariants 7 transitions (dynamic, just before execution) 8 execute 9 audit.
 * Refusals are first-class results: the stage and reason are recorded (beside the ledger, attempts.ts) — early refusals such as
 * unregistered commands are no exception. Common options: requestKey (idempotent replay — decided before business
 * checks), dryRun (validation only).
 *
 * This module holds the two ENTRY POINTS and their check sequence — the order of checks, replay, transaction
 * and execution reads here, top to bottom. What each step does lives beside it: gate-checks (stages 2~7,
 * protocol options, the contract), redelivery (stored results and their rights), idempotency (the stored rows
 * and concurrent-retry settlement), execution-core (stages 8~9 inside the transaction), gate-audit (audit
 * records and the single refusal exit), gate-results (the response vocabulary).
 */
import { randomUUID } from 'node:crypto'
import { completeAssembly } from './assembly.js'
import { responseMetaOf } from './catalog.js'
import { operationOf, runCommand, type CommandRun } from './execution-core.js'
import { auditSettled, refuse, recordAttempt } from './gate-audit.js'
import { checkContract, quickPermissionCheck, reauthorize, validateDynamic, validateStatic } from './gate-checks.js'
import { toGateError, type ExecutionResult } from './gate-results.js'
import { batchProducerOf, producerOf, replayOrReject, settleConcurrentRetry, storableResultOf, storeIdempotency } from './idempotency.js'
import { asHooks } from './hook-mark.js'
import { BATCH_MAX_ITEMS_CEILING, batchMaxItems } from './options.js'
import { redeliver, redeliverBatch } from './redelivery.js'
import { lookupCommand } from './registry.js'
import { dryRunAsked, hashBodyOf, requestKeyOf, splitBatchItem, splitRequest } from './request-options.js'
import { atEntry } from './table-check.js'
import { inWriteTurn, LaneTime, turnNeverCame } from './write-turn.js'
import { GateError, type CommandDefinition, type Identity } from './types.js'

/** One command through the gate */
export async function executeCommand(name: string, rawInput: unknown, identity: Identity): Promise<ExecutionResult> {
  completeAssembly()
  return atEntry({ command: name }, () => commandThroughGate(name, rawInput, identity))
}

async function commandThroughGate(name: string, rawInput: unknown, identity: Identity): Promise<ExecutionResult> {
  const lane = new LaneTime()
  try {
    const { requestKey, dryRun, contract, contractMalformed, body } = splitRequest(rawInput)
    const hashValue = hashBodyOf(body, contract)
    const def = lookupCommand(name)
    if (!def) {
      // a resend for a REMOVED command: when the stored provenance (same subject, same requestKey, same hashed
      // request) says this caller already succeeded, the stored result may still be returned
      const stored = requestKey && !dryRun ? await replayOrReject(identity, name, requestKey, hashValue) : null
      if (stored) return await redeliver(name, identity, rawInput, stored)
      throw new GateError(0, 'registry', `Unknown command: ${name}`, { code: 'gate.unknown_command' })
    }

    // the replay probe precedes the schema·contract checks: a stored success is returned even
    // when today's schema or contract would refuse the resent input (the result already exists;
    // re-validating it against today's contract adds false negatives, never safety). The stored row is
    // found FIRST — judging the resent raw input through TODAY'S targetOf would refuse legitimate
    // redeliveries whose input field names moved (the recorded rights material is the verdict, never a
    // re-extraction from the past input). A MISS is a NEW request — the current definition judges
    // everything from here.
    if (requestKey && !dryRun && contract) {
      const stored = await replayOrReject(identity, name, requestKey, hashValue)
      if (stored) return await redeliver(name, identity, rawInput, stored)
    }

    // permissions come before the contract, with a requestKey and without: who may not run the command is not told which
    // contract is current
    await quickPermissionCheck(def, name, body, identity)

    // the contract the call was built against must be declared and current BEFORE the business
    // schema judges the input: a caller working from a stale contract is told to re-learn the contract,
    // not lectured on schema details of fields they have never seen
    checkContract(def, contract, contractMalformed)

    const input = await validateStatic(def, name, body, identity)

    // Idempotent replay — decided before business checks so a state-changed retry (e.g. version conflict) never
    // overwrites the original success. The first probe missed, but a concurrent request may have stored this key
    // while the static checks were awaiting: a hit here is a redelivery like any other (review F1).
    if (requestKey && !dryRun) {
      const stored = await replayOrReject(identity, name, requestKey, hashValue)
      if (stored) return await redeliver(name, identity, rawInput, stored)
    }

    // dry-run — side-effect-free validation. Runs dynamic checks up to (and including) the execution-time permission recheck.
    // A failed dry-run record does NOT change the result (the validation passed and wrote nothing):
    // the loss is diagnosed on stderr by the shared recording helper.
    if (dryRun) {
      const current = await reauthorize(def, name, input, identity)
      await validateDynamic(def, input, current)
      await recordAttempt('dry-run', name, identity, rawInput)
      return { ok: true, dryRun: true, result: { validated: true, note: 'stages 1-7 passed — stage 8 (execute) was not run' } }
    }

    // 8~9 execution + audit — permissions (2~3) are re-checked against current state just before execution
    // (refused when role·delegation·scope changed after the request), and events·projections·idempotency·audit
    // are handled atomically in one write-lock transaction (the physical layer takes the write lock up front —
    // see the capability contract on the storage port). Each execution is one operation: every event it
    // appends carries the operation envelope when the engine supports it.
    let out: CommandRun
    try {
      out = await inWriteTurn(lane, async () => {
        const current = await reauthorize(def, name, input, identity)
        const promised = await validateDynamic(def, input, current)
        const r = await runCommand(def, name, input, rawInput, current, operationOf(def), promised, () => lane.recorded())
        // the operation pointer travels with the stored result, so a resend answers the SAME pointer
        if (requestKey)
          await storeIdempotency(identity, name, requestKey, hashValue, storableResultOf(def, r.result), r.eventTypes, producerOf(name, def, current.role, input), r.operation)
        return r
      })
    } catch (err) {
      if (turnNeverCame(err)) throw err
      // concurrent retry — if another process committed first with the same key, the stored result is returned
      const settled = requestKey ? await settleConcurrentRetry(identity, name, requestKey, hashValue) : null
      if (!settled) throw toGateError(err, 8, 'execute', name)
      if (settled.ok) return await redeliver(name, identity, rawInput, settled)
      await auditSettled(name, identity, rawInput, settled, lane)
      return settled
    }

    // the operation pointer rides beside the events — the caller's immediate-undo anchor (undo's
    // sourceSeq), so no surface ever searches the ledger for the seq it just wrote
    return { ok: true, result: out.result, events: out.eventTypes, ...(out.operation ? { operation: out.operation } : {}), meta: responseMetaOf(name, identity) }
  } catch (err) {
    // A failure here includes a failed success-audit insert — the transaction already rolled the command back
    return await refuse(name, identity, rawInput, toGateError(err, 8, 'execute', name), { lane })
  }
}

/**
 * Batch execution — after all static checks (1~4) pass, 'permission recheck → dynamic checks → execution'
 * repeats per command just before it executes, inside one transaction (an earlier command's changes are reflected
 * in later commands' permission·state checks). A single refusal rolls the whole batch back and only the refusal
 * record remains. A requestKey identifying the whole batch is also supported. Batch items carry no protocol
 * options (requestKey·dryRun) — those are refused clearly (gate.option_not_supported).
 */
export async function executeBatch(
  items: { name: string; input?: unknown }[],
  identity: Identity,
  requestKey?: string,
  dryRun?: boolean,
): Promise<ExecutionResult> {
  completeAssembly()
  return atEntry({ command: 'batch' }, () => batchThroughGate(items, identity, requestKey, dryRun))
}

async function batchThroughGate(items: { name: string; input?: unknown }[], identity: Identity, requestKey?: string, dryRun?: boolean): Promise<ExecutionResult> {
  const lane = new LaneTime()
  const refuseBatch = (err: GateError) => refuse('batch', identity, items, err, { lane })
  const refuseItem = (index: number, err: GateError) => refuse('batch', identity, items, err, { lane, index, prefix: `#${index} ${items[index]?.name ?? ''}: ` })

  // Unsupported option — dry-run is for single commands; a batch is atomic execution
  if (dryRunAsked(dryRun))
    return await refuseBatch(
      new GateError(4, 'schema', 'dryRun is not supported for batches — dry-run each command individually, or send the batch without it', {
        code: 'gate.option_not_supported',
      }),
    )

  const itemCountRefusal = () => new GateError(4, 'schema', `commands must be an array of 1 to ${batchMaxItems()} items`, { code: 'gate.schema_invalid' })
  // Past the ceiling no stored batch can exist, so the count is refused before the replay probe. The
  // app's own (lower) limit judges NEW batches only, after the probe — lowering it never takes away the
  // stored result of a batch that already succeeded.
  if (!Array.isArray(items) || items.length === 0 || items.length > BATCH_MAX_ITEMS_CEILING) return await refuseBatch(itemCountRefusal())
  let batchRequestKey: string | undefined
  try {
    batchRequestKey = requestKeyOf(requestKey)
  } catch (err) {
    return await refuseBatch(toGateError(err, 4, 'schema', 'batch'))
  }

  /** The replay probe — null when this key is new; otherwise the redelivery or the key-conflict refusal */
  const probe = async (): Promise<ExecutionResult | null> => {
    if (!batchRequestKey) return null
    try {
      const stored = await replayOrReject(identity, 'batch', batchRequestKey, items)
      return stored && (await redeliverBatch(items, identity, stored))
    } catch (err) {
      return await refuseBatch(toGateError(err, 8, 'execute', 'batch'))
    }
  }

  // the batch replay probe precedes the per-item checks, on the same principle as the single
  // command: a stored batch success is returned even when today's item schemas/contracts would refuse.
  // The stored row is found FIRST (today's targetOf never re-extracts targets from resent raw items —
  // the recorded per-item material is the verdict). A MISS falls through to the current definitions'
  // full checks below.
  const replayed = await probe()
  if (replayed) return replayed

  if (items.length > batchMaxItems()) return await refuseBatch(itemCountRefusal())

  const validated: { def: CommandDefinition<any>; name: string; input: any; rawInput: unknown }[] = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i] ?? {}
    const def = lookupCommand(it.name)
    if (!def) return await refuseItem(i, new GateError(0, 'registry', `Unknown command: ${it.name}`, { code: 'gate.unknown_command' }))
    // Request options are batch-level, not item-level — an item carrying one is a clear refusal, never
    // silent execution. (contract is the exception: every item CARRIES a contract — it is
    // checked per item below; the batch requestKey hash covers the items as sent, contract included.)
    const { unsupported, contract, contractMalformed, body } = splitBatchItem(it.input ?? {})
    if (unsupported)
      return await refuseItem(
        i,
        new GateError(
          4,
          'schema',
          `Protocol option '${unsupported}' is not supported inside a batch item — identify the whole batch with the top-level requestKey, and dry-run each command individually`,
          { code: 'gate.option_not_supported' },
        ),
      )
    try {
      // permissions, then the caller's contract view, then the business schema — the same order as single
      // commands, item by item (a stale-contract caller is told to re-learn the contract, not lectured on fields
      // they have never seen)
      await asHooks({ command: it.name }, () => quickPermissionCheck(def, it.name, body, identity))
      checkContract(def, contract, contractMalformed)
      const input = await asHooks({ command: it.name }, () => validateStatic(def, it.name, body, identity))
      validated.push({ def, name: it.name, input, rawInput: it.input })
    } catch (err) {
      return await refuseItem(i, toGateError(err, 8, 'execute', it.name))
    }
  }

  // a concurrent batch may have stored this key while the per-item validation was awaiting — the hit is a
  // redelivery, judged exactly as on the first probe
  const raced = await probe()
  if (raced) return raced

  // One write-lock transaction for the whole batch (the BEGIN and lock waits follow the storage port's
  // capability contract — see the single-command note above). The wait for the turn is inside
  // the try, so a turn that did not come also returns the canonical refusal·audit. Every item is
  // its own operation (its own operationId) grouped under one batchId — undo compensates items, not batches.
  let failedIndex: number | undefined
  try {
    const results = await inWriteTurn(lane, async () => {
      const rs = []
      const batchId = 'batch_' + randomUUID()
      for (const [i, v] of validated.entries()) {
        failedIndex = i // cleared below — still set when this item throws, so the refusal names it
        // no audit is the batch's own: the time in the lane is one for all of it, and stands on the last item's
        const r = await asHooks({ command: v.name }, async () => {
          const current = await reauthorize(v.def, v.name, v.input, identity) // execution-time permissions — earlier command scope changes are caught here
          const promised = await validateDynamic(v.def, v.input, current) // current-state checks just before execution
          return runCommand(v.def, v.name, v.input, v.rawInput, current, operationOf(v.def, { batchId }), promised, () => (i === validated.length - 1 ? { ...lane.recorded(), batchItems: validated.length } : {}))
        })
        // each item is its own operation — its pointer answers beside its own result (no batch-level
        // operation exists: batch undo stays item-unit)
        rs.push({ name: v.name, ok: true, result: r.result, events: r.eventTypes, ...(r.operation ? { operation: r.operation } : {}) })
        failedIndex = undefined
      }
      if (batchRequestKey)
        // like the operation, what is left out of a result is said at the item
        await storeIdempotency(identity, 'batch', batchRequestKey, items, { result: { results: rs.map((r, i) => ({ ...r, ...storableResultOf(validated[i].def, r.result) })) } }, rs.flatMap((r) => r.events), batchProducerOf(validated, identity.role))
      return rs
    })
    return { ok: true, results, meta: responseMetaOf(undefined, identity) }
  } catch (err) {
    if (turnNeverCame(err)) return await refuseBatch(err)
    // A failure here includes a failed success-audit insert — the transaction already rolled the whole batch back
    // concurrent retry — if another process committed first with the same key, the stored result is returned
    const settled = batchRequestKey ? await settleConcurrentRetry(identity, 'batch', batchRequestKey, items) : null
    if (settled?.ok) return await redeliverBatch(items, identity, settled)
    if (settled) {
      await auditSettled('batch', identity, items, settled, lane)
      return { ...settled, ...(failedIndex === undefined ? {} : { index: failedIndex }) }
    }
    const refusal = toGateError(err, 8, 'execute', failedIndex === undefined ? 'batch' : items[failedIndex].name)
    return failedIndex === undefined ? await refuseBatch(refusal) : await refuseItem(failedIndex, refusal)
  }
}
