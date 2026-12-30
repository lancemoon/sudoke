/**
 * Idempotency — the stored·replayed·settled request results: the keyed input hash (domain-
 * separated, canonicalized), the lookup that decides retries before business checks, the
 * concurrent-retry settlement after a rolled-back execution, the store that persists results with
 * their producer material, and the producer/rights records a later redelivery is re-proved on.
 *
 * Internal module: not exported through index.ts.
 */
import { createHmac } from 'node:crypto'
import { storageOf } from './storage.js'
import { canonicalJson } from './canonical.js'
import { commandRevisionOf, PROTOCOL_VERSION } from './catalog.js'
import { acceptedOf, keptOf } from './contract-marks.js'
import { refusalShapeOf, toGateError } from './gate-results.js'
import type { ExecutionResult, ExecutionSuccess } from './gate-results.js'
import { GateError } from './types.js'
import type { CommandDefinition, Identity } from './types.js'

/** Idempotency lookup — retries are decided before business checks (structure 2) */
function findIdempotency(identity: Identity, command: string, requestKey: string) {
  return storageOf().findIdempotency(identity.userId, identity.act ?? '', command, requestKey)
}

/** Idempotency decision — the current hash form only: the stored hash must equal the input's hash, byte
 * for byte. A row whose stored hash is not in the current form (written by an older algorithm, or with
 * an empty hash) never matches — the resend is refused as a key conflict (fail safe) instead of risking a
 * replay of a different request. The replayed result is exempt from the current output contract — the
 * contract is the source of truth for what is written *now* (the same principle as event replay). */
function storedResultOf(hit: { inputHash: string; resultJson: string }, requestKey: string, hashValue: unknown): ExecutionSuccess {
  if (hit.inputHash !== inputHashOf(hashValue))
    throw new GateError(6, 'invariant', `A different request was sent with the same requestKey ('${requestKey}') — use a new key`, {
      code: 'gate.idempotency_key_conflict',
    })
  const stored = JSON.parse(hit.resultJson)
  // The producer contract travels with the stored result — a replay states BOTH what produced it and
  // (via meta at the response site) what is true now. Rows older than producer tracking say unknown.
  // The operation pointer travels the same way: rows stored before it was recorded answer WITHOUT one —
  // it is never re-derived from the ledger (a stored result is returned as it was stored).
  return {
    ok: true,
    result: stored.result,
    events: stored.events,
    replayed: true,
    producedBy: stored.producer ?? { unknown: true },
    ...(stored.operation ? { operation: stored.operation } : {}),
    ...(stored.omitted ? { omitted: stored.omitted } : {}),
  }
}

/** What may be stored of a result: everything but the fields its command's output marks as secret, and those a strict object of it refuses. A
 * result that is stored now passed that contract, so it has none of the second kind; one that was stored under another contract may
 * (content-erasure.ts). A field the output neither declares nor refuses is stored */
export function storablePartOf(def: CommandDefinition<any>, result: unknown): { value: unknown; omitted: string[] } {
  const accepted = acceptedOf(def.output, result)
  const { value, omitted } = keptOf(def.output, accepted.undeclared.length > 0 ? accepted.value : result, 'secret')
  return { value, omitted: [...omitted, ...accepted.undeclared] }
}

/** A result as it is stored: without the fields its command's output marks as secret, whose places `omitted` names. The
 * caller of the first request has them, and nobody after. A result without such a field is stored as it is. */
export function storableResultOf(def: CommandDefinition<any>, result: unknown): { result: unknown; omitted?: string[] } {
  const { value, omitted } = storablePartOf(def, result)
  return omitted.length > 0 ? { result: value, omitted } : { result }
}

/** Server-keyed digest with domain separation — the idempotency hash and the undo plan hash share the
 * key, never the meaning. Exported for undo.ts. */
export const keyedDigestOf = (domain: string, value: string): string =>
  createHmac('sha256', storageOf().jwtSecret()).update(domain + '\0' + value).digest('hex')

/** Idempotency input hash — a keyed digest (version-prefixed) of the canonicalized business input (protocol
 * options stripped, keys sorted; the contract identity joins when one was sent). A bare SHA-256 would leave
 * offline-verifiable password material in the idempotency table whenever a request carries one — the same
 * premise under which audit input is masked (G-01). The server's secret keys it, with a domain-separation prefix
 * so the same key never signs two meanings. */
const inputHashOf = (hashValue: unknown) => 'h2:' + keyedDigestOf('idempotency-input', canonicalJson(hashValue))

/** The stored success behind a key — null when the key is new; the same key with a different request throws
 * the stage-6 conflict. What it answers is not yet releasable: redelivery.ts re-proves the rights first. */
export async function replayOrReject(identity: Identity, command: string, requestKey: string, hashValue: unknown): Promise<ExecutionSuccess | null> {
  const hit = await findIdempotency(identity, command, requestKey)
  if (!hit) return null
  return storedResultOf(hit, requestKey, hashValue)
}

/**
 * Concurrent-retry settlement — after rolling back on a lock or duplicate-key conflict during execution,
 * if another process already committed with the same key, the stored result is returned (no double apply).
 * A different input keeps the existing rule (same key·different input refused); if the recheck itself fails,
 * null is returned so the caller proceeds with the original error.
 */
export async function settleConcurrentRetry(identity: Identity, command: string, requestKey: string, hashValue: unknown): Promise<ExecutionResult | null> {
  try {
    const hit = await findIdempotency(identity, command, requestKey)
    if (!hit) return null
    try {
      return storedResultOf(hit, requestKey, hashValue)
    } catch (err) {
      return refusalShapeOf(toGateError(err, 8, 'execute', command))
    }
  } catch {
    return null // recheck failed (lock etc.) — the original error is reported as-is
  }
}

export async function storeIdempotency(
  identity: Identity,
  command: string,
  requestKey: string,
  hashValue: unknown,
  /** what storableResultOf made of the result */
  { result, omitted }: { result: unknown; omitted?: string[] },
  events: string[],
  producer?: { commandName: string; commandVersion?: string; commandRevision?: string; protocolVersion: string; items?: unknown[] },
  /** the operation pointer stored beside the result, so a resend answers the SAME pointer — undefined
   * for event-free successes (and the dry-run path, which never stores) */
  operation?: { id: string; seq: number },
) {
  await storageOf().insertIdempotency({
    subjectId: identity.userId,
    act: identity.act ?? '',
    command,
    requestKey,
    inputHash: inputHashOf(hashValue),
    resultJson: JSON.stringify({ result, events, ...(producer ? { producer } : {}), ...(operation ? { operation } : {}), ...(omitted ? { omitted } : {}) }),
    createdAt: new Date().toISOString(),
  })
}

/** The producer contract recorded beside a stored result — which command, which versions, which
 * protocol, and the role that executed. The role is the RIGHTS MATERIAL a later redelivery of a
 * REMOVED command is judged on (the definition is gone, so allowedRoles can no longer be consulted):
 * the stored result returns only while the caller's current role still matches what produced it. */
export function producerOf(
  commandName: string,
  def?: CommandDefinition<any>,
  role?: string,
  input?: unknown,
): {
  commandName: string
  commandVersion?: string
  commandRevision?: string
  protocolVersion: string
  role?: string
  /** the rights material a removed command's redelivery is judged on: ALWAYS recorded, including
   * scope:'none' (so a row WITHOUT rights is a row that predates tracking — unprovable, refused,
   * never read as "no restriction") */
  rights?: { scope: string; target?: string; assurances?: string[] }
} {
  return {
    commandName,
    ...(def?.version ? { commandVersion: def.version } : {}),
    ...(commandRevisionOf(commandName) ? { commandRevision: commandRevisionOf(commandName)! } : {}),
    protocolVersion: PROTOCOL_VERSION,
    ...(role ? { role } : {}),
    ...(def
      ? {
          rights: {
            scope: def.scope,
            ...(def.scope !== 'none' && def.targetOf ? { target: def.targetOf(input as never) } : {}),
            // the session requirement in force when the result was produced — recorded only when
            // declared, so its absence truthfully means "no requirement" (the feature postdates rights
            // tracking: no older row could have had one)
            ...(def.allowedAssurances ? { assurances: [...def.allowedAssurances] } : {}),
          },
        }
      : {}),
  }
}

/** The batch row's producer material — the batch-level facts plus EACH ITEM's recorded rights, so a
 * later redelivery re-proves every item (a removed command's item included). Rows written before
 * per-item tracking carry no items — unprovable, refused as a whole (never read as "no restriction"). */
export function batchProducerOf(validated: { def: CommandDefinition<any>; name: string; input: any }[], role: string) {
  return { ...producerOf('batch', undefined, role), items: validated.map((v) => producerOf(v.name, v.def, role, v.input)) }
}
