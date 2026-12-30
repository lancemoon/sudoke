/**
 * Event translations — an old event is read in the present shape. The ledger keeps a payload as it was written, and the
 * readers of an event know one shape, the one that is written now. Between the two stands `presentEventOf`: whoever in the
 * kernel hands the payload of a domain row to anybody takes it from here, once per read — replay and eventPayloadBefore
 * (projections.ts), the domain lane and the display lane (ledger.ts), the source of an undo (undo-plan.ts).
 *
 *  - It happens in memory, on the way out, and no read rewrites a row. Only a command of the app that asks for it has rows
 *    recorded again in the present shape (content-erasure.ts).
 *  - A row of the present version is parsed and handed on: no step runs and nothing is copied.
 *  - It is done completely or the read fails. A payload that could not be translated is never handed out as it is.
 *  - An event type without a contract (one the app retired) has no present shape, so its rows are read as recorded.
 *
 * What is translated here is not checked against the contract: that would be work at every read for a mistake that is made
 * once, by whoever writes a step. `verifyEventTranslations` is that check, over a whole ledger.
 *
 * Internal module: index.ts exports only the check.
 */
import { sortedSet } from './canonical.js'
import { fieldNamesOf, issuesBesideBlanks, ROOT } from './contract-marks.js'
import { HANDLE_USED, inTranslation } from './hook-mark.js'
import { framesOf } from './incidents.js'
import { DEFAULT_EVENT_VERSION, ledgerEventVersionOf, operationMetaOf } from './operation-meta.js'
import { eventContractOf, eventTranslationStepsOf, eventVersionOf } from './registry.js'
import { defaultKernelState } from './state.js'
import { storageOf, type LedgerRow } from './storage.js'
import type { ContentErasure } from './types.js'

/** The payload of an event as a reader gets it, with what there is to know about its version */
export interface PresentEvent {
  payload: unknown
  /** The version of the shape `payload` has */
  eventVersion: number
  /** The version of the row, only where that is another one */
  recordedVersion?: number
  /** What was erased from it since */
  contentErased?: ContentErasure[]
}

/** `error.code` of the two failures — what an incident line shows of them (incidents.ts), since it leaves the text out */
const FAILED = 'EVENT_TRANSLATION_FAILED'
const LATER = 'EVENT_FROM_LATER_VERSION'

/** The version events of a type are written in now — nothing for a type without a contract */
const presentVersionOf = (type: string): number | undefined => (eventContractOf(type) ? eventVersionOf(type) ?? DEFAULT_EVENT_VERSION : undefined)

/** One domain row for a reader. `parse` is how the caller reads the JSON of a row that needs no translation */
export function presentEventOf(row: LedgerRow, parse: (json: string) => unknown = JSON.parse): PresentEvent {
  const recorded = ledgerEventVersionOf(row) ?? DEFAULT_EVENT_VERSION
  const present = presentVersionOf(row.type) ?? recorded
  const erased = operationMetaOf(row)?.contentErased
  const note = erased ? { contentErased: erased } : {}
  if (recorded === present) return { payload: parse(row.payload), eventVersion: present, ...note }
  if (recorded > present)
    throw Object.assign(
      new Error(`Event '${row.type}' (seq ${row.seq}) was recorded in version ${recorded}, and this app knows it up to version ${present} — a later version of the app wrote it. Run that version again: an older one cannot read what it does not know`),
      { code: LATER },
    )
  return { payload: translated(row, recorded, present), eventVersion: present, recordedVersion: recorded, ...note }
}

/** Runs the steps from one version to another. The payload is parsed for this read alone, so a step may change what it
 * gets, and every answer is taken as the ledger would have kept it: plain JSON, for the next step like for the reader */
function translated(row: LedgerRow, from: number, to: number): unknown {
  const steps = defaultKernelState.eventTranslations.get(row.type)
  let payload: unknown
  for (let version = from; version < to; version++) {
    try {
      if (version === from) payload = JSON.parse(row.payload)
      const step = steps?.[version]
      if (!step) throw new Defect(`there is no step from version ${version} (registerEventTranslations)`)
      payload = asRecorded(inTranslation(() => step(payload)))
    } catch (err) {
      throw translationFailure(row, version, err)
    }
  }
  return payload
}

/** What the kernel itself has against an answer. Its text is the kernel's, so it may be repeated */
class Defect extends Error {}

function asRecorded(answer: unknown): unknown {
  if (typeof (answer as { then?: unknown } | null | undefined)?.then === 'function') {
    void Promise.resolve(answer).catch(() => {}) // nobody will look at it: a rejection must not end the process
    throw new Defect('it answered a promise — a translation is synchronous, with nothing to wait for')
  }
  const json = JSON.stringify(answer) as string | undefined
  if (json === undefined) throw new Defect('it answered nothing — return the payload in the shape of the next version')
  return JSON.parse(json)
}

/** The error a reader gets. The text of an app's own error may hold values of the payload: it stays in the cause. The stack
 * is the one of the cause, so that an incident line points into the translation */
function translationFailure(row: LedgerRow, version: number, cause: unknown): Error {
  const own = cause instanceof Defect || (cause as { code?: unknown } | undefined)?.code === HANDLE_USED ? `: ${(cause as Error).message}` : ' (its error is the cause of this one)'
  const failure = Object.assign(new Error(`Event '${row.type}' (seq ${row.seq}) could not be translated from version ${version} to ${version + 1}${own}`, { cause }), { code: FAILED, step: version })
  const frames = framesOf(cause)
  if (frames.length > 0) failure.stack = [`${failure.name}: ${failure.message}`, ...frames.map((frame) => `    ${frame}`)].join('\n')
  return failure
}

// ===== the ledger, page by page =====

/** Rows read per step. A whole ledger is read page by page, so that one page is in memory however long the history is
 * (300,000 events: about 70 MB instead of 490 MB, and faster). */
const PAGE = 1000

/** Every domain row in its order; `types` narrows them to some event types */
export async function* domainRowPages(types?: readonly string[]): AsyncGenerator<LedgerRow[]> {
  for (let after = 0; ; ) {
    const page = await storageOf().domainEventRowsAfter(after, { ...(types ? { types } : {}), limit: PAGE })
    yield page
    if (page.length < PAGE) return
    after = page[page.length - 1].seq
  }
}

// ===== what the seal has against the declarations =====

/** The steps of an event type lead from version 1 to the present one: each of them is there, and no other */
export function eventTranslationErrors(): string[] {
  const { eventContracts, eventTranslations, eventVersions } = defaultKernelState
  const errors: string[] = []
  for (const type of sortedSet([...eventVersions.keys(), ...eventTranslations.keys()])) {
    const steps = eventTranslationStepsOf(type)
    if (!eventContracts.has(type)) {
      // (a version without a contract has an error of its own)
      if (steps.length > 0) errors.push(`Event translations are registered for an unregistered event type: ${type} — remove them, or register its contract (registerEventContracts)`)
      continue
    }
    const present = eventVersionOf(type)
    if (present === undefined) {
      const leadTo = steps[steps.length - 1] + 1
      errors.push(`Event translations of '${type}' lead to version ${leadTo}, but no version is registered — add registerEventVersions({ '${type}': ${leadTo} })`)
      continue
    }
    const missing = Array.from({ length: present - 1 }, (_, i) => i + 1).filter((version) => !steps.includes(version))
    if (missing.length > 0)
      errors.push(
        `Event '${type}' is at version ${present}, but nothing translates version ${missing.join(', ')} to the next one — add the step: registerEventTranslations({ '${type}': { ${missing[0]}: (payload) => … } })`,
      )
    for (const version of steps.filter((v) => v >= present))
      errors.push(
        `Event translations of '${type}' have a step from version ${version}, but version ${present} is the present one — raise it with registerEventVersions({ '${type}': ${version + 1} }), or remove the step`,
      )
  }
  return errors
}

// ===== the check over a ledger =====

/** One place of a translated payload that the present contract does not accept. The path names declared fields only: `[]` is
 * any element of a list and `*` any key the contract does not name, because a key can be a value too */
export interface EventTranslationIssue {
  /** `address.city`, `lines[].sku`, `labels.*`, or `(root)` */
  path: string
  /** zod's code of the issue (`invalid_type`, `unrecognized_keys`, …) — or `missing_default`: the contract accepts the
   * payload and would fill the field in, but nothing fills in what is read, so the step has to */
  code: string
}

/** What is wrong with the events of one type that were recorded in one version */
export interface EventTranslationProblem {
  event: string
  recordedVersion: number
  /**
   * - `contract`: the steps ran, and the present contract does not accept the result
   * - `failed`: a step threw, or answered no payload
   * - `later_version`: recorded in a version above the present one, by a later version of the app
   * - `no_contract`: the type has no contract any more; its rows are read as recorded
   */
  problem: 'contract' | 'failed' | 'later_version' | 'no_contract'
  /** How many events have it */
  times: number
  /** The first of them: with `contract` what the contract has against each, with `failed` the version the step reads. The
   * error of a step is the `cause` of what `readDomainEvent(seq)` throws */
  examples: Array<{ seq: number; issues?: EventTranslationIssue[]; step?: number }>
}

const EXAMPLES_SHOWN = 10
const ISSUES_SHOWN = 20

/**
 * Translates every event of the ledger that was recorded in an older version, compares the result with the present contract
 * of its type, and answers what does not fit — an empty list when all of it does. Events of the present version are not
 * judged. For a copy of real data, before a new version of an event type goes out: rows hold what no test thought of.
 *
 * It only reads, page by page, and takes no lock. The answer holds no value of any payload and stays small: one entry per event
 * type, recorded version and problem, with the number of events and the first ten.
 *
 * What an event records is the output of its contract. Where the contract changes what it is given (`transform`, a pipe), it
 * may not accept its own output, and then right payloads are reported as well.
 *
 * In an event some content was erased from, a null in a field the present contract marks personal is not reported: that is what
 * an erasure leaves. Everything else about it is judged as in any other.
 */
export async function verifyEventTranslations(): Promise<EventTranslationProblem[]> {
  const errors = eventTranslationErrors()
  if (errors.length > 0) throw new Error(`The event translations are inconsistent: ${errors.join(' / ')}`)
  const found = new Map<string, EventTranslationProblem>()
  const report = (row: LedgerRow, problem: EventTranslationProblem['problem'], about: Pick<EventTranslationProblem['examples'][number], 'issues' | 'step'> = {}): void => {
    const recordedVersion = ledgerEventVersionOf(row) ?? DEFAULT_EVENT_VERSION
    const key = JSON.stringify([row.type, recordedVersion, problem])
    const entry = found.get(key) ?? { event: row.type, recordedVersion, problem, times: 0, examples: [] }
    entry.times++
    if (entry.examples.length < EXAMPLES_SHOWN) entry.examples.push({ seq: row.seq, ...about })
    found.set(key, entry)
  }
  for await (const page of domainRowPages())
    for (const row of page) {
      const present = presentVersionOf(row.type)
      if (present === undefined) {
        report(row, 'no_contract')
        continue
      }
      if ((ledgerEventVersionOf(row) ?? DEFAULT_EVENT_VERSION) === present) continue
      let event: PresentEvent
      try {
        event = presentEventOf(row)
      } catch (err) {
        const { code, step } = err as { code?: string; step?: number }
        if (code === LATER) report(row, 'later_version')
        else if (code === FAILED) report(row, 'failed', { step })
        else throw err
        continue
      }
      const issues = eventIssuesOf(row.type, event)
      if (issues.length > 0) report(row, 'contract', { issues })
    }
  const order = (p: EventTranslationProblem) => JSON.stringify([p.event, String(p.recordedVersion).padStart(9, '0'), p.problem])
  return [...found.values()].sort((a, b) => (order(a) < order(b) ? -1 : 1))
}

/** What the present contract has against a translated event, each kind of issue once per place */
export function eventIssuesOf(type: string, { payload, contentErased }: PresentEvent): EventTranslationIssue[] {
  const contract = eventContractOf(type)!
  const checked = contract.safeParse(payload)
  const raw: Array<{ path: PropertyKey[]; code: string }> = checked.success
    ? unfilledOf(JSON.parse(JSON.stringify(checked.data)), payload).map((path) => ({ path, code: 'missing_default' }))
    : (contentErased ? issuesBesideBlanks(contract, payload, checked.error.issues) : checked.error.issues).map(({ path, code }) => ({ path, code: code ?? 'custom' }))
  if (raw.length === 0) return []
  const declared = fieldNamesOf(contract)
  const named = (path: PropertyKey[]): string =>
    path.map((key) => (typeof key === 'number' ? '[]' : `.${declared.has(String(key)) ? String(key) : '*'}`)).join('').replace(/^\./, '') || ROOT
  const issues = new Map(raw.map(({ path, code }) => [`${named(path)} ${code}`, { path: named(path), code }]))
  return [...issues.values()].slice(0, ISSUES_SHOWN)
}

/** The places the contract filled in: present in its output, absent from what it was given */
function unfilledOf(output: unknown, given: unknown, path: PropertyKey[] = []): PropertyKey[][] {
  if (!output || typeof output !== 'object' || !given || typeof given !== 'object') return []
  return Object.entries(output).flatMap(([key, inside]) => {
    const at = [...path, Array.isArray(output) ? Number(key) : key]
    return Object.hasOwn(given, key) ? unfilledOf(inside, (given as Record<string, unknown>)[key], at) : [at]
  })
}
