/**
 * The contract tree — the plain-JSON format every contract is published, hashed and compared in, and
 * the recognizer that guards it at the one place a tree arrives from outside (a release manifest).
 *
 * The tree keeps ONE canonical vocabulary independent of the zod release that produced it, so a stored
 * release manifest stays comparable across kernel versions. contract-shape.ts builds these trees from
 * zod schemas; releases.ts walks them. Nothing here knows zod.
 *
 * Internal module: not exported through index.ts.
 */

/** One step of a field's wrapper chain, in declaration order — a bare kind or a [kind, value] pair */
export type WrapperStep =
  | 'optional'
  | 'exactOptional'
  | 'nonoptional'
  | 'readonly'
  | ['default' | 'prefault' | 'catch', unknown]
  /** a default, prefault or catch that is another value at each call: that it is one is all the contract says */
  | ['dynamic', 'default' | 'prefault' | 'catch']
  /** a function on the value: 1 for a refine, which judges it, or the kind of the one that makes another value of it */
  | ['effects', unknown]
  /** constraints declared on the wrapper itself */
  | ['checks', ContractCheck[]]

/** Canonicalized check — `kind` plus its declared scalars (value·inclusive·regex source+flags·format
 * options); messages are prose and functions are behavior, both dropped */
export type ContractCheck = Record<string, unknown>

/** The check kinds that change the value instead of judging it. The others stand between them in any order */
export const REWRITES: ReadonlySet<string> = new Set(['trim', 'toLowerCase', 'toUpperCase', 'normalize', 'slugify', 'overwrite'])

/** What an app says about the value at one place of a contract: `secret` — it is kept nowhere, `personal` — it is about a
 * person. A place carries the marks of every schema that judges the same value, whatever side of a wrapper they are on */
export const MARK_KINDS = ['personal', 'secret'] as const
export type MarkKind = (typeof MARK_KINDS)[number]

/** A field of an object node — `required` is the convenience flag, the `wrap` chain is the material */
export interface ContractField {
  required: boolean
  /** omission acceptance judged structurally; 'unknown' where function semantics would be needed */
  omits: boolean | 'unknown'
  shape: ContractShape
  desc?: string
  wrap?: WrapperStep[]
  /** Written only when there are any, here and on a node: a contract without marks keeps its shape and its revision */
  marks?: MarkKind[]
}

/** The fingerprint tree — plain JSON by construction (canonicalJson sorts keys at hash time) */
export interface ContractNode {
  desc?: string
  coerce?: true
  /** Of a place that is no field of an object: an element of a list, a value of a record, the whole contract */
  marks?: MarkKind[]
  object?: { unknownKeys: string; fields: Record<string, ContractField>; catchall?: ContractShape }
  array?: { shape: ContractShape; min: number | null; max: number | null; exact: number | null; checks: ContractCheck[] }
  string?: { checks: ContractCheck[] }
  number?: { checks: ContractCheck[] }
  bigint?: { checks: ContractCheck[] }
  date?: { checks: ContractCheck[] }
  enum?: unknown[]
  nativeEnum?: Array<[string, string | number]>
  literal?: { t: string; v: string }
  nullable?: ContractShape
  optional?: ContractShape
  /** beside `optional`: the key may be missing, but not undefined */
  exact?: true
  default?: { value?: unknown; dynamic?: true; shape: ContractShape }
  /** `.prefault(v)` — the value is fed THROUGH the inner schema when the input is omitted (a
   * `.default(v)` short-circuits to the value without parsing it) */
  prefault?: { value?: unknown; dynamic?: true; shape: ContractShape }
  /** `.nonoptional()` — undefined is refused even when the inner schema admits it */
  nonoptional?: ContractShape
  readonly?: ContractShape
  catch?: { fallback?: unknown; dynamic?: true; shape: ContractShape }
  /** a function on the value: without a `kind` it judges (refine), otherwise it makes another one */
  effects?: { count: number; kind?: 'transform' | 'preprocess'; shape: ContractShape }
  /** `.pipe()` between two schemas, or a codec — a transform/preprocess pipe is `effects` */
  pipe?: { in: ContractShape; out: ContractShape; codec?: true }
  /** z.stringbool(): the words for true and for false */
  stringbool?: { truthy: string[]; falsy: string[]; case: string }
  union?: ContractShape[]
  /** beside `union`: the key that picks the option, whether an unknown value of it tries them all, and whether exactly one may match */
  discriminator?: string
  unionFallback?: true
  exclusive?: true
  intersection?: { left: ContractShape; right: ContractShape }
  tuple?: { items: ContractShape[]; rest: ContractShape | null }
  /** `partial` only on z.partialRecord — an exhaustive key set (an enum) that need not be complete. `loose` only on
   * z.looseRecord — other keys pass unjudged */
  record?: { key: ContractShape; value: ContractShape; partial?: true; loose?: true }
  map?: { key: ContractShape; value: ContractShape }
  set?: ContractShape
  /** text as `literal` nodes, and the schemas between */
  templateLiteral?: ContractShape[]
  lazy?: ContractShape
  /** the contract contains itself: the same as the node this many schemas up */
  recursion?: number
  /** the constraints of a kind that has no list of its own (a set, a file, a wrapper) */
  checks?: ContractCheck[]
  boolean?: true
  null?: true
  any?: true
  unknown?: true
  undefined?: true
  void?: true
  never?: true
  nan?: true
  file?: true
}

/** A whole tree — either a node or the loud unsupported-marker string for kinds the reader refuses
 * to guess about (a silently degraded fingerprint would lie about the contract) */
export type ContractShape = ContractNode | string

/** The command/query wrappers catalog.commandContractShape·queryContractShape emit around the two
 * trees — the comparator descends input·output·params from here (wrapper scalars are revision
 * material, never walked) */
export interface CommandContractWrapper {
  kind: 'command'
  [k: string]: unknown
}
export interface QueryContractWrapper {
  kind: 'query'
  [k: string]: unknown
}
/** Everything the release comparator accepts as a walk input */
export type WalkableContract = ContractShape | CommandContractWrapper | QueryContractWrapper

/** The node member names a contract tree may carry — ONE list beside ContractNode, so a new node
 * kind must be declared here to be walkable at all */
export const NODE_KEYS = [
  'object', 'array', 'string', 'number', 'bigint', 'date', 'enum', 'nativeEnum', 'literal', 'nullable', 'optional',
  'default', 'prefault', 'nonoptional', 'readonly', 'catch', 'effects', 'pipe', 'union', 'intersection', 'tuple', 'record', 'map', 'set',
  'templateLiteral', 'stringbool', 'lazy', 'recursion', 'boolean', 'null', 'any', 'unknown', 'undefined', 'void', 'never', 'nan', 'file',
  'desc', 'coerce', 'marks', 'checks', 'exact', 'discriminator', 'unionFallback', 'exclusive',
] as const
const WRAPPER_KEYS = [
  'kind', 'name', 'version', 'behaviorRevision', 'description', 'example', 'deprecated', 'allowedRoles', 'allowedAssurances', 'scope',
  'input', 'output', 'errors', 'transitions', 'clientScoped', 'public', 'params',
] as const

const areMarks = (v: unknown): boolean => Array.isArray(v) && v.every((m) => typeof m === 'string')
const areChecks = (v: unknown): v is ContractCheck[] => Array.isArray(v) && v.every((c) => c && typeof c === 'object' && !Array.isArray(c))
const isTree = (v: unknown): v is ContractShape => isRecognizableShape(v)

/** Whether an EXTERNALLY supplied value is a recognizable contract shape — the published fingerprint
 * tree format, or its command/query wrapper. This is the comparator's input boundary: a tree that
 * fails here is never cast into a walk; the caller reports it as unjudgeable (breaking), never lets
 * it pass as provably compatible. Permissive about MISSING members (hand-built manifest trees may
 * carry a subset), strict about present members having the right SHAPE. */
export function isRecognizableShape(v: unknown): boolean {
  if (typeof v === 'string') return true // unsupported markers are part of the published format
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const n = v as Record<string, unknown>
  if (n['kind'] === 'command' || n['kind'] === 'query') {
    if (!Object.keys(n).every((k) => (WRAPPER_KEYS as readonly string[]).includes(k))) return false
    // the walked children must be trees themselves — a junk input/output/params is refused with the
    // wrapper, never silently walked as "no rules fired"
    for (const child of ['input', 'output']) if (n[child] !== undefined && !isTree(n[child])) return false
    const params = n['params']
    if (params !== undefined) {
      if (!Array.isArray(params)) return false
      for (const pair of params)
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !isTree(pair[1])) return false
    }
    return true
  }
  if (!Object.keys(n).every((k) => (NODE_KEYS as readonly string[]).includes(k))) return false
  for (const [k, val] of Object.entries(n)) {
    switch (k) {
      case 'desc':
        if (typeof val !== 'string') return false
        break
      case 'marks':
        if (!areMarks(val)) return false
        break
      case 'coerce':
      case 'boolean':
      case 'null':
      case 'any':
      case 'unknown':
      case 'undefined':
      case 'void':
      case 'never':
      case 'nan':
      case 'file':
      case 'exact':
      case 'unionFallback':
      case 'exclusive':
        if (val !== true) return false
        break
      case 'discriminator':
        if (typeof val !== 'string') return false
        break
      case 'recursion':
        if (!Number.isInteger(val) || (val as number) < 1) return false
        break
      case 'checks':
        if (!areChecks(val)) return false
        break
      case 'stringbool': {
        const words = val as { truthy?: unknown; falsy?: unknown } | null
        if (!words || !Array.isArray(words.truthy) || !Array.isArray(words.falsy)) return false
        break
      }
      case 'object': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        const o = val as Record<string, unknown>
        if (o['unknownKeys'] !== undefined && typeof o['unknownKeys'] !== 'string') return false
        if (o['catchall'] !== undefined && !isTree(o['catchall'])) return false
        const fields = o['fields']
        if (fields === undefined) break
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return false
        for (const f of Object.values(fields as Record<string, unknown>)) {
          if (!f || typeof f !== 'object' || Array.isArray(f)) return false
          const field = f as Record<string, unknown>
          if (!Object.keys(field).every((fk) => ['required', 'omits', 'shape', 'desc', 'wrap', 'marks'].includes(fk))) return false
          if (field['required'] !== undefined && typeof field['required'] !== 'boolean') return false
          if (field['omits'] !== undefined && field['omits'] !== true && field['omits'] !== false && field['omits'] !== 'unknown') return false
          if (field['desc'] !== undefined && typeof field['desc'] !== 'string') return false
          if (field['marks'] !== undefined && !areMarks(field['marks'])) return false
          if (field['shape'] !== undefined && !isTree(field['shape'])) return false
          const wrap = field['wrap']
          if (wrap !== undefined) {
            if (!Array.isArray(wrap)) return false
            for (const w of wrap) {
              if (typeof w === 'string') continue
              if (!Array.isArray(w) || w.length !== 2 || typeof w[0] !== 'string') return false
            }
          }
        }
        break
      }
      case 'array':
      case 'string':
      case 'number':
      case 'bigint':
      case 'date': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        // checks is OPTIONAL (partial trees) — its absence must never skip the OTHER members:
        // every present member is validated whatever the rest looks like
        const checks = (val as Record<string, unknown>)['checks']
        if (checks !== undefined && !areChecks(checks)) return false
        if (k === 'array') {
          const a = val as Record<string, unknown>
          if (a['shape'] !== undefined && !isTree(a['shape'])) return false
          for (const b of ['min', 'max', 'exact']) if (a[b] !== undefined && a[b] !== null && typeof a[b] !== 'number') return false
        }
        break
      }
      case 'enum':
        if (!Array.isArray(val)) return false
        break
      case 'nativeEnum':
        if (!Array.isArray(val) || val.some((p) => !Array.isArray(p))) return false
        break
      case 'literal':
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        break
      case 'nullable':
      case 'optional':
      case 'nonoptional':
      case 'readonly':
      case 'set':
      case 'lazy':
        if (!isTree(val)) return false
        break
      case 'pipe': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        const pipe = val as Record<string, unknown>
        for (const part of ['in', 'out']) if (pipe[part] !== undefined && !isTree(pipe[part])) return false
        break
      }
      case 'default':
      case 'prefault':
      case 'catch':
      case 'effects': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        const h = val as Record<string, unknown>
        if (h['shape'] !== undefined && !isTree(h['shape'])) return false
        if (k === 'effects' && h['count'] !== undefined && typeof h['count'] !== 'number') return false
        break
      }
      case 'union':
      case 'templateLiteral':
        if (!Array.isArray(val) || val.some((o) => !isTree(o))) return false
        break
      case 'tuple': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        const t = val as Record<string, unknown>
        if (t['items'] !== undefined && (!Array.isArray(t['items']) || t['items'].some((i) => !isTree(i)))) return false
        if (t['rest'] !== undefined && t['rest'] !== null && !isTree(t['rest'])) return false
        break
      }
      case 'record':
      case 'map':
      case 'intersection': {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return false
        const r = val as Record<string, unknown>
        for (const part of k !== 'intersection' ? ['key', 'value'] : ['left', 'right'])
          if (r[part] !== undefined && !isTree(r[part])) return false
        break
      }
    }
  }
  return true
}
