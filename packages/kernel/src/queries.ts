/**
 * Query execution — the read-side common entry beside the gate. Definitions are registered in the
 * registry like commands; this module runs them: public allowlist, delegation, role and session
 * requirements, app policy, parameter contract, the range of the rows that come back — and one refusal
 * shape shared with the gate. Which entry of a delegation covers a query is decided in visibility.ts.
 */
import { z } from 'zod'
import { completeAssembly } from './assembly.js'
import { unauthenticated } from './identity.js'
import { issuesOf, issueText } from './contract-marks.js'
import { isZodError } from './contract-shape.js'
import { refusalMeta, unexpected } from './gate-results.js'
import { isForbiddenWrite } from './hook-mark.js'
import { withCause } from './incidents.js'
import { policyRefusalGateError } from './permissions.js'
import { delegationTargetsCover, policyRefusalFor } from './policy.js'
import { lookupQuery } from './registry.js'
import { defaultKernelState } from './state.js'
import { atEntry, checkedHook } from './table-check.js'
import { GateError, type Identity, type QueryDefinition, type QueryFrame, type RecoveryAction, type RecoveryHint } from './types.js'
import { notPreparedRefusal } from './unprepared.js'
import { assuranceAllows, delegationReadOf, queryScopeOf, roleAllowsQuery } from './visibility.js'

/** Output-contract violations — smoke compares real query results against them */
export function contractViolations(name: string, result: unknown): string[] {
  const def = lookupQuery(name)
  if (!def) return [`Unknown query: ${name}`]
  const r = def.output.safeParse(result)
  return r.success ? [] : issuesOf(def.output, r.error.issues).map(({ path, message }) => `${path || '(root)'}: ${message}`)
}

/** Query refusal — the same machine-usable shape as the gate's ExecutionRefusal (ok:false + stage·reason·code·recovery) */
export interface QueryRefusal {
  ok: false
  stage: number
  stageName: string
  reason: string
  code: string
  recovery?: RecoveryHint
  /** The refusal stands for an unexpected error — the same members as on ExecutionRefusal: the number to quote, and the
   * (non-enumerable) error itself */
  incident?: string
  readonly cause?: unknown
}

export type QueryOutcome = { ok: true; result: unknown } | QueryRefusal

/** The refusal of a caller who may not use a query at all — nobody signed in, the delegation (2), the role or the session
 * (3), in the order executeQuery answers them — or null when they may. The words to queryAccessOf's yes or no, for a read
 * path that calls a query handler without executeQuery. Pure like it: null is not yet a permission to read any target,
 * which such a path has to judge itself, from queryAccessOf's restriction and the app policy. */
export function queryAccessRefusalOf(def: QueryDefinition, identity: Identity | null): QueryRefusal | null {
  if (def.public === true) return null
  if (!identity) return unauthenticated('Login required — this query is not public')
  return delegationRefusalOf(def, identity) ?? policyRefusalOf(def, identity)
}

const refused = (stage: number, stageName: string, code: string, action: RecoveryAction, reason: string): QueryRefusal => ({ ok: false, stage, stageName, reason, code, recovery: { action } })

const outsideDelegation = (identity: Identity, reason: string): QueryRefusal =>
  refused(2, 'delegation', 'query.delegation_denied', 'stop', `${reason} — this token's scopes: ${identity.delegation!.scopes.join(', ') || '(none)'}`)

/** Stage 2 by name: does any entry of the delegation cover this query */
function delegationRefusalOf(def: QueryDefinition, identity: Identity): QueryRefusal | null {
  const read = identity.delegation && delegationReadOf(identity.delegation, def)
  if (!read || read.visible) return null
  return outsideDelegation(
    identity,
    read.entered
      ? `This delegation is limited to targets, and the query '${def.name}' has no target scope to prove one`
      : `No entry of this delegation covers the query '${def.name}' ('read:${def.name}' would)`,
  )
}

/** Stage 3 without the app policy: the declared roles and session requirement */
function policyRefusalOf(def: QueryDefinition, identity: Identity): QueryRefusal | null {
  if (!roleAllowsQuery(def, identity.role))
    return refused(3, 'policy', 'query.role_denied', 'stop', `Only roles [${def.allowedRoles!.join('/')}] may use this query (current role: ${identity.role})`)
  if (assuranceAllows(def, identity)) return null
  const assurance = identity.session?.assurance
  return refused(
    3,
    'policy',
    'query.assurance_required',
    'reauthenticate',
    `This query requires a session assurance of [${def.allowedAssurances!.join('/')}] (current session: ${assurance === undefined ? 'none' : `'${assurance}'`}) — authenticate again at that level, then retry`,
  )
}

/** Stages 2 and 3 of one call, the target included — answers what the handler is told, or the refusal. `target` is a
 * function because it may read storage: it is not asked for a caller who is refused without it. */
async function judgeCall(def: QueryDefinition, identity: Identity, target: () => Promise<string | undefined>): Promise<{ frame: QueryFrame } | QueryRefusal> {
  const unnamed = delegationRefusalOf(def, identity)
  if (unnamed) return unnamed
  const read = identity.delegation && delegationReadOf(identity.delegation, def)
  const targets = read?.visible ? read.targets : undefined
  let targetId: string | undefined
  if (targets) {
    targetId = await target()
    if (targetId === undefined ? !def.clientScoped : !(await delegationTargetsCover(targetId, [...targets])))
      return outsideDelegation(
        identity,
        targetId === undefined
          ? `This delegation is limited to targets, and this call of '${def.name}' names none — name one the delegation covers`
          : `The target of this call is outside what the delegation may read through '${def.name}'`,
      )
  }
  const denied = policyRefusalOf(def, identity)
  if (denied) return denied
  const scope = queryScopeOf(def)
  if (scope !== 'none') {
    if (!targets) targetId = await target()
    const refusal = await policyRefusalFor(identity, scope, targetId)
    if (refusal) throw policyRefusalGateError(refusal, '', { carryRecovery: true })
  }
  return { frame: { ...(targetId === undefined ? {} : { target: targetId }), ...(targets ? { delegationTargets: Object.freeze([...targets]) } : {}) } }
}

/** The rows of a result, as the definition finds them. Rows that cannot be found are not "no rows": that would let the
 * whole answer pass unchecked */
function rowsIn(def: QueryDefinition, result: unknown): readonly unknown[] {
  if (result === null || result === undefined) return [] // nothing was handed out
  if (!def.rowsOf) return Array.isArray(result) ? result : [result]
  const rows: unknown = def.rowsOf(result)
  if (!Array.isArray(rows)) throw new TypeError(`rowsOf of the query '${def.name}' did not answer an array, so its rows cannot be checked`)
  return rows
}

/** Whether there is anything in an answer that targetOfRow took for one row, although it may wrap a list. An empty page is nothing: a plain
 * value beside a list describes it (a total, a page number) and does not count, and neither do null, 0, '' and false anywhere. A
 * list holds something as soon as it has an element that is not null */
function holdsSomething(value: unknown, above: readonly unknown[] = []): boolean {
  if (!value) return false
  if (Array.isArray(value)) return value.some((element) => element !== null && element !== undefined)
  if (typeof value !== 'object') return true
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return true // a date, an instance of a class: a value
  if (above.includes(value)) return false
  const inside = Object.values(value)
  const besideList = inside.some(Array.isArray)
  return inside.some((member) => (typeof member === 'object' || !besideList) && holdsSomething(member, [...above, value]))
}

/** What the check of one answer found to go by */
interface RowsSeen {
  rows: number
  /** Whether at least one row named a target */
  named: boolean
}

/** Why an answer that passed was not checked at all: there is something in it, and no row named a target. Without this the
 * check of a query whose `rowsOf` was forgotten is always green */
function notChecked(def: QueryDefinition, result: unknown, seen: RowsSeen): string | undefined {
  if (seen.named || seen.rows === 0) return undefined
  if (!def.rowsOf && !Array.isArray(result) && !holdsSomething(result)) return undefined
  return `The rows of '${def.name}' were not checked: targetOfRow found no target in this answer. If its rows are in a list inside it, say where with rowsOf; rows that carry no target cannot be checked this way`
}

/** The rows of a result that the caller may not see, one sentence per distinct target. Every target is judged once, by
 * the delegation and then by the app policy; `judged` is one the call was already allowed for. Lazy, because one
 * sentence is enough to refuse: a handler that forgot its filter does not cost a policy call per foreign target. `found` is
 * filled in on the way. */
async function* rowsOutside(def: QueryDefinition, result: unknown, identity: Identity, found: RowsSeen, judged?: string): AsyncGenerator<string> {
  const read = identity.delegation && delegationReadOf(identity.delegation, def)
  const targets = read?.visible ? read.targets : undefined
  const seen = new Set<string | undefined>(judged === undefined ? [] : [judged])
  for (const row of rowsIn(def, result)) {
    if (row === null || row === undefined) continue
    const target = def.targetOfRow!(row) ?? undefined
    found.rows++
    if (target !== undefined) found.named = true
    if (seen.has(target)) continue
    seen.add(target)
    if (target === undefined) {
      if (targets) yield 'a row names no target, and the delegation is limited to targets'
    } else if (targets && !(await delegationTargetsCover(target, [...targets]))) {
      yield `target '${target}' is outside the delegation`
    } else {
      const refusal = await policyRefusalFor(identity, queryScopeOf(def), target)
      if (refusal) yield `target '${target}' is refused by the app policy: ${typeof refusal === 'string' ? refusal : refusal.reason}`
    }
  }
}

/** Scope violations — the verdict executeQuery passes on a result through `targetOfRow`, in words, for tests: one line per
 * target the caller may not see. It asks the app policy, so it is asynchronous. A query without `targetOfRow` cannot be
 * judged and answers one line that says so, and so does an answer with rows of which none names a target. What targetOfRow or
 * rowsOf throws, and a rowsOf that finds no array, rejects. */
export async function scopeViolations(name: string, result: unknown, identity: Identity): Promise<string[]> {
  const def = lookupQuery(name)
  if (!def) return [`Unknown query: ${name}`]
  if (!def.targetOfRow) return [`Query declares no targetOfRow, so its rows cannot be judged: ${name}`]
  const denied = queryAccessRefusalOf(def, identity)
  if (denied) return [denied.reason]
  const lines: string[] = []
  await atEntry({ query: name }, async () => {
    const found: RowsSeen = { rows: 0, named: false }
    for await (const line of rowsOutside(def, result, identity, found)) lines.push(line)
    const unchecked = lines.length === 0 && notChecked(def, result, found)
    if (unchecked) lines.push(unchecked)
  })
  return lines
}

/** Tells the operator about a query whose answer passed unchecked. Once for each query: it is a defect of the definition, not of the call */
function tellNotChecked(def: QueryDefinition, result: unknown, found: RowsSeen): void {
  const told = defaultKernelState.uncheckedQueriesTold
  if (told.has(def.name)) return
  const hint = notChecked(def, result, found)
  if (!hint) return
  told.add(def.name)
  console.error(JSON.stringify({ code: 'row_check.no_target', query: def.name, hint, ts: new Date().toISOString() }))
}

/** The refusal of an error the kernel did not expect: a fixed sentence and an incident number, its text stays inside */
const unexpectedRefusal = (refusal: Omit<QueryRefusal, 'reason'>, query: string, err: unknown): QueryRefusal =>
  withCause({ ...refusal, ...unexpected(err, { refusal: refusal.code, stage: refusal.stage, query }) }, err)

/**
 * Query execution — the read-side common entry beside the gate. The stages are the gate's: 1 identity (unless the query is
 * public), 2 the delegation, 3 role, session and app policy, 4 the parameters; then the handler, and the check of
 * its rows. Refusals come back in the gate's shape, and the lowest stage answers first: the parameters are read
 * before anything is judged, because a target is extracted from what the contract makes of them, but their failure is
 * held back until 2 and 3 have passed. Until then the extractor sees the raw value and may trip over it: that
 * reads as "no target".
 *
 * Filtering a list stays with the app handler — the kernel does not know rows. It tells the handler what to filter by
 * (`frame`) and, where the query declares `targetOfRow`, holds the rows to it: one row outside discards the answer. It is
 * never filtered down, which would hide the defect and leave totals wrong. An answer whose rows name no target passes, and
 * the standard error says once that it was not checked. A handler that must refuse (a missing
 * record) throws a GateError with a registered code, exactly like a command hook: its stage, code and recovery reach
 * the caller. Anything else it throws is query.execution_failed, with a fixed sentence and an incident number —
 * reads leave no audit, so that number and the standard error are the trace.
 *
 * The identity is judged as it is passed. Whoever builds it re-reads the account and the delegation per request, as
 * loadIdentity does; there is no transaction here to read them in again.
 */
export async function executeQuery(name: string, params: Record<string, unknown>, identity: Identity | null): Promise<QueryOutcome> {
  completeAssembly() // the first call completes an unsealed assembly — same as the write entries
  return atEntry({ query: name }, () => answerOf(name, params, identity))
}

async function answerOf(name: string, params: Record<string, unknown>, identity: Identity | null): Promise<QueryOutcome> {
  const def = lookupQuery(name)
  if (!def) return refused(0, 'registry', 'query.unknown', 'stop', `Unknown query: ${name}`)
  if (!def.public && !identity) return unauthenticated('Login required — this query is not public')

  const raw = (params ?? {}) as Record<string, string>
  let parsed: Record<string, string> = {}
  let failure: { err: unknown } | undefined
  try {
    if (def.params) parsed = z.object(def.params).parse(raw) as Record<string, string>
  } catch (err) {
    failure = { err }
  }
  const target = async (): Promise<string | undefined> => {
    try {
      return (await checkedHook(() => def.targetOf?.(failure ? raw : parsed))) ?? undefined
    } catch (err) {
      if (failure && !isForbiddenWrite(err)) return undefined
      throw err
    }
  }

  try {
    let frame: QueryFrame = {}
    if (!def.public) {
      const judged = await judgeCall(def, identity!, target)
      if ('ok' in judged) return judged
      frame = judged.frame
    }
    if (failure) {
      const { err } = failure
      if (isZodError(err)) return refused(4, 'schema', 'query.params_invalid', 'fix_input', `Query params violate the contract: ${name} — ${issueText(z.object(def.params), err)}`)
      return unexpectedRefusal({ ok: false, stage: 4, stageName: 'schema', code: 'query.params_invalid', recovery: { action: 'fix_input' } }, name, err)
    }
    const result = await checkedHook(() => def.handler(parsed, identity ?? undefined, frame))
    if (def.targetOfRow && identity) {
      const found: RowsSeen = { rows: 0, named: false }
      for await (const _ of rowsOutside(def, result, identity, found, frame.target)) {
        // reads leave no audit: without this line only the caller would learn of a defect the operator has to repair
        console.error(JSON.stringify({ code: 'query.scope_violation', query: name, ts: new Date().toISOString() }))
        return refused(8, 'execute', 'query.scope_violation', 'stop', `The query '${name}' answered rows outside what you may read, so nothing of it was handed out (defect in the query handler)`)
      }
      tellNotChecked(def, result, found)
    }
    return { ok: true, result }
  } catch (thrown) {
    const err = notPreparedRefusal(thrown) ?? thrown
    // thrown by the handler, targetOf, targetOfRow, rowsOf or the app policy: a GateError with a code is their word to the caller
    if (err instanceof GateError && err.code) {
      const { recovery } = refusalMeta(err)
      return { ok: false, stage: err.stage, stageName: err.stageName, reason: err.message, code: err.code, ...(recovery ? { recovery } : {}) }
    }
    return unexpectedRefusal({ ok: false, stage: 8, stageName: 'execute', code: 'query.execution_failed', recovery: { action: 'retry' } }, name, err)
  }
}
