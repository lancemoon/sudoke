/**
 * Structural breaking detection — which differences between two contract trees refuse a caller, or
 * surprise a consumer, built against the previous one. The trees are the fingerprint trees of
 * contract-tree.ts (plain JSON, no zod needed here, so the release check stays pure and usable from
 * scripts).
 *
 * The SIDE decides the question, because loosening an input is compatible while loosening an output
 * breaks its consumers:
 *  - input: does the new contract still ACCEPT every value the old one accepted? (narrowing breaks)
 *  - output: does it still GUARANTEE every result the old one guaranteed? (any move of the guaranteed
 *    set breaks — a dropped bound stops being guaranteed, an added enum value or union option is a
 *    result the consumer never knew)
 *  - standalone trees (no command/query wrapper, hand-built) are judged conservatively: both
 *    requiredness directions break.
 * Conservatism rule: a difference this walker cannot judge is reported as breaking — a shape the
 * classifier does not understand must never pass as provably compatible. What it cannot see at all
 * (function bodies, business meaning) is the release author's statement to make.
 *
 * Internal module: structuralBreakingChanges is exported through index.ts.
 */
import {
  isRecognizableShape,
  NODE_KEYS,
  REWRITES,
  type CommandContractWrapper,
  type ContractCheck,
  type ContractField,
  type ContractNode,
  type QueryContractWrapper,
  type WalkableContract,
  type WrapperStep,
} from './contract-tree.js'

type Side = 'input' | 'output' | 'standalone'
type Check = ContractCheck & { kind: string }

const at = (path: string): string => path || '(root)'
/** NOT canonicalJson, deliberately: the walker's set comparisons serialize check objects in their
 * own key order, so a hand-built manifest tree whose keys sit in another order compares unequal —
 * the conservative direction for rules that only decide "did the guaranteed set move" */
const textOf = (v: unknown): string => JSON.stringify(v)

export function structuralBreakingChanges(prev: unknown, curr: unknown, path = ''): string[] {
  // the input boundary: externally supplied trees are RECOGNIZED, never cast into a walk — an
  // unrecognizable shape is reported as breaking (compatibility is never guessed for a tree the
  // walker cannot read; valid trees, including hand-built partial ones, pass through typed)
  if (!isRecognizableShape(prev) || !isRecognizableShape(curr))
    return [`${at(path)}: not a recognizable contract shape — compatibility is never guessed`]
  return walk(prev as WalkableContract, curr as WalkableContract, path, 'standalone')
}

function walk(prev: WalkableContract, curr: WalkableContract, path: string, side: Side): string[] {
  // contract wrappers — descend per side; the wrapper's own scalar fields (version·description·roles)
  // are revision material, not structural breaks: the records and versions speak for them
  if (isWrapper(prev, 'command') && isWrapper(curr, 'command'))
    return [...walkMember(prev, curr, 'input', 'input', 'input'), ...walkMember(prev, curr, 'output', 'output', 'output')]
  if (isWrapper(prev, 'query') && isWrapper(curr, 'query'))
    return [...walkParams(paramsOf(prev), paramsOf(curr)), ...walkMember(prev, curr, 'output', 'output', 'output')]
  if (!isNode(prev) || !isNode(curr)) return textOf(prev) === textOf(curr) ? [] : [`${at(path)}: value changed`]

  const kind = kindOf(prev)
  if (kind !== kindOf(curr)) return [`${at(path)}: type changed (${kind} → ${kindOf(curr)})`]
  switch (kind) {
    case 'object':
      return [...walkFields(prev, curr, path, side), ...unknownKeyChanges(prev, curr, path, side), ...constraintChanges(prev, curr, path, side)]
    case 'enum':
    case 'nativeEnum':
      return [...enumChanges(prev, curr, path, side), ...constraintChanges(prev, curr, path, side)]
    case 'unrecognized':
      return textOf(prev) === textOf(curr) ? [] : [`${at(path)}: unrecognized node changed`]
    default:
      return [...constraintChanges(prev, curr, path, side), ...arrayBoundChanges(prev, curr, path, side), ...literalChanges(prev, curr, path), ...detailChanges(prev, curr, path), ...walkChildren(prev, curr, path, side)]
  }
}

// ===== objects =====

function walkFields(prev: ContractNode, curr: ContractNode, path: string, side: Side): string[] {
  const out: string[] = []
  const before = prev.object?.fields ?? {}
  const after = curr.object?.fields ?? {}
  for (const key of Object.keys(before)) if (!(key in after)) out.push(`${at(path)}.${key}: field removed`)
  // a NEW field demanded of callers is breaking on the input side (old requests lack it);
  // a new field that may be left out, or any new result field (consumers may ignore extras), is compatible
  for (const key of Object.keys(after))
    if (!(key in before) && demanded(after[key], side)) out.push(`${at(path)}.${key}: required field added`)
  for (const key of Object.keys(before).filter((k) => k in after)) {
    const child = `${path}.${key}`
    out.push(...fieldChanges(before[key], after[key], child, side))
    const inner = before[key].shape !== undefined && after[key].shape !== undefined
    out.push(...(inner ? walk(before[key].shape, after[key].shape, child, side) : walk(before[key] as never, after[key] as never, child, side)))
  }
  return out
}

/** Whether callers have to send the field. `required` alone says "no optional wrapper": a field with a default is
 * required by that flag and still accepts requests that leave it out, which `omits` knows for certain. */
const demanded = (field: ContractField, side: Side): boolean =>
  side !== 'output' && field.required === true && !(side === 'input' && field.omits === true)

const CORE_WRAPPERS_GIVING_A_VALUE = ['default', 'prefault', 'catch']
const coreWrappers = (wrap: WrapperStep[]): string[] =>
  wrap.filter((s) => s !== 'optional' && s !== 'exactOptional').map((s) => (Array.isArray(s) ? (s[0] === 'dynamic' ? String(s[1]) : s[0]) : s))
/** The steps of one kind, as text, in order */
const stepsOf = (wrap: WrapperStep[], kind: string): string => textOf(wrap.filter((s) => Array.isArray(s) && s[0] === kind))
const countOf = (kinds: string[], kind: string): number => kinds.filter((k) => k === kind).length

/** Requiredness, the wrapper chain and the omission verdict of one field */
function fieldChanges(prev: ContractField, curr: ContractField, path: string, side: Side): string[] {
  const out: string[] = []
  const was = prev.required === true
  const now = curr.required === true
  if (was && !now && side !== 'input') out.push(`${at(path)}: required → optional`) // a result field that may vanish breaks consumers; standalone stays conservative
  if (!was && demanded(curr, side)) out.push(`${at(path)}: optional → required`) // a demand the old callers never had to meet

  // the wrapper CHAIN is contract — order, multiplicity and values all change what `{}` parses to, so they
  // all MOVE the revision (the fingerprint keeps the exact chain). Compatibility is a DIFFERENT question,
  // judged side-aware: optionality is the required-flag rules' business above; for the remaining core
  // wrappers (default·catch·readonly·effects, in order) the OUTPUT side breaks on any difference (the
  // guaranteed result set moved), while the INPUT side breaks only where OLD inputs stop being accepted —
  // a catch wrapper REMOVED (invalid values used to pass), a default REMOVED from a field that now has to
  // be sent, or a refine wrapper ADDED (new rejections). Additions, value changes and reordering keep every old input accepted.
  const before = prev.wrap ?? []
  const after = curr.wrap ?? []
  if (side !== 'input') {
    if (textOf(before) !== textOf(after)) out.push(`${at(path)}: wrapper chain changed (${textOf(before)} → ${textOf(after)})`)
  } else {
    const pc = coreWrappers(before)
    const cc = coreWrappers(after)
    for (const kind of CORE_WRAPPERS_GIVING_A_VALUE)
      // a default or prefault only speaks for an absent value — no loss while the field may still be left out
      if (countOf(pc, kind) > countOf(cc, kind) && (kind === 'catch' || curr.omits !== true)) out.push(`${at(path)}: ${kind} wrapper removed — inputs the old contract accepted (omitted or invalid) are now rejected`)
    if (countOf(pc, 'effects') < countOf(cc, 'effects')) out.push(`${at(path)}: refine wrapper added — inputs the old contract accepted may now be rejected`)
    // a wrapper REMOVED is harmless when it only refused (refine) and a loss when it converted (preprocess, transform);
    // the shape cannot tell them apart, so the conservative answer stands
    if (countOf(pc, 'effects') > countOf(cc, 'effects')) out.push(`${at(path)}: refine or preprocess wrapper removed — inputs it converted before are now judged as sent`)
    // as many functions as before, but one that judged now converts, or the other way round
    if (countOf(pc, 'effects') === countOf(cc, 'effects') && stepsOf(before, 'effects') !== stepsOf(after, 'effects')) out.push(`${at(path)}: refine, transform or preprocess exchanged for another — inputs the old contract accepted may now be rejected`)
    if (stepsOf(before, 'checks') !== stepsOf(after, 'checks')) out.push(`${at(path)}: constraint on a wrapper changed`)
    if (before.includes('optional') && after.includes('exactOptional')) out.push(`${at(path)}: an explicit undefined is no longer accepted`)
  }
  // OMISSION itself is acceptance: `omits` is the STRUCTURAL answer to "does `{}` pass this field?"
  // (contract-shape.ts — no domain code runs) and it can flip while every wrapper KIND stays balanced —
  // optional/default reordered, or a default value changed to one its own constraint rejects. Both silently
  // shrink the accepted input set, so a DEFINITE omits true→false on the input side breaks; 'unknown'
  // (function semantics involved) never claims a direction.
  if (side === 'input' && prev.omits === true && curr.omits === false) out.push(`${at(path)}: omitted values no longer accepted (wrapper order or default value changed)`)
  return out
}

/** How keys the object does not declare are treated — part of what an input accepts. Declared sub-schemas
 * (catchalls) are compared like a field; an undeclared result key was never guaranteed. */
function unknownKeyChanges(prev: ContractNode, curr: ContractNode, path: string, side: Side): string[] {
  const was = prev.object?.catchall
  const now = curr.object?.catchall
  if (was !== undefined && now !== undefined) return walk(was, now, `${path}.catchall`, side)
  if (side === 'output') return []
  const modeOf = (n: ContractNode) => (n.object?.catchall !== undefined ? 'typed' : n.object?.unknownKeys ?? 'strip')
  const before = modeOf(prev)
  const after = modeOf(curr)
  // strip and passthrough both accept any extra key; strict accepts none; a typed catchall accepts some
  const refusesMore = (after === 'strict' && before !== 'strict') || (after === 'typed' && before !== 'strict')
  return refusesMore ? [`${at(path)}: unknown keys ${before} → ${after}`] : []
}

// ===== query params — the input fields of a read =====

/** Whether a param may be left out, as far as its declaration alone shows it (a refine or transform around
 * an optional is not proof, so it counts as required — the conservative direction) */
const omittable = (shape: unknown): boolean => {
  if (!isNode(shape as WalkableContract)) return false
  const n = shape as ContractNode
  if (n.optional !== undefined || n.default !== undefined || n.prefault !== undefined || n.catch !== undefined) return true
  return n.readonly !== undefined ? omittable(n.readonly) : false
}
/** The schema under the wrappers that only say "may be left out" */
const presentShape = (shape: unknown): unknown => {
  const n = shape as ContractNode
  const inner = isNode(shape as WalkableContract) ? (n.optional ?? n.default?.shape ?? n.prefault?.shape) : undefined
  return inner === undefined ? shape : presentShape(inner)
}

function walkParams(prev: Record<string, unknown>, curr: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const key of Object.keys(prev)) if (!(key in curr)) out.push(`params.${key}: param removed`)
  for (const key of Object.keys(curr)) if (!(key in prev) && !omittable(curr[key])) out.push(`params.${key}: required param added`)
  for (const key of Object.keys(prev).filter((k) => k in curr)) {
    const path = `params.${key}`
    if (omittable(prev[key]) && !omittable(curr[key])) out.push(`${path}: optional → required`)
    out.push(...walk(presentShape(prev[key]) as WalkableContract, presentShape(curr[key]) as WalkableContract, path, 'input'))
  }
  return out
}

// ===== leaves =====

function enumChanges(prev: ContractNode, curr: ContractNode, path: string, side: Side): string[] {
  const before = enumValuesOf(prev)
  const after = enumValuesOf(curr) // compared as they are: 1 is not '1'
  // the OUTPUT is a guarantee: a changed result set breaks it in BOTH directions — a new value is a result the
  // consumer never knew, a removed one stopped appearing. The INPUT is an acceptance set: only REMOVED values
  // refuse previously valid input.
  if (side === 'output')
    return textOf([...before].sort()) === textOf([...after].sort()) ? [] : [`${at(path)}: guaranteed enum set changed ([${before.join(',')}] → [${after.join(',')}])`]
  return before.filter((v) => !after.includes(v)).map((v) => `${at(path)}: enum value removed (${v})`)
}

/** Constraints are compared per kind as SETS — zod allows repeated kinds, and repeated kinds are a conjunction */
function constraintChanges(prev: ContractNode, curr: ContractNode, path: string, side: Side): string[] {
  const out: string[] = []
  const before = groupByKind(checksOf(prev))
  const after = groupByKind(checksOf(curr))
  const setOf = (checks: Check[] = []) => textOf(checks.map(textOf).sort())
  if (side === 'output') {
    for (const kind of new Set([...before.keys(), ...after.keys()]))
      if (setOf(before.get(kind)) !== setOf(after.get(kind)))
        out.push(kind === 'regex' ? `${at(path)}: guaranteed pattern set changed` : `${at(path)}: guaranteed constraint set changed (${kind})`)
  } else {
    for (const kind of after.keys()) if (!before.has(kind)) out.push(`${at(path)}: constraint added (${kind})`)
    // a rewrite is no constraint: it CHANGED the value before the checks behind it judged it (' ab ' passed
    // trim().max(2)), so taking it away refuses inputs — unlike a check, whose removal only loosens
    for (const kind of before.keys()) if (REWRITES.has(kind) && !after.has(kind)) out.push(`${at(path)}: rewrite removed (${kind}) — inputs it adjusted before are now judged as sent`)
    for (const [kind, was] of before) {
      const now = after.get(kind)
      if (now) out.push(...narrowed(kind, was, now).map((why) => `${at(path)}: ${why}`)) // absent = constraint removed: loosening, compatible
    }
  }
  // between constraints the order says nothing, around a rewrite it does (min(1).trim() lets ' ' pass): the checks both have
  // must stand in the same order
  const orderOf = (checks: Check[], others: Check[]) => {
    const known = new Set(others.map(textOf))
    return textOf(checks.map(textOf).filter((c) => known.has(c)))
  }
  const [was, now] = [checksOf(prev), checksOf(curr)]
  if (now.some((c) => REWRITES.has(c.kind)) && orderOf(was, now) !== orderOf(now, was)) out.push(`${at(path)}: order of rewrites and constraints changed`)
  // dropping coerce refuses the string-typed inputs the old contract parsed
  if (side !== 'output' && prev.coerce === true && curr.coerce !== true) out.push(`${at(path)}: coercion removed — previously parsed inputs are now refused`)
  return out
}

/** Why `now` accepts less than `was`, for one constraint kind present on both sides — empty when it does not */
function narrowed(kind: string, was: Check[], now: Check[]): string[] {
  switch (kind) {
    case 'min':
    case 'max': {
      const a = tightest(kind, was)
      const b = tightest(kind, now)
      if (kind === 'min' ? b.value > a.value : b.value < a.value) return [`${kind} tightened (${boundText(a.check)} → ${boundText(b.check)})`]
      return b.value === a.value && !a.exclusive && b.exclusive ? [`${kind} bound made exclusive (${boundText(a.check)} → ${boundText(b.check)})`] : []
    }
    case 'length':
      // exact length: any value change moves the accepted set (both directions)
      return was[0].value === now[0].value ? [] : [`exact length changed (${boundText(was[0])} → ${boundText(now[0])})`]
    case 'multipleOf': {
      // a multiple of 10 is still a multiple of 5 — the new divisor must divide one of the old ones
      const stillMet = (n: Check) => was.some((o) => typeof o.value === 'number' && typeof n.value === 'number' && n.value !== 0 && Number.isInteger(o.value / n.value))
      return now.every(stillMet) ? [] : [`multipleOf changed (${was.map(boundText).join(', ')} → ${now.map(boundText).join(', ')})`]
    }
    case 'regex': {
      // a conjunction: a pattern that is new refuses old inputs, one that went away refuses nothing
      const known = new Set(was.map((c) => textOf(c.regex)))
      return now.filter((c) => !known.has(textOf(c.regex))).map(() => 'pattern added or changed')
    }
    default: {
      // formats and their options, startsWith·endsWith·includes, and whatever a later zod adds: the same
      // constraint passes, a different one is not provably wider
      const before = was.map(textOf).sort()
      const after = now.map(textOf).sort()
      return textOf(before) === textOf(after) ? [] : [`constraint changed (${kind})`]
    }
  }
}

/** The bound that decides among repeated ones. An absent value reads as unlimited; bigint bounds travel as
 * decimal text and are compared exactly. */
function tightest(kind: 'min' | 'max', checks: Check[]): { value: number | bigint; exclusive: boolean; check: Check } {
  const unlimited = kind === 'min' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY
  const read = (c: Check) => ({
    value: typeof c.value === 'number' ? c.value : typeof c.value === 'string' && /^-?\d+$/.test(c.value) ? BigInt(c.value) : unlimited,
    exclusive: c.inclusive === false,
    check: c,
  })
  return checks.map(read).reduce((a, b) => {
    const tighter = kind === 'min' ? b.value > a.value : b.value < a.value
    return tighter || (b.value === a.value && b.exclusive && !a.exclusive) ? b : a
  })
}

/** Array bounds live beside the checks (contract-shape.ts: array.min/max/exact) — null means unlimited, so a
 * bound appearing where none existed is a tightening too. On the output side they are a guarantee like every
 * other constraint: any change moves it. */
function arrayBoundChanges(prev: ContractNode, curr: ContractNode, path: string, side: Side): string[] {
  const p = prev.array
  const c = curr.array
  if (!p || !c) return []
  if (side === 'output') {
    const boundsOf = (a: typeof p) => textOf([a.min ?? null, a.max ?? null, a.exact ?? null])
    return boundsOf(p) === boundsOf(c) ? [] : [`${at(path)}: guaranteed array bounds changed (${boundsOf(p)} → ${boundsOf(c)})`]
  }
  const out: string[] = []
  const bound = (v: number | null | undefined, unlimited: number) => (typeof v === 'number' ? v : unlimited)
  if (bound(c.min, Number.NEGATIVE_INFINITY) > bound(p.min, Number.NEGATIVE_INFINITY)) out.push(`${at(path)}: array min raised (${p.min ?? 'none'} → ${c.min ?? 'none'})`)
  if (bound(c.max, Number.POSITIVE_INFINITY) < bound(p.max, Number.POSITIVE_INFINITY)) out.push(`${at(path)}: array max lowered (${p.max ?? 'none'} → ${c.max ?? 'none'})`)
  // exact length: appearing (null → number), vanishing or changing all move the accepted set
  if ((p.exact ?? null) !== (c.exact ?? null)) out.push(`${at(path)}: array exact length changed (${p.exact ?? 'none'} → ${c.exact ?? 'none'})`)
  return out
}

function literalChanges(prev: ContractNode, curr: ContractNode, path: string): string[] {
  const p = prev.literal
  const c = curr.literal
  return p && c && (p.t !== c.t || p.v !== c.v) ? [`${at(path)}: literal changed (${p.t}:${p.v} → ${c.t}:${c.v})`] : []
}

/** What a node says beside its children. Which of two such answers accepts more is not judged: a difference is a break */
function detailChanges(prev: ContractNode, curr: ContractNode, path: string): string[] {
  const details: Array<[string, (n: ContractNode) => unknown]> = [
    ['discriminator', (n) => n.discriminator],
    ['fallback for unknown discriminators', (n) => n.unionFallback],
    ['exactly-one rule of the union', (n) => n.exclusive],
    ['explicit undefined', (n) => n.exact],
    ['words of the stringbool', (n) => n.stringbool],
    ['text and parts of the template', (n) => n.templateLiteral],
    ['level the contract repeats from', (n) => n.recursion],
    ['codec', (n) => n.pipe?.codec],
    ['handling of other keys', (n) => n.record?.loose],
    ['function kind', (n) => n.effects?.kind],
  ]
  return details.filter(([, of]) => textOf(of(prev)) !== textOf(of(curr))).map(([what]) => `${at(path)}: ${what} changed`)
}

// ===== carriers =====

/** Recurses into EVERY child position of the tree, so a type change inside an array element, a
 * nullable/default/readonly/catch/effects wrapper, a record's key/value, an intersection's halves, a
 * tuple's items or a union option is judged exactly like a top-level field */
function walkChildren(prev: ContractNode, curr: ContractNode, path: string, side: Side): string[] {
  const out: string[] = []
  for (const key of ['nullable', 'optional', 'nonoptional', 'lazy', 'readonly', 'set'] as const) out.push(...walkMember(prev, curr, key, `${path}.${key}`, side))
  for (const holder of ['default', 'prefault', 'effects', 'array', 'catch'] as const) out.push(...walkMember(prev[holder], curr[holder], 'shape', `${path}.${holder}`, side))
  for (const part of ['key', 'value'] as const) out.push(...walkMember(prev.record, curr.record, part, `${path}.record.${part}`, side))
  for (const part of ['key', 'value'] as const) out.push(...walkMember(prev.map, curr.map, part, `${path}.map.${part}`, side))
  // a partial record may leave keys out: becoming one loosens an input and weakens an output's guarantee
  if (prev.record && curr.record && (prev.record.partial === true) !== (curr.record.partial === true) && (side === 'output' || prev.record.partial === true))
    out.push(`${at(path)}: record ${curr.record.partial ? 'became partial — keys once guaranteed may be missing' : 'is no longer partial — every key is required now'}`)
  for (const part of ['in', 'out'] as const) out.push(...walkMember(prev.pipe, curr.pipe, part, `${path}.pipe.${part}`, side))
  for (const part of ['left', 'right'] as const) out.push(...walkMember(prev.intersection, curr.intersection, part, `${path}.intersection.${part}`, side))

  if (Array.isArray(prev.union) && Array.isArray(curr.union)) {
    const p = prev.union
    const c = curr.union
    for (let i = 0; i < Math.min(p.length, c.length); i++) out.push(...walk(p[i], c[i], `${path}.union[${i}]`, side))
    if (c.length < p.length) out.push(`${at(path)}: union option removed (${p.length} → ${c.length} options)`)
    // like an enum value: one more accepted shape on input, one more possible result on output
    if (c.length > p.length && side === 'output') out.push(`${at(path)}: union option added to a guaranteed result (${p.length} → ${c.length} options)`)
  }

  const p = prev.tuple
  const c = curr.tuple
  if (p && c) {
    if (Array.isArray(p.items) && Array.isArray(c.items)) {
      if (p.items.length !== c.items.length) out.push(`${at(path)}: tuple arity changed (${p.items.length} → ${c.items.length})`)
      for (let i = 0; i < Math.min(p.items.length, c.items.length); i++) out.push(...walk(p.items[i], c.items[i], `${path}.tuple[${i}]`, side))
    }
    // the rest schema decides longer inputs — appearing, vanishing or changing moves what parses
    if (textOf(p.rest ?? null) !== textOf(c.rest ?? null)) out.push(`${at(path)}: tuple rest changed`)
  }
  return out
}

/** Walks one child position. A partial, hand-built tree may lack it: on both sides that says nothing, on one side the
 * two cannot be compared — which is never the same as compatible. */
function walkMember(prev: object | undefined, curr: object | undefined, member: string, path: string, side: Side): string[] {
  const p = (prev as Record<string, WalkableContract | undefined> | undefined)?.[member]
  const c = (curr as Record<string, WalkableContract | undefined> | undefined)?.[member]
  if (p === undefined && c === undefined) return []
  if (p === undefined || c === undefined) return [`${at(path)}: present on one side only — cannot be compared`]
  return walk(p, c, path, side)
}

// ===== reading a tree =====

/** The walk's node gate — a string is an unsupported marker, never a node */
const isNode = (v: WalkableContract): v is ContractNode => !!v && typeof v === 'object'
/** Wrapper gates — command/query wrappers are objects carrying kind; children are trees (the input
 * boundary already guaranteed that) */
function isWrapper(v: WalkableContract, kind: 'command'): v is CommandContractWrapper
function isWrapper(v: WalkableContract, kind: 'query'): v is QueryContractWrapper
function isWrapper(v: WalkableContract, kind: string): boolean {
  return !!v && typeof v === 'object' && (v as { kind?: unknown }).kind === kind
}

/** Members that decorate a node without being its kind */
const DECORATIONS: readonly string[] = ['desc', 'coerce', 'marks', 'checks', 'exact', 'discriminator', 'unionFallback', 'exclusive']
const kindOf = (n: ContractNode): string => NODE_KEYS.find((k) => k in n && !DECORATIONS.includes(k)) ?? 'unrecognized'

const enumValuesOf = (n: ContractNode): unknown[] => n.enum ?? (n.nativeEnum ?? []).map((pair) => pair[1])

const checksOf = (n: ContractNode): Check[] => {
  for (const k of ['string', 'number', 'bigint', 'date', 'array'] as const) if (Array.isArray(n[k]?.checks)) return n[k]!.checks as Check[]
  return (n.checks ?? []) as Check[]
}
const groupByKind = (checks: Check[]): Map<string, Check[]> => {
  const out = new Map<string, Check[]>()
  for (const c of checks) out.set(c.kind, [...(out.get(c.kind) ?? []), c])
  return out
}
const boundText = (c: Check): string => `${String(c.value)}${c.inclusive === undefined ? '' : c.inclusive ? ' (incl)' : ' (excl)'}`

/** query params: the fingerprint stores sorted [key, shape] pairs — rebuild the plain record */
function paramsOf(n: QueryContractWrapper): Record<string, unknown> {
  const pairs = n['params']
  if (!Array.isArray(pairs)) return (pairs as Record<string, unknown>) ?? {}
  return Object.fromEntries(pairs as [string, unknown][])
}
