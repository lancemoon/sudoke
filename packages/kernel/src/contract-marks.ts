/**
 * What the marks of a contract are for — finding them (`markedPathsOf`), leaving marked values out of what is recorded
 * or stored (`keptOf`) and said about a value (`issueText`), and blanking them in what was recorded (`blankedOf`). Declaring a mark and reading it off a schema is contract-shape.ts, the zod boundary.
 *
 * Two mechanisms hide a secret. A mark is exact: it says which field, and it covers the records of an attempt and the stored
 * result. The name rule (`isSecretField` in options.ts) only looks at names and only hides, also from what was recorded
 * before there were marks. Where both apply, the mark goes first and the name rule hides what is left. The diagnostics here
 * name the fields that only the name rule finds.
 *
 * Internal module: not exported through index.ts.
 */
import { acceptsScalar, changesItsValue, DEEPEST, isFixed, isForeignKey, isOpen, issuesAgainst, kindDeclaredBy, layersOf, marksOf, optionsOfUnion, partsOf, strangersAt, type ZodIssue } from './contract-shape.js'
import type { MarkKind } from './contract-tree.js'
import type { AssemblyDiagnostic } from './diagnostics.js'
import { isSecretField } from './options.js'
import { defaultKernelState } from './state.js'

/** How messages and answers call the value a contract is about as a whole */
export const ROOT = '(root)'
/** `path` and one step of partsOf */
const join = (path: string, step: string): string => (path ? path + step : step.replace(/^\./, ''))

/** One place of a contract: a field, or what is inside a list or a record */
interface Place {
  /** `device.key`, `rows[].code`, `pair[0]`, `labels.*`; the root is '' */
  path: string
  marks: readonly MarkKind[]
  /** What judges the value there */
  schemas: readonly unknown[]
  /** The nearest field on the way here, itself included */
  field?: string
  /** This place is that field */
  isField: boolean
  /** The place, or one around it, is marked secret */
  secret: boolean
  /** The value may hold fields there that the contract does not name */
  open: boolean
}

const MOST = 5000

/** Every place of a contract. A contract that contains itself is followed until it comes back to a schema it is inside of, so
 * each place is named once; one that makes a new schema each time ends at the limits */
function placesOf(contract: unknown): Place[] {
  const places: Place[] = []
  const queue = [{ schemas: [contract], path: '', field: undefined as string | undefined, isField: false, secret: false, depth: 0, above: new Set<unknown>() }]
  for (const { schemas, path, field, isField, secret: inSecret, depth, above } of queue) {
    if (places.length >= MOST) break
    const layers = layersOf(schemas, { except: above })
    const marks = marksOf(layers)
    const secret = inSecret || marks.includes('secret')
    places.push({ path, marks, schemas, field, isField, secret, open: layers.some(isOpen) })
    if (depth >= DEEPEST) continue
    const parts = new Map<string, unknown[]>()
    for (const layer of layers) for (const [step, inside] of partsOf(layer)) parts.set(step, [...(parts.get(step) ?? []), ...inside])
    const around = new Set([...above, ...layers])
    for (const [step, inside] of parts) {
      const named = step.startsWith('.') && step !== '.*'
      queue.push({ schemas: inside, path: join(path, step), field: named ? step.slice(1) : field, isField: named, secret, depth: depth + 1, above: around })
    }
  }
  return places
}

/** The marked places of a contract by kind, sorted: `{ secret: ['device.key'], personal: ['name', 'lines[].phone'] }`. The
 * whole contract is '(root)'. In a contract that contains itself each place is named where it first occurs. */
export function markedPathsOf(contract: unknown): Record<MarkKind, string[]> {
  const places = placesOf(contract)
  const of = (kind: MarkKind) => places.filter((p) => p.marks.includes(kind)).map((p) => p.path || ROOT).sort()
  return { personal: of('personal'), secret: of('secret') }
}

/** The first place of a contract where a value may hold fields the contract does not name: there nothing tells a field that was retired
 * from one that is accepted on purpose */
export const openPlaceOf = (contract: unknown): string | undefined => {
  const place = placesOf(contract).find((p) => p.open)
  return place && (place.path || ROOT)
}

/** The names of all fields a contract declares, at any depth. A key of a value that is not among them may be a value itself,
 * a key of a record for example */
export const fieldNamesOf = (contract: unknown): Set<string> => new Set(placesOf(contract).filter((p) => p.isField).map((p) => p.field!))

// ===== what is kept of a value =====

const marksBelowOne = new Map<MarkKind, WeakMap<object, boolean>>()

/** Whether something is so in the schemas of what is inside a value, at any depth */
function isSoBelow(known: WeakMap<object, boolean>, layers: readonly unknown[], isSo: (layers: readonly unknown[]) => boolean): boolean {
  const search = (from: unknown): boolean => {
    const seen = new Set([from])
    for (const layer of seen) {
      if (seen.size > MOST) return true // without end: nothing in it is trusted
      for (const inside of partsOf(layer).values()) {
        const under = layersOf(inside)
        if (isSo(under)) return true
        for (const next of under) seen.add(next)
      }
    }
    return false
  }
  return layers.some((layer) => {
    if (!layer || typeof layer !== 'object') return false
    if (!known.has(layer)) known.set(layer, search(layer))
    return known.get(layer)
  })
}

/** Whether anything inside a value is marked, by the schemas that judge it. The value itself does not count */
function marksBelow(layers: readonly unknown[], kind: MarkKind): boolean {
  let known = marksBelowOne.get(kind)
  if (!known) marksBelowOne.set(kind, (known = new WeakMap()))
  return isSoBelow(known, layers, (under) => marksOf(under).includes(kind))
}

const changedBelowOne = new WeakMap<object, boolean>()
/** Whether what a schema records is not always something it accepts itself */
export function recordsAnotherShape(schema: unknown): boolean {
  const layers = layersOf([schema])
  return layers.some(changesItsValue) || isSoBelow(changedBelowOne, layers, (under) => under.some(changesItsValue))
}

// ===== which option of a union =====

/**
 * The options of a union a recorded value may belong to. The one its discriminator names, or else the one that accepts it. A mark counts
 * for a value that is hidden wherever it stands, because hiding can be taken back; what is erased is gone, so there the option decides.
 *
 * Not decided: several options accept the value, or none does. Then all that accept it are answered, and with none every option.
 * An option that records something else than it is given (a transform) may be the one, although it does not accept the value.
 * A blank left by an earlier erasure is no reason to refuse, but only where no option accepts the value as it is.
 */
function optionsFor(union: unknown, value: unknown): { options: readonly unknown[]; decided: boolean } {
  const { options, named } = optionsOfUnion(union, value)
  if (named !== undefined) return { options: [named], decided: true }
  if (options.length < 2 || value === null || value === undefined) return { options, decided: true }
  const issues = options.map((option) => issuesAgainst(option, value))
  const accepting = options.filter((_, i) => issues[i]?.length === 0)
  const fitting = accepting.length > 0 ? accepting : options.filter((option, i) => issues[i] !== undefined && onlyBlanksIn(option, value, issues[i]))
  if (fitting.length === 0) return { options, decided: false }
  const possible = options.filter((option, i) => fitting.includes(option) || issues[i] === undefined || recordsAnotherShape(option))
  return { options: possible, decided: possible.length === 1 }
}

/** Whether nothing but erased values keeps an option from accepting a value. In a stored result an erased field is absent */
function onlyBlanksIn(option: unknown, value: unknown, issues: readonly ZodIssue[]): boolean {
  const { personal } = markedPathsOf(option)
  return !personal.includes(ROOT) && issuesBesideBlanks(option, value, issues, { orAbsent: true }).length === 0
}

/** What JSON makes of a value, one level deep. A map or a set is empty there, as JSON has it */
function plainOf(value: unknown): unknown {
  if (value instanceof Map || value instanceof Set) return {}
  const { toJSON } = (typeof value === 'object' && value !== null ? value : {}) as { toJSON?: unknown }
  return typeof toJSON === 'function' ? toJSON.call(value) : value
}

/** Where a walk is: at the contract as a whole, or in a place whose undeclared keys are not to be named, because a key there may
 * be a value: inside of a record, and beside a mark */
interface Where {
  path: string
  root: boolean
  nameless: boolean
  /** The way here led through a union whose option could not be decided */
  guessed?: boolean
  /** A schema on the way here accepted whatever stands at this place, so the others may not have been asked */
  waved?: boolean
}
const START: Where = { path: '', root: true, nameless: false }

const isNameless = (at: Where, layers: readonly unknown[], kind: MarkKind): boolean => at.nameless || (!at.root && marksBelow(layers, kind))

/** One step further, by the first way of spelling it that a schema declares */
function stepInto(layers: readonly unknown[], at: Where, exact: string, other: string, nameless: boolean): { schemas: unknown[]; at: Where } | undefined {
  const parts = layers.map(partsOf)
  const step = parts.some((part) => part.has(exact)) ? exact : other
  const schemas = parts.flatMap((part) => part.get(exact) ?? part.get(other) ?? [])
  return schemas.length === 0 ? undefined : { schemas, at: { path: join(at.path, step), root: false, nameless: nameless || step === '.*' } }
}

/** What was left out of a value, and where */
export interface Kept {
  value: unknown
  /** The places of marked values, as markedPathsOf spells them */
  omitted: string[]
  /** The places the contract says nothing about. A key that is not to be named is `*` */
  undeclared: string[]
  /** Such places that stayed, because the contract lets them through */
  passed: string[]
  /** How many marked values went wider than the mark says, and why */
  wide: Wide
}

/** What went although it is not certain that the mark means it */
export interface Wide {
  /** The option of a union could not be decided, so the marks of every option in question counted */
  optionUnknown: number
  /** A whole object or list with marks inside, because a function stands between the marks and the value */
  behindFunction: number
  /** A whole value with marks inside, because it is of another kind than the contract declares */
  otherKind: number
}

interface HowToKeep {
  /** Keys of the value that are not the contract's: they are kept and never judged */
  keep?: readonly string[]
  /** What the contract says nothing about is left out as well */
  declaredOnly?: boolean
  /** In a union the marks of the option count that the value belongs to, not those of every option */
  byOption?: boolean
}

/**
 * What is kept of a value: everything but what the contract marks, along the shape of the value and as deep as it goes. A marked
 * field is absent afterwards. A marked element of a list is null: the others keep their positions. With a mark on the whole
 * contract nothing is left (undefined), or of an object the keys to `keep`, which are never judged: they are not the contract's.
 *
 * The marks were declared on a shape, and a value of another shape carries the secret somewhere else. So where something inside
 * is marked, a value is left out whole when no schema there declares its kind (one text for a list of secrets), and when
 * the marks are on what a function or a pipe makes of the value, which nobody can compare with what was sent.
 *
 * With `declaredOnly` what the contract says nothing about is left out as well, and only named: an undeclared key, a further
 * element of a tuple, a list or an object where a text is declared.
 */
export const keptOf = (contract: unknown, value: unknown, kind: MarkKind, options: HowToKeep = {}): Kept => walkOf(contract, value, kind, options)

/**
 * A value without the keys that a strict object of the contract refuses (`undeclared`); a value the contract accepts has none, so nothing is
 * taken from it. Marks do not count here. What the contract neither declares nor refuses stays, and `passed` names it. In a
 * discriminated union the shape the discriminator names decides alone.
 */
export const acceptedOf = (contract: unknown, value: unknown): Kept => walkOf(contract, value, 'secret', { acceptedOnly: true })

/**
 * The same walk for a payload that keeps its shape: a marked value becomes null where it stands. Only an entry of a record goes
 * whole, because its key can be a value as well (`labels.*`), and of a payload that is marked as a whole an empty object is left.
 * What is null already, or absent, is not touched and not counted. In a union the marks of the value's own option count.
 */
export function blankedOf(contract: unknown, payload: unknown, kind: MarkKind): Kept & { times: number } {
  const { value, ...rest } = walkOf(contract, payload, kind, { blank: true, byOption: true })
  if (payload && typeof payload === 'object' && Object.keys(payload).length === 0) return { value: payload, omitted: [], undeclared: [], passed: [], wide: { optionUnknown: 0, behindFunction: 0, otherKind: 0 }, times: 0 }
  return { value: value ?? {}, ...rest }
}

const isEntry = (path: string): boolean => path.endsWith('.*')

function walkOf(contract: unknown, value: unknown, kind: MarkKind, { keep = [], declaredOnly = false, byOption = false, blank = false, acceptedOnly = false }: HowToKeep & { blank?: boolean; acceptedOnly?: boolean }): Kept & { times: number } {
  const omitted = new Set<string>()
  let times = 0
  const wide: Wide = { optionUnknown: 0, behindFunction: 0, otherKind: 0 }
  const undeclared = new Set<string>()
  const passed = new Set<string>()
  const leaveOut = (places: Set<string>, path: string): undefined => void places.add(path || ROOT)
  /** A marked value goes: from its place, or with `blank` out of it */
  const leaveMarked = (path: string, item: unknown, why?: keyof Wide): { item: null } | undefined => {
    const stays = blank && !isEntry(path)
    if (stays && item === null) return { item }
    times++
    if (why) wide[why]++
    leaveOut(omitted, path)
    return stays ? { item: null } : undefined
  }

  /** What is left at one place: undefined when it was left out */
  const at = (item: unknown, schemas: readonly unknown[], where: Where): { item: unknown } | undefined => {
    const { path, root } = where
    const choices = new Map<unknown, ReturnType<typeof optionsFor>>()
    const optionsOf = byOption
      ? (union: unknown): readonly unknown[] => {
          if (!choices.has(union)) choices.set(union, optionsFor(union, plainOf(item)))
          return choices.get(union)!.options
        }
      : acceptedOnly
        ? (union: unknown): readonly unknown[] => {
            const { options, named } = optionsOfUnion(union, item)
            return named === undefined ? options : [named]
          }
        : undefined
    const layers = layersOf(schemas, { optionsOf })
    if (!acceptedOnly && marksOf(layers).includes(kind)) {
      if (item === undefined) return undefined
      // a mark around the union, or on each of its options, means the value whichever it is
      const sure = (union: unknown): readonly unknown[] => (choices.get(union)?.decided ? choices.get(union)!.options : [])
      const certain = !byOption || (!where.guessed && marksOf(layersOf(schemas, { optionsOf: sure })).includes(kind))
      return leaveMarked(path, item, certain ? undefined : 'optionUnknown')
    }
    const plain = plainOf(item)
    if (plain === null || plain === undefined) return { item: plain }
    const guessed = where.guessed || [...choices.values()].some((c) => !c.decided)
    const asSent = layersOf(schemas, { asSent: true, optionsOf })
    const shape = typeof plain !== 'object' ? 'scalar' : Array.isArray(plain) ? 'array' : 'object'
    const nameless = isNameless(where, layers, kind)
    if (!acceptedOnly && marksBelow(layers, kind)) {
      const later = layers.filter((layer) => !asSent.includes(layer))
      const fits = asSent.some((layer) => {
        const declared = kindDeclaredBy(layer)
        return declared === 'anything' || (declared === shape && (shape !== 'scalar' || acceptsScalar(layer, item)))
      })
      const behindFunction = marksBelow(later, kind)
      if (!fits || behindFunction) return leaveMarked(path, plain, behindFunction ? 'behindFunction' : 'otherKind')
    }
    // behind a preprocess nothing is declared about the value as it was sent, and its result has to do
    const judges = asSent.some((layer) => kindDeclaredBy(layer)) ? asSent : layers
    const foreign = !judges.some((layer) => ['anything', shape].includes(kindDeclaredBy(layer) ?? ''))
    if (shape === 'scalar' || item instanceof Map || item instanceof Set) {
      if (foreign && shape === 'scalar') leaveOut(passed, path)
      return { item: plain }
    }
    const anything = !declaredOnly || judges.some((layer) => kindDeclaredBy(layer) === 'anything')
    if (foreign && !anything) return leaveOut(undeclared, path)
    if (foreign) leaveOut(passed, path)
    // by all layers: what a function made of a value may have keys of its own
    const refusesStrangers = acceptedOnly && !where.waved && item === plain && layers.some((layer) => strangersAt(layer) === 'refused') && !layers.some((layer) => strangersAt(layer) === 'accepted')
    const into = (member: unknown, exact: string, other: string, key?: string): { item: unknown } | undefined => {
      const next = stepInto(layers, where, exact, other, nameless)
      const known = judges.some((layer) => {
        const part = partsOf(layer)
        return part.has(exact) || (part.has(other) && !(key !== undefined && isForeignKey(layer, key)))
      })
      const place = () => join(path, key !== undefined && (nameless || next) ? '.*' : exact)
      if (known || anything) {
        if (next) {
          const waved = where.waved || (acceptedOnly && layers.some((layer) => strangersAt(layer) === 'accepted' && !partsOf(layer).has(exact)))
          return at(member, next.schemas, { ...next.at, guessed, waved })
        }
        if (key !== undefined && refusesStrangers) return leaveOut(undeclared, place())
        if (layers.some((layer) => kindDeclaredBy(layer) === (key === undefined ? 'array' : 'object'))) leaveOut(passed, place())
        return { item: member }
      }
      // a key that is marked in the result of a preprocess is a secret under any reading
      if (next && marksOf(layersOf(next.schemas)).includes(kind)) return leaveMarked(next.at.path, member)
      return leaveOut(undeclared, place())
    }
    if (Array.isArray(plain)) return { item: plain.map((element, i) => into(element, `[${i}]`, '[]')?.item ?? null) }
    return {
      item: Object.fromEntries(
        Object.entries(plain).flatMap(([key, member]) => {
          const left = root && keep.includes(key) ? { item: member } : into(member, `.${key}`, '.*', key)
          return left ? [[key, left.item]] : []
        }),
      ),
    }
  }

  const left = at(value, [contract], START)
  const isObject = !!value && typeof value === 'object' && !Array.isArray(value)
  const rest = left ? left.item : isObject && keep.length > 0 ? Object.fromEntries(Object.entries(value).filter(([key]) => keep.includes(key))) : undefined
  return { value: rest, omitted: [...omitted].sort(), undeclared: [...undeclared], passed: [...passed], wide, times }
}

// ===== the sentences about a value =====

/**
 * What a contract has against a value, by place. The path of an issue holds the keys of the value, and below a mark, or in a
 * record whose entries are marked, a key is a part of the secret: from there on the path is `*`. The path up to the mark stays, so
 * that the caller learns where to look. The sentence of zod about undeclared keys lists them, and loses them where keptOf does not
 * name them either.
 */
export function issuesOf(contract: unknown, issues: readonly ZodIssue[]): Array<{ path: string; message: string }> {
  return issues.map((issue) => {
    const shown: string[] = []
    let layers = layersOf([contract])
    let where = START
    let hidden = marksOf(layers).includes('secret')
    for (const segment of issue.path) {
      if (hidden) {
        shown.push('*')
        break
      }
      const index = typeof segment === 'number' && layers.some((layer) => kindDeclaredBy(layer) === 'array')
      const next = stepInto(layers, where, index ? `[${segment}]` : `.${String(segment)}`, index ? '[]' : '.*', isNameless(where, layers, 'secret'))
      layers = next ? layersOf(next.schemas) : []
      where = next?.at ?? { ...where, root: false }
      hidden = marksOf(layers).includes('secret')
      if (hidden && where.path.endsWith('.*')) {
        shown.push('*')
        break
      }
      shown.push(String(segment))
    }
    const unnamed = issue.code === 'unrecognized_keys' && (hidden || isNameless(where, layers, 'secret'))
    return { path: shown.join('.'), message: unnamed ? 'Unrecognized keys' : issue.message }
  })
}

/** The same in one line — `path: message; …`, the text of every refusal about a contract */
export const issueText = (contract: unknown, { issues }: { issues: readonly ZodIssue[] }): string =>
  issuesOf(contract, issues).map(({ path, message }) => `${path}: ${message}`).join('; ')

// ===== what was erased =====

/** Whether a place of a value is one of those `paths` name. A value is asked about by where it is: `lines[0].phone`. An entry of
 * a record left with its key, so the record itself stands for it */
export function placeTest(paths: readonly string[]): (place: string) => 'value' | 'around' | undefined {
  const pattern = (path: string) => new RegExp(`^${path.replace(/[\\^$+?.()|{}[\]]/g, '\\$&').replaceAll('\\[\\]', '\\[\\d+\\]').replaceAll('*', '.*')}$`, 's')
  const values = paths.filter((path) => !isEntry(path)).map(pattern)
  const around = paths.filter(isEntry).map((path) => pattern(path.slice(0, -2)))
  return (place) => (around.some((p) => p.test(place)) ? 'around' : values.some((p) => p.test(place)) ? 'value' : undefined)
}

/** The issues a contract has against a payload that are not the work of an erasure: a null where the contract marks a personal
 * value is what an erasure leaves. In a choice between shapes one of them has to have nothing else against it */
export function issuesBesideBlanks(contract: unknown, payload: unknown, issues: readonly ZodIssue[], { orAbsent = false } = {}): ZodIssue[] {
  const { personal } = markedPathsOf(contract)
  if (personal.includes(ROOT)) return []
  const isBlank = placeTest(personal)
  const excused = (issue: ZodIssue, above: PropertyKey[]): boolean => {
    const path = [...above, ...issue.path]
    if (issue.code === 'invalid_union') return (issue.errors ?? []).some((branch) => branch.length > 0 && branch.every((inner) => excused(inner, path)))
    const value = path.reduce<any>((at, key) => at?.[key], payload)
    return (value === null || (orAbsent && value === undefined)) && isBlank(placeOf(path)) === 'value'
  }
  return issues.filter((issue) => !excused(issue, []))
}
const placeOf = (path: readonly PropertyKey[]): string => path.reduce<string>((at, key) => join(at, typeof key === 'number' ? `[${key}]` : `.${String(key)}`), '')

// ===== the values in an undo preview =====

/** The schemas of a place and of what its lists hold: a path may leave a position out (`rows.code`) */
function throughLists(schemas: readonly unknown[]): unknown[] {
  const layers = new Set(layersOf(schemas))
  for (const layer of layers) if (layers.size <= MOST && kindDeclaredBy(layer) === 'array') for (const inside of partsOf(layer).values()) for (const next of layersOf(inside)) layers.add(next)
  return [...layers]
}

const namesIn = (path: string): string[] => path.split(/[.[\]]+/).filter(Boolean)
/** Whether a value has a field of its own that is named like a secret */
const namesSecret = (layer: unknown): boolean => [...partsOf(layer).keys()].some((step) => step.startsWith('.') && step !== '.*' && isSecretField(step.slice(1)))

/**
 * Whether a change of an undo plan shows a value that the input of the compensation command calls secret, by a mark or by the name rule. Such
 * a value is shown by the field itself, by a field inside of it, and by every group around it, because the value of a group holds it.
 *
 * A change names its field as the author of the plan likes. A path (`device.key`, `rows[0].code`, `rows.code`) is followed through the contract. A
 * name alone may mean any field of that name, at any depth, and one of them is enough. That leans towards hiding: where another
 * group of the same name holds a secret, a harmless one is hidden as well.
 */
export function secretFieldTest(contract: unknown): (field: string) => boolean {
  const places = placesOf(contract)
  const secrets = places.filter((p) => p.secret || namesIn(p.path).some(isSecretField))
  const isMarked = (layers: readonly unknown[]) => marksOf(layers).includes('secret')
  const known = new WeakMap<object, boolean>() // not kept longer: what the name rule hides is an option of the app
  const isAround = (layers: readonly unknown[]) => layers.some(namesSecret) || isSoBelow(known, layers, (under) => isMarked(under) || under.some(namesSecret))
  return (field) => {
    const names = namesIn(field)
    if (isSecretField(field) || names.some(isSecretField)) return true
    if (secrets.some((p) => p.field === undefined || p.field === field || p.path === field)) return true
    if (places.some((p) => p.isField && p.field === field && isAround(layersOf(p.schemas)))) return true
    let layers = throughLists([contract])
    for (const name of names) {
      if (isMarked(layers)) return true
      layers = throughLists(layers.map(partsOf).flatMap((part) => part.get(`.${name}`) ?? part.get('.*') ?? []).concat(/^\d+$/.test(name) ? layers : []))
    }
    return isMarked(layers) || isAround(layers)
  }
}

// ===== what the assembly is told =====

/** The fields only the name rule takes for secrets, where hiding is not enough: in an event the value stays in the ledger, in
 * the output of a command it is stored for a resend. An input is not named: no record of it holds such a field, marked or
 * not, and it is stored nowhere else. A field that can only be a flag or one of the texts in the contract holds no secret: the
 * contract is published. */
export function secretNameDiagnostics(): AssemblyDiagnostic[] {
  const { commands, eventContracts } = defaultKernelState
  const namedIn = (contracts: Iterable<[string, unknown]>): Record<string, string[]> =>
    Object.fromEntries(
      [...contracts]
        .map(([name, contract]): [string, string[]] => [name, placesOf(contract).filter((p) => p.isField && !p.secret && isSecretField(p.field!) && !isFixed(layersOf(p.schemas))).map((p) => p.path).sort()])
        .filter(([, paths]) => paths.length > 0)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    )
  const listed = (found: Record<string, string[]>): string => Object.entries(found).map(([name, paths]) => `${name}: ${paths.join(', ')}`).join('; ')
  const contracts = namedIn(eventContracts)
  const outputs = namedIn([...commands.values()].map((def): [string, unknown] => [def.name, def.output]))
  const out: AssemblyDiagnostic[] = []
  if (Object.keys(contracts).length > 0)
    out.push({
      code: 'assembly.secret_name_in_event',
      severity: 'warning',
      hint: `Event contracts have fields that are named like secrets: [${listed(contracts)}] — display reads hide them, and the ledger keeps them for good. Keep the value in a table outside the ledger and only a reference to it in the event, or rename a field that is no secret`,
      detail: { contracts },
    })
  if (Object.keys(outputs).length > 0)
    out.push({
      code: 'assembly.secret_name_in_output',
      severity: 'warning',
      hint: `Commands answer fields that are named like secrets and not marked: [${listed(outputs)}] — the result of a request with a requestKey is stored, and a name does not keep a field out of it. Mark the field with secret(…), or rename one that is no secret`,
      detail: { commands: outputs },
    })
  return out
}
