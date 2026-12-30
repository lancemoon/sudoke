import type { ZodType } from 'zod'

/** Role name — the app defines and registers its vocabulary (registerRoles). The kernel knows nothing about role semantics */
export type Role = string

/** Recovery action classification — the value of recovery.action in refusal responses. The common protocol explains each action's meaning */
export type RecoveryAction = 'refresh' | 'fix_input' | 'reauthenticate' | 'retry' | 'stop'

/** Next-step guidance after a refusal — the error-code definition provides the default action; the throw site only adds extras such as query */
export interface RecoveryHint {
  action?: RecoveryAction
  /** Query name (a registered query) to re-read when the action is refresh — e.g. 'status' */
  query?: string
}

/** Error-code definition — an entry of the registry (registerErrorCodes). The sentence (reason) may change; the code stays stable */
export interface ErrorCodeDefinition {
  description: string
  recovery: RecoveryAction
  /** Whether refusals with this code are warnings that can be overridden with a force:true retry — a flag separate from the recovery action */
  canForce?: boolean
}

/** Identity that passed gate stages 1-2 (a human or their agent) */
export interface Identity {
  userId: string
  name: string
  role: Role
  /** Accessible business-target scope — interpretation belongs to the app policy. A write computes it again
   * (AppPolicy.scopesFor) at the moment it runs, and `invariants` and `execute` receive that value */
  scopes: string[]
  /** Acting subject (app/agent) name for delegated execution — filled for delegation tokens */
  act?: string
  /** Delegation info — present only for agent tokens. Permissions are delegator permissions ∩ scopes. An entry grants
   * commands ('command', 'command:target'), queries ('read:query', 'read:query:target', 'read:*', 'read:*:target') or
   * both ('*', '*:target'). delegationGrantOf reads one */
  delegation?: {
    id: string
    name: string
    scopes: string[]
  }
  /** Attributes of the SESSION this request arrived on — filled by the surface that authenticated it
   * (the kernel cannot see them: they live in the identity provider's token, not in storage). Unlike
   * `scopes`, they keep their request-time value through the execution-time identity recheck.
   * The kernel never interprets the values — it only tests membership against a definition's
   * `allowedAssurances`. Absent on what loadIdentity answers. */
  session?: {
    /** How strongly this session was authenticated — the identity provider's own vocabulary
     * (e.g. 'aal1' / 'aal2'). Opaque to the kernel. */
    assurance?: string
  }
}

export interface DomainEvent {
  type: string
  aggregate_type: string
  aggregate_id: string
  payload: Record<string, unknown>
}

/**
 * Command definition (the form). One entry of the command catalog.
 * REST/MCP/CLI/docs are derived from this definition.
 * Every hook that may touch storage (transition.current·precondition·invariants·execute) is
 * asynchronous — the storage port is async, so hooks await their reads; targetOf stays synchronous
 * (pure input extraction, no storage).
 */
export interface CommandDefinition<I = any, O = any> {
  name: string
  description: string
  example?: string
  /** Deprecation notice — exposed in the catalog so connecting agents learn the replacement */
  deprecated?: string
  allowedRoles: Role[]
  /** Session-assurance requirement — when declared, the command runs only on a session whose
   * `identity.session.assurance` is one of these values (stage 3, code gate.assurance_required,
   * recovery reauthenticate). Declared once like allowedRoles: the gate enforces it, the catalog
   * publishes it, and visibility hides the command from sessions that do not meet it. The values are
   * the identity provider's vocabulary — the kernel tests membership only, never order ("aal2 implies
   * aal1" is the app's statement to make: list both). Omitted = no requirement. An identity without a
   * session assurance (as loadIdentity answers it) never satisfies a declared requirement. */
  allowedAssurances?: readonly string[]
  /** Whether a run may remove or overwrite existing data (true) or only adds to it (false) — a hint for
   * clients that ask the user before a risky call (MCP destructiveHint). Never a check: the gate ignores
   * it, and it is not part of the contract revision. Omitted = clients assume it may be destructive. */
  destructive?: boolean
  /** Scope kind — 'none' skips scope checks; any other value is interpreted by the app policy */
  scope: 'none' | (string & {})
  /** Extracts the business-target id from the input — feeds the app policy scope check */
  targetOf?: (input: I) => string | undefined
  input: ZodType<I>
  /** Output contract — the shape of result in a success response. The gate validates it before commit (violation = stage-8 refusal + rollback) */
  output: ZodType<O>
  /** Business error codes (registered in the domain registry) this command can raise — published in the catalog.
   * Gate-common codes (schema, permissions, transitions — common to every command) are not listed here */
  errors?: readonly string[]
  /** State-transition declaration — enforced against the transition table (machine) registered in the kernel registry,
   * twice in one transaction: before the run a rule must lead away from the current status, and after the
   * projections the status must be one such a rule leads to (gate.transition_mismatch otherwise) */
  transition?: {
    machine: string
    command: string
    /** The status right now. Asked again after the projections, then with the command's result: a command that creates its
     * target answers `{ id: null, status: … }` without a result and finds what it made with one. A target that is
     * gone afterwards needs a status name of its own too, the one the table's rule leads to */
    current: (input: I, result?: O) => Promise<{ id: string | null; status: string }>
    /** Which status this call leads to, for a command with several rules from one status. Leave it out (or answer undefined)
     * when the caller does not choose: any rule from the current status will do. Not part of the revision */
    target?: (input: I) => string | undefined
  }
  precondition?: (input: I) => Promise<void>
  invariants?: (input: I, identity: Identity) => Promise<void>
  /** Pure by design: never mutate state directly, only return events. The kernel applies projections.
   * result is checked against the output contract */
  execute: (input: I, identity: Identity) => Promise<{ events: DomainEvent[]; result: O }>
  /** Command contract version (semver) — the domain declares it for the whole contract
   * (input·output·refusal·permission·transition semantics). Required on every command (the seal
   * refuses an undeclared version); the catalog publishes it and every write carries it back (ContractMeta) */
  version?: string
  /** Explicit revision for meaning changes no fingerprint can derive (functional refine bodies,
   * business-logic semantics). Bumped by the domain; folded into the command revision */
  behaviorRevision?: string
}

/** Transition rules — declares from→to together with the command and allowed roles. Roles are catalog-exposed metadata */
export interface TransitionRule {
  from: string
  to: string
  command: string
  roles: readonly string[]
}

/**
 * Query definition (the read form) — as commands are the write capabilities, queries are the read ones.
 * The kernel knows neither table structures nor SQL: the app registers definitions and surfaces (REST·MCP)
 * derive from the registry.
 *
 * Output contract: as commands carry an input contract (zod schema → catalog field docs),
 * queries carry an output contract. The field shape is derived and published in the catalog,
 * and smoke compares it against real results — when docs drift from code, it fails loudly instead of quietly going stale.
 */
export interface QueryDefinition {
  name: string
  description: string
  /** A promise about the call that names no target: true means the handler returns only rows the caller may see — for a
   * delegation limited to targets, only rows of `frame.delegationTargets`. Without it the kernel refuses such a call
   * from such a delegation (query.delegation_denied), because it cannot filter rows itself. `targetOfRow` lets the
   * kernel check the promise */
  callerScoped: boolean
  /** Scope kind — as on commands: 'none' (the default) skips the target checks, any other value is interpreted by the
   * app policy and needs `targetOf`. A query left at 'none' is closed to a delegation limited to targets: nothing
   * proves that its answer belongs to one of them. Contradicts public:true */
  scope?: 'none' | (string & {})
  /** Extracts the business-target id from the parameters. Undefined means that the call names no target (a list over
   * the caller's whole range): the app policy is then asked with an undefined target. May look the target up — unlike
   * a command's, which has to stay a pure read of the input. A GateError with a registered code refuses the call */
  targetOf?: (params: Record<string, string>) => string | undefined | Promise<string | undefined>
  /** The business-target id of one row of the result (of the result itself when it is not a list; null and undefined are
   * no row; a list inside an object needs `rowsOf`). When declared, the kernel holds every distinct target to the
   * delegation and the app policy before the answer leaves, and one outside discards the whole answer
   * (query.scope_violation). An answer with rows of which none names a target was not checked: the standard error says so once
   * (row_check.no_target), and scopeViolations always. Undefined means that the row names no target: that is a violation under a delegation
   * limited to targets, which cannot be proven to cover it, and is not judged for anyone else. Needs a `scope` */
  targetOfRow?: (row: any) => string | undefined
  /** Where the rows are, for a result that wraps them — `(page) => page.items` for `{ items, total }`. Left out, a list
   * is its elements and anything else is one row. It may join several lists of one answer. Not asked about a result that is null or undefined. An answer that is
   * not an array is a defect of the definition (query.execution_failed), never "no rows". Needs `targetOfRow` */
  rowsOf?: (result: any) => readonly unknown[]
  /** Callable without login (allowlist — only explicit true) */
  public?: boolean
  /** Allowed roles — declared once, enforced by executeQuery and published in the catalog with the same
   * field. Omitted = open to every registered role (the historical behavior). Contradicts public:true
   * (a public query is callable by anyone), so declaring both fails the assembly */
  allowedRoles?: readonly Role[]
  /** Session-assurance requirement — same declaration and meaning as on commands: when declared, the
   * query answers only a session whose identity.session.assurance is one of these values
   * (query.assurance_required, recovery reauthenticate). Contradicts public:true */
  allowedAssurances?: readonly string[]
  /** Query parameters — derived into MCP tool input and the catalog */
  params?: Record<string, ZodType>
  /** Output contract — smoke fails when a declared field is missing from real results or has a different type */
  output: ZodType
  /** `frame` tells what the kernel judged before the call. executeQuery always passes one */
  handler: (params: Record<string, string>, identity?: Identity, frame?: QueryFrame) => Promise<unknown>
  /** Query contract version (semver) — the read contract versions too, so surfaces detect read drift.
   * Required (semver-checked at seal) */
  version?: string
  /** Explicit revision for meaning changes no fingerprint can derive — bumped by the domain */
  behaviorRevision?: string
}

/** What the kernel judged before a query handler runs */
export interface QueryFrame {
  /** The target this call was judged on, when it names one */
  readonly target?: string
  /** The targets the delegation covers for this query, as its entries spell them. Undefined means that no delegation
   * limits the targets — the app policy still does */
  readonly delegationTargets?: readonly string[]
}

/** Event envelope (operation metadata) — kernel-written, persisted beside the payload by engines that
 * implement the operation-ledger storage capability. Deliberately separate from the business payload:
 * undo linkage and contract provenance are kernel concerns, not domain data. Legacy rows (written
 * before this field existed) carry none — undo answers them through the legacy codes. */
export interface EventOperationMeta {
  /** One atomic command run — every event of one execution shares it. Batch items are separate operations, grouped by batchId */
  operationId: string
  batchId?: string
  commandName: string
  commandVersion?: string
  commandRevision?: string
  /** Event payload format version (domain-managed via registerEventVersions, independent of the command version) */
  eventVersion?: number
  /** Present on compensation events — which source operation this undo compensates */
  undoOfOperationId?: string
  /** The anchor sequence the undo request selected */
  undoSourceSeq?: number
  undoHandlerVersion?: string
  /** The normalized policy target this execution was authorized against (scope ≠ 'none') — the
   * RIGHTS MATERIAL a later redelivery is judged on, recorded at write time so the verdict never
   * guesses the target from aggregate ids or input field names */
  policyTarget?: string
  /** What was taken out of the payload later, by commands of the app — absent where nothing was. On a row written before
   * envelopes existed it is all the envelope there is */
  contentErased?: ContentErasure[]
}

/** One erasure of content (erasePersonalContent, dropRetiredContent), as it is noted on the row it changed */
export interface ContentErasure {
  /** The operation that did it: the one of the command in whose `execute` it was asked for. Its success audit has the counts */
  operationId: string
  at: string
  /** The places whose value was erased: `name`, `lines[].phone`, `labels.*` (an entry of a record, key included) or `(root)`. There is
   * null now, no matter whether the contract allows it. A retired field that was dropped is named as well, and is absent. Empty where only a
   * translation took something away. Spelled as the contract had it that day */
  paths: string[]
  /** The version the event was recorded in, where the erasure recorded it again in the then present one */
  fromVersion?: number
}

/** One step of an event type's translations: takes a payload of one version and answers it in the shape of the next. A pure,
 * synchronous function of the payload — no database, no clock, no randomness, nothing it waits for. It may change what it
 * is given: that is a copy (see registerEventTranslations) */
export type EventTranslation = (payload: any) => unknown

/** The contract identity every write carries beside the business input — the caller's view of
 * the command contract. Refused before execution when it no longer matches (gate.contract_changed /
 * gate.contract_required). Like the other request options it never reaches the business schema. */
export interface ContractMeta {
  commandVersion: string
  commandRevision: string
  protocolVersion: string
}

/** Origin-read hook — may this identity learn ANYTHING about an operation of this event type
 * (existence, processing state, undo policy metadata)? Runs before every undo answer, whatever the
 * policy kind — supported, unavailable or mixed. Refuse by throwing a GateError (stage 1~3);
 * a refusal answers with no operation facts at all. Independent of mayPreview (the handler's
 * plan-specific gate): reading history and planning a compensation are different questions. */
export type UndoMayRead = (source: SourceOperation, identity: Identity) => Promise<void>

/** Undo policy per event type — supported (a handler plans the compensation) or explicitly unavailable
 * (a stable code + a concrete reason). Both kinds are declared; the kernel requires a policy for every
 * registered event type AND an origin-read decision for every policy — a `mayRead` hook on the policy
 * itself, or the app-wide default gate registered once (registerUndoReadGate); a policy-level mayRead
 * wins where present, and an assembly declaring neither fails the boot — origin-read rights are never
 * a default allow. `roles` limits the policy's CATALOG exposure (absent = every authenticated
 * identity sees the policy entry; it never affects the mayRead verdict).
 * Audit rows are never undo targets. */
export type EventUndoPolicy =
  | { kind: 'supported'; handlerId: string; mayRead?: UndoMayRead; roles?: readonly Role[] }
  | {
      kind: 'unavailable'
      code: string
      reason: string
      /** Why this event stays out of undo — published in the catalog so "a state change that is still
       * off" is reviewable: security (secrets·rights), external (an effect already outside), record (the
       * fact itself is the meaning — withdraw with a new record), irreversible (anything else — the
       * reason must say why). Absent = unclassified (read it as irreversible). */
      category?: UndoUnavailableCategory
      mayRead?: UndoMayRead
      roles?: readonly Role[]
    }

export const UNDO_UNAVAILABLE_CATEGORIES = ['security', 'external', 'record', 'irreversible'] as const
export type UndoUnavailableCategory = (typeof UNDO_UNAVAILABLE_CATEGORIES)[number]

/** One event of a source operation, as the undo planner sees it — the payload in the present shape of its type */
export interface SourceEvent {
  seq: number
  type: string
  aggregateType: string
  aggregateId: string
  payload: unknown
  /** The version of the shape `payload` has: the present one. The kernel always fills it in */
  eventVersion?: number
  /** The version the event was recorded under — only where that is another one and the payload was translated */
  recordedVersion?: number
  /** What was erased from the payload. A value that is null for that reason is not what was there before: a planner that needs it
   * answers a blocker with the code undo.content_erased */
  contentErased?: ContentErasure[]
}

/** The exact ledger facts of one atomic command run — the unit an undo compensates. Selecting any event
 * row of the operation resolves to the whole operation (partial undo does not exist); sourceSeq is the
 * anchor the caller picked — never "the latest event of the same kind". */
export interface SourceOperation {
  operationId: string
  sourceSeq: number
  /** Written before operation metadata existed — the grouping is whatever the ledger can still prove */
  legacy: boolean
  commandName?: string
  commandVersion?: string
  commandRevision?: string
  events: SourceEvent[]
}

export interface UndoPlanChange {
  target: string
  /** Field names only — never explanation sentences (guidance belongs in losses/blockers reasons) */
  field?: string
  /** Display values ONLY: string·number·boolean·null or arrays of them (validateUndoPlan refuses
   * objects — a whole table row is internals a person cannot judge). A target appearing or
   * disappearing whole is expressed as before:null / after:<a human-readable name>. */
  before: unknown
  after: unknown
}
export interface UndoPlanLoss {
  code: string
  reason: string
  count?: number
}
export interface UndoPlanBlocker {
  code: string
  reason: string
  /** Set by the kernel when the blocker stands for an unexpected error — see ExecutionRefusal.incident */
  incident?: string
}

/** The compensation plan — read-only by contract: the kernel validates the shape, hashes it, re-derives
 * it inside the execution transaction, and publishes only the preview projection. The compensation is
 * exactly one registered command; its events re-enter the gate like any write (no bypass lane). */
export interface UndoPlan {
  command: string
  input: Record<string, unknown>
  /** Domain dependency-state tokens — recomputed at execution; a difference refuses as undo.plan_changed */
  dependsOn?: Record<string, string>
  changes: UndoPlanChange[]
  preserved?: string[]
  losses?: UndoPlanLoss[]
  blockers?: UndoPlanBlocker[]
}

/** Undo handler — owned by the domain. `compensationCommand` statically declares the ONE registered
 * command this handler plans with: the kernel checks the current identity's access to it BEFORE the
 * planner runs (an unauthorized identity never triggers plan computation — and never learns the
 * blockers a plan would have named), the seal refuses a handler whose declared command is not
 * registered, and a plan naming any other command is a defect (undo.plan_invalid). plan() is
 * read-only (no business writes, no ledger appends, no idempotency storage, no external effects) and
 * runs inside one consistent read snapshot. */
export interface UndoHandler {
  id: string
  version: string
  compensationCommand: string
  plan: (source: SourceOperation, identity: Identity) => Promise<UndoPlan>
  /** Optional per-source read refinement — runs AFTER the kernel's compensation-command access
   * check, still before any state judgment (an identity without history rights learns nothing, not
   * even whether a compensation exists). Throw GateError (stage 1~3) to refuse. */
  mayPreview?: (source: SourceOperation, identity: Identity) => Promise<void>
}

/** Preview of one undo, judged for the current user against the current state — static "a handler
 * exists" and "this call can run now" are different questions (status answers the latter).
 * `denied` is the permission verdict (origin-read hook, handler gate, compensation-command role·
 * delegation): like every permission refusal it carries no operation facts — no operationId, no
 * processing state. */
export interface UndoPreview {
  status: 'available' | 'warning' | 'blocked' | 'unavailable' | 'already_undone' | 'denied'
  sourceSeq: number
  operationId?: string
  /** With `already_undone`: the undo of this operation, in the shape of `operation` on a write response. It stays the same when
   * that undo is undone itself; what to act on is `undoNext` */
  undoneBy?: { id: string; seq: number }
  /** With `already_undone`: the operation to undo now, the last of the chain of undos that began with `undoneBy`. An operation is
   * undone only once, so undoing this one is how to go back: it restores the change, or with `restored` undoes it again */
  undoNext?: { id: string; seq: number }
  /** With `already_undone`: whether the change is in effect again, because its undo was undone */
  restored?: boolean
  handlerId?: string
  command?: { name: string; version: string; revision: string }
  changes: UndoPlanChange[]
  preserved: string[]
  losses: UndoPlanLoss[]
  blockers: UndoPlanBlocker[]
  /** Server-keyed digest of the whole plan (source identity, handler·command contract, compensation
   * input, dependency tokens, changes·preserved·losses·blockers) — execution demands the same hash */
  planHash?: string
}

/** Contract metadata on every success response — the CURRENT revisions, distinguished from the result
 * itself: a replayed result was produced by an older contract, and the meta says what is true now. */
export interface ContractResponseMeta {
  protocolVersion: string
  catalogVersion?: string
  catalogRevision: string
  /** The caller's personal view revision — present on responses built with an identity; it moves when
   * their permissions move (the common protocol documents it on every success response) */
  viewRevision?: string
  commandVersion?: string
  commandRevision?: string
}

/** One entry of a catalog release's change list — what changed relative to the previous release */
export interface CatalogChangeRecord {
  kind?: 'command' | 'query' | 'errorCodes' | 'transitions' | 'protocol' | 'other'
  name?: string
  fromVersion?: string
  toVersion?: string
  compatibility?: 'breaking' | 'compatible'
  summary?: string
  migration?: string
  replacement?: string | null
  /** Roles allowed to read this record — absent = every authenticated identity */
  roles?: readonly string[]
}

/** The release declaration of the served catalog — registered at boot (registerCatalogRelease).
 * catalogVersion is the app-declared compatibility semver; changes describe what this release altered
 * relative to the previous one (the release-manifest validator checks them against the contract diff). */
export interface CatalogRelease {
  catalogVersion: string
  releasedAt?: string
  /** Revisions this release can serve a change list FROM — a diff is an optimization; anything else
   * answers fullRefreshRequired (the full catalog is always the source of truth) */
  previousRevisions?: readonly string[]
  changes?: readonly CatalogChangeRecord[]
}

/** Revision index computed once at seal — content fingerprints of the sealed contracts. Content-derived
 * and canonical: the same content yields the same revision no matter the registration order or how many
 * times the process boots; nothing here is a timestamp or a path. */
export interface CatalogRevisions {
  catalog: string
  commands: Record<string, string>
  queries: Record<string, string>
}

/** Stage names of the 9-stage gate — a fixed, published contract. GateError derives stageName from the
 * stage number through this table, so a wrong name at a throw site can never reach responses or audits. */
export const STAGE_NAMES: readonly string[] = [
  'registry', // 0
  'identify', // 1
  'delegation', // 2
  'policy', // 3
  'schema', // 4
  'precondition', // 5
  'invariant', // 6
  'transition', // 7
  'execute', // 8
]

/** A refusal with a stage number and a reason. Recorded as an attempt that did not succeed.
 * Attaching code adds a stable identifier and recovery guidance to responses and audits
 * (machines act on it without parsing sentences). */
export class GateError extends Error {
  code?: string
  recovery?: RecoveryHint
  stageName: string
  /** Set by the kernel when this refusal stands for an unexpected error: the number its response, its audit row and its
   * line on the standard error share. The error itself is the (non-enumerable) `cause` */
  incident?: string
  constructor(
    public stage: number,
    /** @deprecated derived from the stage number — whenever the stage is in STAGE_NAMES this argument is
     * ignored and the table value is published (I6 fixed contract); kept only as a fallback for unknown numbers */
    stageName: string,
    message: string,
    meta?: { code?: string; recovery?: RecoveryHint },
  ) {
    super(message)
    this.stageName = STAGE_NAMES[stage] ?? stageName
    if (meta?.code !== undefined) this.code = meta.code
    if (meta?.recovery !== undefined) this.recovery = meta.recovery
  }
}
