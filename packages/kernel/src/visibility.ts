/**
 * Permission visibility — the single derivation that decides which registered commands·queries·
 * transition rules a given identity may be told about. The gate enforces permissions at run time
 * (stage 2 delegation · stage 3 policy); this module answers the catalog-side question "what may
 * this identity see in its manual?" using the SAME predicates, shared by construction:
 *
 *  - roleAllowsCommand·delegationScopeEntries, and for queries roleAllowsQuery·delegationReadOf, are the
 *    checks of the gate and of executeQuery themselves, extracted as pure functions so that they and
 *    every catalog surface (REST /api/catalog · MCP catalog tool · MCP tool list) can never drift apart.
 *  - What an entry of a delegation says is read by delegationGrantOf and nowhere else, here, in permissions.ts and in the app.
 *  - Derivation is read-only: it inspects definitions and the identity object only — no targetOf,
 *    no app-policy calls, no storage reads, no command execution, no dry-run, no audit. Building
 *    a catalog for any identity is side-effect free.
 *
 * The kernel knows no role names or business rules: role vocabulary and scope-kind meaning stay
 * with the app (registerRoles · app policy). Delegation target restrictions surface the raw scope
 * suffixes — interpreting what a target names is the reader's (app policy's) job.
 */
import { allCommands, allQueries, allTransitionMachines } from './registry.js'
import { GateError, type CommandDefinition, type Identity, type QueryDefinition, type Role, type TransitionRule } from './types.js'

/** Stage-3 role predicate — the gate refuses with its own message when this returns false */
export function roleAllowsCommand(def: CommandDefinition<any>, role: Role): boolean {
  return def.allowedRoles.includes(role)
}

/** Stage-3 session-assurance predicate — a definition that declares allowedAssurances runs only on a
 * session carrying one of them. Membership only: the kernel knows no ordering between levels. An
 * identity without a session assurance never satisfies a declared requirement (fail closed); a
 * definition without the declaration is satisfied by every identity. Shared by the gate, the query
 * entry and every visibility derivation, like roleAllowsCommand. */
export function assuranceAllows(def: { allowedAssurances?: readonly string[] }, identity: Pick<Identity, 'session'>): boolean {
  if (!def.allowedAssurances) return true
  const assurance = identity.session?.assurance
  return assurance !== undefined && def.allowedAssurances.includes(assurance)
}

/** What one entry of a delegation grants */
export interface DelegationGrant {
  /** Whether it covers commands, and whether it covers queries. `*` and `*:target` cover both */
  commands: boolean
  queries: boolean
  /** The one command or query it covers, or '*' for all of them */
  name: string
  /** The only target it covers, as the entry spells it — the app policy says what that is. Absent when the entry limits none.
   * An empty text is a limit too: compare with undefined */
  target?: string
}

/** Reads one entry of a delegation (`identity.delegation.scopes`) — the ONE reading, for the gate, for executeQuery and for an
 * app that has to know what an entry covers. The entries: 'command', 'read:query', 'read:*' (every query) and '*' (every command and
 * every query), each may end in ':target', and a target may hold colons itself. It knows no registry: an entry that names nothing there
 * is grants nothing. An entry with a target never covers a command or query without a scope. */
export function delegationGrantOf(entry: string): DelegationGrant {
  const reads = entry.startsWith('read:')
  // 'read:query:target' → ['query', 'target'] · '*:target' → ['*', 'target']
  const spec = reads ? entry.slice('read:'.length) : entry
  const at = spec.indexOf(':')
  const name = at < 0 ? spec : spec.slice(0, at)
  return { commands: !reads, queries: reads || name === '*', name, ...(at < 0 ? {} : { target: spec.slice(at + 1) }) }
}

/** Scope entries attached to a command ('*' or an exact name match) — the selection half of the
 * gate's delegation check (G-05: entries of other commands never mix in). Target-restricted
 * entries ('cmd:target') are included as-is; what a target refers to is the app policy's business */
export function delegationScopeEntries(scopes: readonly string[], commandName: string): string[] {
  return scopes.filter((entry) => {
    const { commands, name } = delegationGrantOf(entry)
    return commands && (name === '*' || name === commandName)
  })
}

/** The targets that entries limit what they cover to — undefined when one of them limits nothing */
export function targetsOfEntries(entries: readonly string[]): string[] | undefined {
  const targets = entries.flatMap((entry) => delegationGrantOf(entry).target ?? [])
  return targets.length < entries.length ? undefined : targets
}

/** What a delegation lets its holder read of one query — shared by executeQuery, the visibility answer and the
 * catalog. An entry that names a command grants no read. `targets` are the raw
 * suffixes, present when every covering entry has one. Those never cover a query without a scope: no target can be
 * proven for it. `entered` tells the two refusals apart: no entry at all, or only entries that cannot apply. */
export function delegationReadOf(
  del: NonNullable<Identity['delegation']>,
  def: QueryDefinition,
): { visible: false; entered: boolean } | { visible: true; targets?: string[] } {
  const entries = del.scopes.filter((entry) => {
    const { queries, name } = delegationGrantOf(entry)
    return queries && (name === '*' || name === def.name)
  })
  if (entries.length === 0) return { visible: false, entered: false }
  const targets = targetsOfEntries(entries)
  if (!targets) return { visible: true }
  return queryScopeOf(def) === 'none' ? { visible: false, entered: true } : { visible: true, targets: [...new Set(targets)] }
}

/** The scope kind of a query — leaving it out means 'none' */
export const queryScopeOf = (def: QueryDefinition): string => def.scope ?? 'none'

/** Stage-3 role predicate of a query — omitted allowedRoles are open to every role */
export function roleAllowsQuery(def: QueryDefinition, role: Role): boolean {
  return !def.allowedRoles || def.allowedRoles.includes(role)
}

/** Target restriction attached to a visible command or query — how the catalog says "allowed, but not everywhere" */
export type CommandRestriction =
  /** scope kind ≠ 'none': every call's target is re-approved by the app policy at run time */
  | { type: 'target-policy' }
  /** the delegation covers only these targets (raw scope suffixes, interpreted by the app policy) */
  | { type: 'delegation-targets'; targets: string[] }

/** The same answer for a query */
export type QueryAccess = CommandAccess

export type CommandAccess = { visible: false } | { visible: true; restriction?: CommandRestriction }

/** The delegation entry decision behind the visibility answer and the refusal derivation — the ONE
 * place the entry rules live (command selection via delegationScopeEntries; a target-restricted-only
 * entry set never covers a target-free command, because the gate extracts no target from it) */
function delegationViewOf(
  del: NonNullable<Identity['delegation']>,
  def: CommandDefinition<any>,
): { visible: false } | { visible: true; targets?: string[] } {
  const entries = delegationScopeEntries(del.scopes, def.name)
  if (entries.length === 0) return { visible: false }
  const targets = targetsOfEntries(entries)
  if (!targets) return { visible: true }
  return def.scope === 'none' ? { visible: false } : { visible: true, targets }
}

/** Whether (and under what restriction) an identity may be told about a command. Pure — no input,
 * no targetOf, no policy call: a delegation with only target-restricted entries is announced as
 * restricted rather than proven per-target (proving needs an input; the gate re-checks at execution).
 * A scope:'none' command with only target-restricted entries is NOT announced — the gate extracts
 * no target from it (no targetOf), so the delegation check can never pass. The catalog never
 * promises what the gate will refuse. */
export function commandAccessOf(def: CommandDefinition<any>, identity: Identity | null): CommandAccess {
  if (!identity) return { visible: false }
  if (!roleAllowsCommand(def, identity.role)) return { visible: false }
  // a session below the declared assurance is refused on EVERY call, so the command is not announced
  // to it (the catalog never promises what the gate will refuse) — a step-up shows it on the next list
  if (!assuranceAllows(def, identity)) return { visible: false }
  if (identity.delegation) {
    const view = delegationViewOf(identity.delegation, def)
    if (!view.visible) return { visible: false }
    if (view.targets)
      return {
        visible: true,
        restriction: { type: 'delegation-targets', targets: view.targets },
      }
  }
  return def.scope !== 'none' ? { visible: true, restriction: { type: 'target-policy' } } : { visible: true }
}

/** The refusal for a command this identity may not approach at all — the SAME internal rules
 * commandAccessOf applies (role, session assurance, delegation scope entries), derived in this one place so
 * that a check beside the gate (undo's plan-entry gate, a surface that hands out one command's contract)
 * answers with the accurate stage·code without re-stating them. Undefined when the command IS accessible —
 * which is not yet a permission to run it: the gate still judges the target of every call.
 * `subject` only shapes the sentence (e.g. 'compensation command'). Pure, like every visibility derivation. */
export function commandAccessRefusalOf(
  def: CommandDefinition<any>,
  identity: Identity | null,
  subject = 'command',
): GateError | undefined {
  if (commandAccessOf(def, identity).visible) return undefined
  if (identity?.delegation && !delegationViewOf(identity.delegation, def).visible)
    return new GateError(
      2,
      'delegation',
      `The ${subject} '${def.name}' is outside this delegation's scopes — this token's scopes: ${identity.delegation.scopes.join(', ')}`,
      { code: 'gate.delegation_denied' },
    )
  if (identity && roleAllowsCommand(def, identity.role) && !assuranceAllows(def, identity))
    return new GateError(3, 'policy', `The ${subject} '${def.name}' requires a session assurance of [${(def.allowedAssurances ?? []).join('/')}] — authenticate again at that level`, {
      code: 'gate.assurance_required',
    })
  return new GateError(3, 'policy', `The ${subject} '${def.name}' is not allowed for the current identity`, {
    code: 'gate.role_denied',
  })
}

/** Whether (and under what restriction) an identity may be told about a query — the counterpart of commandAccessOf, and
 * as pure: no targetOf, no policy call, no storage. A public query is visible to everyone without a restriction,
 * because executeQuery asks nobody who they are. */
export function queryAccessOf(def: QueryDefinition, identity: Identity | null): QueryAccess {
  if (def.public === true) return { visible: true }
  if (!identity || !roleAllowsQuery(def, identity.role) || !assuranceAllows(def, identity)) return { visible: false }
  if (identity.delegation) {
    const read = delegationReadOf(identity.delegation, def)
    if (!read.visible) return { visible: false }
    if (read.targets) return { visible: true, restriction: { type: 'delegation-targets', targets: read.targets } }
  }
  return queryScopeOf(def) !== 'none' ? { visible: true, restriction: { type: 'target-policy' } } : { visible: true }
}

/** Queries this identity may be told about — exactly those executeQuery can answer it */
export function visibleQueriesFor(identity: Identity | null): QueryDefinition[] {
  return allQueries().filter((q) => queryAccessOf(q, identity).visible)
}

/** Transition rules this identity may act on — a rule stays when its command is visible to the
 * identity AND the rule's roles include the identity's role. Machines with no remaining rule are
 * dropped entirely (an empty table would read as "everything forbidden" instead of "nothing to say") */
export function visibleTransitionMachinesFor(identity: Identity | null): Record<string, readonly TransitionRule[]> {
  if (!identity) return {}
  const visible = new Set(allCommands().filter((def) => commandAccessOf(def, identity).visible).map((def) => def.name))
  const out: Record<string, readonly TransitionRule[]> = {}
  for (const [machine, rules] of Object.entries(allTransitionMachines())) {
    const kept = rules.filter((r) => visible.has(r.command) && r.roles.includes(identity!.role))
    if (kept.length > 0) out[machine] = kept
  }
  return out
}
