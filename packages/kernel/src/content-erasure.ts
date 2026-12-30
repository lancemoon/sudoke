/**
 * Content erasure — a recorded row stays, and content of it goes. Two requests, because they answer two questions:
 *
 *  - `erasePersonalContent`: what the contracts mark personal is blanked — a person's data goes, whatever is still in use.
 *  - `dropRetiredContent`: what the contracts of today do not know is dropped — a field an event no longer has goes, and
 *    personal fields stay.
 *
 * Both are kernel work (kernel-work.ts): they run inside a command's `execute`, in its transaction, and its success audit says how
 * many rows of which kind were changed. Never which: every changed row carries the id of the operation that did it, on its
 * envelope or in its record (`contentErased`), so the rows tell, and no list in an audit record grows with the selection.
 *
 * What the kernel keeps of an operation is in four places: its events, its success audit, the stored result of a keyed request, and,
 * for what did not succeed, an attempt. The first three are found from the selected events by the id of the operation; the rest is
 * selected by sequence or key. This module is the only one that replaces recorded content (storage.ts, capability 7).
 *
 * Internal module: index.ts exports the two functions.
 */
import { canonicalJson } from './canonical.js'
import { acceptedOf, blankedOf, keptOf, openPlaceOf, recordsAnotherShape, ROOT, type Kept } from './contract-marks.js'
import { issuesAgainst, type ZodIssue } from './contract-shape.js'
import { eventIssuesOf, presentEventOf, type PresentEvent } from './event-translations.js'
import { isRecord, recordedInputOf, type RecordedInput } from './gate-audit.js'
import { storablePartOf } from './idempotency.js'
import { kernelWork } from './kernel-work.js'
import { declaresField, isFieldPath, withoutField } from './named-fields.js'
import { operationMetaOf } from './operation-meta.js'
import { eventContractOf, lookupCommand } from './registry.js'
import { REQUEST_OPTIONS } from './request-options.js'
import { contentRewriteOf, storageOf, type ContentRewriteCapability, type EventContentRow, type LedgerRow, type StoredResultRow } from './storage.js'
import { kernelWrote } from './table-check.js'
import { GateError, type ContentErasure, type EventOperationMeta } from './types.js'

/** What the command asked for cannot be done. It is a refusal with a sentence for whoever wrote the command, not an unexpected error: the command may
 * catch it to answer in its own words. One that catches it and goes on fails with it all the same (kernel-work.ts) */
const refused = (about: 'selection' | 'fields', sentence: string): GateError => new GateError(8, 'execute', sentence, { code: `gate.erasure_${about}_invalid` })

/** Which rows. The app knows whose they are; the kernel does not. At least one of the lists has an entry, and none more than 1000: a
 * larger selection is several calls, in one command or in several */
export interface ContentSelection {
  /** Every event of these targets. With an event goes what else is kept of its operation: the success audit and the stored result */
  aggregates?: ReadonlyArray<{ aggregateType: string; aggregateId: string }>
  /** Single events by their ledger sequence, likewise with what is kept of their operations */
  events?: readonly number[]
  /** Audit records by their ledger sequence — those that no selected event leads to: of a command without an event, and all that a
   * kernel before 0.15 recorded */
  audits?: readonly number[]
  /** Attempts by their own sequence (`readAttempts`). One that was pruned meanwhile is passed over */
  attempts?: readonly number[]
  /** Stored results by the key of the request, for those that no selected event leads to. `userId` is the one that sent it, `act` the
   * name of the agent if it was one, and `command` is 'batch' or 'undo' for those. A key nothing is stored under is passed over */
  requests?: ReadonlyArray<{ userId: string; act?: string; command: string; requestKey: string }>
}

/** How many rows were changed: a row counts when its content is another one than before */
export interface ContentCounts {
  events: number
  audits: number
  attempts: number
  storedResults: number
  /** Selected events whose operation has no audit record that names it, because a kernel before 0.15 wrote it or the engine keeps no
   * envelope: select those records by their sequence (`audits`). The record of an operation is the first audit row after its events */
  auditsNotFound: number
  /** Selected events of a type without a contract. Nothing says what their fields hold, so they were left as they are: register
   * a contract for the type to erase from them */
  eventsWithoutContract: number
  /** Selected events and stored results that still hold a field their contract lets through without declaring it. Nothing says what it is.
   * `dropRetiredContent` removes it, if the app names it */
  undeclaredLeft: number
}

/** What `erasePersonalContent` adds: the fields of events it blanked, and where it took more than what is certainly meant. The three
 * `wide…` numbers are places in events and stored results */
export interface PersonalContentCounts extends ContentCounts {
  fields: number
  /** Blanked because a mark in one option of a union may mean the value: no option accepts it, or several do */
  wideOptionUnknown: number
  /** A whole object or list, because a function of the contract (`preprocess`, a pipe) stands between it and the marks inside */
  wideBehindFunction: number
  /** A whole value, because it is of another kind than the contract with the marks declares */
  wideOtherKind: number
  /** Operations that wrote events outside of the selection as well. Their record in the audit and their stored result are one for all, so
   * those lost what was about the others too */
  sharedOperations: number
}

/** What `dropRetiredContent` adds */
export interface RetiredContentCounts extends ContentCounts {
  /** Recorded inputs and stored results with a field at one of the named paths that the command's contract of today declares. It is in use, so
   * it stayed */
  declaredLeft: number
}

/** The fields to drop, by their paths: `passwordHash`, `device.token`, `lines[].code`, `*.token` */
export interface RetiredFields {
  /** By event type. The same paths go from the input and the stored result of the operation that wrote the event, unless the contract of
   * the command declares them. Needed for a type whose contract lets fields through that it does not name (`z.looseObject`, `.catchall`,
   * `z.any`), because nothing but the app knows which of them are retired */
  fields?: Readonly<Record<string, readonly string[]>>
  /** By command: paths in its stored results, where they have another name than in the event */
  resultFields?: Readonly<Record<string, readonly string[]>>
}

type Counts = ContentCounts & Omit<PersonalContentCounts, keyof ContentCounts> & RetiredContentCounts
/** Numbers one row adds to the counts */
type Tally = Partial<Counts>

/** What one of the two requests does to each kind of content. `null` means that nothing is to be changed. `types` are those of the events the
 * operation wrote, undefined where that is not known */
interface Eraser {
  event(row: LedgerRow, event: PresentEvent): { payload: unknown; paths: string[]; tally: Tally }
  record(record: Record<string, unknown>, types?: ReadonlySet<string>): { record: Record<string, unknown> | null; paths: string[]; tally: Tally }
  /** `command` produced the result */
  result(command: string, result: unknown, types?: ReadonlySet<string>): { result: unknown; omitted: string[]; tally: Tally }
}

/**
 * Blanks what the contracts mark `personal(…)` in the selected rows. Only inside a command's `execute`: the app registers the command
 * and says who may run it. It cannot be undone, and it is final once the command has succeeded; a refusal takes it back.
 *
 *  - An event keeps its sequence, time, type and target. A marked field holds null afterwards, also where the contract does not
 *    allow null; an entry of a record goes with its key; of a payload marked as a whole `{}` is left. An event of an older version is
 *    recorded again in the present shape first, so that a personal field the present one no longer has goes too.
 *  - In a union the marks of the option count that the value belongs to. Where that cannot be decided, those of every option in question do,
 *    and the answer counts it.
 *  - Of an audit record and of an attempt the whole input goes, the name of the subject, and the sentence of a refusal (`reason`). Who (by
 *    id), what, when and how it ended stay: the result, the stage and the code of a refusal, the number of an incident.
 *  - A stored result loses the marked fields of the command's output, and a resend answers with `omitted`. Where the command is
 *    gone, the result goes as a whole.
 *
 * The read tables are not touched. Return an event whose projection rule blanks them, so that a replay ends in the same state.
 */
export async function erasePersonalContent(selection: ContentSelection): Promise<PersonalContentCounts> {
  const wideOf = ({ passed, wide }: Kept): Tally => ({ wideOptionUnknown: wide.optionUnknown, wideBehindFunction: wide.behindFunction, wideOtherKind: wide.otherKind, undeclaredLeft: passed.length > 0 ? 1 : 0 })
  const counts = await erasure('erasePersonalContent', 'content.personal_erased', selection, ['fields', 'wideOptionUnknown', 'wideBehindFunction', 'wideOtherKind', 'sharedOperations'], () => ({
    event: (row, event) => {
      if (event.recordedVersion !== undefined) assertFits(row, event)
      const blanked = blankedOf(eventContractOf(row.type), event.payload, 'personal')
      return { payload: blanked.value, paths: blanked.omitted, tally: { fields: blanked.times, ...wideOf(blanked) } }
    },
    record: (record) => {
      const { undeclaredFields, inputNotKept, ...rest } = record
      const subject = isRecord(record.subject) ? record.subject : undefined
      const named = subject?.name != null
      const hasInput = record.input != null || undeclaredFields !== undefined || inputNotKept !== undefined
      // the sentence of a refusal is the app's, and may name somebody. The code beside it says what kind of refusal it was
      const said = record.reason != null
      if (!named && !hasInput && !said) return { record: null, paths: [], tally: {} }
      return {
        record: { ...rest, ...(subject ? { subject: { ...subject, name: null } } : {}), input: null, ...(said ? { reason: null } : {}) },
        paths: [...(hasInput ? ['input'] : []), ...(named ? ['subject.name'] : []), ...(said ? ['reason'] : [])],
        tally: {},
      }
    },
    result: (command, result) => {
      const def = lookupCommand(command)
      if (!def) return { result: undefined, omitted: [ROOT], tally: {} }
      const kept = keptOf(def.output, result, 'personal', { byOption: true })
      return { result: kept.value, omitted: kept.omitted, tally: wideOf(kept) }
    },
  }))
  const { declaredLeft: _, ...rest } = counts
  return rest
}

/**
 * Drops what the contracts of today do not hold from the selected rows. Only inside a command's `execute`, and as final as
 * erasePersonalContent. Personal fields stay, and so does the sentence of a refusal.
 *
 *  - An event of an older version is recorded again in the present shape, through the translations (registerEventTranslations): a
 *    field that a later version dropped is gone from the ledger. What a translation answers has to fit the present contract, or the
 *    command fails and nothing is changed: a mistake in it would be final. An event of the present version loses the fields a strict
 *    contract does not declare.
 *  - Where a contract lets fields through that it does not declare, nothing tells a retired one from one that is meant to be there. The app names
 *    those to drop (`named.fields`), and without them such events are refused. A path that the present contract declares is refused as well.
 *  - The input in an audit record or an attempt keeps what would be recorded today, and a stored result what would be stored today: what the
 *    contract of the command does not refuse, without what it marks secret. Of both, the fields that are named for the events go too, unless
 *    the command's contract declares them. Of a command that no longer exists nothing is kept.
 *
 * What was to go is looked for again in what is about to be recorded. If anything is left the command fails, and everything stays as it was.
 * The translations have to stay registered: other rows and other databases still need them.
 */
export async function dropRetiredContent(selection: ContentSelection, named: RetiredFields = {}): Promise<RetiredContentCounts> {
  const what = 'dropRetiredContent'
  const counts = await erasure(what, 'content.retired_dropped', selection, ['declaredLeft'], () => {
    const { fields, resultFields } = checkedFields(what, named)
    const everyPath = [...new Set(Object.values(fields).flat())]
    const pathsFor = (types?: ReadonlySet<string>): readonly string[] => (types ? [...new Set([...types].flatMap((type) => fields[type] ?? []))] : everyPath)
    return {
      event: (row, event) => retiredDropped(row, event, fields[row.type]),
      record: (record, types) => {
        const kept = inputKeptToday(String(record.command), record, pathsFor(types))
        const tally = { declaredLeft: kept.declared ? 1 : 0 }
        if (same(kept.input, inputOf(record))) return { record: null, paths: [], tally }
        const { input: _i, undeclaredFields: _u, inputNotKept: _n, ...rest } = record
        return { record: { ...rest, ...kept.input }, paths: ['input'], tally }
      },
      result: (command, result, types) => {
        const def = lookupCommand(command)
        if (!def) return { result: undefined, omitted: [ROOT], tally: {} }
        const { value, omitted } = storablePartOf(def, result)
        const left = withoutUndeclared(def.output, value, [...pathsFor(types), ...(resultFields[command] ?? [])])
        const { passed } = acceptedOf(def.output, left.value)
        return { result: left.value, omitted: [...omitted, ...left.dropped], tally: { declaredLeft: left.declared ? 1 : 0, undeclaredLeft: passed.length > 0 ? 1 : 0 } }
      },
    }
  })
  const { fields: _f, wideOptionUnknown: _o, wideBehindFunction: _b, wideOtherKind: _k, sharedOperations: _s, ...rest } = counts
  return rest
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null)

/** A translated event is only recorded when the present contract accepts it: what a mistake in the translation loses is lost for good */
function assertFits(row: LedgerRow, event: PresentEvent): void {
  const issues = eventIssuesOf(row.type, event)
  if (issues.length > 0)
    throw new Error(
      `Event '${row.type}' (seq ${row.seq}) was translated from version ${event.recordedVersion}, and the present contract does not accept the result (${issues.map((i) => `${i.path}: ${i.code}`).join('; ')}) — it would be recorded like that for good. Correct the translation; verifyEventTranslations() finds all such events`,
    )
}

// ===== the fields that are named =====

/** A mistyped name must not end in an answer that sounds as if the field were gone */
function checkedFields(what: string, named: RetiredFields): Required<RetiredFields> {
  const wrong = (why: string) => refused('fields', `${what}: ${why} — nothing was changed`)
  if (!isRecord(named)) throw wrong('the fields to drop are an object with `fields`, `resultFields` or both')
  const unknown = Object.keys(named).filter((key) => key !== 'fields' && key !== 'resultFields')
  if (unknown.length > 0) throw wrong(`the fields to drop are named in \`fields\` and \`resultFields\`, and there is no '${unknown[0]}'`)
  const checked = (member: 'fields' | 'resultFields', contractOf: (name: string) => unknown, nameOf: string): Record<string, readonly string[]> => {
    const lists: unknown = named[member] ?? {}
    if (!isRecord(lists)) throw wrong(`\`${member}\` must be an object with a list of paths for each ${nameOf}`)
    for (const [name, paths] of Object.entries(lists)) {
      const contract = contractOf(name)
      if (!contract) throw wrong(`\`${member}\` names '${name}', and there is no ${nameOf} with a contract by that name`)
      if (!Array.isArray(paths) || paths.length === 0 || !Array.from(paths).every(isFieldPath))
        throw wrong(`\`${member}\` of '${name}' must be a list of one or more paths, such as 'passwordHash', 'device.token' or 'lines[].code'. An element of a list has no path of its own: name the list, or a field in its elements`)
      const declared = paths.find((path) => declaresField(contract, path))
      if (declared !== undefined) throw wrong(`\`${member}\` of '${name}' names '${declared}', which its present contract declares — that content is in use. Take the field out of the contract first`)
    }
    return Object.assign(Object.create(null), lists) as Record<string, readonly string[]>
  }
  return { fields: checked('fields', eventContractOf, 'event type'), resultFields: checked('resultFields', (name) => lookupCommand(name)?.output, 'command') }
}

const withoutFields = (value: unknown, paths: readonly string[]): { value: unknown; dropped: string[] } => {
  const dropped: string[] = []
  for (const path of paths) {
    const left = withoutField(value, path)
    if (left.times > 0) dropped.push(path)
    value = left.value
  }
  return { value, dropped }
}

/** The same, but what the contract declares stays. `declared`: there was something of that */
function withoutUndeclared(contract: unknown, value: unknown, paths: readonly string[]): { value: unknown; dropped: string[]; declared: boolean } {
  const inUse = new Set(paths.filter((path) => declaresField(contract, path)))
  return { ...withoutFields(value, paths.filter((path) => !inUse.has(path))), declared: [...inUse].some((path) => withoutField(value, path).times > 0) }
}

/** An event without what is retired in it. `paths` are those the app named for its type */
function retiredDropped(row: LedgerRow, event: PresentEvent, paths?: readonly string[]): { payload: unknown; paths: string[]; tally: Tally } {
  const contract = eventContractOf(row.type)
  const open = openPlaceOf(contract)
  const cannotTell = (where: string) =>
    refused('fields', `dropRetiredContent: the contract of event '${row.type}' lets fields through at '${where}' that it does not declare, so nothing tells a retired field from one that is meant to be there — name the paths to drop: dropRetiredContent(selection, { fields: { '${row.type}': ['…'] } }). Nothing was changed`)
  if (!paths && open !== undefined) throw cannotTell(open)
  const { value, dropped } = withoutFields(event.payload, paths ?? [])
  if (event.recordedVersion !== undefined) assertFits(row, { ...event, payload: value })
  const kept = acceptedOf(contract, value)
  // the sentence reaches the caller: a place goes into it only when the contract has it, because any other key came with the data
  if (!paths && kept.passed.length > 0) throw cannotTell(declaresField(contract, kept.passed[0]) ? kept.passed[0] : ROOT)

  const check = acceptedOf(contract, kept.value)
  const left = [
    ...(paths ?? []).filter((path) => withoutField(kept.value, path).times > 0),
    ...(check.undeclared.length > 0 ? ['a field the contract does not declare'] : []),
    ...(open === undefined && !recordsAnotherShape(contract) && hasStrangers(issuesAgainst(contract, kept.value) ?? []) ? ['a field that no shape of the contract accepts together with the others'] : []),
  ]
  if (left.length > 0) throw refused('fields', `dropRetiredContent: event '${row.type}' (seq ${row.seq}) would still hold what was to go (${left.join(', ')}) — nothing was changed. Give the type a new version, and let a translation answer the present shape`)
  return { payload: kept.value, paths: [...dropped, ...kept.undeclared], tally: { undeclaredLeft: check.passed.length > 0 ? 1 : 0 } }
}

/** Whether the issues of a contract say that there is a key it refuses. In a choice between shapes each of them has to say so */
const hasStrangers = (issues: readonly ZodIssue[]): boolean =>
  issues.some((issue) => issue.code === 'unrecognized_keys' || (issue.code === 'invalid_union' && (issue.errors ?? []).every(hasStrangers)))

// ===== the input of an old record, kept by the contracts of today =====

const inputOf = ({ input, undeclaredFields, inputNotKept }: RecordedInput): RecordedInput => ({
  ...(input !== undefined ? { input } : {}),
  ...(undeclaredFields ? { undeclaredFields } : {}),
  ...(inputNotKept ? { inputNotKept } : {}),
})

/** `declared`: it holds something at one of the paths that the command declares */
function inputKeptToday(command: string, was: RecordedInput, paths: readonly string[]): { input: RecordedInput; declared: boolean } {
  if (was.input == null) return { input: inputOf(was), declared: false }
  const def = lookupCommand(command)
  if (command === 'batch' && !def && Array.isArray(was.input)) {
    const items = was.input.map((item) => {
      if (!isRecord(item)) return { item: { inputNotKept: 'no_contract' }, declared: false }
      const { input, declared } = inputKeptToday(String(item.name), item, paths)
      return { item: { ...('name' in item ? { name: item.name } : {}), ...input }, declared }
    })
    return { input: { ...inputOf(was), input: items.map(({ item }) => item) }, declared: items.some(({ declared }) => declared) }
  }
  const now = recordedInputOf(command, was.input)
  if (now.inputNotKept) return { input: now, declared: false }
  const undeclaredFields = [...new Set([...(was.undeclaredFields ?? []), ...(now.undeclaredFields ?? [])])]
  const { value, declared } = def ? besideOptions(now.input, (body) => withoutUndeclared(def.input, body, paths)) : { value: now.input, declared: false }
  return { input: { ...now, input: value, ...(undeclaredFields.length > 0 ? { undeclaredFields } : {}) }, declared }
}

/** The options of a request are recorded beside the fields of the input, and no path means them */
function besideOptions<T extends { value: unknown }>(input: unknown, change: (body: unknown) => T): T {
  if (!isRecord(input)) return change(input)
  const isOption = ([key]: [string, unknown]) => (REQUEST_OPTIONS as readonly string[]).includes(key)
  const members = Object.entries(input)
  const left = change(Object.fromEntries(members.filter((member) => !isOption(member))))
  return { ...left, value: { ...(left.value as object), ...Object.fromEntries(members.filter(isOption)) } }
}

// ===== the selection =====

const MOST_SELECTED = 1000
const LISTS = ['aggregates', 'events', 'audits', 'attempts', 'requests'] as const
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** A selection that got lost on the way must not turn into another one, and never into everything */
function checkedSelection(what: string, selection: ContentSelection): Required<ContentSelection> {
  const wrong = (why: string) => refused('selection', `${what}: ${why} — nothing was changed`)
  if (!isRecord(selection)) throw wrong(`it needs a selection, an object with one or more of ${LISTS.join(', ')}`)
  const unknown = Object.keys(selection).filter((key) => !(LISTS as readonly string[]).includes(key))
  if (unknown.length > 0) throw wrong(`a selection has no '${unknown[0]}' — it has ${LISTS.join(', ')}`)
  const listOf = <T>(name: (typeof LISTS)[number], of: string, fits: (entry: any) => boolean): T[] => {
    const list: unknown = selection[name] ?? []
    if (!Array.isArray(list) || !Array.from(list).every(fits)) throw wrong(`\`${name}\` must be a list of ${of}`)
    if (list.length > MOST_SELECTED) throw wrong(`\`${name}\` has ${list.length} entries, and one call takes ${MOST_SELECTED} — select the rest in another call`)
    return list as T[]
  }
  const sequences = (name: 'events' | 'audits' | 'attempts') => [...new Set(listOf<number>(name, 'sequences (whole numbers above 0)', (n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
  const checked = {
    aggregates: listOf<{ aggregateType: string; aggregateId: string }>('aggregates', '{ aggregateType, aggregateId }', (a) => isText(a?.aggregateType) && isText(a.aggregateId)),
    events: sequences('events'),
    audits: sequences('audits'),
    attempts: sequences('attempts'),
    requests: listOf<{ userId: string; act?: string; command: string; requestKey: string }>('requests', '{ userId, command, requestKey }, with `act` for an agent', (r) => isText(r?.userId) && isText(r.command) && isText(r.requestKey) && (r.act === undefined || typeof r.act === 'string')),
  }
  if (Object.values(checked).every((list) => list.length === 0)) throw wrong('the selection is empty')
  return checked
}

// ===== the work =====

/** Rows read and changed per step, so that a target with a long history is not in memory as a whole */
const PAGE = 500

/** The rows at these sequences, page by page. `read` answers the rows after a sequence in ascending order */
async function* rowsAt<R extends { seq: number }>(seqs: readonly number[], read: (after: number, limit: number) => Promise<R[]>): AsyncGenerator<R[]> {
  const wanted = new Set(seqs)
  for (let i = 0; i < seqs.length; ) {
    const page = await read(seqs[i] - 1, PAGE)
    const found = page.filter((row) => wanted.has(row.seq))
    if (found.length > 0) yield found
    const reached = page.length < PAGE ? Infinity : page[page.length - 1].seq
    while (i < seqs.length && seqs[i] <= reached) i++
  }
}

const NO_COUNTS: Counts = {
  events: 0, audits: 0, attempts: 0, storedResults: 0, auditsNotFound: 0, eventsWithoutContract: 0, undeclaredLeft: 0,
  fields: 0, wideOptionUnknown: 0, wideBehindFunction: 0, wideOtherKind: 0, sharedOperations: 0, declaredLeft: 0,
}
const COMMON = ['events', 'audits', 'attempts', 'storedResults', 'auditsNotFound', 'eventsWithoutContract', 'undeclaredLeft'] as const

/** `own` are the counts of this request beside the common ones: the audit has those that belong to it */
async function erasure(what: string, kind: string, selection: ContentSelection, own: ReadonlyArray<keyof Counts>, eraserOf: () => Eraser): Promise<Counts> {
  const counts = { ...NO_COUNTS }
  await kernelWork(what, async (operationId) => {
    const chosen = checkedSelection(what, selection)
    const eraser = eraserOf()
    const targets = new Set(chosen.aggregates.map((a) => targetKey(a.aggregateType, a.aggregateId)))
    const sequences = new Set(chosen.events)
    const isTarget = (row: LedgerRow) => targets.has(targetKey(row.aggregate_type, row.aggregate_id))
    const run = new Run(contentRewriteOf(), eraser, counts, { operationId, at: new Date().toISOString() }, (row) => isTarget(row) || sequences.has(row.seq))
    const storage = storageOf()
    const missing = (selected: number, found: number, are: string) => {
      if (found < selected) throw refused('selection', `${what}: ${selected - found} of the selected ${are} — nothing was changed`)
    }

    const met = new Set<string>()
    const aggregateIds = [...new Set(chosen.aggregates.map((a) => a.aggregateId))]
    for (let after = 0; aggregateIds.length > 0; ) {
      const page = await storage.domainEventRowsAfter(after, { aggregateIds, limit: PAGE })
      const rows = page.filter(isTarget)
      for (const row of rows) met.add(targetKey(row.aggregate_type, row.aggregate_id))
      await run.events(rows)
      if (page.length < PAGE) break
      after = page[page.length - 1].seq
    }
    missing(targets.size, met.size, 'targets have no event')
    let found = 0
    for await (const page of rowsAt(chosen.events, (after, limit) => storage.domainEventRowsAfter(after, { limit }))) {
      found += page.length
      await run.events(page.filter((row) => !isTarget(row))) // the others were dealt with above
    }
    missing(chosen.events.length, found, 'sequences have no domain event')
    found = 0
    for await (const page of rowsAt(chosen.audits, (after, limit) => storage.ledgerRows(after, limit, true, { kind: 'audit' }))) {
      found += page.length
      await run.audits(page)
    }
    missing(chosen.audits.length, found, 'sequences have no audit record')
    for await (const page of rowsAt(chosen.attempts, (after, limit) => storage.attemptLog!.rows(after, limit, true))) await run.attempts(page)
    for (const { userId, act = '', command, requestKey } of chosen.requests) {
      const hit = await storage.findIdempotency(userId, act, command, requestKey)
      if (hit) await run.storedResults([{ subjectId: userId, act, command, requestKey, resultJson: hit.resultJson }])
    }
    return { kind, ...Object.fromEntries([...COMMON, ...own].map((name) => [name, counts[name]])) }
  })
  return counts
}

const targetKey = (type: string | null | undefined, id: string | null | undefined): string => JSON.stringify([type, id])

/** What is known of the operation some selected events belong to */
interface OperationFacts {
  /** The first of its selected events */
  seq: number
  /** The types of all its events */
  types: ReadonlySet<string>
  /** It wrote events that are not selected */
  shared: boolean
}

/** One request at work */
class Run {
  /** Operations whose audit record and stored result were dealt with */
  private readonly operations = new Set<string>()

  constructor(
    private readonly engine: ContentRewriteCapability,
    private readonly eraser: Eraser,
    private readonly counts: Counts,
    private readonly note: Pick<ContentErasure, 'operationId' | 'at'>,
    private readonly isSelected: (row: LedgerRow) => boolean,
  ) {}

  private add(tally: Tally): void {
    for (const [name, more] of Object.entries(tally) as Array<[keyof Counts, number]>) this.counts[name] += more
  }

  /** What was written is read again: an answer that says it is gone must not rest on an engine that did not do it */
  private async confirm<T>(rows: readonly T[], isThere: (row: T) => Promise<boolean>): Promise<void> {
    for (const row of rows) if (!(await isThere(row))) throw new Error('The storage engine reported that recorded content was replaced, and the old content is still there — nothing was erased. The adapter does not do what StoragePort.contentRewrite asks for')
  }

  /** Selected events, and what belongs to their operations */
  async events(rows: readonly LedgerRow[]): Promise<void> {
    const changed = rows.flatMap((row) => this.eventOf(row) ?? [])
    if (changed.length > 0) {
      kernelWrote('events')
      await this.engine.replaceEvents(changed)
      await this.confirm(changed, async ({ seq, payload, version }) => {
        const row = await storageOf().domainEventRowBySeq(seq)
        return row?.payload === payload && row.version === version
      })
      this.counts.events += changed.length
    }
    const found = new Map<string, OperationFacts>()
    for (const row of rows) {
      const operationId = operationMetaOf(row)?.operationId
      if (operationId === undefined) this.counts.auditsNotFound++
      else if (!this.operations.has(operationId) && !found.has(operationId)) {
        const written = await storageOf().operationLedger!.eventsOfOperation(operationId)
        found.set(operationId, { seq: row.seq, types: new Set(written.map((e) => e.type)), shared: !written.every(this.isSelected) })
      }
    }
    if (found.size === 0) return
    const audits: LedgerRow[] = []
    for (const [operationId, { seq }] of found) {
      this.operations.add(operationId)
      // one operation is recorded in one piece, its audit record last
      const [next] = await storageOf().ledgerRows(seq, 1, true, { kind: 'audit' })
      if (next && recordIn(next).operationId === operationId) audits.push(next)
      else this.counts.auditsNotFound++
    }
    const touched = new Set([...(await this.audits(audits, found)), ...(await this.storedResults(await this.engine.storedResultsOf([...found.keys()]), found))])
    this.counts.sharedOperations += [...found].filter(([operationId, { shared }]) => shared && touched.has(operationId)).length
  }

  private eventOf(row: LedgerRow): EventContentRow | undefined {
    if (!eventContractOf(row.type)) return void this.counts.eventsWithoutContract++
    const event = presentEventOf(row)
    const { eventVersion, recordedVersion } = event
    const { payload, paths, tally } = this.eraser.event(row, event)
    this.add(tally)
    // a row whose translation changes nothing keeps its version as well: there is nothing in it to go
    if (same(payload, JSON.parse(row.payload))) return undefined
    const meta = operationMetaOf(row)
    const note: ContentErasure = { ...this.note, paths, ...(recordedVersion !== undefined ? { fromVersion: recordedVersion } : {}) }
    const envelope: Partial<EventOperationMeta> = { ...meta, ...(recordedVersion !== undefined ? { eventVersion } : {}), contentErased: [...(meta?.contentErased ?? []), note] }
    return { seq: row.seq, payload: JSON.stringify(payload), version: eventVersion, meta: JSON.stringify(envelope) }
  }

  /** Answers the operations whose records were changed */
  async audits(rows: readonly LedgerRow[], of?: ReadonlyMap<string, OperationFacts>): Promise<string[]> {
    const changed = this.recordsOf(rows, of)
    if (changed.length === 0) return []
    kernelWrote('events')
    await this.engine.replaceAudits(changed)
    await this.confirm(changed, async ({ seq, payload }) => (await storageOf().ledgerRows(seq - 1, 1, true, { kind: 'audit' }))[0]?.payload === payload)
    this.counts.audits += changed.length
    return changed.flatMap(({ operationId }) => operationId ?? [])
  }

  async attempts(rows: ReadonlyArray<{ seq: number; payload: string }>): Promise<void> {
    const changed = this.recordsOf(rows)
    if (changed.length === 0) return
    kernelWrote('attempts')
    await this.engine.replaceAttempts(changed)
    await this.confirm(changed, async ({ seq, payload }) => (await storageOf().attemptLog!.rows(seq - 1, 1, true))[0]?.payload === payload)
    this.counts.attempts += changed.length
  }

  private recordsOf(rows: ReadonlyArray<{ seq: number; payload: string }>, of?: ReadonlyMap<string, OperationFacts>): Array<{ seq: number; payload: string; operationId?: string }> {
    return rows.flatMap((row) => {
      const was = recordIn(row)
      const operationId = typeof was.operationId === 'string' ? was.operationId : undefined
      const { record, paths, tally } = this.eraser.record(was, operationId === undefined ? undefined : of?.get(operationId)?.types)
      this.add(tally)
      if (!record) return []
      const before = Array.isArray(was.contentErased) ? was.contentErased : []
      return [{ seq: row.seq, payload: JSON.stringify({ ...record, contentErased: [...before, { ...this.note, paths }] }), operationId }]
    })
  }

  /** `of` narrows a batch to the items of some operations: the others were not selected. Answers the operations whose results were changed */
  async storedResults(rows: readonly StoredResultRow[], of?: ReadonlyMap<string, OperationFacts>): Promise<string[]> {
    const touched: string[] = []
    const changed = rows.flatMap((row) => {
      const stored = JSON.parse(row.resultJson)
      const leftOf = (command: string, item: any): object | undefined => {
        const id: string | undefined = item?.operation?.id
        const left = this.resultOf(command, item, id === undefined ? undefined : of?.get(id)?.types)
        if (left && id !== undefined) touched.push(id)
        return left
      }
      const items = row.command === 'batch' && Array.isArray(stored.result?.results) ? stored.result.results : undefined
      let left: unknown
      if (items) {
        const kept = items.map((item: any) => (!of || of.has(item?.operation?.id) ? leftOf(String(item?.name), item) : undefined))
        if (kept.some((item: unknown) => item !== undefined)) left = { ...stored, result: { ...stored.result, results: items.map((item: unknown, i: number) => kept[i] ?? item) } }
      } else {
        // an undo is stored under its own name, and its result is the one of the command that compensated
        left = leftOf(String((row.command === 'undo' && stored.producer?.commandName) || row.command), stored)
      }
      return left === undefined ? [] : [{ ...row, resultJson: JSON.stringify(left) }]
    })
    if (changed.length === 0) return []
    kernelWrote('idempotency')
    await this.engine.replaceStoredResults(changed)
    await this.confirm(changed, async (r) => (await storageOf().findIdempotency(r.subjectId, r.act, r.command, r.requestKey))?.resultJson === r.resultJson)
    this.counts.storedResults += changed.length
    return touched
  }

  /** What is stored of one command, its result reduced — nothing when there is nothing to take out of it */
  private resultOf(command: string, stored: { result?: unknown; omitted?: string[] } | null, types?: ReadonlySet<string>): object | undefined {
    if (stored?.result == null) return undefined
    const { result, omitted, tally } = this.eraser.result(command, stored.result, types)
    this.add(tally)
    if (result !== undefined && same(result, stored.result)) return undefined
    const { result: _, ...rest } = stored
    return { ...(result !== undefined ? { result } : {}), ...rest, omitted: [...new Set([...(stored.omitted ?? []), ...omitted])].sort() }
  }
}

function recordIn(row: { seq: number; payload: string }): Record<string, unknown> {
  let record: unknown
  try {
    record = JSON.parse(row.payload)
  } catch {
    // told below, without the text of the row
  }
  if (!isRecord(record)) throw new Error(`The record at sequence ${row.seq} is not one the kernel wrote — it was edited by hand, and nothing can be erased from it by rule`)
  return record
}
