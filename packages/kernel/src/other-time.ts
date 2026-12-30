/**
 * Another time — runs a function while `Date` and `Temporal.Now` tell a time a good year from now. A default whose answer comes from the clock
 * gives another answer then, however it spells the time: with an offset, as a local text, to the day, in base 36. That is how
 * contract-shape.ts tells it from a constant.
 *
 * Both are replaced for one synchronous call and put back before anything else can run. The replacement of `Date` differs from the
 * original in two things only, `Date.now()` and a `Date` made without arguments. Of `Temporal` only the member `Now` is another
 * object meanwhile, whose answers are ahead by the same time. What the two make are ordinary dates and values of `Temporal`.
 *
 * It does not reach a clock that is not read through the globals at that moment: a reference to `Date`, `Date.now` or `Temporal.Now`
 * taken before, `Intl.DateTimeFormat().format()` without a date.
 *
 * A reference to a replacement that `fn` keeps tells the real time afterwards. What `fn` computed from the other time and kept, such as
 * the end of a cache entry, stays wrong: a default function builds no state from the clock.
 *
 * Internal module: not exported through index.ts.
 */

/**
 * How far the other time is ahead. Every field of a date is another one then, whatever the date and the time zone:
 *  - 502 days are one year and 136 or 137 days. So the year is another one, and the month, and the quarter. The day of the
 *    month is too, because no run of whole months has 136 to 138 days, and the weekday, because 502 is 5 more than whole weeks;
 *  - 13 hours change the hour, on a clock with 12 hours as well, and by a jump of summer time not back again;
 *  - 17 minutes, 19 seconds and 457 milliseconds change those, with or without a carry from the field below.
 */
export const AHEAD_MS = 502 * 86_400_000 + 13 * 3_600_000 + 17 * 60_000 + 19_457

/** How far ahead the replacements are. It is asked at every use, so that it can be taken back */
interface Shift {
  ms: number
}

function dateAhead(real: DateConstructor, shift: Shift): DateConstructor {
  const now = () => real.now() + shift.ms
  function Ahead(this: unknown, ...args: unknown[]): unknown {
    if (new.target === undefined) return new real(now()).toString() // Date() without new answers a text
    return Reflect.construct(real, args.length > 0 ? args : [now()], (new.target as unknown) === Ahead ? real : new.target)
  }
  // name, length, UTC, parse and the prototype: `instanceof` holds for the dates of both
  Object.defineProperties(Ahead, { ...Object.getOwnPropertyDescriptors(real), now: { value: now, writable: true, configurable: true, enumerable: false } })
  return Object.setPrototypeOf(Ahead, Object.getPrototypeOf(real)) as DateConstructor
}

/** As much of `Temporal` as is used here. TypeScript has no types of it for the target of this package */
type Now = Record<PropertyKey, unknown>
type ZonedDateTime = { add(duration: { milliseconds: number }): ZonedDateTime } & Record<string, () => unknown>

/** The members that answer a part of the time in a zone, and how a zoned time is reduced to it */
const PARTS = new Map<PropertyKey, string>([['plainDateTimeISO', 'toPlainDateTime'], ['plainDateISO', 'toPlainDate'], ['plainTimeISO', 'toPlainTime']])

/**
 * `Temporal.Now` with every function of it ahead, but the one that tells the zone. A part (a day, a time of day) comes from the moment
 * that is ahead: to a day no milliseconds can be added, and to a time without its zone not across a jump of summer time. A member that
 * is not known here is moved if its answer can be.
 */
function nowAhead(real: Now, shift: Shift): Now {
  /** The original asked for the real time. A polyfill reads `Date`, which is ahead already, and would be ahead twice */
  const askReal = (member: Function, args: unknown[]): unknown => {
    const { ms } = shift
    shift.ms = 0
    try {
      return Reflect.apply(member, real, args)
    } finally {
      shift.ms = ms
    }
  }
  const { zonedDateTimeISO } = real
  const members = Object.getOwnPropertyDescriptors(real)
  for (const name of Reflect.ownKeys(members)) {
    const member = real[name]
    if (typeof member !== 'function' || name === 'timeZoneId') continue
    const part = PARTS.get(name)
    const ahead = (...args: unknown[]): unknown => {
      const milliseconds = shift.ms
      if (milliseconds === 0) return askReal(member, args)
      if (part && typeof zonedDateTimeISO === 'function') return (askReal(zonedDateTimeISO, args) as ZonedDateTime).add({ milliseconds })[part]()
      const answer = askReal(member, args) as ZonedDateTime | undefined
      return typeof answer?.add === 'function' ? answer.add({ milliseconds }) : answer
    }
    for (const told of ['name', 'length']) Object.defineProperty(ahead, told, { value: (member as unknown as Now)[told], configurable: true })
    members[name] = { value: ahead, writable: true, configurable: true, enumerable: members[name].enumerable }
  }
  return Object.create(Object.getPrototypeOf(real), members)
}

/** The `Temporal` of this runtime, if it has one that tells the time */
function temporalHere(): { Now: Now } | undefined {
  const { Temporal } = globalThis as { Temporal?: { Now?: Now } }
  return Temporal?.Now ? (Temporal as { Now: Now }) : undefined
}

/** `Date` or `Temporal.Now`, where a runtime does not let it be replaced */
export type UnmovedClock = 'Date' | 'Temporal.Now'

/**
 * The answer of `fn` at another time. What `fn` throws is thrown. `unmoved` are the clocks that this runtime does not let be replaced
 * (a frozen `globalThis` or `Temporal`): they told `fn` the real time. The other one is replaced all the same. A runtime without
 * `Temporal` lacks nothing.
 */
export function atAnotherTime<T>(fn: () => T): { value: T; unmoved: UnmovedClock[] } {
  const shift: Shift = { ms: AHEAD_MS }
  const unmoved: UnmovedClock[] = []
  /** One inside of the other, so that each is put back whatever becomes of the other */
  const moving = (clock: UnmovedClock, holder: object, key: string, ahead: () => unknown, inside: () => T): T => {
    const original = Object.getOwnPropertyDescriptor(holder, key)
    try {
      if (!original) throw new Error('not a member of its own')
      Object.defineProperty(holder, key, { value: ahead() })
    } catch {
      unmoved.push(clock)
      return inside()
    }
    try {
      return inside()
    } finally {
      Object.defineProperty(holder, key, original)
    }
  }
  const temporal = temporalHere()
  const inside = temporal ? () => moving('Temporal.Now', temporal, 'Now', () => nowAhead(temporal.Now, shift), fn) : fn
  try {
    return { value: moving('Date', globalThis, 'Date', () => dateAhead(globalThis.Date, shift), inside), unmoved }
  } finally {
    shift.ms = 0
  }
}

/** The clocks that cannot be replaced here, for whoever has to say so */
export const unmovedClocks = (): UnmovedClock[] => atAnotherTime(() => undefined).unmoved
