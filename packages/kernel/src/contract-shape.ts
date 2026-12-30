/**
 * The zod boundary — the structural reader that turns a zod declaration into the contract tree
 * (contract-tree.ts) and into the catalog's shape docs. This is the kernel's ONE place that reads
 * zod's internal structure (zod 4: `schema._zod.def`, kind in `def.type`, checks as
 * schemas-with-defs in `def.checks`): everything downstream (the published contract shapes, the
 * revision digests, the release walker's compatibility rules, the catalog docs) consumes the typed
 * tree or the small structural helpers exported below, never zod.
 *
 * Canonical vocabulary — check kinds are `min`·`max`·`length`·`regex`·`email`·`int`… (the names the
 * release walker compares), a refine/transform is an `effects` layer, unknown-key handling is
 * `strip`·`strict`·`passthrough`.
 *
 * Reading rules the revision digest makes load-bearing — any change to what fingerprintShape answers
 * moves revisions, so every change there is a release decision (describeShape is documentation and
 * moves none):
 *  - field wrappers are recorded as an ORDERED chain (`wrap`), never flattened — order and
 *    multiplicity are contract (`.optional().default('A')` and `.default('A').optional()` parse
 *    `{}` differently, nested defaults resolve the OUTER value);
 *  - constraint checks are canonicalized and sorted (their order carries no meaning), but never across a rewrite: `trim()`
 *    before or after `min(1)` are two contracts;
 *  - the value of a default is recorded. One that a function gives anew at each call (a time, an id), or that is the present time, is recorded as dynamic
 *    and nothing else: its value is another one at every boot (fallbackOf);
 *  - a built-in format is recorded by its name and its declared options. The pattern zod ships for it is zod's, and
 *    changes with its versions; a pattern the app gave is the app's, and is recorded;
 *  - nothing is told by the name of a function or class: a minifier changes those;
 *  - a contract that contains itself refers back (`recursion`: so many schemas up);
 *  - the omission verdict (`omits`) is judged structurally (omitsOf·staticAccepts) — never by parsing,
 *    which would execute domain refine/transform bodies into the contract, and never through the
 *    schema's own RegExp objects (a g/y-flagged `.test` is stateful);
 *  - a refine·superRefine is a custom CHECK on the schema it was called on (zod 4 has no effects
 *    wrapper) — each one is recorded as one `effects` layer OUTSIDE that schema, a transform or
 *    preprocess pipe as one `effects` layer around the schema side; bodies are never read
 *    (behaviorRevision carries meaning changes);
 *  - a mark (secret·personal) is recorded once for the place it is on, whatever side of a wrapper it was put on, and
 *    nothing at all is recorded where there is none — an unmarked contract keeps its revision;
 *  - what cannot be read faithfully is never recorded as something vaguer: readContract names the place, for which the
 *    seal refuses the assembly (assembly.ts), and the tree says `unsupported(...)` where a node would stand.
 *
 * Internal module: only secret·personal and describeShape are exported through index.ts.
 */
import { z } from 'zod'
import { canonicalJson, sortedSet } from './canonical.js'
import { atAnotherTime } from './other-time.js'
import { MARK_KINDS, REWRITES, type ContractCheck, type ContractField, type ContractNode, type ContractShape, type MarkKind, type WrapperStep } from './contract-tree.js'

/** The single zod boundary — a structural stand-in for the pieces of a zod 4 schema this reader
 * uses. The index signatures keep THIS file the only place (outside tests) that touches zod
 * internals; schemas are read by structure, never by `instanceof`, so one built by another copy of zod 4 reads the same. */
interface ZodDef {
  type?: string
  [k: string]: any
}
interface ZodLike {
  _zod?: { def?: ZodDef }
  description?: string
  shape?: Record<string, ZodLike>
  [k: string]: any
}

/** The def of a zod 4 schema — `{}` for anything else (a zod 3 schema has no `_zod` and reads as an
 * unsupported node, loudly) */
const defOf = (s: ZodLike | undefined): ZodDef => s?._zod?.def ?? {}

/** The schema kind (`object`·`string`·`optional`·…) — undefined when the value is not a zod 4 schema */
export const schemaKindOf = (s: unknown): string | undefined => defOf(s as ZodLike).type

/** Contracts are zod 4 schemas. A zod 3 schema (or any other object) would register fine and then
 * fingerprint as an unsupported marker — a meaningless contract and revision — so registration
 * refuses it, loudly, with the declaration named. */
export function assertZod4Schema(schema: unknown, what: string): void {
  if (schemaKindOf(schema) === undefined)
    throw new Error(`${what} must be a zod 4 schema — import { z } from 'zod' (zod ^4); a zod 3 schema ('zod/v3') or a plain object cannot carry a contract`)
}

// ===== marks =====

/** Where the marks are kept: a registry of the kernel's own, so that nothing else that reads zod's metadata (a JSON Schema)
 * meets them. A schema inherits the marks of the one it was derived from by a check, `.describe()` or `.meta()`; zod
 * derives `.strict()` or `.extend()` without that link, so these leave a mark behind like a description */
const markRegistry = z.registry<Partial<Record<MarkKind, true>>>()

function mark<T extends z.core.$ZodType>(schema: T, kind: MarkKind): T {
  assertZod4Schema(schema, `What ${kind}(…) marks`)
  const copy = z.core.clone(schema) // the schema that was passed in may be in use elsewhere, unmarked
  markRegistry.add(copy, { [kind]: true })
  return copy
}

/** Marks a field of a contract as secret: `token: secret(z.string())`. In a command's input it is left out of every record of
 * the attempt, in its output out of the stored result a resend is answered with. An event contract that has one does not
 * boot. The mark is published and part of the contract's revision. Put it last: `.strict()`, `.extend()` and the like
 * make another schema, without the mark. */
export const secret = <T extends z.core.$ZodType>(schema: T): T => mark(schema, 'secret')

/** Marks a field of a contract as personal data: `name: personal(z.string())`. It is published and part of the contract's
 * revision, and changes nothing about how the value is handled. Allowed in every contract, events included. */
export const personal = <T extends z.core.$ZodType>(schema: T): T => mark(schema, 'personal')

const ENDLESS = 5000 // more schemas for one value than anybody writes: a z.lazy that answers another one each time

const lazyTargets = new WeakMap<ZodDef, ZodLike>()
/** The schema of a z.lazy(), the same at every call as zod itself has it: a getter often makes a new one each time */
function keptTargetOf(d: ZodDef): ZodLike | undefined {
  const target = lazyTargets.get(d) ?? lazyTargetOf(d)
  if (target && typeof target === 'object') lazyTargets.set(d, target)
  return target
}

/** All schemas that judge the same value: these, what their wrappers and pipes hold, every option of a union, both halves of an
 * intersection. `except` are schemas not to go into. With `asSent` only those that meet the value as it was sent, and not what a
 * preprocess, a transform or the first schema of a pipe made of it. `optionsOf` narrows the options of a union, for a value that is at hand */
export function layersOf(
  schemas: readonly unknown[],
  { except = new Set(), asSent = false, optionsOf = (union) => defOf(union as ZodLike).options ?? [] }: { except?: ReadonlySet<unknown>; asSent?: boolean; optionsOf?: (union: unknown) => readonly unknown[] } = {},
): unknown[] {
  const layers = new Set(schemas.filter((schema) => !except.has(schema)))
  // a Set hands out what is added while it is walked
  for (const layer of layers) {
    if (layers.size > ENDLESS) break
    const d = defOf(layer as ZodLike)
    const inner: readonly unknown[] =
      d.type === 'union' ? optionsOf(layer)
      : d.type === 'intersection' ? [d.left, d.right]
      : d.type === 'pipe' ? [d.in, ...(asSent ? [] : [d.out])].filter((side) => !isTransform(side))
      : d.type === 'lazy' ? [keptTargetOf(d)]
      : [d.innerType]
    for (const schema of inner) if (schema && !except.has(schema)) layers.add(schema)
  }
  return [...layers]
}

/** The marks on a value, from its layers. One option of a union is enough: which one a value belongs to is not known for a
 * value that failed the contract */
export const marksOf = (layers: readonly unknown[]): MarkKind[] =>
  MARK_KINDS.filter((kind) => layers.some((layer) => schemaKindOf(layer) !== undefined && markRegistry.get(layer as z.core.$ZodType)?.[kind]))

/** Whether a catchall declares nothing about the keys it catches: they are refused (strict) or let through (loose) */
const isSilent = (catchall: ZodLike): boolean =>
  ['never', 'unknown', 'any'].includes(String(defOf(catchall).type)) && !((defOf(catchall).checks as unknown[] | undefined)?.length) && marksOf([catchall]).length === 0

/** One step into the value of a schema (of this layer, not of what it wraps): the step as paths spell it — `.name`, `.*` for
 * any other key, `[0]`, `[]` for any other element — and the schemas that judge what is there. A step that is missing is one the
 * schema says nothing about, also where it lets it through */
export function partsOf(layer: unknown): Map<string, unknown[]> {
  const d = defOf(layer as ZodLike)
  switch (d.type) {
    case 'object':
      return new Map<string, unknown[]>([...Object.entries<unknown>(d.shape ?? {}).map(([name, field]): [string, unknown[]] => [`.${name}`, [field]]), ...(d.catchall && !isSilent(d.catchall) ? [['.*', [d.catchall]] as [string, unknown[]]] : [])])
    case 'record':
    case 'map':
      return new Map([['.*', [d.keyType, d.valueType].filter(Boolean)]])
    case 'array':
      return new Map([['[]', [d.element]]])
    case 'set':
      return new Map([['[]', [d.valueType]]])
    case 'tuple':
      return new Map<string, unknown[]>([...((d.items ?? []) as unknown[]).map((item, i): [string, unknown[]] => [`[${i}]`, [item]]), ...(d.rest ? [['[]', [d.rest]] as [string, unknown[]]] : [])])
    default:
      return new Map()
  }
}

/** The options of a union, and the one its discriminator names for a value */
export function optionsOfUnion(union: unknown, value: unknown): { options: readonly unknown[]; named?: unknown } {
  const { options = [], discriminator } = defOf(union as ZodLike) as { options?: ZodLike[]; discriminator?: string }
  if (typeof discriminator !== 'string' || !value || typeof value !== 'object') return { options }
  const named = options.filter((option) => {
    try {
      return (option._zod as { propValues?: Record<string, Set<unknown>> }).propValues?.[discriminator]?.has((value as Record<string, unknown>)[discriminator]) === true
    } catch {
      return false // zod cannot say which values stand for this option
    }
  })
  return { options, ...(named.length === 1 ? { named: named[0] } : {}) }
}

/** What a schema has against a value: nothing (`[]`), its issues, or undefined where it cannot answer at once. Runs the app's functions in it */
export function issuesAgainst(schema: unknown, value: unknown): readonly ZodIssue[] | undefined {
  try {
    const checked = z.safeParse(schema as z.ZodType, value)
    return checked.success ? [] : (checked.error.issues as ZodIssue[])
  } catch {
    return undefined
  }
}

/** Whether this layer answers another value than it was given, or one that JSON changes: what was recorded need not fit it any more */
export function changesItsValue(layer: unknown): boolean {
  const d = defOf(layer as ZodLike)
  return ['pipe', 'transform', 'map', 'set'].includes(String(d.type)) || (d.type === 'date' && d.coerce !== true)
}

/** What a layer says to a key it does not declare. `refused`: a strict object. `accepted`: an object that is open on purpose, or one that
 * drops the key from its output, or whatever a function or `z.any()` may stand for. undefined: nothing, another layer decides */
export function strangersAt(layer: unknown): 'refused' | 'accepted' | undefined {
  const d = defOf(layer as ZodLike)
  if (d.type === 'object') return d.catchall && defOf(d.catchall).type === 'never' ? 'refused' : 'accepted'
  return kindDeclaredBy(layer) === 'anything' || d.type === 'catch' || transformKindOf(d) !== undefined ? 'accepted' : undefined
}

/** Whether a place of a contract may hold fields the contract does not name: an open object, `z.any()` and its like, an object or a list that a
 * function makes or takes. A function around a single value does not count: whoever meets an object there sees it */
export function isOpen(layer: unknown): boolean {
  const d = defOf(layer as ZodLike)
  if (d.type === 'object') return strangersAt(layer) === 'accepted'
  if (transformKindOf(d) !== undefined) return layersOf([layer]).some((inside) => ['object', 'array'].includes(kindDeclaredBy(inside) ?? ''))
  return kindDeclaredBy(layer) === 'anything'
}

/** One thing a contract has against a value */
export interface ZodIssue {
  path: PropertyKey[]
  message: string
  code?: string
  /** Of `invalid_union`: what each of the shapes has against the value, with paths from there */
  errors?: ZodIssue[][]
}

/** What kind of value a schema declares: a container with keys, one with positions, `anything` where it does not say (any, or a
 * function of the app judges), a `scalar`. undefined for a layer that leaves it to another one */
export function kindDeclaredBy(layer: unknown): 'object' | 'array' | 'anything' | 'scalar' | undefined {
  switch (defOf(layer as ZodLike).type) {
    case 'object': case 'record': case 'map':
      return 'object'
    case 'array': case 'tuple': case 'set':
      return 'array'
    case 'any': case 'unknown': case 'custom': case 'transform':
      return 'anything'
    case 'string': case 'number': case 'bigint': case 'boolean': case 'date': case 'enum': case 'literal': case 'template_literal':
    case 'null': case 'undefined': case 'void': case 'never': case 'nan': case 'file': case 'symbol':
      return 'scalar'
    default:
      return undefined
  }
}

/** Kinds that take nothing but what the contract itself says: a flag, or one of the values it lists */
const FIXED_KINDS = new Set(['boolean', 'literal', 'enum', 'null', 'undefined'])
/** Kinds that leave the value to what they are made of. A pipe is not one of them: what its function answers may be anything */
const PASSING_KINDS = new Set(['optional', 'nullable', 'nonoptional', 'default', 'prefault', 'catch', 'readonly', 'union', 'lazy'])

/** Whether a value can only be a flag, null, or one of the values its contract lists, by its layers (layersOf) */
export function isFixed(layers: readonly unknown[]): boolean {
  const kinds = layers.map((layer) => String(schemaKindOf(layer)))
  return kinds.every((kind) => FIXED_KINDS.has(kind) || PASSING_KINDS.has(kind)) && kinds.some((kind) => FIXED_KINDS.has(kind))
}

/** Whether a scalar schema accepts a value. Where the declaration alone does not tell, the schema is asked, the app's functions in
 * it included; one that cannot answer at once does not accept */
export function acceptsScalar(layer: unknown, value: unknown): boolean {
  const verdict = staticAccepts(layer as ZodLike, value)
  if (verdict !== 'unknown') return verdict
  try {
    return z.safeParse(layer as z.ZodType, value).success
  } catch {
    return false
  }
}

/** Whether a record declares its keys and this is none of them (an enum of keys, a pattern). JSON has only text for a key */
export function isForeignKey(layer: unknown, key: string): boolean {
  const { type, keyType } = defOf(layer as ZodLike)
  return type === 'record' && staticAccepts(keyType, key) === false && staticAccepts(keyType, Number(key)) === false
}

/** A zod validation failure, recognized structurally — `instanceof` would miss an error thrown by
 * another copy of zod in the app's dependency tree */
export const isZodError = (err: unknown): err is { issues: ZodIssue[] } =>
  !!err && typeof err === 'object' && (err as { name?: unknown }).name === 'ZodError' && Array.isArray((err as { issues?: unknown }).issues)

/** A transform node — the function side of `.transform()` / `z.preprocess()` pipes */
const isTransform = (s: ZodLike | undefined): boolean => defOf(s).type === 'transform'

/** Whether a pipe is a function before or after a schema. A pipe between two schemas (codecs included) is neither */
const transformKindOf = (d: ZodDef): 'transform' | 'preprocess' | undefined =>
  d.type !== 'pipe' ? undefined : isTransform(d.in) ? 'preprocess' : isTransform(d.out) ? 'transform' : undefined

/** z.exactOptional: the key may be left out and may not be there with undefined in it */
const isExact = (s: ZodLike): boolean => (s._zod as { traits?: Set<string> }).traits?.has('$ZodExactOptional') === true

/** What a z.lazy() stands for — undefined when its getter throws (read as an unsupported node, never guessed) */
const lazyTargetOf = (d: ZodDef): ZodLike | undefined => {
  try {
    return typeof d.getter === 'function' ? (d.getter() as ZodLike) : undefined
  } catch {
    return undefined
  }
}

/** One wrapper layer down — the schema a wrapper (optional·nullable·default·prefault·catch·readonly·
 * nonoptional) or a pipe carries; undefined at a non-wrapper. A pipe yields its SCHEMA side: the
 * input schema of `.transform()` / `.pipe()`, the output schema of `z.preprocess()`. */
export function innerSchemaOf(s: unknown): unknown {
  const d = defOf(s as ZodLike)
  if (d.type === 'pipe') return isTransform(d.in) ? d.out : d.in
  return d.innerType
}

/** The field map of an object schema, looking through wrappers and pipes (z.object(...).refine(...)
 * keeps its shape in zod 4; a transformed or preprocessed object is reached through the pipe) */
export function objectShapeOf(input: unknown): Record<string, any> {
  let s = input
  for (let i = 0; i < 8 && s; i++) {
    const d = defOf(s as ZodLike)
    if (d.type === 'object') return (d.shape ?? {}) as Record<string, any>
    s = innerSchemaOf(s)
  }
  return {}
}

/** Every key an object-like input accepts at its top level — through wrappers and pipes like objectShapeOf,
 * and into the options of a union and both halves of an intersection as well */
export function topLevelKeysOf(input: unknown, depth = 0): string[] {
  const d = defOf(input as ZodLike)
  if (d.type === undefined || depth > 8) return []
  const branches: unknown[] = d.type === 'union' ? (d.options ?? []) : d.type === 'intersection' ? [d.left, d.right] : [innerSchemaOf(input)]
  const keys = d.type === 'object' ? Object.keys(d.shape ?? {}) : branches.filter(Boolean).flatMap((b) => topLevelKeysOf(b, depth + 1))
  return [...new Set(keys)]
}

/** The nearest .describe() text, outermost first — zod 4 wrappers do not inherit the description of
 * the schema they wrap, so `z.string().describe('x').optional()` is found one layer down */
export function descriptionOf(input: unknown): string | undefined {
  let s = input
  for (let i = 0; i < 8 && s; i++) {
    const text = (s as ZodLike).description
    if (typeof text === 'string' && text) return text
    s = innerSchemaOf(s)
  }
  return undefined
}

/** A declared fallback: its value, or `dynamic` where it is another one at each call. `assumed`: it was the same twice, and this
 * runtime does not let every clock of the second read be at another time */
type Fallback = { value: unknown; assumed?: true } | 'dynamic'

const read = new WeakMap<ZodDef, Fallback>()

/**
 * The fallback of a default, prefault or catch. zod keeps the value of a default behind a getter that calls the function, if it was
 * given one, and nothing tells the two apart. So it is read twice, the second time at another time (other-time.ts): different answers
 * are dynamic, and so is a function that throws. Equal ones are the value, unless they are the present time (holdsNow): that is a clock
 * the other time does not reach, because the app took `Date.now` before.
 *
 * This runs the app's function while the assembly is sealed. zod runs it at every parse that needs it, so it has to be free of side
 * effects anyway. What stays unseen is a value that is the same within one process and another one in the next (a host name, a
 * setting, a time taken when the process started a while ago), and a time that such a clock tells in a form holdsNow does not know. Such a
 * function makes servers disagree about the revision.
 *
 * zod labels a constant `.catch` value. A function given to `.catch` is told the error, so without the label it is dynamic, uncalled.
 */
function fallbackOf(s: ZodLike): Fallback {
  const d = defOf(s)
  const known = read.get(d)
  if (known) return known
  let fallback: Fallback = 'dynamic'
  try {
    if (d.type === 'catch') {
      if (typeof d.catchValue !== 'function') fallback = { value: plainOf(d.catchValue) }
      else if (d.catchValue['~constantCatch'] === true || !labelsConstants(s)) fallback = readTwice(() => d.catchValue())
    } else fallback = readTwice(() => d.defaultValue)
  } catch {
    // a function that throws gives no value: what it threw stays out of the contract
  }
  read.set(d, fallback)
  return fallback
}

function readTwice(get: () => unknown): Fallback {
  const value = plainOf(get())
  const { value: later, unmoved } = atAnotherTime(() => plainOf(get()))
  const text = canonicalJson(value)
  if (canonicalJson(later) !== text || holdsNow(text)) return 'dynamic'
  return unmoved.length === 0 ? { value } : { value, assumed: true }
}

/** How far from the present, in milliseconds, a time still counts as the present one. Room for a slow or preempted read, and far too
 * narrow for a date somebody wrote down */
const NEAR_NOW_MS = 5_000
/** 2001-09-09, the first moment with ten digits of seconds. Some runtimes have a clock near 0 while they start: before this it tells no
 * time, and small constants would look like it */
const REAL_CLOCK_MS = 1_000_000_000_000

/** Whether a value, as canonical JSON, holds the present time: as a number of milliseconds or whole seconds, or as `YYYY-MM-DD` and
 * `HH:mm:ss` with a `T` or a space between, in UTC, with an offset, or without either as UTC or as local time. Reading the text covers
 * every depth, and a time inside a string (`job-1800000000000`) as well. The clock is asked only where there is such a time */
function holdsNow(text: string): boolean {
  const times = [
    ...(text.match(/\d{10,}/g) ?? []).flatMap((digits) => [Number(digits), Number(digits) * 1000]),
    ...[...text.matchAll(/(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.\d+)?(?:(Z)|([+-]\d\d):?(\d\d))?/g)].flatMap(([, day, time, utc, hours, minutes]) =>
      utc || hours ? [Date.parse(`${day}T${time}${utc ?? `${hours}:${minutes}`}`)] : [Date.parse(`${day}T${time}Z`), Date.parse(`${day}T${time}`)],
    ),
  ]
  if (times.length === 0) return false
  const now = Date.now()
  return now >= REAL_CLOCK_MS && times.some((time) => Math.abs(time - now) <= NEAR_NOW_MS)
}

/** Whether this copy of zod labels constant catch values, as it does since 4.5 */
const labelsConstants = (s: ZodLike): boolean => {
  const { major, minor } = (s._zod as { version?: { major: number; minor: number } }).version ?? { major: 0, minor: 0 }
  return major > 4 || (major === 4 && minor >= 5)
}

const tagOf = (v: unknown): string => Object.prototype.toString.call(v).slice(8, -1)

/** A declared value as plain JSON. What JSON would lose or turn into something else is named: `undefined` is not null, and a
 * date is not its text */
function plainOf(v: unknown): unknown {
  if (v === undefined) return { '~undefined': true }
  if (typeof v === 'bigint') return { '~bigint': v.toString() }
  if (typeof v === 'number' && !Number.isFinite(v)) return { '~number': String(v) }
  if (typeof v === 'function' || typeof v === 'symbol') return { [`~${typeof v}`]: true }
  if (v === null || typeof v !== 'object') return v
  const tag = tagOf(v)
  if (tag === 'Date') return { '~date': (v as Date).getTime() }
  if (tag === 'RegExp') return { '~regex': patternOf(v as RegExp) }
  if (tag === 'Map') return { '~map': [...(v as Map<unknown, unknown>)].map(plainOf) }
  if (tag === 'Set') return { '~set': [...(v as Set<unknown>)].map(plainOf) }
  if (Array.isArray(v)) return v.map(plainOf)
  if (typeof (v as { toJSON?: unknown }).toJSON === 'function') return JSON.parse(JSON.stringify(v) ?? 'null')
  return Object.fromEntries(Object.entries(v).filter(([, member]) => member !== undefined).map(([key, member]) => [key, plainOf(member)]))
}

const patternOf = (v: RegExp): { source: string; flags: string } => ({ source: v.source, flags: v.flags })

/** A declared scalar in canonical form — patterns by source+flags, dates by epoch ms, bigints as
 * decimal text; undefined for anything that is not declared data (functions, nested objects) */
const scalarOf = (v: unknown): unknown => {
  if (tagOf(v) === 'RegExp') return patternOf(v as RegExp)
  if (tagOf(v) === 'Date') return (v as Date).getTime()
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v) // JSON has null for all of them
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  return undefined
}

const samePattern = (a: unknown, b: unknown): boolean => canonicalJson(scalarOf(a) ?? null) === canonicalJson(scalarOf(b) ?? null)

/** zod 4 stores the built-in string rewrites (trim·toLowerCase·…) as an `overwrite` with an anonymous function. Which one it is
 * is read off by comparing the function's text with that of the same rewrite made here: both come from one source, so they are
 * equal after a minifier as well. Anything else is the app's own function, an opaque `overwrite`. */
const textOf = (fn: unknown): string => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '')
let rewriteTexts: Map<string, string> | undefined
const rewriteOf = (tx: unknown): string => {
  if (!rewriteTexts) {
    const { _trim, _toLowerCase, _toUpperCase, _normalize, _slugify } = z.core
    const made: Array<[string, (() => unknown) | undefined]> = [['trim', _trim], ['toLowerCase', _toLowerCase], ['toUpperCase', _toUpperCase], ['normalize', _normalize], ['slugify', _slugify]]
    rewriteTexts = new Map(made.flatMap(([kind, make]) => (make ? [[textOf(defOf(make() as ZodLike).tx), kind] as const] : [])))
  }
  return rewriteTexts.get(textOf(tx)) ?? 'overwrite'
}

/** The form a built-in normalize was given, which only its function knows. An accent and a ligature come out differently in each of
 * the four; none given is NFC. The function called here is zod's, recognized by rewriteOf */
const NORMAL_FORMS = ['NFC', 'NFD', 'NFKC', 'NFKD']
const normalFormOf = (tx: (text: string) => string): string | undefined => {
  const sample = '\u00e9\ufb01'
  try {
    const out = tx(sample)
    return NORMAL_FORMS.find((form) => sample.normalize(form) === out)
  } catch {
    return undefined // not a form there is: such a contract refuses everything
  }
}

/** Def members that are never declared check data: the discriminators themselves, error prose,
 * conditional-execution hooks, and the pattern, which formatOf judges */
const NON_OPTION_KEYS = new Set(['check', 'format', 'type', 'abort', 'when', 'error', 'message', 'pattern', 'checks', 'coerce', 'fn', 'tx'])
/** Patterns zod itself passes as options (z.httpUrl), by name: like the pattern of a format they change with its versions */
const SHIPPED_OPTION_PATTERNS = ['domain', 'hostname', 'httpProtocol'] as const
/** The declared options of a check. One that is off is left out: a later zod that adds an option does not change the contracts
 * that do not use it. undefined when there is one that is no data */
const optionsOf = (d: ZodDef): Record<string, unknown> | undefined => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(d)) {
    if (NON_OPTION_KEYS.has(k) || v === undefined || v === null || v === false) continue
    const scalar = scalarOf(v)
    if (scalar === undefined) return undefined
    const shipped = tagOf(v) === 'RegExp' ? SHIPPED_OPTION_PATTERNS.find((name) => samePattern(z.regexes[name], v)) : undefined
    out[k] = shipped ? { builtIn: shipped } : scalar
  }
  return out
}

/** Formats that zod builds from its public stringFormat(), so that only the pattern tells them from an app's */
const patternShippedFor = (format: string): unknown => (z.regexes as Record<string, unknown>)[format === 'currency_code' ? 'currencyCode' : format]

/** A string format by its name and its options, with the pattern when the app gave it one */
function formatOf(check: ZodLike, d: ZodDef): ContractCheck | Unreadable {
  const format = String(d.format)
  const options = optionsOf(d)
  if (!options) return { unreadable: `option of the format ${format}` }
  const own = (pattern: unknown) => (pattern === undefined || pattern === null ? {} : { regex: scalarOf(pattern) ?? null })
  if (typeof d.fn === 'function') {
    const shipped = patternShippedFor(format)
    // the encoding of a hash is the end of its name already
    if (tagOf(shipped) === 'RegExp' && samePattern(shipped, d.pattern)) return { kind: format, ...Object.fromEntries(Object.entries(options).filter(([name]) => name !== 'enc')) }
    return { kind: 'custom_format', format, ...options, ...own(d.pattern) } // without a pattern a function judges, as in a refine
  }
  let shipped: unknown
  try {
    // zod fills in its own pattern where none was given, so the same format made again without one shows it
    shipped = new (check._zod as unknown as { constr: new (def: ZodDef) => ZodLike }).constr({ ...d, checks: undefined, pattern: undefined })._zod?.def?.pattern
  } catch {
    return { unreadable: `format ${format}` }
  }
  return { kind: format, ...options, ...(samePattern(shipped, d.pattern) ? {} : own(d.pattern)) }
}

interface Unreadable {
  unreadable: string
}

/** One zod 4 check → the canonical check, 'function' for a check whose meaning lives in one
 * (refine·superRefine·custom) — those become `effects` layers, never a guessed constraint — or 'nothing' for what
 * judges nothing.
 * The canonical kinds are the release walker's vocabulary: min·max (value, and `inclusive` on
 * numeric bounds)·length·regex·multipleOf·int·the format names (email·uuid·url·datetime·…)·
 * startsWith·endsWith·includes·mime·trim·toLowerCase·toUpperCase. */
function canonicalCheckOf(check: ZodLike): ContractCheck | Unreadable | 'function' | 'nothing' {
  const d = defOf(check)
  switch (d.check) {
    case 'custom':
      return 'function'
    case 'describe':
    case 'meta':
      return 'nothing'
    case 'min_length':
    case 'min_size':
      return { kind: 'min', value: scalarOf(d.minimum) ?? null }
    case 'max_length':
    case 'max_size':
      return { kind: 'max', value: scalarOf(d.maximum) ?? null }
    case 'length_equals':
    case 'size_equals':
      return { kind: 'length', value: scalarOf(d.length ?? d.size) ?? null }
    case 'greater_than':
      return { kind: 'min', value: scalarOf(d.value) ?? null, inclusive: d.inclusive === true }
    case 'less_than':
      return { kind: 'max', value: scalarOf(d.value) ?? null, inclusive: d.inclusive === true }
    case 'multiple_of':
      return { kind: 'multipleOf', value: scalarOf(d.value) ?? null }
    case 'number_format':
    case 'bigint_format':
      // .int() is the safe-integer format in zod 4 — the canonical kind stays `int`
      return { kind: d.format === 'safeint' ? 'int' : String(d.format) }
    case 'string_format': {
      if (d.format === 'regex') return { kind: 'regex', regex: scalarOf(d.pattern) ?? null }
      if (d.format === 'starts_with') return { kind: 'startsWith', value: scalarOf(d.prefix) ?? null }
      if (d.format === 'ends_with') return { kind: 'endsWith', value: scalarOf(d.suffix) ?? null }
      if (d.format === 'includes') return { kind: 'includes', value: scalarOf(d.includes) ?? null, position: scalarOf(d.position) ?? null }
      return formatOf(check, d)
    }
    case 'mime_type':
      return { kind: 'mime', value: sortedSet((d.mime ?? []) as string[]) }
    case 'overwrite': {
      const kind = rewriteOf(d.tx)
      if (kind !== 'normalize') return { kind }
      const form = normalFormOf(d.tx)
      return form ? { kind, form } : { unreadable: 'normalize' }
    }
    default:
      return { unreadable: `check ${String(d.check)}` }
  }
}

/** The kinds that keep their checks inside; the others have them beside the kind */
const CHECKED_KINDS = new Set(['string', 'number', 'bigint', 'date', 'array'])

/** The checks of one schema: the canonical list, the count of opaque ones (function-bodied: refine·superRefine) and the kinds
 * of those that cannot be read. Constraints are sorted between two rewrites, where their order carries no meaning; a rewrite
 * says how many functions judged the value before it. A format schema (z.email(), z.int()) is its own first check. */
function checksOf(s: ZodLike): { checks: ContractCheck[]; opaque: number; unreadable: string[] } {
  const d = defOf(s)
  const own: ZodLike[] = typeof d.check === 'string' && d.type !== 'custom' ? [s] : []
  const declared = Array.isArray(d.checks) ? (d.checks as ZodLike[]) : []
  const checks: ContractCheck[] = []
  const unreadable: string[] = []
  let opaque = 0
  let sorted: ContractCheck[] = []
  const settle = () => {
    checks.push(...sorted.sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : 1)))
    sorted = []
  }
  for (const c of [...own, ...declared]) {
    const check = canonicalCheckOf(c)
    if (check === 'nothing') continue
    if (check === 'function') opaque++
    else if ('unreadable' in check) unreadable.push(String(check.unreadable))
    else if (REWRITES.has(String(check['kind']))) {
      settle()
      checks.push(opaque > 0 ? { ...check, afterFunctions: opaque } : check)
    } else sorted.push(check)
  }
  settle()
  return { checks, opaque, unreadable }
}

/** Enum members in declaration order, reverse-mapped numeric keys of a TS numeric enum excluded
 * (they are not accepted values — zod excludes them the same way) */
const enumEntriesOf = (d: ZodDef): Array<[string, unknown]> => {
  const entries = Object.entries<unknown>(d.entries ?? {})
  const numericValues = new Set(entries.filter(([, v]) => typeof v === 'number').map(([, v]) => String(v)))
  return entries.filter(([k, v]) => !(numericValues.has(k) && typeof v === 'string'))
}

const literalNodeOf = (value: unknown): ContractNode => ({
  // the literal's TYPE is part of the contract — z.literal(1) and z.literal('1') must not collide
  literal: { t: value === null ? 'null' : typeof value, v: String(value) },
})

/** The words of a z.stringbool(), which zod leaves on the schema it made and not on the ones derived from it (`.describe()`, a mark).
 * undefined: something else. null: one of an older copy of zod, which leaves them nowhere — its error text gives it away */
function stringboolOf(s: ZodLike): ContractNode['stringbool'] | null | undefined {
  const { transform } = defOf(s)
  if (typeof transform !== 'function') return undefined
  for (let at: ZodLike | undefined = s; at && defOf(at).transform === transform; at = (at._zod as { parent?: ZodLike }).parent) {
    const { truthy, falsy, case: letters } = ((at._zod as { bag?: ZodDef }).bag ?? {}) as { truthy?: string[]; falsy?: string[]; case?: string }
    if (truthy && falsy) return { truthy: sortedSet(truthy), falsy: sortedSet(falsy), case: letters ?? 'insensitive' }
  }
  return /(["'`])stringbool\1/.test(textOf(transform)) ? null : undefined
}

/** One walk over a contract */
interface Reading {
  parts: number
  /** Where the contract cannot be read, as `path: kind`; the whole contract is '(root)' */
  unreadable: Set<string>
  /** The places of the dynamic defaults, spelled alike */
  dynamic: Set<string>
  /** The places of the defaults that are taken for constants without having been read at another time */
  assumed: Set<string>
}
/** Where in it the walk is */
interface Place {
  reading: Reading
  path: string
  /** The schemas around this one, outermost first */
  above: readonly ZodLike[]
}
/** Deeper and larger than anybody writes: a z.lazy that answers another schema each time */
export const DEEPEST = 100
const LARGEST = 20_000

const under = (at: Place, step: string): Place => ({ ...at, path: at.path + (at.path || !step.startsWith('.') ? step : step.slice(1)) })
const cannotRead = (at: Place, kind: string): string => {
  at.reading.unreadable.add(`${at.path || '(root)'}: ${kind}`)
  return `unsupported(${kind})`
}
const withFallback = <K extends string>(at: Place, s: ZodLike, member: K): { dynamic: true } | { [k in K]: unknown } => {
  const fallback = fallbackOf(s)
  if (typeof fallback === 'object') {
    if (fallback.assumed) at.reading.assumed.add(at.path || '(root)')
    return { [member]: fallback.value } as { [k in K]: unknown }
  }
  at.reading.dynamic.add(at.path || '(root)')
  return { dynamic: true }
}

/** The tree of a contract, and the places in it that could not be read: there the tree does not tell this contract from others.
 * `dynamic` are the places whose default is another value at each call, `assumed` those whose default may be one: this runtime does
 * not let it be asked at another time */
interface ContractReading {
  shape: ContractShape
  unreadable: string[]
  dynamic: string[]
  assumed: string[]
}

let readings: Map<unknown, ContractReading> | undefined
/** Runs `fn` and reads each contract once in it, however often it is asked for. The seal looks at every contract from several sides, and
 * reading them is most of its time. Nothing is kept when `fn` is done, and what it is given must not be changed: it is shared meanwhile */
export function readingEachOnce<T>(fn: () => T): T {
  if (readings) return fn()
  readings = new Map()
  try {
    return fn()
  } finally {
    readings = undefined
  }
}

/** The one way a contract is read, here and by everything that judges or publishes it */
export function readContract(schema: unknown): ContractReading {
  const known = readings?.get(schema) ?? freshReadingOf(schema)
  readings?.set(schema, known)
  return known
}

function freshReadingOf(schema: unknown): ContractReading {
  const reading: Reading = { parts: 0, unreadable: new Set(), dynamic: new Set(), assumed: new Set() }
  const shape = shapeOf(schema as ZodLike, { reading, path: '', above: [] }, false)
  const endless = reading.parts > LARGEST ? ['(root): contract that never ends, or has too many parts'] : []
  return { shape, unreadable: endless.length > 0 ? endless : [...reading.unreadable].sort(), dynamic: [...reading.dynamic].sort(), assumed: [...reading.assumed].sort() }
}

/**
 * zod 4 schema → canonical fingerprint tree. Richer than the catalog's describeShape docs: required/optional,
 * defaults, enums, nullability, strict/unknown-key handling, ranges and regex patterns are all part of the
 * contract, so all of them are serialized. What this CANNOT capture — functional refine/transformation
 * bodies and business-logic meaning — is declared explicitly through behaviorRevision (folded into the
 * revision); the kernel never claims the hash discovers meaning changes by itself.
 */
export function fingerprintShape(s: unknown): ContractShape {
  return readContract(s).shape
}

/** `layersRecorded`: the caller (an object field's wrapper chain) already recorded this schema's
 * effects layers — render the bare node. `marksRecorded`: an outer layer of the same value did that with its marks */
function shapeOf(s: ZodLike | undefined, at: Place, layersRecorded: boolean, marksRecorded = false): ContractShape {
  const shape = unmarkedShapeOf(s, at, layersRecorded)
  const marks = marksRecorded ? [] : marksOf(layersOf([s]))
  if (marks.length === 0) return shape
  return typeof shape === 'string' ? `${shape} marked(${marks.join(', ')})` : { ...shape, marks }
}

function unmarkedShapeOf(s: ZodLike | undefined, at: Place, layersRecorded: boolean): ContractShape {
  if (!s) return cannotRead(at, 'nothing')
  // a contract that contains itself: this schema is already being written down, so many levels up
  const around = at.above.lastIndexOf(s)
  if (around >= 0) return { recursion: at.above.length - around }
  if (at.reading.parts > LARGEST) return 'unsupported(endless)'
  if (at.above.length >= DEEPEST) at.reading.parts = LARGEST
  at.reading.parts++
  const { checks, opaque, unreadable } = checksOf(s)
  for (const kind of unreadable) cannotRead(at, kind)
  let out = nodeOf(s, checks, { ...at, above: [...at.above, s] })
  if (typeof out === 'object' && checks.length > 0 && !CHECKED_KINDS.has(String(defOf(s).type))) out.checks = checks
  if (!layersRecorded) for (let i = 0; i < opaque; i++) out = { effects: { count: 1, shape: out } }
  return out
}

function nodeOf(s: ZodLike, checks: ContractCheck[], at: Place): ContractShape {
  const d = defOf(s)
  const node: ContractNode = {}
  if (typeof s.description === 'string' && s.description) node.desc = s.description
  // coercion changes what the schema ACCEPTS (string input parsed into the primitive) — declared
  // contract, not function semantics, so it fingerprints
  if (d.coerce) node.coerce = true
  const child = (inner: ZodLike | undefined, step: string) => shapeOf(inner, under(at, step), false)
  /** Another layer of the same value */
  const same = (inner: ZodLike | undefined) => shapeOf(inner, at, false, true)
  switch (d.type) {
    case 'object': {
      const fields: Record<string, ContractField> = {}
      if (Object.getOwnPropertySymbols(d.shape ?? {}).length > 0) cannotRead(at, 'field named by a symbol')
      for (const [k, v] of Object.entries<ZodLike>((d.shape ?? {}) as Record<string, ZodLike>)) {
        // Peel wrappers ONE at a time, recording the chain IN ORDER. Order and multiplicity are
        // contract: `.optional().prefault('A')` and `.prefault('A').optional()` parse `{}` differently
        // ('A' vs undefined), and nested defaults resolve the OUTER value — a flattened record would
        // erase exactly those differences. `required` stays as a convenience derived from the chain;
        // the chain itself is the fingerprint material. A refine on any layer is one `effects` step
        // at that position (zod 4 keeps it as a custom check on the schema it was called on).
        let optional: boolean | undefined
        const wrap: WrapperStep[] = []
        const here = under(at, `.${k}`)
        /** A default, prefault or catch as a step of the chain */
        const fallbackStep = (kind: 'default' | 'prefault' | 'catch', wrapper: ZodLike) => {
          const told = withFallback(here, wrapper, 'value')
          wrap.push('value' in told ? [kind, told.value] : ['dynamic', kind])
          return told
        }
        let outerPrefault: { value: unknown } | undefined
        let cur: ZodLike | undefined = v
        let layersRecorded = false
        for (let i = 0; i < 8 && cur; i++) {
          const cd: ZodDef = defOf(cur)
          const own = checksOf(cur)
          for (let n = own.opaque; n > 0; n--) wrap.push(['effects', 1])
          const isWrapper = ['optional', 'nonoptional', 'default', 'prefault', 'catch', 'readonly'].includes(String(cd.type)) || transformKindOf(cd) !== undefined
          if (isWrapper) {
            for (const kind of own.unreadable) cannotRead(here, kind)
            if (own.checks.length > 0) wrap.push(['checks', own.checks])
          }
          if (cd.type === 'optional') {
            if (optional === undefined) optional = true
            wrap.push(isExact(cur) ? 'exactOptional' : 'optional')
            cur = cd.innerType
          } else if (cd.type === 'nonoptional') {
            // the outermost of optional/nonoptional decides whether the key may be left out
            if (optional === undefined) optional = false
            wrap.push('nonoptional')
            cur = cd.innerType
          } else if (cd.type === 'default') {
            fallbackStep('default', cur)
            cur = cd.innerType
          } else if (cd.type === 'prefault') {
            const told = fallbackStep('prefault', cur)
            // the OUTERMOST prefault is the one an omitted input would hit — reuse the value just
            // recorded into the chain so omits derives from the SAME material as the fingerprint
            if (!outerPrefault) outerPrefault = 'value' in told ? told : { value: null } // null is judged 'unknown', as a dynamic one has to be
            cur = cd.innerType
          } else if (cd.type === 'catch') {
            fallbackStep('catch', cur)
            cur = cd.innerType
          } else if (cd.type === 'readonly') {
            wrap.push('readonly')
            cur = cd.innerType
          } else if (transformKindOf(cd)) {
            wrap.push(['effects', transformKindOf(cd)])
            cur = isTransform(cd.in) ? cd.out : cd.in
          } else {
            layersRecorded = true // this leaf's own refine layers are in the chain above
            break
          }
        }
        const field: ContractField = {
          required: optional !== true,
          // omission acceptance judged structurally from the declared chain — never by parsing
          // (parsing would execute domain code into the contract; see omitsOf)
          omits: omitsOf(v, outerPrefault),
          shape: shapeOf(cur, here, layersRecorded, true),
        }
        const desc = descriptionOf(v)
        if (desc) field.desc = desc
        if (wrap.length > 0) field.wrap = wrap
        const marks = marksOf(layersOf([v]))
        if (marks.length > 0) field.marks = marks
        fields[k] = field
      }
      // Unknown-key handling: zod 4 expresses it through the catchall schema — none = strip,
      // never = strict, unknown = passthrough. Any OTHER catchall is declared contract (z.string()
      // vs z.number() changes what unknown keys are accepted as), so it fingerprints like a field.
      // One that carries more than its kind (a refine, a mark, a description) is such a schema too.
      const bare = !!d.catchall && !d.catchall.description && !(d.catchall._zod.def.checks?.length > 0) && marksOf(layersOf([d.catchall])).length === 0
      const catchKind = bare ? defOf(d.catchall).type : undefined
      const unknownKeys = !d.catchall ? 'strip' : catchKind === 'never' ? 'strict' : catchKind === 'unknown' ? 'passthrough' : 'strip'
      node.object = { unknownKeys, fields }
      if (d.catchall && catchKind !== 'never' && catchKind !== 'unknown') node.object.catchall = child(d.catchall, '.*')
      break
    }
    case 'array': {
      // bounds ARE the contract and the walker reads them beside the checks: several bounds of one
      // kind are a conjunction, so the effective one is the tightest
      const bound = (kind: string, pick: (...xs: number[]) => number): number | null => {
        const values = checks.filter((c) => c['kind'] === kind && typeof c['value'] === 'number').map((c) => c['value'] as number)
        return values.length > 0 ? pick(...values) : null
      }
      node.array = {
        shape: child(d.element, '[]'),
        min: bound('min', Math.max),
        max: bound('max', Math.min),
        exact: bound('length', Math.max),
        // beside a rewrite the place of a bound matters, so there the list is complete
        checks: checks.some((c) => REWRITES.has(String(c['kind']))) ? checks : checks.filter((c) => !['min', 'max', 'length'].includes(String(c['kind']))),
      }
      break
    }
    case 'string':
      node.string = { checks }
      break
    case 'number':
      node.number = { checks }
      break
    case 'bigint':
      node.bigint = { checks }
      break
    case 'date':
      node.date = { checks }
      break
    case 'enum': {
      // z.enum([...]) and z.enum(Object)·z.nativeEnum(Object) share one zod 4 kind — a member map
      // whose keys equal its values is the plain value list, anything else keeps its key/value pairs
      const entries = enumEntriesOf(d)
      if (entries.every(([k, v]) => k === v)) node.enum = entries.map(([, v]) => v)
      else node.nativeEnum = [...entries].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v as string | number])
      break
    }
    case 'literal': {
      const values = Array.isArray(d.values) ? (d.values as unknown[]) : []
      // a multi-value literal accepts exactly what the union of its single literals accepts
      if (values.length === 1) Object.assign(node, literalNodeOf(values[0]))
      else node.union = values.map((v) => literalNodeOf(v))
      break
    }
    case 'nullable':
      node.nullable = same(d.innerType)
      break
    case 'optional':
      // the object-branch marks required:false already; a bare optional keeps its inner shape
      node.optional = same(d.innerType)
      if (isExact(s)) node.exact = true
      break
    case 'nonoptional':
      node.nonoptional = same(d.innerType)
      break
    case 'default':
      node.default = { ...withFallback(at, s, 'value'), shape: same(d.innerType) }
      break
    case 'prefault':
      node.prefault = { ...withFallback(at, s, 'value'), shape: same(d.innerType) }
      break
    case 'readonly':
      node.readonly = same(d.innerType)
      break
    case 'catch':
      // the catch fallback is what invalid input PARSES to — a declared default, not function semantics
      node.catch = { ...withFallback(at, s, 'fallback'), shape: same(d.innerType) }
      break
    case 'pipe': {
      // .transform() / z.preprocess(): the function body is invisible to the fingerprint —
      // behaviorRevision carries meaning changes; the schema side is the declared contract
      const kind = transformKindOf(d)
      const words = stringboolOf(s)
      if (kind) node.effects = { count: 1, kind, shape: same(kind === 'preprocess' ? d.out : d.in) }
      else if (words) node.stringbool = words
      else if (words === null) return cannotRead(at, 'stringbool')
      // between the two sides of a codec stands a function; a plain pipe hands the value on as it is
      else node.pipe = { in: same(d.in), out: same(d.out), ...(typeof d.transform === 'function' ? { codec: true as const } : {}) }
      break
    }
    case 'transform':
      node.effects = { count: 1, kind: 'transform', shape: { any: true } }
      break
    case 'custom':
      // z.custom(fn)·z.instanceof(C): acceptance is a function — any value behind one effects layer
      node.effects = { count: 1, shape: { any: true } }
      break
    case 'union':
      node.union = ((d.options ?? []) as ZodLike[]).map((o) => same(o))
      if (typeof d.discriminator === 'string') node.discriminator = d.discriminator
      else if (d.inclusive === false) node.exclusive = true // z.xor: exactly one option may accept the value
      if (d.unionFallback === true) node.unionFallback = true
      break
    case 'intersection':
      node.intersection = { left: same(d.left), right: same(d.right) }
      break
    case 'tuple':
      // the rest schema (z.tuple([...]).rest(…)) decides what longer inputs are accepted — declared
      // contract, serialized beside the fixed items (null = no rest)
      node.tuple = { items: ((d.items ?? []) as ZodLike[]).map((item, i) => child(item, `[${i}]`)), rest: d.rest ? child(d.rest, '[]') : null }
      break
    case 'record':
      // z.partialRecord accepts what z.record over the same enum refuses ({}), so it is its own shape. Written only
      // when set: the shape — and the revision — of every plain record stays as it was
      // A loose record keeps the entries whose keys do not match, a plain one refuses them
      node.record = {
        key: child(d.keyType, '.*'),
        value: child(d.valueType, '.*'),
        ...(d.partial === true ? { partial: true as const } : {}),
        ...(d.mode === 'loose' ? { loose: true as const } : {}),
      }
      break
    case 'map':
      node.map = { key: child(d.keyType, '.*'), value: child(d.valueType, '.*') }
      break
    case 'set':
      node.set = child(d.valueType, '[]')
      break
    case 'template_literal':
      // the text and the schemas between it, in order
      node.templateLiteral = ((d.parts ?? []) as unknown[]).map((part) => (part !== null && typeof part === 'object' ? same(part as ZodLike) : literalNodeOf(part)))
      break
    case 'lazy': {
      const target = lazyTargetOf(d)
      if (!target) return cannotRead(at, 'lazy')
      node.lazy = same(target)
      break
    }
    case 'boolean':
    case 'null':
    case 'any':
    case 'unknown':
    case 'undefined':
    case 'void':
    case 'never':
    case 'nan':
    case 'file':
      node[d.type] = true
      break
    default:
      // silently degrading an unhandled kind would make the fingerprint lie — surface the kind
      // instead. A value without a zod 4 def (a zod 3 schema, a plain object) is named as such.
      return cannotRead(at, d.type === undefined ? 'not-a-zod4-schema' : String(d.type))
  }
  return node
}

/** Whether a value PASSES this schema, judged from DECLARED structure alone — never by executing
 * the schema. safeParse would run refine/transform bodies (review D1): a state-dependent refine
 * makes the fingerprint boot-dependent and desynchronizes the published command_contract from the
 * sealed revision. Here an outer optional admits omission; a default answers omission with its
 * value WITHOUT parsing it (zod 4), so it always accepts; a prefault feeds its value — the SAME
 * value the wrapper chain already recorded into the fingerprint, so no
 * divergence between the published shape and the revision — into the remaining chain, judged by
 * built-in constraints only. Where function semantics would be needed — a refine/transform in the
 * path, a prefault this walker did not pre-record, a value or node shape it does not enumerate —
 * the answer is 'unknown': recorded honestly in the fingerprint, never sampled into a definite
 * boolean, and never treated as a compatibility flip (releases.ts fires only on true→false). */
const staticAccepts = (schema: ZodLike | undefined, value: unknown, recordedPrefault?: { value: unknown }): boolean | 'unknown' => {
  if (!schema) return 'unknown'
  const verdict = structuralVerdict(schema, value, recordedPrefault)
  // a refine on this layer may still reject what the structure admits — a definite false stays false
  return verdict === true && checksOf(schema).opaque > 0 ? 'unknown' : verdict
}

const structuralVerdict = (schema: ZodLike, value: unknown, recordedPrefault?: { value: unknown }): boolean | 'unknown' => {
  const d: ZodDef = defOf(schema)
  const { checks } = checksOf(schema)
  switch (d.type) {
    case 'optional':
      return value === undefined ? true : staticAccepts(d.innerType, value, recordedPrefault)
    case 'nullable':
      return value === null ? true : staticAccepts(d.innerType, value, recordedPrefault)
    case 'nonoptional':
      // refuses an undefined RESULT — an inner optional would hand undefined straight through
      if (value === undefined && defOf(d.innerType).type === 'optional') return false
      return staticAccepts(d.innerType, value, recordedPrefault)
    case 'readonly':
      return staticAccepts(d.innerType, value, recordedPrefault)
    case 'catch':
      return true // a catch never rejects — inner failure resolves to the fallback value
    case 'default':
      // omission short-circuits to the default value, never parsed through the inner schema
      return value === undefined ? true : staticAccepts(d.innerType, value, recordedPrefault)
    case 'prefault': {
      if (value !== undefined) return staticAccepts(d.innerType, value, recordedPrefault)
      if (!recordedPrefault) return 'unknown' // a prefault this walker did not pre-record — never guess
      const dv = recordedPrefault.value
      if (dv === null || typeof dv === 'object') return 'unknown' // only primitive values are judged
      return staticAccepts(d.innerType, dv, recordedPrefault)
    }
    case 'pipe': {
      // the input side must accept first; what the other side then makes of it needs execution
      if (isTransform(d.in)) return 'unknown'
      return staticAccepts(d.in, value, recordedPrefault) === false ? false : 'unknown'
    }
    case 'union': {
      let sawUnknown = false
      for (const option of (d.options ?? []) as ZodLike[]) {
        const r = staticAccepts(option, value, recordedPrefault)
        if (r === true) return true
        if (r === 'unknown') sawUnknown = true
      }
      return sawUnknown ? 'unknown' : false
    }
    case 'enum':
      return enumEntriesOf(d).some(([, v]) => v === value)
    case 'literal':
      return (Array.isArray(d.values) ? (d.values as unknown[]) : []).includes(value)
    case 'string': {
      if (d.coerce) return 'unknown'
      if (typeof value !== 'string') return false
      for (const c of checks as Array<Record<string, any>>) {
        if (c.kind === 'min' && value.length < c.value) return false
        if (c.kind === 'max' && value.length > c.value) return false
        if (c.kind === 'length' && value.length !== c.value) return false
        if (c.kind === 'regex') {
          // never test the schema's OWN RegExp — a g/y-flagged .test is stateful (lastIndex reads
          // and writes), which would alternate the structural verdict across repeated derivations
          // AND mutate the caller's regex (review REX1). The canonical check carries source/flags —
          // a fresh RegExp always starts at position 0 and leaves the original untouched.
          const re = c.regex as { source: string; flags: string } | null
          if (!re) return 'unknown'
          if (!new RegExp(re.source, re.flags).test(value)) return false
        }
        // built-in formats (email, uuid, …) and rewrites (trim, …) are not re-implemented here
        if (!['min', 'max', 'length', 'regex'].includes(c.kind)) return 'unknown'
      }
      return true
    }
    case 'number': {
      if (d.coerce) return 'unknown'
      if (typeof value !== 'number' || !Number.isFinite(value)) return false
      for (const c of checks as Array<Record<string, any>>) {
        if (c.kind === 'min' && (c.inclusive === false ? value <= c.value : value < c.value)) return false
        if (c.kind === 'max' && (c.inclusive === false ? value >= c.value : value > c.value)) return false
        if (c.kind === 'int' && !Number.isSafeInteger(value)) return false
        if (!['min', 'max', 'int'].includes(c.kind)) return 'unknown'
      }
      return true
    }
    case 'boolean':
      if (d.coerce) return 'unknown'
      return typeof value === 'boolean'
    case 'bigint':
      if (d.coerce) return 'unknown'
      if (typeof value !== 'bigint') return false
      return checks.length > 0 ? 'unknown' : true // bigint bounds are not re-implemented here
    case 'null':
      return value === null
    default:
      // containers (object·array·record·…), lazy, custom and unrecognized nodes: acceptance may
      // exist behind structure (or code) this walker defers on — never a guess, always 'unknown'
      return 'unknown'
  }
}

/** Whether an object FIELD accepts an OMITTED key — the structural answer; releases.ts turns a
 * definite omits true→false on the input side into a breaking change, while 'unknown' never claims
 * either direction.
 *
 * zod 4 decides an absent key from two structural flags it derives from the declaration (no parse,
 * no domain code): `optin` — whether the schema admits absence on input at all — and `optout` —
 * whether its output may be absent. A key whose schema has no `optin` is REQUIRED even when the
 * schema itself would turn undefined into a value (`.default('A').nonoptional()` refuses `{}`);
 * with both flags optional the key may simply be left out, whatever an inner prefault would have
 * made of it. Only in between does the value question arise — answered by staticAccepts. */
const omitsOf = (schema: ZodLike | undefined, recordedPrefault?: { value: unknown }): boolean | 'unknown' => {
  const flags = schema?._zod as { optin?: unknown; optout?: unknown } | undefined
  if (!flags || defOf(schema).type === undefined) return 'unknown'
  let optin: unknown
  let optout: unknown
  try {
    optin = flags.optin
    optout = flags.optout
  } catch {
    return 'unknown' // a lazy schema whose getter throws — never guess
  }
  if (optin === undefined) return false
  if (optout === 'optional') return true
  return staticAccepts(schema, undefined, recordedPrefault)
}

/** zod schema → catalog shape doc: the compact, human-oriented rendering beside the fingerprint tree
 * (command outputs, query params and outputs, the development inventory — never keep two copies). It covers
 * every kind the fingerprint tree covers; what JSON cannot express (map·set·file·…) stays a loud
 * unsupported(<kind>). A marked value has `marks`: beside `shape` and `desc` on a field, as `{ marks, shape }` elsewhere.
 * Documentation, not revision material: changing it moves no revision. */
export function describeShape(s: any, depth = 0): unknown {
  const marks = marksOf(layersOf([s]))
  return marks.length > 0 ? { marks, shape: docOf(s, depth) } : docOf(s, depth)
}

/** The shape without the marks of the value itself, which the caller shows */
function docOf(s: any, depth: number): unknown {
  if (!s || depth > 8) return 'any'
  const kind = schemaKindOf(s)
  const d = defOf(s)
  switch (kind) {
    case 'object': {
      const fields: Record<string, unknown> = {}
      for (const [k, v] of Object.entries<any>(d.shape ?? {})) {
        const desc = descriptionOf(v)
        const marks = marksOf(layersOf([v]))
        const shape = docOf(v, depth + 1)
        fields[k] = desc || marks.length > 0 ? { shape, ...(desc ? { desc } : {}), ...(marks.length > 0 ? { marks } : {}) } : shape
      }
      return { fields }
    }
    case 'array':
      return { arrayOf: describeShape(d.element, depth + 1) }
    case 'nullable':
      return { nullable: true, shape: docOf(d.innerType, depth + 1) }
    case 'optional':
      return { optional: true, shape: docOf(d.innerType, depth + 1) }
    case 'pipe': // .transform()/z.preprocess()/.pipe() — shows the schema side (the function itself is not shown)
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      return docOf(innerSchemaOf(s), depth + 1)
    case 'record':
      return { recordOf: describeShape(d.valueType ?? d.keyType, depth + 1) }
    case 'enum':
      return { enum: enumEntriesOf(d).map(([, v]) => v) }
    case 'literal': {
      const values: unknown[] = Array.isArray(d.values) ? d.values : []
      return values.length === 1 ? { literal: String(values[0]) } : { anyOf: values.map((v) => ({ literal: String(v) })) }
    }
    case 'union':
      return { anyOf: (d.options ?? []).map((o: any) => docOf(o, depth + 1)) }
    case 'intersection':
      return { allOf: [docOf(d.left, depth + 1), docOf(d.right, depth + 1)] }
    case 'tuple':
      return { tuple: (d.items ?? []).map((i: any) => describeShape(i, depth + 1)), ...(d.rest ? { rest: describeShape(d.rest, depth + 1) } : {}) }
    case 'lazy': {
      const target = lazyTargetOf(d)
      return target ? docOf(target, depth + 1) : 'unsupported(lazy)'
    }
    case 'template_literal':
      return 'string'
    case 'string':
    case 'number':
    case 'bigint':
    case 'boolean':
    case 'date':
    case 'null':
    case 'undefined':
    case 'never':
      return kind
    case 'any':
    case 'unknown':
      return 'any'
    default:
      // Silently degrading an unhandled type to 'any' would make the catalog lie — surface the kind to admit it was not covered
      return kind ? `unsupported(${kind})` : 'any'
  }
}
