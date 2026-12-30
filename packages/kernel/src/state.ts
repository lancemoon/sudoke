/**
 * Kernel state — every registration site (commands·roles·transitions·event contracts·error codes·
 * policy·projector·protocol·queries·storage·seal·gate context) keeps its records in one process-wide
 * bundle. The module-level API ('@sudoke/kernel': registerCommand, executeCommand, db, …) operates on
 * this bundle; there is exactly one kernel per process.
 *
 * Bottom module: this file imports no other kernel module as a value (import type only) — everything
 * above (registries·gate·identity·…) may depend on the state, the state depends on nothing. Keep it that
 * way: a value import from here would create a load-order cycle whose TDZ failures depend on the
 * entry path.
 *
 * Registration is a boot-time act: the bundle is sealed after assembly completes (explicitly via
 * sealRegistries — assembly.ts, or automatically at the first execution — completeAssembly), and every
 * register* path across the kernel refuses late registration (assertOpenFor).
 *
 * Tests: node --test already isolates test files as separate processes. Within one file,
 * resetKernelForTests() starts a fresh bundle in place (the object reference is kept — the `db` proxy
 * and other long-lived bindings stay valid).
 */
import type { ZodType } from 'zod'
import type { AssemblyDiagnostic } from './diagnostics.js'
import type { IdentitySource } from './identity.js'
import type { KernelOptions } from './options.js'
import type { AppPolicy } from './policy.js'
import type { ProjectionHandler, RuleTables } from './projections.js'
import type { RefusalObserver } from './refusal-observer.js'
import type { StoragePort } from './storage.js'
import type {
  CatalogRelease,
  CatalogRevisions,
  CommandDefinition,
  ErrorCodeDefinition,
  EventTranslation,
  EventUndoPolicy,
  QueryDefinition,
  TransitionRule,
  UndoHandler,
  UndoMayRead,
} from './types.js'

/** One projection rule with the tables it declares, its own or its group's */
export interface RegisteredRule extends Readonly<Required<RuleTables>> {
  readonly apply: ProjectionHandler
}

/** Registered projector — the app contract (AppProjector) with its rules collected by event type */
export interface RegisteredProjector {
  initTables: readonly string[]
  preservedTables: ReadonlyArray<{ table: string; reason: string }>
  outsideTables: ReadonlyArray<{ table: string; reason: string }>
  rules: ReadonlyMap<string, RegisteredRule>
}

export interface KernelState {
  commands: Map<string, CommandDefinition<any, any>>
  roles: Set<string>
  machines: Map<string, readonly TransitionRule[]>
  eventContracts: Map<string, ZodType>
  errorCodes: Map<string, ErrorCodeDefinition>
  policy: AppPolicy | null
  /** Where accounts come from (registerIdentitySource) */
  identitySource: IdentitySource | null
  projector: RegisteredProjector | null
  /** The names outsideLedger was asked for before the seal, which judges them */
  outsideNames: Set<string>
  /** Whether the engine observes which tables app code changes (enableTableCheck) */
  tableCheck: boolean
  protocolLines: readonly string[] | null
  /** The app's kernel options (registerKernelOptions) — null when the app declares none (all defaults) */
  options: Readonly<KernelOptions> | null
  /** Who is told about refusals (registerRefusalObserver) — null when nobody is */
  refusalObserver: RefusalObserver | null
  queries: Map<string, QueryDefinition>
  storage: StoragePort | null
  sealed: boolean
  /** Undo policy per event type (registerUndoPolicies) — the kernel requires full coverage */
  undoPolicies: Map<string, EventUndoPolicy>
  /** Undo handlers by id (registerUndoHandler) — domain-owned compensation planners */
  undoHandlers: Map<string, UndoHandler>
  /** The app-wide default origin-read gate (registerUndoReadGate) — serves any undo policy that
   * declares no mayRead of its own; null until registered (one per assembly) */
  undoReadGate: UndoMayRead | null
  /** Which fields each event type touches, for the kernel's declared field undo (registerFieldUndo
   * fills it from its `fields`, registerUndoTouches from the rest) — '*' = every field (lifecycle),
   * [] = none (append-only side records). An event type absent here is treated as touching every field */
  undoFieldTouches: Map<string, '*' | readonly string[]>
  /** Event payload format versions per type (registerEventVersions) — absent = 1 */
  eventVersions: Map<string, number>
  /** The steps from one version of an event type to the next (registerEventTranslations), by the version a step reads */
  eventTranslations: Map<string, Readonly<Record<number, EventTranslation>>>
  /** The served catalog release declaration (registerCatalogRelease) — null when the app declares none */
  catalogRelease: CatalogRelease | null
  /** Content fingerprints computed once at seal (completeAssembly fills this) */
  revisions: CatalogRevisions | null
  /** What the seal found worth saying about the assembly (completeAssembly fills this) — null until sealed */
  diagnostics: readonly AssemblyDiagnostic[] | null
  /** Findings that others than the kernel handed in (registerAssemblyDiagnostic), by their code */
  contributedDiagnostics: Map<string, AssemblyDiagnostic>
  /** The last diagnosis of an unprepared database that was printed, and when (unprepared.ts) */
  notPreparedTold: { hint: string; at: number } | null
  /** Roles that accounts have and the assembly does not know, as far as the operator was told (identity.ts) */
  unknownRolesTold: Set<string>
  /** Queries whose rows named no target to check, as far as the operator was told (queries.ts) */
  uncheckedQueriesTold: Set<string>
}

/** Kernel-common error codes — refusals the 9-stage gate and the query entry raise themselves. Seeded into
 * the state at creation; the domain registers its business codes beside them (registerErrorCodes). */
const KERNEL_COMMON_ERROR_CODES: Record<string, ErrorCodeDefinition> = {
  'gate.unknown_command': { description: 'Call to an unregistered command (stage 0 registry)', recovery: 'stop' },
  'auth.token_invalid': { description: 'Missing or invalid token (expired/revoked) — re-login or reissue the token (stage 1 identify)', recovery: 'reauthenticate' },
  'auth.login_failed': { description: 'Login credential mismatch or malformed request — fix the input and retry', recovery: 'fix_input' },
  'gate.delegation_denied': { description: "Command outside the delegation token's scope (stage 2 delegation)", recovery: 'stop' },
  'gate.role_denied': { description: 'Role not allowed (stage 3 policy)', recovery: 'stop' },
  'gate.assurance_required': { description: "The session's authentication assurance does not meet the command's declared requirement — authenticate again at the required level (e.g. complete MFA), then retry (stage 3 policy)", recovery: 'reauthenticate' },
  'policy.denied': { description: 'App-policy scope refusal — e.g. target outside the assigned scope (stage 3 policy)', recovery: 'stop' },
  'policy.unregistered': { description: 'App policy not registered — assembly defect (stage 3 policy)', recovery: 'stop' },
  'auth.relogin_required': { description: 'Identity invalid at execution time (e.g. deactivated) — re-login required (stage 3)', recovery: 'reauthenticate' },
  'gate.schema_invalid': { description: 'Input violates the command schema (stage 4 schema)', recovery: 'fix_input' },
  'gate.option_not_supported': { description: 'Protocol option (requestKey·dryRun) in an unsupported place — batch items carry no options; batch-level dryRun is not supported (dry-run each command individually)', recovery: 'fix_input' },
  'gate.idempotency_key_conflict': { description: 'Different input reusing the same requestKey (stage 6 invariants)', recovery: 'fix_input' },
  'gate.transition_denied': { description: 'Illegal transition from the current status (stage 7 transitions)', recovery: 'refresh' },
  'gate.transition_mismatch': { description: 'The command ran and ended in a status its transition table does not lead to — assembly defect, rolled back (stage 8 execute)', recovery: 'stop' },
  'gate.transition_unregistered': { description: 'Reference to an unregistered transition table — assembly defect (stage 7)', recovery: 'stop' },
  'gate.event_contract_violation': { description: 'Event violates its format contract — assembly defect (stage 8 execute)', recovery: 'stop' },
  'gate.output_contract_violation': { description: 'Command result violates its output contract — assembly defect (stage 8 execute)', recovery: 'stop' },
  'gate.direct_write': { description: 'A hook tried to write through db — hooks only read: state changes are events, and tables outside the ledger are written through outsideLedger — assembly defect (the stage is the hook\'s, 8 where it has none of its own)', recovery: 'stop' },
  'gate.undeclared_write': { description: 'App code changed a table it does not declare: a projection rule one that is not in its writes, a hook one that is not declared outside the ledger — assembly defect, found by the table check, which is for tests and staging (the stage is the hook\'s, 8 for a rule)', recovery: 'stop' },
  'gate.busy': { description: 'Other writes kept the line busy for longer than this one waits — nothing was executed; send the same request again in a moment, with the same requestKey (stage 8 execute)', recovery: 'retry' },
  'gate.idle_limit': { description: 'The command was ended because it waited longer than the storage allows for something other than the database while it held the line of writers — everything it wrote was rolled back, what it sent elsewhere was not. Sending it again repeats the wait; the app has to do the waiting outside the command, or raise the limit (stage 8 execute)', recovery: 'stop' },
  'gate.storage_not_prepared': { description: 'The database is not prepared for this version of the app: the kernel\'s tables are missing or of an older generation — nothing was executed. The operator has to apply the schema step; the standard error says which. Commands, undo and queries refuse with it (stage 8 execute)', recovery: 'stop' },
  'gate.execution_failed': { description: 'Unclassified execution error (stage 8 execute)', recovery: 'stop' },
  'gate.erasure_selection_invalid': { description: 'The command selected rows for an erasure in a way that cannot be meant: nothing, an unreadable selection, or a target or sequence that is not there — nothing was changed (stage 8 execute)', recovery: 'fix_input' },
  'gate.erasure_fields_invalid': { description: 'The command asked to drop retired fields without naming them where the contract cannot tell, or named one that is in use or that nothing has — nothing was changed; defect in the command (stage 8 execute)', recovery: 'stop' },
  'gate.precondition_error': { description: 'Unclassified precondition error — the domain should throw GateError with a registered code (stage 5)', recovery: 'stop' },
  'gate.invariant_error': { description: 'Unclassified invariant error — the domain should throw GateError with a registered code (stage 6)', recovery: 'stop' },
  'query.unknown': { description: 'Call to an unregistered query', recovery: 'stop' },
  'query.delegation_denied': { description: "Query outside what the delegation may read, or a call without a target where the delegation is limited to targets (stage 2 delegation)", recovery: 'stop' },
  'query.role_denied': { description: 'Query role not allowed (stage 3 policy)', recovery: 'stop' },
  'query.assurance_required': { description: "The session's authentication assurance does not meet the query's declared requirement — authenticate again at the required level, then retry (stage 3 policy)", recovery: 'reauthenticate' },
  'query.params_invalid': { description: 'Query params violate the query contract', recovery: 'fix_input' },
  'query.execution_failed': { description: 'Query handler error (often transient — safe to retry)', recovery: 'retry' },
  'query.scope_violation': { description: 'The query answered rows outside what the caller may read — nothing was handed out; assembly defect in the query handler (stage 8 execute)', recovery: 'stop' },
  // Contract-versioning refusals — no canForce: a stale contract is never a warning to override
  'gate.contract_required': { description: 'Write without a contract — every write carries contract:{commandVersion,commandRevision,protocolVersion} beside the business input', recovery: 'fix_input' },
  'gate.contract_changed': { description: 'Write sent with an outdated command contract — read the catalog status and changes, re-learn the fields, then resend with the current contract', recovery: 'refresh' },
  'surface.writes_disabled': { description: 'The app has paused writes on this surface — nothing was executed; reads still work. Tell the user and try again later', recovery: 'stop' },
  // Undo (restore) refusals — none are forceable: hard conflicts and plan movement are never warnings
  'undo.source_not_found': { description: 'No domain event at that sequence (or the row is an audit record — audit rows are never undo targets)', recovery: 'stop' },
  'undo.unavailable': { description: 'The event type has no undo support — the registered policy says unavailable', recovery: 'stop' },
  'undo.storage_capability_missing': { description: 'The registered storage engine lacks the operation-ledger capability — undo needs exact operation lookups', recovery: 'stop' },
  'undo.already_undone': { description: 'The operation was undone once, and may have been restored since — undo the last operation of that chain instead (undoNext)', recovery: 'stop' },
  'undo.plan_changed': { description: 'The undo plan changed since the preview (state·permission·contract moved) — preview again and confirm the new plan hash', recovery: 'refresh' },
  'undo.confirmation_required': { description: 'The plan reports losses — resend the same plan with acceptLosses:true to confirm them explicitly', recovery: 'fix_input' },
  'undo.legacy_operation_unknown': { description: 'Legacy event written before operation metadata — the operation grouping cannot be proven, undo is refused', recovery: 'stop' },
  'undo.snapshot_missing': { description: 'The prior-state snapshot the compensation needs is missing from the ledger', recovery: 'stop' },
  'undo.content_erased': { description: 'A value the compensation needs was erased from the ledger on purpose, so the state before the operation is no longer known', recovery: 'stop' },
  'undo.operation_mixed_policies': { description: 'The operation mixes event types with different undo policies — a single compensation cannot cover it', recovery: 'stop' },
  'undo.plan_invalid': { description: 'The undo handler returned an invalid plan — handler defect', recovery: 'stop' },
  'undo.target_missing': { description: 'The target of the operation no longer exists — restore it first, then undo', recovery: 'stop' },
  'undo.later_change': { description: 'A later operation changed the same fields of this target — undo that later operation first (sequence decides, not the value)', recovery: 'stop' },
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)

/** The registry's copy-and-freeze: deep-copies every plain object·array, keeps everything else by
 * reference (functions, class instances — zod schemas —, primitives), then freezes the copy. Two
 * guarantees in one pass: (1) the registrant's own object is never touched — no hidden freeze side
 * effect on the caller, later mutations of theirs never reach the registry; (2) what the registry
 * stores and returns shares no plain object with anyone, and ESM strict mode turns any tamper into an
 * immediate TypeError instead of a silent no-op. */
export function frozenCopyOf<T>(v: T): T {
  if (Array.isArray(v)) return Object.freeze(v.map(frozenCopyOf)) as T
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) out[k] = frozenCopyOf(val)
    return Object.freeze(out) as T
  }
  return v
}

export function freshKernelState(): KernelState {
  return {
    commands: new Map(),
    roles: new Set(),
    machines: new Map(),
    eventContracts: new Map(),
    // seeded frozen, same discipline as registerErrorCodes — every definition leaves the registry frozen
    errorCodes: new Map<string, ErrorCodeDefinition>(
      Object.entries(KERNEL_COMMON_ERROR_CODES).map(([code, def]) => [code, frozenCopyOf(def)]),
    ),
    policy: null,
    identitySource: null,
    projector: null,
    outsideNames: new Set(),
    tableCheck: false,
    protocolLines: null,
    options: null,
    refusalObserver: null,
    queries: new Map(),
    storage: null,
    sealed: false,
    undoPolicies: new Map(),
    undoHandlers: new Map(),
    undoReadGate: null,
    undoFieldTouches: new Map(),
    eventVersions: new Map(),
    eventTranslations: new Map(),
    catalogRelease: null,
    revisions: null,
    diagnostics: null,
    contributedDiagnostics: new Map(),
    notPreparedTold: null,
    unknownRolesTold: new Set(),
    uncheckedQueriesTold: new Set(),
  }
}

/** The process kernel state — every module-level function operates on it */
export const defaultKernelState: KernelState = freshKernelState()

/** Test-only — resets the process kernel state in place (same object reference, so long-lived bindings
 * like the `db` proxy stay valid). Production code never calls this; isolation between test files is
 * already provided by node --test running each file as its own process. */
export function resetKernelForTests(): void {
  Object.assign(defaultKernelState, freshKernelState())
}

/** Seals the state — called after assembly and the consistency check. Late registration is a defect */
export function sealFor(s: KernelState): void {
  s.sealed = true
}

export const registriesSealed = (): boolean => defaultKernelState.sealed

/** Guard used at the top of every register* function across the kernel */
export function assertOpenFor(s: KernelState, what: string): void {
  if (s.sealed)
    throw new Error(`Registries are sealed — ${what} after assembly is a defect (contracts must not change during execution)`)
}

/** Guard of the contracts an assembly has exactly ONE of (storage, policy, projector, protocol lines, options,
 * release): a second call would silently drop what the first one registered */
export function assertUnset(current: unknown, what: string): void {
  if (current !== null) throw new Error(`${what} is called twice — there is one per assembly; combine the declarations and register them once`)
}
