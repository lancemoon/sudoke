/** Operating protocol preamble — the minimum operating rules for agents that arrive without source code.
 * The common section (baseProtocol) carries only sentences true for every app·surface assembled on this
 * kernel — no HTTP paths, no query names, no surface conventions. Guidance that depends on a feature the
 * app may or may not open is exported as the named optional constants below; an app that opens the feature
 * appends the matching constant through registerAppProtocol. REST /api/catalog and the MCP catalog tool
 * return the same text (never keep two copies). */
import { batchMaxItems, DEFAULT_BATCH_MAX_ITEMS } from './options.js'
import { assertOpenFor, assertUnset, defaultKernelState } from './state.js'

const baseProtocol: readonly string[] = [
  'Every write passes the 9-stage gate. A refusal is a result, not a failure: {ok:false, stage, stageName, reason, code, recovery} — judge by the stable identifier (code), not the sentence (reason); text may change but codes stay stable.',
  'recovery.action classifies the next move: refresh = re-read the latest state via the query in recovery.query and retry · fix_input = correct the input and retry · reauthenticate = log in again / reissue the token, then retry · retry = resend the same request as-is (transient failures only) · stop = do not retry. retry never means force.',
  'A refusal with canForce:true is a warning — resend the same input with force:true to execute it. Never try to force a refusal that lacks canForce.',
  'Each command publishes output (the shape of a successful result) and errors (the business error codes it can raise) in the catalog — the full code dictionary, including gate-common codes, is in catalog.errorCodes.',
  'Every change is recorded in the ledger (event log) — no entry is ever deleted or reordered. Content may be erased from an entry, by a command that is recorded itself.',
  'The catalog is personal: it lists only the commands·queries your current identity may use (role ∩ delegation scope). A command absent from your catalog is still refused if called directly (stage 2/3). restriction.target-policy = each call\'s target is re-approved at run time; restriction.delegation-targets = your delegation covers only the listed targets. See the identity field for who you are.',
  'Queries publish their params and output — and allowedRoles when declared (absent = every role). Check them before building screens or tools (no need to discover shapes by calling).',
  'The catalog document carries a version (semver) — check it on connect; if it differs from what you learned, read the catalog again. On a MAJOR bump, re-check the fields of the commands you know.',
  'Attach a requestKey to writes that may be retried — a resend with the same key returns the stored result (prevents double creation).',
  'dryRun:true passes validation (stages 1-7) without executing.',
  'Transition tables for stateful collections are in catalog.transitions — check which commands are legal from the current status (from) before executing.',
  'Success responses carry meta — the CURRENT contract revisions (protocolVersion·catalogRevision·viewRevision, and commandVersion·commandRevision for the command). A revision is a content fingerprint: it changes only when contract content changes. viewRevision is your personal view — it also moves when your permissions change. A replayed result keeps its old payload while meta states what is true now.',
  'Discover changes by comparing revisions, then reading the change list — a diff is an optimization; the full catalog is always the source of truth, and an unknown revision means refresh in full.',
  'Every write carries contract:{commandVersion,commandRevision,protocolVersion} beside the business input (from the catalog). A missing contract is refused (gate.contract_required); an outdated one is refused before execution (gate.contract_changed). After gate.contract_changed: read the status, read what changed, re-learn the fields — resending with the revision bumped but nothing re-read is not safe. Only the called command\'s revision matters: other commands changing never refuses yours.',
  'Undo (restore) is forward compensation — a new write, never a rewrite. Preview first (undo preview), confirm reported losses with acceptLosses and the whole plan with expectedPlanHash (the plan hash), then execute. Execution re-derives the plan under the write lock and refuses with undo.plan_changed when anything moved — preview again. Hard conflicts are never forceable; an operation is undone at most once: to go back again, undo the operation that undo status and preview name in undoNext ({id, seq}).',
  'A successful write that recorded events returns operation.seq — pass it as sourceSeq to undo status·preview·execute; never search the ledger for the seq of a write you just made.',
]

/** Optional protocol lines — true of this kernel, relevant only when the app opens the feature.
 * Surface-owned values (HTTP paths, query names, parameter spellings) are deliberately absent; the app
 * states them in its own registerAppProtocol lines beside the constant. */

/** For apps whose ledger query is sequenced and cursor-addressable (change detection by polling) */
export const PROTOCOL_EVENT_SUBSCRIPTION: string =
  'Event subscription (polling): pass the last sequence you saw as the cursor parameter of the ledger query and you receive everything after it, in order — poll periodically and react.'

/** For apps that issue delegation tokens to their agents (the kernel supports them; issuing is an app decision) */
export const PROTOCOL_DELEGATION_TOKENS: string =
  'Agents connect with delegation tokens — permissions are delegator permissions ∩ delegation scopes, and actions are recorded in audits as the actor. Reads need entries of their own: read:<query>, read:* or * (each may end in :<target>); an entry that names a command grants no read. A delegation limited to targets reads only queries with a scope, and only those targets. A query outside the delegation is refused (query.delegation_denied) and absent from your catalog.'

/** For apps that expose an atomic multi-command batch surface (the item limit is the batchMaxItems option).
 * The text is frozen: protocolPreamble feeds the catalogRevision fingerprint, so a wording change here
 * moves every injecting app's revision. The per-item contract convention is documented where callers
 * meet it — the batch tool description (MCP) and the app's own protocol line (REST). */
export const PROTOCOL_BATCH: string =
  'Atomic multi-command execution is available as a batch: all items execute or none do. Batch items carry no options — identify the whole batch with the top-level requestKey, and dry-run each command individually.'

const largeJobsLine = (max: number): string =>
  `Split large jobs into batches of ${max} or fewer — only the refused batch is rolled back entirely, already-committed batches stay, and on retry invariants filter out already-registered items.`

/** For apps whose agents submit jobs larger than one batch. The constant carries the default limit; the
 * published preamble states the app's actual one (see protocolPreamble). */
export const PROTOCOL_LARGE_JOBS: string = largeJobsLine(DEFAULT_BATCH_MAX_ITEMS)

/** App-specific guidance to append — the assembly layer calls this once at boot */
export function registerAppProtocol(lines: readonly string[]): void {
  assertOpenFor(defaultKernelState, 'registerAppProtocol')
  assertUnset(defaultKernelState.protocolLines, 'registerAppProtocol')
  // copy-and-freeze — the caller's array never stays aliased: mutating it after registration must not
  // change the published preamble (the same lifecycle rule every sealed registration follows)
  defaultKernelState.protocolLines = Object.freeze([...lines])
}

/** The full preamble — app guidance follows the common section (the common section alone is valid without additions).
 * An app that changed the batch limit publishes the real number: the PROTOCOL_LARGE_JOBS guidance is
 * restated with it, or the limit gets a line of its own when the app does not use that guidance. With the
 * default limit the text is untouched, so no catalogRevision moves. */
export function protocolPreamble(): readonly string[] {
  const lines = defaultKernelState.protocolLines ?? []
  const max = batchMaxItems()
  if (max === DEFAULT_BATCH_MAX_ITEMS) return [...baseProtocol, ...lines]
  if (!lines.some((l) => l.includes(PROTOCOL_LARGE_JOBS))) return [...baseProtocol, ...lines, `One batch carries at most ${max} items.`]
  return [...baseProtocol, ...lines.map((l) => l.replaceAll(PROTOCOL_LARGE_JOBS, largeJobsLine(max)))]
}
