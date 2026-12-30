/**
 * Catalog contracts — versions, revisions and the single manifest.
 *
 * A revision is a content fingerprint: a deterministic digest of the sealed contract content.
 * The same content yields the same revision no matter the registration order or how many times the
 * process boots (no timestamps, no paths, no runtime identity inside the hashed material — canonical
 * serialization sorts object keys at every depth and preserves only meaningful array order). A revision
 * change therefore MEANS a content change; it never proves compatibility — semver correctness stays a
 * human declaration the release-manifest validator checks (releases.ts). Lists whose order means nothing (roles, error
 * codes, transition rules) are hashed as sets; the values of an enum keep theirs, because the catalog and every form built
 * from it show them in that order.
 *
 * Fields the kernel derives (catalogRevision·command·query revisions·viewRevision) are unkeyed digests
 * (stable and comparable across restarts); the undo plan hash in undo.ts is the one keyed digest — it
 * may embed business values, so it is HMAC'd with the deployment's server key, like the idempotency hash.
 *
 * viewRevision is the caller's personal view (visible contracts + permission perspective). The identity
 * itself is never hashed — two users with the same view get the same viewRevision, so consumers may
 * cache by viewRevision while role·delegation changes naturally move it.
 */
import { createHash } from 'node:crypto'
import { canonicalJson, sortedByName, sortedEntries, sortedSet } from './canonical.js'
import { markedPathsOf } from './contract-marks.js'
import { describeShape, descriptionOf, fingerprintShape } from './contract-shape.js'
import type { ContractShape } from './contract-tree.js'
import { protocolPreamble } from './protocol.js'
import {
  allCommands,
  allErrorCodes,
  allEventContractTypes,
  allQueries,
  allTransitionMachines,
  allUndoPolicies,
  errorCodeOf,
  eventContractOf,
  eventVersionOf,
  inputShapeOf,
  lookupCommand,
  lookupQuery,
  undoHandlerOf,
} from './registry.js'
import { defaultKernelState } from './state.js'
import type { CatalogChangeRecord, CatalogRevisions, CommandDefinition, ContractResponseMeta, EventUndoPolicy, Identity, QueryDefinition, TransitionRule } from './types.js'
import { commandAccessOf, queryAccessOf, queryScopeOf, visibleTransitionMachinesFor, type CommandRestriction } from './visibility.js'

/** Names the way revisions are computed. Digests of two generations say nothing about each other, whatever they are of, so
 * the prefix changes with every change of the algorithm (r1: until 0.14) and no old revision equals a new one */
const REVISION_SCHEME = 'r2:'
const revisionOf = (v: unknown) => REVISION_SCHEME + createHash('sha256').update(canonicalJson(v)).digest('hex')

/** The kernel protocol format version — the shape of catalog·common request/response·undo contracts
 * this kernel speaks. Managed by kernel semver releases, independent of the npm package version and of
 * any app's catalogVersion. */
export const PROTOCOL_VERSION = '1.3.0'

/** Transition rules as they are hashed: neither the order of a table nor that of its roles says anything */
const hashedRules = (rules: readonly TransitionRule[]) =>
  rules
    .map((r) => ({ from: r.from, to: r.to, command: r.command, roles: sortedSet(r.roles) }))
    .sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1))

/** The full contract content of one command — hashed into its revision and embeddable into release
 * manifests (the validator's structural breaking detection diffs these trees). Shared error-code
 * definitions fold in, so a dictionary change moves every command it touches, and so do the transition rules stage 7
 * applies to this command: those `transition.command` names in its machine, which may be another command's. */
export function commandContractShape(def: CommandDefinition<any>): unknown {
  const errors = sortedSet(def.errors ?? []).map((code) => {
    const e = errorCodeOf(code)
    return [code, e ? { description: e.description, recovery: e.recovery, ...(e.canForce ? { canForce: true } : {}) } : null]
  })
  const { transition } = def
  const transitions = !transition
    ? []
    : hashedRules((allTransitionMachines()[transition.machine] ?? []).filter((r) => r.command === transition.command)).map(({ command: _, ...rule }) => ({ machine: transition.machine, ...rule }))
  return {
    kind: 'command',
    name: def.name,
    version: def.version ?? null,
    behaviorRevision: def.behaviorRevision ?? null,
    description: def.description,
    example: def.example ?? null,
    deprecated: def.deprecated ?? null,
    allowedRoles: sortedSet(def.allowedRoles),
    // part of the contract only when declared — a requirement appearing, vanishing or changing moves
    // this command's revision; commands without one keep the wrapper they always had
    ...(def.allowedAssurances ? { allowedAssurances: sortedSet(def.allowedAssurances) } : {}),
    scope: def.scope,
    input: fingerprintShape(def.input),
    output: fingerprintShape(def.output),
    errors,
    transitions,
  }
}

/** The full contract content of one query — read contracts version too, so surfaces can detect read drift */
export function queryContractShape(def: QueryDefinition): unknown {
  return {
    kind: 'query',
    name: def.name,
    version: def.version ?? null,
    behaviorRevision: def.behaviorRevision ?? null,
    description: def.description,
    // the name this field had until 0.15 — a key of the recorded form, so renaming the field moved no revision and no release manifest
    clientScoped: def.callerScoped,
    public: def.public ?? null,
    allowedRoles: def.allowedRoles ? sortedSet(def.allowedRoles) : null,
    ...(def.allowedAssurances ? { allowedAssurances: sortedSet(def.allowedAssurances) } : {}),
    // likewise part of the contract only when declared: a query without a scope keeps the revision it always had
    ...(queryScopeOf(def) !== 'none' ? { scope: def.scope } : {}),
    params: sortedEntries(def.params ?? {}).map(([k, v]) => [k, fingerprintShape(v)]),
    output: fingerprintShape(def.output),
  }
}

/** The contract of one event type, for a release manifest and for the catalog revision. A payload is judged when it is written
 * and read back for good, so its shape goes with the version it is recorded under (1 when none is declared). No command
 * and no query revision contains it: a caller sends and receives no event. */
export function eventContractShape(type: string): { kind: 'event'; type: string; version: number; shape: ContractShape } {
  const contract = eventContractOf(type)
  if (!contract) throw new Error(`Unregistered event type: ${type}`)
  return { kind: 'event', type, version: eventVersionOf(type) ?? 1, shape: fingerprintShape(contract) }
}

/** Computes the revision index of the sealed assembly — called by completeAssembly right before the
 * seal. Everything hashed here is registry content; nothing depends on time or boot count. */
export function computeCatalogRevisions(): CatalogRevisions {
  const commands: Record<string, string> = {}
  for (const def of allCommands()) commands[def.name] = revisionOf(commandContractShape(def))
  const queries: Record<string, string> = {}
  for (const def of allQueries()) queries[def.name] = revisionOf(queryContractShape(def))
  const catalog = revisionOf({
    kind: 'catalog',
    protocolVersion: PROTOCOL_VERSION,
    commands: sortedEntries(commands),
    queries: sortedEntries(queries),
    errorCodes: sortedEntries(allErrorCodes())
      .map(([code, def]) => [code, { description: def.description, recovery: def.recovery, ...(def.canForce ? { canForce: true } : {}) }]),
    transitions: sortedEntries(allTransitionMachines())
      .map(([machine, rules]) => [machine, hashedRules(rules)]),
    undoPolicies: sortedEntries(allUndoPolicies())
      .map(([type, p]) => [type, { ...publishedUndoPolicy(p), ...(p.roles ? { roles: sortedSet(p.roles) } : {}) }]),
    events: sortedSet(allEventContractTypes()).map(eventContractShape),
    protocol: protocolPreamble(),
  })
  return { catalog, commands, queries }
}

/** The published form of an undo policy — supported entries carry the HANDLER's version and the
 * DECLARED compensation command: the handler contract (what it plans, how it judges conflicts) is
 * part of the undo surface, so its version and declaration move the catalog revision and show in the
 * catalog document. (Event-scoped policies cannot be folded into per-command revisions statically —
 * which command compensates for an event is a plan-time decision. catalogRevision·catalogStatus is
 * the discovery surface for policy and handler changes.) */
export function publishedUndoPolicy(p: EventUndoPolicy) {
  // the mayRead hook is enforcement, not published contract (functions never serialize); `roles` IS
  // published — it scopes this entry's catalog exposure and moves the catalog revision when it changes
  return p.kind === 'supported'
    ? {
        kind: p.kind,
        handlerId: p.handlerId,
        handlerVersion: undoHandlerOf(p.handlerId)?.version ?? null,
        compensationCommand: undoHandlerOf(p.handlerId)?.compensationCommand ?? null,
        ...(p.roles ? { roles: [...p.roles] } : {}),
      }
    : {
        kind: p.kind,
        code: p.code,
        reason: p.reason,
        // published only when declared — an unclassified entry keeps its earlier published shape
        ...(p.category ? { category: p.category } : {}),
        ...(p.roles ? { roles: [...p.roles] } : {}),
      }
}

/** Catalog exposure of undo policies — an entry scoped with `roles` shows only to those roles; an
 * unscoped entry shows to every AUTHENTICATED identity. Exposure never mirrors the mayRead verdict
 * (reading a policy entry and reading an operation are different questions). */
function visibleUndoPoliciesFor(identity: Identity | null) {
  return Object.fromEntries(
    sortedEntries(allUndoPolicies())
      .filter(([, p]) => identity !== null && (!p.roles || p.roles.includes(identity.role)))
      .map(([type, p]) => [type, publishedUndoPolicy(p)]),
  )
}

function requireRevisions(): CatalogRevisions {
  const revisions = defaultKernelState.revisions
  if (!revisions) throw new Error('Catalog revisions are computed at seal — the assembly is not sealed yet (completeAssembly)')
  return revisions
}

/** The sealed content revision of one command — stable until its contract content changes */
export function commandRevisionOf(name: string): string | undefined {
  return defaultKernelState.revisions?.commands[name]
}

/** The sealed content revision of one query */
export function queryRevisionOf(name: string): string | undefined {
  return defaultKernelState.revisions?.queries[name]
}

/** The sealed revision of the whole catalog (all contracts, regardless of visibility) */
export function catalogRevisionOf(): string {
  return requireRevisions().catalog
}

/** The revision of what THIS identity may see — the identity itself is not hashed; the permission
 * perspective is: role, delegation scope shape, the assignment (business) scopes, and per-command and
 * per-query restrictions. Assignment scopes join because a scope change re-decides every target-policy command
 * for this caller — the view genuinely moved. Raw sorted scope strings only (no secrets, no user id). */
export function viewRevisionOf(identity: Identity | null): string {
  const revisions = requireRevisions()
  const hashedRestriction = (r: CommandRestriction | undefined) => (r?.type === 'delegation-targets' ? { ...r, targets: sortedSet(r.targets) } : (r ?? null))
  // access only — this runs on every successful write, so it never builds the commands' documentation
  const commands = sortedByName(allCommands()).flatMap((def) => {
    const access = commandAccessOf(def, identity)
    return access.visible ? [[def.name, revisions.commands[def.name] ?? null, hashedRestriction(access.restriction)]] : []
  })
  const queries = sortedByName(allQueries()).flatMap((q) => {
    const access = queryAccessOf(q, identity)
    return access.visible ? [[q.name, revisions.queries[q.name] ?? null, hashedRestriction(access.restriction)]] : []
  })
  return revisionOf({
    kind: 'view',
    catalog: revisions.catalog,
    role: identity?.role ?? null,
    delegation: identity?.delegation ? { scopes: [...identity.delegation.scopes].sort() } : null,
    assignment: identity ? [...(identity.scopes ?? [])].sort() : null,
    commands,
    queries,
    transitions: sortedEntries(visibleTransitionMachinesFor(identity)).map(([machine, rules]) => [machine, hashedRules(rules)]),
  })
}

/** Which inputs of a command are marked, by kind — `fields` is documentation by name and has no place for it. Absent without
 * marks */
function inputMarksOf(def: CommandDefinition<any>): { inputMarks?: { personal?: string[]; secret?: string[] } } {
  const { personal, secret } = markedPathsOf(def.input)
  if (personal.length + secret.length === 0) return {}
  return { inputMarks: { ...(personal.length > 0 ? { personal } : {}), ...(secret.length > 0 ? { secret } : {}) } }
}

/** Catalog guidance — every surface (REST /api/catalog, MCP catalog tool) derives from here.
 * Content (descriptions·examples·roles) comes from registered command definitions; this formatter knows only the shape.
 * output (the shape of a successful result) and errors (raisable business error codes) are published here too —
 * the same derivation used for query outputs. */
export function catalogMeta() {
  return allCommands().map((d) => ({
    name: d.name,
    description: d.description,
    example: d.example,
    allowedRoles: d.allowedRoles,
    ...(d.allowedAssurances ? { allowedAssurances: d.allowedAssurances } : {}),
    ...(d.destructive !== undefined ? { destructive: d.destructive } : {}),
    scope: d.scope,
    hasTransition: !!d.transition,
    ...(d.deprecated ? { deprecated: d.deprecated } : {}),
    // EVERY field is listed (null when undocumented) — a field without .describe() is still part of
    // the contract shape and must not vanish from the catalog; the machine-readable shape (types,
    // required-ness, checks, defaults) is published separately through command_contract
    fields: Object.fromEntries(Object.entries(inputShapeOf(d.input)).map(([k, v]) => [k, descriptionOf(v) ?? null])),
    ...inputMarksOf(d),
    output: describeShape(d.output),
    errors: (d.errors ?? []).map((code) => ({ code, ...(errorCodeOf(code) ?? { description: '(unregistered code)', recovery: 'stop' as const }) })),
    // Contract version (domain-declared) and content revision (kernel-computed at seal) — consumers
    // detect drift without re-reading the whole catalog
    ...(d.version ? { version: d.version } : {}),
    revision: commandRevisionOf(d.name),
  }))
}

/** Personal catalog guidance — catalogMeta() entries for the commands this identity may use,
 * annotated with the target restriction. catalogMeta() and allCommands() walk the same ordered
 * registry, so indexes pair 1:1. Deriving writes nothing (registry·ledger·audit untouched) */
export function visibleCatalogMeta(identity: Identity | null) {
  const meta = catalogMeta()
  return allCommands().flatMap((def, i) => {
    const access = commandAccessOf(def, identity)
    return access.visible
      ? [{ ...meta[i], ...(access.restriction ? { restriction: access.restriction } : {}) }]
      : []
  })
}

/** The single catalog manifest — one builder behind every transport (REST catalog endpoint, MCP catalog
 * tool). Transport-specific dressing (tool names, endpoint paths) is added by the surface, never here. */
export function buildCatalogDocument(identity: Identity | null) {
  const revisions = requireRevisions()
  return {
    protocolVersion: PROTOCOL_VERSION,
    ...(defaultKernelState.catalogRelease ? { catalogVersion: defaultKernelState.catalogRelease.catalogVersion } : {}),
    catalogRevision: revisions.catalog,
    viewRevision: viewRevisionOf(identity),
    protocol: protocolPreamble(),
    transitions: visibleTransitionMachinesFor(identity),
    errorCodes: allErrorCodes(),
    undoPolicies: visibleUndoPoliciesFor(identity),
    identity,
    commands: visibleCatalogMeta(identity),
    queries: allQueries().flatMap((q) => {
      const access = queryAccessOf(q, identity)
      return access.visible ? [publishedQuery(q, access.restriction)] : []
    }),
  }
}

/** The published form of one query — shared by the catalog document (visible queries) and the
 * development inventory (every query), so the two can never describe a query differently. `restriction`
 * is personal, so only the catalog document has one */
export function publishedQuery(q: QueryDefinition, restriction?: CommandRestriction) {
  return {
    name: q.name,
    description: q.description,
    callerScoped: q.callerScoped,
    public: q.public ?? false,
    ...(q.allowedRoles ? { allowedRoles: q.allowedRoles } : {}),
    ...(q.allowedAssurances ? { allowedAssurances: q.allowedAssurances } : {}),
    scope: queryScopeOf(q),
    params: Object.fromEntries(Object.entries(q.params ?? {}).map(([k, v]) => [k, describeShape(v)])),
    output: describeShape(q.output),
    ...(q.version ? { version: q.version } : {}),
    revision: requireRevisions().queries[q.name],
    ...(restriction ? { restriction } : {}),
  }
}

/** Contract status for a caller — compare on reconnect; a difference means read the catalog again */
export function catalogStatus(identity: Identity | null) {
  const revisions = requireRevisions()
  return {
    protocolVersion: PROTOCOL_VERSION,
    ...(defaultKernelState.catalogRelease ? { catalogVersion: defaultKernelState.catalogRelease.catalogVersion } : {}),
    catalogRevision: revisions.catalog,
    viewRevision: viewRevisionOf(identity),
  }
}

/** What changed since a revision the caller last learned. A diff is an optimization — the full catalog
 * is always the source of truth, and a since the server cannot diff from answers fullRefreshRequired. That includes every
 * since of an earlier revision scheme, also one the release lists: all revisions moved with the scheme, and a list of
 * the changes of this release would leave the caller with the old ones of everything else.
 * Change records never confirm the existence of commands hidden to the caller. */
export function catalogChanges(
  input: { since: string },
  identity: Identity | null,
):
  | { upToDate: true; catalogRevision: string; viewRevision: string }
  | { fullRefreshRequired: true; catalogRevision: string; viewRevision: string }
  | { catalogVersion: string; catalogRevision: string; viewRevision: string; changes: CatalogChangeRecord[] } {
  const revisions = requireRevisions()
  if (input.since === revisions.catalog)
    return { upToDate: true, catalogRevision: revisions.catalog, viewRevision: viewRevisionOf(identity) }
  const release = defaultKernelState.catalogRelease
  if (!release || !String(input.since).startsWith(REVISION_SCHEME) || !release.previousRevisions?.includes(input.since))
    return { fullRefreshRequired: true, catalogRevision: revisions.catalog, viewRevision: viewRevisionOf(identity) }
  return {
    catalogVersion: release.catalogVersion,
    catalogRevision: revisions.catalog,
    viewRevision: viewRevisionOf(identity),
    changes: (release.changes ?? []).filter((c) => mayReadChange(c, identity)),
  }
}

/** A change record is readable when the declared roles allow it and it names no live contract the
 * identity cannot see — the existence of a hidden command or query is not confirmed through the change list either */
function mayReadChange(c: CatalogChangeRecord, identity: Identity | null): boolean {
  if (!identity) return false
  if (c.roles && !c.roles.includes(identity.role)) return false
  if (c.name) {
    const def = lookupCommand(c.name)
    if (def) return commandAccessOf(def, identity).visible
    const q = lookupQuery(c.name)
    if (q) return queryAccessOf(q, identity).visible
  }
  return true
}

/** Current-contract meta for responses — attached to successes and replays alike (gate.ts, undo.ts).
 * The revisions are CURRENT, never the stored producer's: a replayed result keeps its old payload
 * while the meta says what is true now. */
export function responseMetaOf(commandName?: string, identity?: Identity): ContractResponseMeta {
  const revisions = requireRevisions()
  const def = commandName ? lookupCommand(commandName) : undefined
  const q = !def && commandName ? lookupQuery(commandName) : undefined
  const commandRevision = def ? revisions.commands[def.name] : q ? revisions.queries[q.name] : undefined
  return {
    protocolVersion: PROTOCOL_VERSION,
    ...(defaultKernelState.catalogRelease ? { catalogVersion: defaultKernelState.catalogRelease.catalogVersion } : {}),
    catalogRevision: revisions.catalog,
    // the caller's PERSONAL view revision — it also moves when their permissions move, so a client
    // can detect a visibility change without re-reading the catalog (protocol: success meta carries it)
    ...(identity ? { viewRevision: viewRevisionOf(identity) } : {}),
    ...(def?.version ? { commandVersion: def.version } : {}),
    ...(commandRevision ? { commandRevision } : {}),
  }
}
