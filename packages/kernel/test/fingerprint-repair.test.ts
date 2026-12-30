/**
 * The fingerprint repair of 0.15 (revision scheme r2), one test per defect it removed:
 *  1. the answer of a function default was hashed also where it is another one at each call, so every boot had another revision
 *  2. different contracts had one fingerprint; now each part is in it, or the seal refuses the contract
 *  3. the patterns zod ships for its formats were hashed, so a zod upgrade moved revisions
 *  4. event contracts were in no fingerprint
 *  5. the order of roles moved revisions
 *  6. rules a command takes over from another command were not in its revision
 *  7. without a requestKey the contract was judged before the permissions
 * and what a revision of the scheme before means now.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { z as z3 } from 'zod/v3'
import * as kernel from '../src/index.js'
import { canonicalJson } from '../src/canonical.js'
import { fingerprintShape } from '../src/contract-shape.js'
import { AHEAD_MS } from '../src/other-time.js'
import { memoryStorage } from './memory-storage.js'
import { registerEmptyProjector } from './review-helpers.js'
import { registerAccounts } from './accounts.js'

type Schema = z.ZodType
const { catalogRevisionOf, commandRevisionOf, executeBatch, executeCommand, PROTOCOL_VERSION, structuralBreakingChanges, validateReleaseManifest } = kernel
const shape = (schema: Schema) => fingerprintShape(schema)
const text = (schema: Schema) => canonicalJson(shape(schema))

interface Assembly {
  input?: Schema
  output?: Schema
  roles?: string[]
  assurances?: string[]
  errors?: string[]
  event?: Schema
  eventVersion?: number
  /** the command whose rules a.one takes; undefined: no transition */
  rulesOf?: string
  /** where the rule of a.one, and the one of a.two, lead */
  to?: { one: string; two: string }
  tableRoles?: string[]
  release?: Parameters<typeof kernel.registerCatalogRelease>[0]
}

/** Two commands, a query, an event type; everything a test varies is an option */
function seal(o: Assembly = {}) {
  kernel.resetKernelForTests()
  kernel.registerStorage(memoryStorage())
  registerAccounts()
  kernel.registerRoles(['admin', 'clerk', 'guest'])
  kernel.registerErrorCodes({ 'a.first': { description: 'First', recovery: 'stop' }, 'a.second': { description: 'Second', recovery: 'stop' } })
  kernel.registerEventContracts({ 'a.done': o.event ?? z.strictObject({ v: z.number() }) })
  if (o.eventVersion) kernel.registerEventVersions({ 'a.done': o.eventVersion })
  if (o.eventVersion === 2) kernel.registerEventTranslations({ 'a.done': { 1: (p) => p } })
  registerEmptyProjector()
  const roles = o.roles ?? ['admin', 'clerk']
  kernel.registerCommand({
    name: 'a.one', description: 'One', example: 'e', allowedRoles: roles, scope: 'none', version: '1.0.0', errors: o.errors ?? [],
    ...(o.assurances ? { allowedAssurances: o.assurances } : {}),
    input: o.input ?? z.object({ x: z.string() }), output: o.output ?? z.null(),
    ...(o.rulesOf ? { transition: { machine: 'm', command: o.rulesOf, current: async () => ({ id: '1', status: 'idle' }) } } : {}),
    execute: async () => ({ events: [], result: null }),
  })
  kernel.registerCommand({ name: 'a.two', description: 'Two', example: 'e', allowedRoles: ['admin', 'clerk'], scope: 'none', version: '1.0.0', input: z.object({}), output: z.null(), execute: async () => ({ events: [], result: null }) })
  kernel.registerQuery({ name: 'a.list', description: 'List', callerScoped: false, version: '1.0.0', allowedRoles: roles, output: z.null(), handler: async () => null })
  const rule = (command: string, to: string) => ({ from: 'idle', to, command, roles: o.tableRoles ?? ['admin', 'clerk'] })
  if (o.rulesOf) kernel.registerTransitionMachine('m', [...(o.rulesOf === 'a.one' ? [rule('a.one', o.to?.one ?? 'done')] : []), rule('a.two', o.to?.two ?? 'done')])
  kernel.registerUndoPolicies({ 'a.done': { kind: 'unavailable', code: 'a.first', reason: 'r', mayRead: async () => {} } })
  if (o.release) kernel.registerCatalogRelease(o.release)
  kernel.sealRegistries()
  return { one: commandRevisionOf('a.one')!, two: commandRevisionOf('a.two')!, list: kernel.queryRevisionOf('a.list')!, catalog: catalogRevisionOf() }
}

// ===== 1 =====

test('1 — a default that is another value at each call is recorded as dynamic, wherever it stands', () => {
  let calls = 0
  const giving: Record<string, () => string> = { counter: () => `v${++calls}`, id: () => crypto.randomUUID(), time: () => String(Date.now()), hrtime: () => String(process.hrtime.bigint()) }
  for (const [what, fresh] of Object.entries(giving)) {
    const wrappers: Array<() => Schema> = [() => z.string().default(fresh), () => z.string().prefault(fresh), () => z.string().catch(fresh), () => z.string().default(fresh).describe('d')]
    for (const make of wrappers)
      for (const wrap of [(s: Schema) => s, (s: Schema) => z.object({ f: s }), (s: Schema) => z.array(s.optional())]) assert.equal(text(wrap(make())), text(wrap(make())), what)
    const input = () => z.object(Object.fromEntries(wrappers.map((make, i) => [`f${i}`, make()])))
    assert.deepEqual(seal({ input: input(), output: input(), event: input().strict() }), seal({ input: input(), output: input(), event: input().strict() }), `${what}: sealed twice`)
  }
  const at = () => z.object({ at: z.date().default(() => new Date()) })
  assert.deepEqual(seal({ input: at() }), seal({ input: at() }), 'the time as a date')
  // dynamic is what the contract says, and it says no more than that
  assert.deepEqual((shape(z.object({ f: z.string().default(giving.id) })) as any).object.fields.f, { required: true, omits: true, shape: { string: { checks: [] } }, wrap: [['dynamic', 'default']] })
  assert.equal(text(z.string().default(giving.id)), text(z.string().default(giving.counter)), 'another function of that kind moves nothing')
  const all = [z.string().default(giving.id), z.string().default('a'), z.string().prefault(giving.id), z.string().catch(giving.id), z.string().catch('a')]
  assert.equal(new Set(all.map(text)).size, all.length)
  assert.equal((shape(z.object({ f: z.string().prefault(giving.id) })) as any).object.fields.f.omits, 'unknown', 'whether its answer passes is not known')
})

test('1 — a constant default is its value, also when a function gives it, and another value moves the revision', () => {
  assert.equal(text(z.string().default(() => 'a')), text(z.string().default('a')))
  assert.equal(text(z.array(z.string()).default(() => [])), text(z.array(z.string()).default([])))
  assert.equal(text(z.date().prefault(() => new Date(5))), text(z.date().prefault(new Date(5))))
  const base = seal({ input: z.object({ x: z.string().default('a') }) })
  assert.equal(seal({ input: z.object({ x: z.string().default(() => 'a') }) }).one, base.one)
  assert.notEqual(seal({ input: z.object({ x: z.string().default('b') }) }).one, base.one)
  assert.notEqual(seal({ input: z.object({ x: z.string().default(() => 'b') }) }).one, base.one)
})

test('1 — a default that throws does not stop the seal, and is dynamic without its message', () => {
  const failing = () => { throw new Error('hunter2') }
  for (const field of [z.string().default(failing), z.string().prefault(failing), z.string().catch(failing)]) {
    assert.match(seal({ input: z.object({ x: field }) }).one, /^r2:/)
    assert.match(text(field), /"dynamic":true/)
    assert.doesNotMatch(text(field), /hunter2/)
  }
  assert.equal(text(z.string().default(failing)), text(z.string().default(() => crypto.randomUUID())))
})

/** Runs `body` while Date.now() and new Date() answer `clock()`. Answers how often the time was asked for */
function withClock(clock: () => number, body: () => void): number {
  const RealDate = globalThis.Date
  let asked = 0
  const time = () => (asked++, clock())
  globalThis.Date = class extends RealDate {
    constructor(...args: any[]) { super(...((args.length ? args : [time()]) as [number])) }
    static now() { return time() }
  } as DateConstructor
  try {
    body()
  } finally {
    globalThis.Date = RealDate
  }
  return asked
}
const NOW = 1_800_000_000_400
const CLOCKS: Record<string, () => number> = { 'the real clock': Date.now, 'a clock that stands still': () => NOW, 'a clock at 0': () => 0 }

test('1 — a value that comes from the clock is dynamic, however it is spelled, and two seals agree', () => {
  const DAY = 86_400_000
  const times: Record<string, () => unknown> = {
    date: () => new Date(),
    milliseconds: () => Date.now(),
    'the text of Date()': () => (Date as unknown as () => string)(),
    'a date from an array': () => new Date(...([] as unknown as [number])),
    iso: () => new Date().toISOString(),
    'iso with an offset': () => new Date(Date.now() + 9 * 3_600_000).toISOString().replace('Z', '+09:00'),
    'with a space': () => new Date().toISOString().slice(0, 19).replace('T', ' '),
    compact: () => new Date().toISOString().replace(/\D/g, '').slice(0, 14),
    'local text': () => new Date().toLocaleString('ko-KR'),
    'date only': () => new Date().toISOString().slice(0, 10),
    year: () => new Date().getFullYear(), month: () => new Date().getMonth(), 'day of the month': () => new Date().getDate(), weekday: () => new Date().getDay(),
    hour: () => new Date().getHours(), minute: () => new Date().getMinutes(), second: () => new Date().getSeconds(), quarter: () => Math.floor(new Date().getMonth() / 3),
    'epoch seconds': () => Math.floor(Date.now() / 1000),
    'to the minute': () => Math.floor(Date.now() / 60_000) * 60_000,
    microseconds: () => Date.now() * 1000,
    'base 36': () => Date.now().toString(36),
    tomorrow: () => Date.now() + DAY,
    'part of an id': () => `job-${Date.now()}`,
    'inside of an object': () => ({ rows: [{ until: new Date() }] }),
    'inside of a map': () => new Map([['at', Date.now()]]),
    'told when it is asked for its JSON': () => ({ toJSON: () => Date.now() }),
    'a class of the app': () => new (class extends Date {})(),
  }
  const input = () => z.object(Object.fromEntries(Object.values(times).map((time, i) => [`f${i}`, z.any().default(time)])))
  const places = Object.keys(times).map((_, i) => `f${i}`).sort()
  for (const [which, clock] of Object.entries(CLOCKS))
    withClock(clock, () => {
      for (const [what, time] of Object.entries(times)) assert.match(text(z.any().default(time)), /"dynamic":true/, `${what}, ${which}`)
      seal({ input: input() })
      assert.deepEqual(kernel.assemblyDiagnostics().map((d) => [d.code, d.detail]), [['assembly.dynamic_default', { contracts: { 'command a.one input': places } }]], which)
    })
  // two boots, a day and a bit apart
  const boot = (now: number) => { let revisions; withClock(() => now, () => { revisions = seal({ input: input() }) }); return revisions }
  assert.deepEqual(boot(NOW), boot(NOW + DAY + 4_000_000))
})

test('1 — a constant that looks like a time is a constant, unless it is the present time', () => {
  for (const [which, clock] of Object.entries(CLOCKS)) {
    const now = clock()
    const constants = [0, 1, 1000, 30_000, 1_700_000_000, 1_700_000_000_000, '2023-11-14T22:13:20.000Z', '2023-11-14 22:13:20', '2026-01-01', '01012345678', new Date(1_700_000_000_000), now - 60_000, now + 60_000, new Date(now - 60_000).toISOString(), new Date(now).toISOString().slice(0, 10)]
    // a value of the present: somebody took it from a clock a moment ago. A clock at 0 tells no time
    const present = [now, now + 1, now - 1500, Math.floor(now / 1000), String(now), `job-${now}`, new Date(now), new Date(now).toISOString(), { rows: [{ until: now }] }]
    withClock(clock, () => {
      for (const [values, dynamic] of [[constants, false], [present, now > 0]] as const)
        for (const value of values) for (const field of [z.any().default(value), z.any().default(() => value)]) assert.equal(/"dynamic":true/.test(text(field)), dynamic, `${JSON.stringify(value)}, ${which}`)
    })
  }
})

test('1 — a clock the app took before the seal is found by the time it tells', () => {
  const now = Date.now
  const Taken = Date
  const local = (d: Date) => `${d.getFullYear()}-${[d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')} ${[d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')}`
  const zone = process.env.TZ
  const times: Record<string, () => unknown> = {
    milliseconds: () => now(), seconds: () => Math.floor(now() / 1000), date: () => new Taken(), iso: () => new Taken().toISOString(), 'without milliseconds': () => new Taken().toISOString().replace(/\.\d+Z/, 'Z'),
    'with an offset': () => new Taken(now() + 9 * 3_600_000).toISOString().replace('Z', '+09:00'), 'an offset without a colon': () => new Taken(now() - 5 * 3_600_000).toISOString().replace('Z', '-0500'),
    'with a space, UTC': () => new Taken().toISOString().slice(0, 19).replace('T', ' '), 'with a space, local': () => local(new Taken()), 'monotonic clock and origin': () => Math.floor(performance.timeOrigin + performance.now()),
    'inside of a text': () => `job-${now()}`,
  }
  try {
    for (const tz of ['UTC', 'Asia/Seoul', 'America/New_York']) {
      process.env.TZ = tz
      for (const [what, time] of Object.entries(times)) assert.match(text(z.any().default(time)), /"dynamic":true/, `${what}, ${tz}`)
    }
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
  // what is said in the documents not to be seen
  assert.doesNotMatch(text(z.any().default(() => new Taken(5).toISOString().slice(0, 10))), /dynamic/)
  const input = () => z.object({ at: z.number().default(() => now()) })
  const first = seal({ input: input() })
  const until = now() + 15
  while (now() < until);
  assert.deepEqual(seal({ input: input() }), first)
  assert.deepEqual(kernel.assemblyDiagnostics().map((d) => d.code), ['assembly.dynamic_default'])
})

test('1 — a Date a default function keeps from the second read tells the real time afterwards', () => {
  const kept: DateConstructor[] = []
  assert.doesNotMatch(text(z.string().default(() => { kept.push(Date); return 'a' })), /dynamic/)
  const [first, second] = kept
  assert.equal(first, Date)
  assert.notEqual(second, Date)
  const takenNow = second.now
  for (const time of [second.now(), takenNow(), new second().getTime(), Date.parse((second as unknown as () => string)()), Reflect.construct(second, []).getTime()]) assert.ok(Math.abs(time - Date.now()) < 2000, String(time))
  assert.ok(new second() instanceof Date)
  // also when the function threw
  let thrown: DateConstructor | undefined
  text(z.string().default(() => { if (Date !== first) { thrown = Date; throw new Error('no') } return 'a' }))
  assert.ok(Math.abs(thrown!.now() - Date.now()) < 2000)
})

test('1 — the other time has another value in every field of a date, on any day and in any zone', () => {
  const fields = ['getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds', 'getMilliseconds'] as const
  const zone = process.env.TZ
  try {
    for (const tz of ['UTC', 'Asia/Seoul', 'America/New_York', 'Australia/Lord_Howe']) {
      process.env.TZ = tz
      for (let time = Date.UTC(2027, 0, 1); time < Date.UTC(2032, 0, 1); time += 3_600_000 + 61_007) {
        const [now, then] = [new Date(time), new Date(time + AHEAD_MS)]
        for (const field of fields) if (now[field]() === then[field]()) assert.fail(`${field} of ${now.toISOString()} in ${tz}`)
      }
    }
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

test('1 — Date is replaced for the second read only: it is the original afterwards, and behaves like it meanwhile', () => {
  const original = Date
  const before = Object.getOwnPropertyDescriptor(globalThis, 'Date')
  const seen: Array<Record<string, unknown>> = []
  const look = () => {
    class Own extends Date {}
    const [made, given, own] = [new Date(), new Date(5), new Own()]
    seen.push({
      original: Date === original, ahead: Date.now() - performance.timeOrigin - performance.now() > 400 * 86_400_000,
      instances: [made instanceof Date, made instanceof original, new original(5) instanceof Date, own instanceof Own, own instanceof Date],
      now: Math.abs(made.getTime() - Date.now()) < 1000, given: given.getTime(), parts: new Date(2020, 1, 2).getDate(), text: typeof (Date as unknown as () => string)(),
      statics: [Date.UTC(1970, 0, 1, 0, 0, 1), Date.parse('1970-01-01T00:00:02Z'), Date.name, Date.length], tag: Object.prototype.toString.call(made),
    })
    return 'constant'
  }
  assert.doesNotMatch(text(z.string().default(look)), /dynamic/)
  const same = { instances: [true, true, true, true, true], now: true, given: 5, parts: 2, text: 'string', statics: [1000, 2000, 'Date', 7], tag: '[object Date]' }
  assert.deepEqual(seen, [{ original: true, ahead: false, ...same }, { original: false, ahead: true, ...same }])
  let calls = 0
  assert.match(text(z.string().default(() => { if (++calls === 2) throw new Error('no'); return 'a' })), /"dynamic":true/)
  assert.equal(calls, 2)
  assert.equal(Date, original)
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'Date'), before)
})

/** `Temporal` as a polyfill makes it: it reads the global `Date` at each call. The members a default may ask, and no more */
function temporalOfAPolyfill(): any {
  const two = (at: Date) => at.toISOString().slice(0, -1).split('T')
  class Plain { constructor(readonly text: string) {} toString() { return this.text } toJSON() { return this.text } }
  class Instant {
    constructor(readonly epochMilliseconds: number) {}
    add({ milliseconds }: { milliseconds: number }) { return new Instant(this.epochMilliseconds + milliseconds) }
    toString() { return new Date(this.epochMilliseconds).toISOString() }
    toJSON() { return this.toString() }
  }
  class ZonedDateTime {
    constructor(readonly epochMilliseconds: number, readonly timeZoneId: string) {}
    add({ milliseconds }: { milliseconds: number }) { return new ZonedDateTime(this.epochMilliseconds + milliseconds, this.timeZoneId) }
    toPlainDateTime() { return new Plain(two(new Date(this.epochMilliseconds)).join('T')) }
    toPlainDate() { return new Plain(two(new Date(this.epochMilliseconds))[0]) }
    toPlainTime() { return new Plain(two(new Date(this.epochMilliseconds))[1]) }
    toString() { return `${this.toPlainDateTime()}+00:00[${this.timeZoneId}]` }
    toJSON() { return this.toString() }
  }
  const zonedDateTimeISO = (zone = 'UTC') => new ZonedDateTime(Date.now(), zone)
  const Now = {
    instant: () => new Instant(Date.now()), timeZoneId: () => 'UTC', zonedDateTimeISO,
    plainDateTimeISO: (zone?: string) => zonedDateTimeISO(zone).toPlainDateTime(), plainDateISO: (zone?: string) => zonedDateTimeISO(zone).toPlainDate(), plainTimeISO: (zone?: string) => zonedDateTimeISO(zone).toPlainTime(),
  }
  return { Instant, ZonedDateTime, Now }
}

/** Runs a test with a `Temporal` in place, or with none */
function withTemporal<T>(temporal: unknown, fn: () => T): T {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'Temporal')
  delete (globalThis as any).Temporal
  if (temporal !== undefined) Object.defineProperty(globalThis, 'Temporal', { value: temporal, writable: true, configurable: true })
  try {
    return fn()
  } finally {
    if (before) Object.defineProperty(globalThis, 'Temporal', before)
    else delete (globalThis as any).Temporal
  }
}
const temporalNow = (): any => (globalThis as any).Temporal.Now
/** The one of this Node, where it has one, and one that is there on any */
const TEMPORALS: Record<string, any> = { ...((globalThis as any).Temporal ? { 'of the runtime': (globalThis as any).Temporal } : {}), 'of a polyfill': temporalOfAPolyfill() }

for (const [which, temporal] of Object.entries(TEMPORALS)) {
  test(`1 — a default that comes from Temporal.Now is dynamic, whichever member it asks: Temporal ${which}`, () =>
    withTemporal(temporal, () => {
      const asked = Object.getOwnPropertyNames(temporal.Now).filter((name) => typeof temporal.Now[name] === 'function' && name !== 'timeZoneId')
      for (const name of ['instant', 'zonedDateTimeISO', 'plainDateTimeISO', 'plainDateISO', 'plainTimeISO']) assert.ok(asked.includes(name), name)
      const times: Record<string, () => unknown> = {
        ...Object.fromEntries(asked.flatMap((name) => [[name, () => temporalNow()[name]()], [`${name}, as text`, () => String(temporalNow()[name]())]])),
        'the day in a zone': () => String(temporalNow().plainDateISO('UTC')), 'the hour': () => String(temporalNow().plainTimeISO('UTC')).slice(0, 2), 'the month': () => String(temporalNow().plainDateTimeISO('UTC')).slice(0, 7),
        'in one day': () => String(temporalNow().instant().add({ milliseconds: 86_400_000 })).slice(0, 10), 'inside of an object': () => ({ rows: [{ on: temporalNow().plainDateISO() }] }),
      }
      for (const [what, time] of Object.entries(times)) assert.match(text(z.any().default(time)), /"dynamic":true/, what)
      const input = () => z.object(Object.fromEntries([...Object.values(times), () => temporalNow().timeZoneId()].map((time, i) => [`f${i}`, z.any().default(time)])))
      const first = seal({ input: input() })
      assert.deepEqual(kernel.assemblyDiagnostics().map((d) => [d.code, d.detail]), [['assembly.dynamic_default', { contracts: { 'command a.one input': Object.keys(times).map((_, i) => `f${i}`).sort() } }]], 'the zone is no time')
      assert.deepEqual(seal({ input: input() }), first)
    }))

  test(`1 — Temporal.Now is as far ahead as Date during the second read, and the original afterwards: Temporal ${which}`, () =>
    withTemporal(temporal, () => {
      const originals = () => [globalThis, temporal, temporal.Now].map((holder) => Reflect.ownKeys(holder).filter((key) => holder !== globalThis || key === 'Temporal').map((key) => [key, Object.getOwnPropertyDescriptor(holder, key)]))
      const before = originals()
      const original = temporal.Now
      const kept: any[] = []
      const seen: unknown[] = []
      const look = () => {
        const { instant } = temporalNow()
        const [at, zoned, from] = [temporalNow().instant(), temporalNow().zonedDateTimeISO('UTC'), Date.now()]
        const near = (time: number) => Math.abs(time - from) < 2000
        // the parts belong to one moment, which is the one that Date tells: read between two of its answers
        const parts = [temporalNow().plainDateTimeISO('UTC'), `${temporalNow().plainDateISO('UTC')}T${temporalNow().plainTimeISO('UTC')}`].map((text) => near(Date.parse(`${String(text).slice(0, 23)}Z`)))
        kept.push(temporalNow(), instant)
        seen.push([(globalThis as any).Temporal === temporal, temporalNow() === original, near(at.epochMilliseconds), near(instant().epochMilliseconds), near(zoned.epochMilliseconds), ...parts, at instanceof temporal.Instant, zoned instanceof temporal.ZonedDateTime, zoned.timeZoneId, temporalNow().timeZoneId() === original.timeZoneId(), instant.name])
        return 'constant'
      }
      assert.doesNotMatch(text(z.string().default(look)), /dynamic/)
      const same = [true, true, true, true, true, true, true, 'UTC', true, 'instant']
      assert.deepEqual(seen, [[true, true, ...same], [true, false, ...same]])
      assert.deepEqual(originals(), before)
      assert.equal(temporal.Now, original)
      // what the default kept of the second read
      const real = (time: number) => assert.ok(Math.abs(time - Date.now()) < 2000, String(time))
      real(kept[2].instant().epochMilliseconds)
      real(kept[3]().epochMilliseconds)
      real(kept[2].zonedDateTimeISO().epochMilliseconds)
      assert.equal(String(kept[2].plainDateISO('UTC')).slice(0, 4), String(new Date().getUTCFullYear()))
      // a default that throws there
      const { Date: date } = globalThis
      let thrown: any
      text(z.string().default(() => { if (temporalNow() !== original) { thrown = temporalNow(); throw new Error('no') } return 'a' }))
      real(thrown.instant().epochMilliseconds)
      assert.deepEqual([Date === date, temporal.Now === original], [true, true])
      assert.deepEqual(originals(), before)
    }))

  test(`1 — where Temporal.Now cannot be replaced Date still is, and the boot says which clock it means: Temporal ${which}`, () => {
    const frozen = Object.freeze(Object.create(Object.getPrototypeOf(temporal), Object.getOwnPropertyDescriptors(temporal)))
    withTemporal(frozen, () => {
      const original = Date
      const at = () => String(temporalNow().plainDateISO('+00:00'))
      seal({ input: z.object({ at: z.string().default(at), day: z.string().default(() => new Date().toISOString().slice(0, 10)), kind: z.string().default('a') }) })
      const [assumed, dynamic, ...more] = [...kernel.assemblyDiagnostics()].sort((a, b) => (a.code < b.code ? -1 : 1))
      assert.deepEqual(more, [])
      // a polyfill reads Date, so this clock is ahead all the same
      const readsDate = which === 'of a polyfill'
      assert.deepEqual([dynamic.code, dynamic.detail], ['assembly.dynamic_default', { contracts: { 'command a.one input': readsDate ? ['at', 'day'] : ['day'] } }])
      assert.deepEqual([assumed.code, assumed.detail], ['assembly.clock_not_replaceable', { contracts: { 'command a.one input': readsDate ? ['kind'] : ['at', 'kind'] }, clocks: ['Temporal.Now'] }])
      assert.match(assumed.hint, /its Temporal\.Now cannot be replaced/)
      assert.equal(Date, original)
    })
  })
}

test('1 — a runtime without Temporal, or with one that has no Now, has nothing to hear about it', () => {
  for (const temporal of [undefined, {}])
    withTemporal(temporal, () => {
      seal({ input: z.object({ kind: z.string().default('a') }) })
      assert.deepEqual(kernel.assemblyDiagnostics(), [])
      assert.match(text(z.string().default(() => new Date().toISOString().slice(0, 10))), /"dynamic":true/)
    })
})

test('1 — the seal does not wait for the clock, and does not ask it: only the app\'s functions do', () => {
  const asked = (count: number) => {
    const input = z.object(Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, z.string().default(() => `v${i}`)])))
    return withClock(() => NOW, () => { seal({ input }) })
  }
  assert.equal(asked(50) - asked(0), 0)
  assert.equal(withClock(() => NOW, () => { text(z.number().default(() => Date.now())) }), 2, 'once per read')
})

/** What a process of its own prints */
function printedBy(code: string): string {
  const run = spawnSync(process.execPath, ['--conditions=@sudoke/source', '--import', 'tsx', '--input-type=module', '-e', code], { cwd: join(dirname(fileURLToPath(import.meta.url)), '..'), encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  return run.stdout
}

test('1 — on a runtime that does not let Date be replaced a default is read twice as it is, and the boot says so once', () => {
  const [found, ...more] = JSON.parse(printedBy(`
    import { z } from 'zod'
    import * as k from './src/index.ts'
    import { memoryStorage } from './test/memory-storage.ts'
    Object.defineProperty(globalThis, 'Date', { writable: false, configurable: false })
    k.registerStorage(memoryStorage())
    k.registerIdentitySource({ accountById: async () => undefined })
    k.registerRoles(['clerk'])
    const day = () => new Date().toISOString().slice(0, 10)
    k.registerCommand({ name: 'a.one', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.object({ day: z.string().default(day), id: z.string().default(() => crypto.randomUUID()), kind: z.string().default('a') }), output: z.null(), execute: async () => ({ events: [], result: null }) })
    console.error = () => {}
    k.sealRegistries()
    console.log(JSON.stringify(k.assemblyDiagnostics().filter((d) => d.code !== 'assembly.dynamic_default')))`)) as kernel.AssemblyDiagnostic[]
  assert.deepEqual(more, [])
  assert.deepEqual([found.code, found.severity, found.detail], ['assembly.clock_not_replaceable', 'warning', { contracts: { 'command a.one input': ['day', 'kind'] }, clocks: ['Date'] }])
  assert.match(found.hint, /Defaults that depend on the time may be taken for constants on this runtime/)
})

test('1 — the boot names the dynamic defaults', () => {
  const id = () => crypto.randomUUID()
  seal({ input: z.object({ rows: z.array(z.object({ id: z.string().default(id), kind: z.string().default('a') })) }), event: z.strictObject({ at: z.string().prefault(id) }) })
  const [finding, ...others] = kernel.assemblyDiagnostics()
  assert.deepEqual(others, [])
  assert.deepEqual([finding.code, finding.severity, finding.detail], ['assembly.dynamic_default', 'warning', { contracts: { 'command a.one input': ['rows[].id'], 'event a.done': ['at'] } }])
  assert.match(finding.hint, /command a\.one input at rows\[\]\.id; event a\.done at at.*behaviorRevision/)
  seal({ input: z.object({ x: z.string().default(() => 'a') }) })
  assert.deepEqual(kernel.assemblyDiagnostics(), [])
})

test('1 — two processes that seal the same assembly have the same revisions', () => {
  const code = `
    import { z } from 'zod'
    import * as k from './src/index.ts'
    import { memoryStorage } from './test/memory-storage.ts'
    k.registerStorage(memoryStorage())
    k.registerIdentitySource({ accountById: async () => undefined })
    k.registerRoles(['clerk'])
    const id = () => process.pid + ':' + process.hrtime.bigint()
    k.registerCommand({ name: 'a.one', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
      input: z.object({ a: z.string().default(id), b: z.string().prefault(id), c: z.string().catch(id), d: z.string().default('kept'), e: z.date().default(() => new Date()), f: z.string().default(() => String(Math.random())), g: z.string().default(() => new Date().toLocaleString()) }), output: z.null(), execute: async () => ({ events: [], result: null }) })
    k.sealRegistries()
    console.log(k.commandRevisionOf('a.one'), k.catalogRevisionOf())`
  const boot = () => printedBy(code)
  const first = boot()
  assert.match(first, /^r2:[0-9a-f]{64} r2:[0-9a-f]{64}\n$/)
  assert.equal(boot(), first)
})

// ===== 2 =====

/** Every pair the review compared. `different`: two contracts. `same`: two spellings of one, or a difference no caller can
 * read from the contract — the text of an error, the inside of a function (behaviorRevision says that one changed) */
const object = (shapeOf: z.ZodRawShape = { a: z.string() }) => z.object(shapeOf)
const tagged = (key: 't' | 'u') => z.discriminatedUnion(key, [z.object({ t: z.literal('a'), u: z.literal('x') }), z.object({ t: z.literal('b'), u: z.literal('y') })])
const PAIRS: Array<['different' | 'same', string, Schema, Schema]> = [
  ['different', 'enum order: the catalog and the forms built from it show it', z.enum(['a', 'b']), z.enum(['b', 'a'])],
  ['same', 'field order', object({ a: z.string(), b: z.number() }), object({ b: z.number(), a: z.string() })],
  ['different', 'union and xor', z.union([object(), object({ b: z.string() })]), z.xor([object(), object({ b: z.string() })])],
  ['different', 'discriminator', tagged('t'), tagged('u')],
  ['different', 'template literal', z.templateLiteral(['a-', z.number()]), z.templateLiteral(['b-', z.string()])],
  ['different', 'map value', z.map(z.string(), z.number()), z.map(z.string(), z.string())],
  ['different', 'set value', z.set(z.number()), z.set(z.string())],
  ['different', 'undefined and void', z.undefined(), z.void()],
  ['different', 'never and nan', z.never(), z.nan()],
  ['different', 'own pattern of a format', z.email(), z.email({ pattern: /^x+@y$/ })],
  ['different', 'normalize form', z.string().normalize('NFC'), z.string().normalize('NFD')],
  ['different', 'stringbool words', z.stringbool(), z.stringbool({ truthy: ['Y'], falsy: ['N'] })],
  ['same', 'error text', z.string().min(1, 'A'), z.string().min(1, 'B')],
  ['same', 'a title, which the kernel does not publish', z.string().meta({ title: 'A' }), z.string().meta({ title: 'B' })],
  ['different', 'description', z.string().describe('A'), z.string().describe('B')],
  ['same', 'int', z.int(), z.number().int()],
  ['same', 'nonempty', z.string().min(1), z.string().nonempty()],
  ['same', 'email', z.email(), z.string().email()],
  ['different', 'enum and a union of literals: two forms of publishing it', z.enum(['a', 'b']), z.union([z.literal('a'), z.literal('b')])],
  ['same', 'strict', object().strict(), z.strictObject({ a: z.string() })],
  ['same', 'nullish', object({ a: z.string().nullish() }), object({ a: z.string().nullable().optional() })],
  ['same', 'key order of a default', object({ x: z.number(), y: z.number() }).default({ x: 1, y: 2 }), object({ x: z.number(), y: z.number() }).default({ y: 2, x: 1 })],
  ['different', 'datetime options', z.iso.datetime(), z.iso.datetime({ offset: true })],
  ['different', 'uuid version', z.uuid(), z.uuid({ version: 'v4' })],
  ['same', 'inside of a refine', z.string().refine((s) => s.length > 1), z.string().refine((s) => s.length > 100)],
  ['same', 'inside of a format function', z.stringFormat('f', (v) => v === 'a'), z.stringFormat('f', (v) => v === 'b')],
  ['different', 'record keys', z.record(z.enum(['a']), z.string()), z.record(z.string(), z.string())],
  ['same', 'finite, which every number is', z.number(), z.number().finite()],
  ['different', 'lowercase and toLowerCase', z.string().lowercase(), z.string().toLowerCase()],
  ['different', 'slugify', z.string().slugify(), z.string()],
  ['different', 'file type', z.file().mime(['image/png']), z.file().mime(['text/plain'])],
  ['same', 'function default', z.string().default(() => String(process.hrtime.bigint())), z.string().default(() => String(process.hrtime.bigint()))],
  ['same', 'function default of a date', object({ at: z.date().default(() => new Date(Number(process.hrtime.bigint() % 1000000n))) }), object({ at: z.date().default(() => new Date(Number(process.hrtime.bigint() % 1000000n))) })],
  // found beside them
  ['different', 'exactOptional', object({ a: z.string().optional() }), object({ a: z.string().exactOptional() })],
  ['different', 'loose record', z.record(z.enum(['a']), z.string()), z.looseRecord(z.enum(['a']), z.string())],
  ['different', 'codec and pipe', z.string().pipe(z.number() as never), z.codec(z.string(), z.number(), { decode: Number, encode: String })],
  ['different', 'refine and transform', z.string().refine(() => true), z.string().transform((s) => s)],
  ['different', 'transform and preprocess', z.string().transform((s) => s), z.preprocess((s) => s, z.string())],
  ['different', 'refine and transform of a field', object({ a: z.string().refine(() => true) }), object({ a: z.string().transform((s) => s) })],
  ['different', 'trim before and after a bound', z.string().trim().min(1), z.string().min(1).trim()],
  ['different', 'refine before and after a trim', z.string().refine(() => true).trim(), z.string().trim().refine(() => true)],
  ['different', 'overwrite before and after a bound of a list', z.array(z.string()).min(1).overwrite((v) => v), z.array(z.string()).overwrite((v) => v).min(1)],
  ['different', 'the app\'s own rewrite and trim', z.string().overwrite((s) => s.trim().slice(0, 3)), z.string().trim()],
  ['different', 'the app\'s own rewrite and slugify', z.string().overwrite((s) => ({ slugify: (v: string) => v }).slugify(s)), z.string().slugify()],
  ['different', 'numbers and texts of an enum', z.enum({ A: 1 }), z.enum({ A: '1' })],
  ['different', 'size of a set', z.set(z.string()).max(1), z.set(z.string()).max(2)],
  ['different', 'constraint on a wrapper', object({ a: z.string().optional().check(z.maxLength(1) as never) }), object({ a: z.string().optional().check(z.maxLength(2) as never) })],
  ['different', 'refined catchall', object().catchall(z.unknown()), object().catchall(z.unknown().refine(() => true))],
  ['different', 'null and undefined as default', z.string().nullish().default(null), z.string().nullish().default(undefined as never)],
  ['different', 'date and text as default', z.any().default(new Date(0)), z.any().default('1970-01-01T00:00:00.000Z')],
  ['different', 'a format and the app\'s own of that name', z.email(), z.stringFormat('email', (v) => v === 'a')],
  ['different', 'hostname and the app\'s own', z.hostname(), z.stringFormat('hostname', /^h$/)],
  ['same', 'normalize without a form', z.string().normalize(), z.string().normalize('NFC')],
  ['same', 'order of constraints', z.string().min(1).max(5), z.string().max(5).min(1)],
  ['same', 'words of a stringbool in another order, described', z.stringbool({ truthy: ['a', 'b'], falsy: ['c'] }).describe('d'), z.stringbool({ truthy: ['b', 'a'], falsy: ['c'] }).describe('d')],
  ['same', 'hash encoding written out', z.hash('sha256'), z.hash('sha256', { enc: 'hex' })],
]
for (const [verdict, what, a, b] of PAIRS)
  test(`2 — ${verdict === 'same' ? 'one contract' : 'two contracts'}: ${what}`, () => {
    assert.equal(text(a) === text(b), verdict === 'same')
    assert.doesNotMatch(text(a) + text(b), /unsupported/)
    // where the trees differ, the release check has an opinion as well: on a result at least one direction is a break
    const inOutput = (s: Schema) => ({ kind: 'command', output: shape(s) })
    assert.deepEqual(structuralBreakingChanges(inOutput(a), inOutput(a)), [], 'every member is known to the walker')
    // descriptions and the order of an enum break nobody, undeclared result keys were never promised, and the value of a default is
    // compared on fields
    const noBreak = /^(description|enum order|refined catchall)|as default$/.test(what)
    if (verdict === 'different' && !noBreak) assert.notDeepEqual([...structuralBreakingChanges(inOutput(a), inOutput(b)), ...structuralBreakingChanges(inOutput(b), inOutput(a))], [])
  })

test('2 — the seal refuses what it cannot read, and names the contract, the place and the kind', () => {
  const endless = (): Schema => z.object({ next: z.lazy(endless) })
  const refused: Array<[string, Schema, RegExp]> = [
    ['symbol', z.object({ rows: z.array(z.object({ when: z.symbol() })) }), /command a\.one input at rows\[\]\.when: symbol\]/],
    ['promise', z.object({ p: z.promise(z.string()) }), /at p: promise\]/],
    ['function', z.object({ f: z.function() as never }), /at f: function\]/],
    ['success', z.object({ s: z.success(z.string()) }), /at s: success\]/],
    ['property check', z.object({ a: z.string().check(z.property('length', z.number())) }), /at a: check property\]/],
    ['zod 3 inside zod 4', z.object({ old: z.array(z3.string() as never) }), /at old\[\]: not-a-zod4-schema\]/],
    ['lazy that fails', z.object({ l: z.lazy(() => { throw new Error('no') }) }), /at l: lazy\]/],
    ['normal form there is not', z.object({ n: z.string().normalize('NFX' as never) }), /at n: normalize\]/],
    ['symbol key', z.object({ [Symbol('s')]: z.string() } as never), /at \(root\): field named by a symbol\]/],
    ['no end', endless(), /at \(root\): contract that never ends, or has too many parts\]/],
  ]
  for (const [what, input, message] of refused) assert.throws(() => seal({ input }), message, what)
  assert.throws(() => seal({ output: z.symbol() as never }), /command a\.one output at \(root\): symbol/)
  assert.throws(() => seal({ event: z.strictObject({ s: z.symbol() }) }), /event a\.done at s: symbol/)
})

test('2 — a contract that contains itself is read to its end, however deep the difference lies', () => {
  const tree = (leaf: Schema): Schema => {
    const node: z.ZodObject = z.object({ leaf, get kids() { return z.array(node).optional() }, get twin() { return node.nullable() } })
    return node
  }
  assert.deepEqual((shape(tree(z.string())) as any).object.fields.kids.shape.array.shape, { recursion: 2 })
  assert.equal(text(tree(z.string())), text(tree(z.string())))
  assert.notEqual(text(tree(z.string())), text(tree(z.number())))
  const json = (last: Schema): Schema => { const j: Schema = z.lazy(() => z.union([z.string(), z.array(j), z.record(z.string(), j), last])); return j }
  assert.notEqual(text(json(z.null())), text(json(z.boolean())))
  seal({ input: tree(z.string()) as never, output: json(z.null()) })
  // 12 was the depth at which the fingerprint used to stop
  const deep = (levels: number, leaf: Schema): Schema => (levels === 0 ? leaf : z.object({ in: deep(levels - 1, leaf) }))
  assert.notEqual(text(deep(30, z.string())), text(deep(30, z.string().max(3))))
  // what it repeats from is part of it
  const a: z.ZodObject = z.object({ get b() { return z.object({ get up() { return a.optional() } }) } })
  const b: z.ZodObject = z.object({ b: z.object({ get up() { return (b.shape.b as z.ZodObject).optional() } }) })
  assert.notEqual(text(a), text(b))
})

test('2 — the seal reads each contract once, and keeps nothing of it for the next assembly', () => {
  let asked = 0
  let holds: Schema = z.string()
  const event = z.strictObject({ v: z.lazy(() => (asked++, holds)) })
  shape(event) // zod and the search for marks ask once and keep the answer; after that only a reading asks
  asked = 0
  shape(event)
  assert.equal(asked, 1)
  const first = seal({ event })
  assert.equal(asked, 2)
  holds = z.number()
  assert.notEqual(seal({ event }).catalog, first.catalog, 'the same schema object, and what it stands for is another one now')
  assert.throws(() => seal({ event: z.strictObject({ s: z.symbol() }) }), /symbol/)
  holds = z.boolean()
  assert.notEqual(text(event), text(z.strictObject({ v: z.number() })), 'nor after a seal that failed')
  assert.deepEqual((shape(event) as any).object.fields.v.shape.lazy, { boolean: true })
})

// ===== 3 =====

test('3 — no built-in format brings the pattern zod ships; one the app gives is there', () => {
  const formats: Record<string, Schema> = {
    email: z.email(), uuid: z.uuid(), uuidv4: z.uuidv4(), uuidv7: z.uuidv7(), guid: z.guid(), url: z.url(), httpUrl: z.httpUrl(), hostname: z.hostname(), emoji: z.emoji(), nanoid: z.nanoid(),
    cuid: z.cuid(), cuid2: z.cuid2(), ulid: z.ulid(), xid: z.xid(), ksuid: z.ksuid(), ipv4: z.ipv4(), ipv6: z.ipv6(), mac: z.mac(), cidrv4: z.cidrv4(), cidrv6: z.cidrv6(), base64: z.base64(),
    base64url: z.base64url(), e164: z.e164(), jwt: z.jwt(), hex: z.hex(), sha256: z.hash('sha256'), md5: z.hash('md5', { enc: 'base64' }), datetime: z.iso.datetime(), precise: z.iso.datetime({ precision: 3, offset: true }),
    date: z.iso.date(), time: z.iso.time(), duration: z.iso.duration(), lowercase: z.string().lowercase(), uppercase: z.string().uppercase(), method: z.string().email(), starts: z.string().startsWith('a'), ends: z.string().endsWith('a'), includes: z.string().includes('a'),
    creditCard: z.creditCard(), iban: z.iban(), currency: z.currencyCode(),
  }
  for (const [name, schema] of Object.entries(formats)) assert.doesNotMatch(text(schema), /"source"/, name)
  assert.deepEqual(shape(z.uuidv4()), { string: { checks: [{ kind: 'uuid', version: 'v4' }] } })
  assert.deepEqual(shape(z.iso.datetime()), { string: { checks: [{ kind: 'datetime' }] } }, 'options that are off are left out')
  assert.deepEqual(shape(z.jwt({ alg: 'HS256' })), { string: { checks: [{ kind: 'jwt', alg: 'HS256' }] } })
  assert.deepEqual(shape(z.email({ pattern: /^x@y$/i })), { string: { checks: [{ kind: 'email', regex: { source: '^x@y$', flags: 'i' } }] } })
  assert.deepEqual(shape(z.string().regex(/^x$/)), { string: { checks: [{ kind: 'regex', regex: { source: '^x$', flags: '' } }] } })
  assert.match(text(z.url({ hostname: /^example\.com$/ })), /example/)
  assert.deepEqual(shape(z.stringFormat('code', /^c$/)), { string: { checks: [{ kind: 'custom_format', format: 'code', regex: { source: '^c$', flags: '' } }] } })
})

test('3 — every member of every zod declaration is one the reader knows: a zod that adds one is noticed here', () => {
  const KNOWN: Record<string, string[]> = {
    object: ['shape', 'catchall'], array: ['element'], union: ['options', 'discriminator', 'inclusive', 'unionFallback'], intersection: ['left', 'right'], tuple: ['items', 'rest'], record: ['keyType', 'valueType', 'partial', 'mode'],
    map: ['keyType', 'valueType'], set: ['valueType'], enum: ['entries'], literal: ['values'], default: ['innerType', 'defaultValue'], prefault: ['innerType', 'defaultValue'], catch: ['innerType', 'catchValue'],
    optional: ['innerType'], nullable: ['innerType'], nonoptional: ['innerType'], readonly: ['innerType'], pipe: ['in', 'out', 'transform', 'reverseTransform'], lazy: ['getter', '_cachedInner'], template_literal: ['parts'], transform: ['transform'], custom: ['fn'],
  }
  const s = z.string()
  const all: Schema[] = [
    object(), object().strict(), object().loose(), z.array(s), z.union([s]), z.xor([s, s]), tagged('t'), z.intersection(object(), object()), z.tuple([s], s), z.record(s, s), z.partialRecord(z.enum(['a']), s), z.looseRecord(s, s), z.map(s, s), z.set(s),
    z.enum(['a']), z.literal('a'), s.default('a'), s.prefault('a'), s.catch('a'), s.optional(), s.exactOptional(), s.nullable(), s.optional().nonoptional(), s.readonly(), s.pipe(s), s.transform((v) => v), z.preprocess((v) => v, s), z.stringbool(),
    z.lazy(() => s), z.templateLiteral(['a']), z.custom(() => true), z.file(), z.nan(), z.never(), z.void(), z.undefined(), z.null(), z.any(), z.unknown(), z.boolean(), z.date(), z.bigint(), z.number(), s,
  ]
  for (const schema of all) {
    const def = (schema as unknown as { _zod: { def: Record<string, unknown> & { type: string } } })._zod.def
    const unknown = Object.keys(def).filter((k) => def[k] !== undefined && !['type', 'check', 'checks', 'error', 'coerce', 'abort', 'when', ...(KNOWN[def.type] ?? [])].includes(k))
    assert.deepEqual(unknown, [], `${def.type}: contract-shape.ts has to read it, or this list to say why not`)
  }
})

// ===== 4 =====

test('4 — the shape and the version of an event move the catalog revision, and no command or query', () => {
  const base = seal()
  const moved = (o: Assembly) => {
    const now = seal(o)
    return Object.keys(base).filter((k) => now[k as keyof typeof now] !== base[k as keyof typeof base])
  }
  assert.deepEqual(moved({ event: z.strictObject({ v: z.number(), extra: z.string().optional() }) }), ['catalog'])
  assert.deepEqual(moved({ eventVersion: 2 }), ['catalog'])
  assert.deepEqual(moved({ eventVersion: 1 }), [], 'no version is version 1')
  assert.deepEqual(kernel.eventContractShape('a.done').version, 1)
  assert.throws(() => kernel.eventContractShape('a.gone'), /Unregistered event type: a\.gone/)
})

const manifestOf = (catalogVersion: string, event: Schema, version?: number): kernel.CatalogReleaseManifest => {
  seal({ event, eventVersion: version })
  const events = kernel.allEventContractTypes().map(kernel.eventContractShape)
  // as it comes back from the file it was committed in
  return JSON.parse(JSON.stringify({ catalogVersion, events, commands: [{ name: 'a.one', version: '1.0.0', revision: commandRevisionOf('a.one'), shape: kernel.commandContractShape(kernel.lookupCommand('a.one')!) }] }))
}

test('4 — the release check finds an event shape that changed under the same version', () => {
  const before = manifestOf('1.0.0', z.strictObject({ v: z.number() }))
  const wider = z.strictObject({ v: z.number(), w: z.string() })
  assert.deepEqual(validateReleaseManifest(before, manifestOf('1.1.0', z.strictObject({ v: z.number() }))), [])
  assert.match(validateReleaseManifest(before, manifestOf('1.1.0', wider)).join('\n'), /^event shape changed without a new event version: a\.done \(version 1 unchanged\)[^\n]*$/)
  assert.deepEqual(validateReleaseManifest(before, manifestOf('1.1.0', wider, 2)), [])
  assert.match(validateReleaseManifest(manifestOf('1.0.0', wider, 2), manifestOf('1.1.0', wider)).join(), /event version went back: a\.done \(2 → 1\)/)
  // neither a description nor a mark changes what is in the ledger; a field may still be called desc
  assert.deepEqual(validateReleaseManifest(before, manifestOf('1.1.0', z.strictObject({ v: kernel.personal(z.number().describe('V')) }).describe('Done'))), [])
  assert.equal(validateReleaseManifest(before, manifestOf('1.1.0', z.strictObject({ v: z.number(), desc: z.string() }))).length, 1)
  assert.deepEqual(kernel.releaseManifestNotes(before, before), [])
})

test('4 — an event may get an optional field under the same version, and nothing else', () => {
  const line = z.strictObject({ sku: z.string() })
  const base = { v: z.number(), lines: z.array(line), at: z.strictObject({ x: z.number() }).optional(), ref: z.union([z.string(), line]) }
  const before = manifestOf('1.0.0', z.strictObject(base))
  const problems = (now: Schema, was = before) => validateReleaseManifest(was, manifestOf('1.1.0', now)).length
  const w = z.string()
  const passes: Array<[string, Schema]> = [
    ['optional', z.strictObject({ ...base, w: w.optional() })],
    ['exactOptional', z.strictObject({ ...base, w: z.exactOptional(w) })],
    ['optional and nullable', z.strictObject({ ...base, w: w.nullish(), w2: w.nullable().optional() })],
    ['several, one of them an object with fields of its own', z.strictObject({ ...base, w: z.strictObject({ must: w, may: w.default('x') }).optional(), desc: w.optional() })],
    ['marked as personal', z.strictObject({ ...base, w: kernel.personal(w).optional() })],
    ['inside a list, an optional object and a union', z.strictObject({ ...base, lines: z.array(line.extend({ n: z.number().optional() })), at: z.strictObject({ x: z.number(), y: z.number().optional() }).optional(), ref: z.union([w, line.extend({ n: z.number().optional() })]) })],
  ]
  for (const [what, now] of passes) assert.equal(problems(now), 0, what)
  const { v, ...less } = base
  const reported: Array<[string, Schema]> = [
    ['a required field', z.strictObject({ ...base, w })],
    ['a field with a default: an old event has no value there, and nothing fills it in on reading', z.strictObject({ ...base, w: w.default('x') })],
    ['the same behind an optional', z.strictObject({ ...base, w: w.default('x').optional() })],
    ['a fallback for whatever is there', z.strictObject({ ...base, w: w.optional().catch('x') })],
    ['a transform that makes something of nothing', z.strictObject({ ...base, w: w.optional().transform((s) => s ?? 'x') })],
    ['optional inside nullable, which the contract tree does not see — turned round it passes', z.strictObject({ ...base, w: w.optional().nullable() })],
    ['a field removed', z.strictObject(less)],
    ['a field renamed to an optional one', z.strictObject({ ...less, value: v.optional() })],
    ['another type', z.strictObject({ ...base, v: w })],
    ['a constraint', z.strictObject({ ...base, v: z.number().min(1) })],
    ['required made optional', z.strictObject({ ...base, v: v.optional() })],
    ['optional made required', z.strictObject({ ...base, at: z.strictObject({ x: z.number() }) })],
    ['required inside a list, beside an optional one', z.strictObject({ ...base, w: w.optional(), lines: z.array(line.extend({ n: z.number() })) })],
    ['no longer strict', z.looseObject(base)],
  ]
  for (const [what, now] of reported) assert.equal(problems(now), 1, what)
  // an open object may hold anything under that name already
  for (const open of [z.looseObject(base), z.strictObject({}).catchall(w)] as z.ZodObject[]) assert.equal(problems(open.extend({ w: z.number().optional() }), manifestOf('1.0.0', open)), 1)
  // what a transform or a pipe makes of its input is not known, so nothing is assumed about it
  const piped = (inner: Schema) => z.strictObject({ p: inner.transform((x) => x) })
  assert.equal(problems(piped(line.extend({ n: w.optional() })), manifestOf('1.0.0', piped(line))), 1)
})

test('4 — a manifest of the scheme before is not compared, and the check says so', () => {
  const now = manifestOf('1.1.0', z.strictObject({ v: z.number() }))
  const command = now.commands![0]
  const old = (entry: object, more: object = {}): kernel.CatalogReleaseManifest => ({ catalogVersion: '1.0.0', commands: [{ name: 'a.one', version: '1.0.0', ...entry }], ...more })
  const otherShape = { kind: 'command', input: { string: { checks: [] } } }
  for (const prev of [old({ revision: 'r1:old', shape: otherShape }), old({ shape: otherShape }), old({ revision: 'r1:old' })]) {
    assert.deepEqual(validateReleaseManifest(prev, now), [])
    const notes = kernel.releaseManifestNotes(prev, now)
    assert.equal(notes.length, 2)
    assert.match(notes[0], /revisions of 1 contracts were not compared: .*r1: → r2:/)
    assert.match(notes[1], /event contracts were not compared: the previous manifest records none/)
  }
  // what does not depend on the scheme is checked as ever
  const gone = validateReleaseManifest(old({ revision: 'r1:old' }), { ...now, commands: [] })
  assert.match(gone.join('\n'), /command removed without a change record: a\.one/)
  assert.match(validateReleaseManifest(old({ revision: 'r1:old' }), { ...now, commands: [{ ...command, version: '1.1.0' }] }).join(), /version moved without a change record/)
  // and within one scheme everything is
  assert.match(validateReleaseManifest(old({ revision: 'r2:old', shape: otherShape }), now).join('\n'), /changed contract without a change record/)
})

// ===== 5 =====

test('5 — a list whose order says nothing does not move a revision by its order', () => {
  const full: Assembly = { assurances: ['aal2', 'aal3'], errors: ['a.first', 'a.second'], rulesOf: 'a.one' }
  const base = seal(full)
  assert.deepEqual(seal({ ...full, roles: ['clerk', 'admin'] }), base, 'allowedRoles of a command and a query')
  assert.deepEqual(seal({ ...full, assurances: ['aal3', 'aal2'] }), base, 'allowedAssurances')
  assert.deepEqual(seal({ ...full, errors: ['a.second', 'a.first'] }), base, 'errors')
  assert.deepEqual(seal({ ...full, tableRoles: ['clerk', 'admin'] }), base, 'roles of a transition rule')
  assert.notDeepEqual(seal({ ...full, roles: ['admin'], tableRoles: ['admin'] }), base, 'a role less is another contract')
})

// ===== 6 =====

test('6 — a revision holds the rules stage 7 applies to the command, whosever they are, and no others', () => {
  const others = seal({ rulesOf: 'a.two', to: { one: '-', two: 'done' } })
  const changed = seal({ rulesOf: 'a.two', to: { one: '-', two: 'gone' } })
  assert.notEqual(changed.one, others.one, 'the rule it runs by leads elsewhere')
  assert.equal(changed.two, others.two, 'a.two declares no transition, so stage 7 asks no rule about it')
  const own = seal({ rulesOf: 'a.one', to: { one: 'done', two: 'done' } })
  assert.equal(seal({ rulesOf: 'a.one', to: { one: 'done', two: 'gone' } }).one, own.one, 'a rule of another command does not apply')
  assert.notEqual(seal({ rulesOf: 'a.one', to: { one: 'gone', two: 'done' } }).one, own.one)
})

// ===== 7 =====

const contractOf = (name: string, revision = commandRevisionOf(name)!) => ({ commandVersion: '1.0.0', commandRevision: revision, protocolVersion: PROTOCOL_VERSION })

test('7 — who may not run a command is told so, and not which contract is current: with a requestKey, without, in a batch', async () => {
  seal({ assurances: ['aal2'] })
  const me = (role: string, more: object = {}): kernel.Identity => ({ userId: `u-${role}`, name: role, role, scopes: [], ...more })
  const strong = { session: { assurance: 'aal2' } }
  const callers: Array<[string, kernel.Identity, string]> = [
    ['role', me('guest', strong), 'gate.role_denied'],
    ['session', me('clerk'), 'gate.assurance_required'],
    ['delegation', me('clerk', { ...strong, act: 'bot', delegation: { id: 'd', scopes: ['a.two'] } }), 'gate.delegation_denied'],
    ['nobody', me('clerk', strong), 'gate.contract_changed'],
  ]
  for (const [what, caller, code] of callers)
    for (const contract of [contractOf('a.one', 'r2:' + '0'.repeat(64)), undefined]) {
      const input = { x: 'v', ...(contract ? { contract } : {}) }
      const expected = code === 'gate.contract_changed' && !contract ? 'gate.contract_required' : code
      const codes = [
        await executeCommand('a.one', input, caller),
        await executeCommand('a.one', { ...input, requestKey: 'k' }, caller),
        await executeCommand('a.one', { ...input, dryRun: true }, caller),
        await executeBatch([{ name: 'a.one', input }], caller),
        await executeBatch([{ name: 'a.one', input }], caller, 'kb'),
      ].map((r) => (r as { code?: string }).code)
      assert.deepEqual(codes, Array(5).fill(expected), `${what}, ${contract ? 'old contract' : 'no contract'}`)
    }
})

test('7 — a target that only the old contract knew where to find is no reason to deny the delegation', async () => {
  kernel.resetKernelForTests()
  kernel.registerStorage(memoryStorage())
  registerAccounts()
  kernel.registerRoles(['clerk'])
  kernel.registerAppPolicy({ authorize: async () => null, delegationCovers: async (scope: string, target: string) => scope === target, scopesFor: async () => [] } as never)
  kernel.registerCommand({ name: 'a.one', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'store', targetOf: (i: { storeId: string }) => i.storeId, version: '1.0.0', input: z.object({ storeId: z.string() }), output: z.null(), execute: async () => ({ events: [], result: null }) })
  const agent: kernel.Identity = { userId: 'u', name: 'n', role: 'clerk', scopes: [], act: 'bot', delegation: { id: 'd', scopes: ['a.one:T1'] } } as never
  const code = async (input: object) => ((await executeCommand('a.one', input, agent)) as { code?: string }).code
  kernel.sealRegistries()
  const old = contractOf('a.one', 'r1:old')
  assert.equal(await code({ store: 'T1', contract: old }), 'gate.contract_changed', 'the field was renamed: read the contract again')
  assert.equal(await code({ storeId: 'T2', contract: old }), 'gate.delegation_denied')
  assert.equal(await code({ store: 'T1', contract: contractOf('a.one') }), 'gate.delegation_denied', 'with the current contract the missing target is what it was')
})

// ===== revisions of the scheme before =====

test('r1 — a revision learned before the upgrade is refused once, and never answered with a list of changes', async () => {
  const release = { catalogVersion: '2.0.0', previousRevisions: ['r1:known', 'r2:known'], changes: [{ name: 'a.two', compatibility: 'compatible' as const, summary: 's' }] }
  const revisions = seal({ release })
  for (const revision of Object.values(revisions)) assert.match(revision, /^r2:[0-9a-f]{64}$/)
  const clerk: kernel.Identity = { userId: 'u', name: 'n', role: 'clerk', scopes: [] }
  assert.match(kernel.viewRevisionOf(clerk), /^r2:/)
  const since = (revision: string) => Object.keys(kernel.catalogChanges({ since: revision }, clerk))
  assert.ok(since('r1:known').includes('fullRefreshRequired'), 'every contract moved, not only the ones in the list')
  assert.ok(since('r2:known').includes('changes'))
  // the digest of before, under the old prefix, is not the current one
  const old = 'r1:' + revisions.one.slice(3)
  const refused = (await executeCommand('a.one', { x: 'v', contract: contractOf('a.one', old) }, clerk)) as { code?: string; recovery?: { action: string } }
  assert.deepEqual([refused.code, refused.recovery?.action], ['gate.contract_changed', 'refresh'])
})
