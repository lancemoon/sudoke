/**
 * Release manifest validation — the pure checker that keeps version declarations honest.
 *
 * A release manifest pairs the declared semver (catalogVersion·per-command versions) with the change
 * records and contract shapes of that release. The validator compares the previous release against the
 * current one and fails when:
 *  - a contract changed (revision or shape difference) but no change record names it,
 *  - a structurally identifiable breaking change lacks a MAJOR bump,
 *  - a declared breaking change lacks a MAJOR bump or a migration note,
 *  - the shape of an event changed under the same event version, in anything but an added optional field,
 *  - the catalog version did not move forward.
 *
 * Shapes and revisions are compared only between manifests of one revision scheme (the `r2:` a revision begins with). Another
 * scheme writes the same contract down differently, so every difference between the two would be a false alarm. What was not
 * compared for that reason is said by releaseManifestNotes. Versions, records and removals are always checked.
 *
 * What it deliberately does NOT do: prove semantic or permission compatibility. Meaning changes invisible
 * to structure are the release author's explicit classification (compatibility field) — the validator
 * holds them to their word (breaking ⇒ MAJOR + migration), never guesses in their place.
 *
 * Kernel tests exercise this directly; the repository check command (scripts/validate-release-manifest.mjs)
 * runs it over real manifest files.
 */
import { canonicalJson } from './canonical.js'
import { structuralBreakingChanges } from './contract-diff.js'
import type { CatalogChangeRecord } from './types.js'

/** One command/query entry of a release manifest — version, content revision and (optionally) the
 * contract shape (commandContractShape/queryContractShape output) enabling structural diffing */
export interface ReleaseManifestContract {
  name: string
  version?: string
  revision?: string
  shape?: unknown
}

/** One event type of a release manifest — what eventContractShape answers. `version` is 1 when absent */
export interface ReleaseManifestEvent {
  type: string
  version?: number
  shape?: unknown
}

/** A catalog release as recorded beside the source — the previous and the current release feed the validator */
export interface CatalogReleaseManifest {
  catalogVersion: string
  releasedAt?: string
  changes?: readonly CatalogChangeRecord[]
  commands?: readonly ReleaseManifestContract[]
  queries?: readonly ReleaseManifestContract[]
  /** Recorded since kernel 0.15 */
  events?: readonly ReleaseManifestEvent[]
}

/** semver shape — the one pattern the kernel checks versions against (registry validation and the
 * release validator share it; build metadata is shape-legal but never ordered) */
export const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

interface Semver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

/** semver parse for ordering — build metadata is ignored (two versions differing only in build metadata
 * are the same release; change detection must never depend on build-metadata ordering) */
function semverOf(v: string): Semver | null {
  if (!SEMVER_RE.test(v)) return null
  const [core] = v.split('+')
  const dash = core.indexOf('-')
  const [major, minor, patch] = (dash < 0 ? core : core.slice(0, dash)).split('.').map(Number)
  return { major, minor, patch, prerelease: dash < 0 ? [] : core.slice(dash + 1).split('.') }
}

/** semver precedence (semver.org §11) — a prerelease precedes its release; identifiers compare numerically when
 * both are numbers, a number precedes a word, and the shorter of two equal prefixes comes first */
const compareSemver = (a: string, b: string): number => {
  const pa = semverOf(a)
  const pb = semverOf(b)
  if (!pa || !pb) return 0
  for (const part of ['major', 'minor', 'patch'] as const) if (pa[part] !== pb[part]) return pa[part] - pb[part]
  if (pa.prerelease.length === 0 || pb.prerelease.length === 0) return pb.prerelease.length - pa.prerelease.length
  for (let i = 0; i < Math.min(pa.prerelease.length, pb.prerelease.length); i++) {
    const [x, y] = [pa.prerelease[i], pb.prerelease[i]]
    if (x === y) continue
    const [xNumber, yNumber] = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (xNumber && yNumber) return Number(x) - Number(y)
    if (xNumber !== yNumber) return xNumber ? -1 : 1
    return x < y ? -1 : 1
  }
  return pa.prerelease.length - pb.prerelease.length
}

/** The scheme a contract was recorded under: that of its revision, or of any other in its manifest. Without a revision the
 * events tell, which are recorded since r2; a manifest that has neither is older */
const schemeIn = (revision: string | undefined): string | undefined => (revision === undefined ? undefined : /^r\d+:/.exec(revision)?.[0])
function schemeOf(manifest: CatalogReleaseManifest, entry?: ReleaseManifestContract): string {
  const all = [...(manifest.commands ?? []), ...(manifest.queries ?? [])]
  return schemeIn(entry?.revision) ?? all.map((c) => schemeIn(c.revision)).find((s) => s !== undefined) ?? (manifest.events ? 'r2:' : 'r1:')
}

/** What validateReleaseManifest could not judge, for people — empty when it compared everything */
export function releaseManifestNotes(prev: CatalogReleaseManifest | null, curr: CatalogReleaseManifest): string[] {
  if (!prev) return []
  const notes: string[] = []
  const skipped = (['commands', 'queries'] as const).flatMap((section) => {
    const before = new Map((prev[section] ?? []).map((c) => [c.name, c]))
    return (curr[section] ?? []).filter((c) => before.has(c.name) && schemeOf(prev, before.get(c.name)) !== schemeOf(curr, c))
  })
  if (skipped.length > 0)
    notes.push(
      `the shapes and revisions of ${skipped.length} contracts were not compared: the previous manifest was recorded under another revision scheme (${schemeOf(prev)} → ${schemeOf(curr)}) — record the previous release again with this kernel, or keep this release free of contract changes`,
    )
  if (curr.events && !prev.events) notes.push('event contracts were not compared: the previous manifest records none')
  if (!curr.events) notes.push('event contracts were not compared: the current manifest records none — add events: allEventContractTypes().map(eventContractShape)')
  return notes
}

/** What an event looks like in the ledger: descriptions and marks say something about the payload and change nothing in it */
const payloadShapeOf = (shape: unknown): unknown => {
  if (Array.isArray(shape)) return shape.map(payloadShapeOf)
  if (!shape || typeof shape !== 'object') return shape
  const { object, ...rest } = shape as { object?: { fields?: Record<string, unknown> } }
  const plain = Object.fromEntries(Object.entries(rest).filter(([key]) => key !== 'desc' && key !== 'marks').map(([key, value]) => [key, payloadShapeOf(value)]))
  if (!object) return plain
  // the names of the fields are the app's: one may be called desc
  const fields = Object.fromEntries(Object.entries(object.fields ?? {}).map(([name, field]) => [name, payloadShapeOf(field)]))
  return { ...plain, object: { ...(payloadShapeOf({ ...object, fields: undefined }) as object), fields } }
}

type Plain = Record<string, unknown>
const isPlain = (v: unknown): v is Plain => !!v && typeof v === 'object' && !Array.isArray(v)
/** A place whose value is made by a function or a second schema: what comes out of it cannot be derived from what goes in */
const converts = (node: Plain): boolean =>
  node['pipe'] !== undefined || (node['effects'] as Plain | undefined)?.['kind'] !== undefined || ((node['wrap'] ?? []) as unknown[]).some((step) => Array.isArray(step) && step[0] === 'effects' && step[1] !== 1)
/** A field a reader has to cope without. One with a default is none: only what is written gets the default, so in an old event it is
 * missing where the contract promises a value */
const mayBeMissing = (field: unknown): boolean =>
  isPlain(field) && field['required'] === false && field['omits'] === true && !converts(field) && !((field['wrap'] ?? []) as unknown[]).some((step) => Array.isArray(step) && ['default', 'prefault', 'catch', 'dynamic'].includes(step[0] as string))

/** The present shape of an event without the optional fields it has more than the earlier one: if the two are the same then, every
 * payload recorded before is a payload of today, and nobody has to tell them apart. Only an object that was closed can get such a field:
 * an open one may already hold something else under the name */
function withoutAddedOptionals(was: unknown, now: unknown): unknown {
  if (Array.isArray(was) && Array.isArray(now) && was.length === now.length) return now.map((v, i) => withoutAddedOptionals(was[i], v))
  if (!isPlain(was) || !isPlain(now) || converts(now)) return now
  return Object.fromEntries(
    Object.entries(now).map(([key, value]) => {
      const before = was[key]
      if (key !== 'object' || !isPlain(before) || !isPlain(value)) return [key, withoutAddedOptionals(before, value)]
      const known = before['fields'] as Plain
      const closed = before['unknownKeys'] === 'strict' && before['catchall'] === undefined
      const fields = Object.entries(value['fields'] as Plain).filter(([name, field]) => name in known || !closed || !mayBeMissing(field))
      return [key, { ...value, fields: Object.fromEntries(fields.map(([name, field]) => [name, withoutAddedOptionals(known[name], field)])) }]
    }),
  )
}
const sameForReaders = (was: unknown, now: unknown): boolean => shapesEqual(was, withoutAddedOptionals(was, now))

/** An event is read back for as long as the ledger lives, by the version it was written under: two shapes under one version
 * cannot be told apart any more, and need not be where the later one only allows more fields */
function eventErrors(prev: CatalogReleaseManifest, curr: CatalogReleaseManifest): string[] {
  const before = new Map((prev.events ?? []).map((e) => [e.type, e]))
  return (curr.events ?? []).flatMap((e) => {
    const p = before.get(e.type)
    if (!p) return []
    const [was, now] = [p.version ?? 1, e.version ?? 1]
    if (now < was) return [`event version went back: ${e.type} (${was} → ${now})`]
    const comparable = p.shape !== undefined && e.shape !== undefined && schemeOf(prev) === schemeOf(curr)
    return comparable && now === was && !sameForReaders(payloadShapeOf(p.shape), payloadShapeOf(e.shape))
      ? [`event shape changed without a new event version: ${e.type} (version ${now} unchanged) — raise it with registerEventVersions, so that the payloads recorded before can be told from the new ones, and translate those with registerEventTranslations (the seal asks for it). Only an added optional field needs neither`]
      : []
  })
}

/**
 * The validator — pure; returns the list of problems (empty = the release declaration is consistent).
 * `prev` null means "first recorded release" (nothing to diff against; only record hygiene is checked).
 * Commands AND queries are diffed with the same rules: changed contracts demand records, structural
 * breaks demand MAJOR bumps (per contract AND on the whole catalog), and record versions must match
 * the manifests they claim to describe.
 */
export function validateReleaseManifest(prev: CatalogReleaseManifest | null, curr: CatalogReleaseManifest): string[] {
  const errors: string[] = []
  if (!semverOf(curr.catalogVersion)) errors.push(`catalogVersion is not valid semver: '${curr.catalogVersion}'`)
  if (prev) {
    if (!semverOf(prev.catalogVersion)) errors.push(`previous catalogVersion is not valid semver: '${prev.catalogVersion}'`)
    else if (compareSemver(curr.catalogVersion, prev.catalogVersion) <= 0)
      errors.push(`catalogVersion did not move forward: ${prev.catalogVersion} → ${curr.catalogVersion}`)
  }

  const records = curr.changes ?? []
  for (const [i, r] of records.entries()) {
    if (!r.summary || !r.summary.trim()) errors.push(`changes[${i}]: summary is required — the change list explains itself`)
    if (r.compatibility === 'breaking' && (!r.migration || !r.migration.trim()))
      errors.push(`changes[${i}]${r.name ? ` (${r.name})` : ''}: a breaking change requires a migration note`)
    if (r.compatibility === 'breaking' && r.fromVersion && r.toVersion) {
      const from = semverOf(r.fromVersion)
      const to = semverOf(r.toVersion)
      if (from && to && to.major <= from.major)
        errors.push(`changes[${i}]${r.name ? ` (${r.name})` : ''}: declared breaking but the version is not a MAJOR bump (${r.fromVersion} → ${r.toVersion})`)
    }
    if ((r.fromVersion && !semverOf(r.fromVersion)) || (r.toVersion && !semverOf(r.toVersion)))
      errors.push(`changes[${i}]${r.name ? ` (${r.name})` : ''}: fromVersion/toVersion must be valid semver`)
  }
  const recordOf = (name: string) => records.find((r) => r.name === name)

  if (!prev) return errors

  errors.push(...eventErrors(prev, curr))

  // One diff pass for commands and queries alike — read contracts version too, and their breaks are breaks
  let anyStructuralBreak = false
  let anyRemoval = false
  for (const section of ['commands', 'queries'] as const) {
    const label = section === 'commands' ? 'command' : 'query'
    const prevEntries = new Map((prev[section] ?? []).map((c) => [c.name, c]))
    const currEntries = new Map((curr[section] ?? []).map((c) => [c.name, c]))
    for (const [name, c] of currEntries) {
      const p = prevEntries.get(name)
      if (!p) continue // an addition is a compatible change by structure — no record demanded
      const comparable = schemeOf(prev, p) === schemeOf(curr, c)
      const revisionChanged = comparable && p.revision !== undefined && c.revision !== undefined && p.revision !== c.revision
      const versionMoved = p.version !== undefined && c.version !== undefined && p.version !== c.version
      const shapeChanged = comparable && !shapesEqual(p.shape, c.shape)
      const shapeDiff =
        comparable && p.shape !== undefined && c.shape !== undefined ? structuralBreakingChanges(p.shape, c.shape) : []
      const record = recordOf(name)
      if (revisionChanged || versionMoved || shapeChanged) {
        if (!record)
          errors.push(
            versionMoved && !revisionChanged && !shapeChanged
              ? `${label} version moved without a change record: ${name} (${p.version} → ${c.version})`
              : `changed contract without a change record: ${label} ${name} — declare what changed and why`,
          )
        // a record is necessary but not sufficient: the contract's OWN version must move too —
        // describing the change while keeping the old version number hides it from consumers
        if (revisionChanged || shapeChanged) {
          if (p.version !== undefined && c.version !== undefined && p.version === c.version)
            errors.push(`contract changed without a version bump: ${label} ${name} (${c.version} unchanged)`)
        }
      }
      // the record must describe the REAL versions of this release — a fabricated MAJOR on paper is not a bump
      if (record) {
        if (record.fromVersion !== undefined && p.version !== undefined && record.fromVersion !== p.version)
          errors.push(`${label} ${name}: the record's fromVersion (${record.fromVersion}) does not match the previous manifest (${p.version})`)
        if (record.toVersion !== undefined && c.version !== undefined && record.toVersion !== c.version)
          errors.push(`${label} ${name}: the record's toVersion (${record.toVersion}) does not match the current manifest (${c.version})`)
      }
      if (shapeDiff.length > 0) {
        anyStructuralBreak = true
        if (!record) errors.push(`breaking structural change without a change record: ${name} — ${shapeDiff.slice(0, 3).join('; ')}`)
        else {
          const from = record.fromVersion ?? p.version
          const to = record.toVersion ?? c.version
          if (from && to) {
            const f = semverOf(from)
            const t = semverOf(to)
            if (f && t && t.major <= f.major)
              errors.push(`breaking structural change without a MAJOR bump: ${name} (${from} → ${to}) — ${shapeDiff.slice(0, 3).join('; ')}`)
          } else if (record.compatibility !== 'breaking') {
            errors.push(`structural break detected but the record does not classify it as breaking: ${name} — ${shapeDiff.slice(0, 3).join('; ')}`)
          }
          if (record.compatibility === 'compatible')
            errors.push(`the record claims compatibility but the structure broke: ${name} — ${shapeDiff.slice(0, 3).join('; ')}`)
        }
      }
    }
    for (const name of prevEntries.keys()) {
      if (currEntries.has(name)) continue
      anyRemoval = true
      const record = recordOf(name)
      if (!record) {
        errors.push(`${label} removed without a change record: ${name} — a removal is breaking; record it with a replacement or migration`)
        continue
      }
      if (record.compatibility !== 'breaking') errors.push(`${label} removed but the record is not marked breaking: ${name}`)
      const from = record.fromVersion ? semverOf(record.fromVersion) : null
      const to = record.toVersion ? semverOf(record.toVersion) : null
      if (from && to && to.major <= from.major) errors.push(`${label} removal without a MAJOR bump: ${name} (${record.fromVersion} → ${record.toVersion})`)
    }
  }
  // a structural break or a removal anywhere is a MAJOR for the WHOLE catalog — the aggregate version must say it
  if ((anyStructuralBreak || anyRemoval) && prev && semverOf(prev.catalogVersion) && semverOf(curr.catalogVersion)) {
    const fromMajor = semverOf(prev.catalogVersion)!.major
    const toMajor = semverOf(curr.catalogVersion)!.major
    if (toMajor <= fromMajor)
      errors.push(`breaking change with a non-MAJOR catalogVersion: ${prev.catalogVersion} → ${curr.catalogVersion} — the aggregate version must carry the break`)
  }
  return errors
}

/** Deep equality over plain JSON trees in CANONICAL form — key order never decides shape equality
 * (shapes may be absent on either side; absent never equals present) */
function shapesEqual(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  return canonicalJson(a) === canonicalJson(b)
}
