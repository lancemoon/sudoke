/**
 * The passwords in events, for the time of the migration: which events still hold one, whether it is still read from them, and which accounts they are of. Only at the
 * places the app names, by event type and path, as for dropRetiredContent of the kernel. A hash that is somewhere else (of a PIN, of a file) is nobody's business here.
 *
 * Internal module, except its types.
 */
import { api } from './kernel.js'

const { allEventContractTypes, readDomainEventsAfter, storageOf } = api

/** Where the app's events have, or had, a password hash: `{ fields: { 'user.registered': ['passwordHash'] } }`, the shape in which dropRetiredContent of the kernel takes the fields to
 * drop. Every type and path an event ever had one at. `{ fields: {} }` says that no event has held one */
export interface OldPasswordFields {
  fields: Readonly<Record<string, readonly string[]>>
}

/** One event type of OldPasswordFields */
export interface EventsWithPassword {
  type: string
  /** Events with something at a named path as they are recorded. An empty text is nothing */
  holding: number
  /** Of these: a translation takes it away when they are read, so a rebuild of `users` by this version cannot bring it back */
  hidden: number
}

/** The kernel's spelling of a path */
const PATH = /^[^.[\]]+(?:(?:\[\d*\])*\.[^.[\]]+)*$/

/** A name that is mistyped must not end in "nothing is left" */
export function checkedFields(what: string, old: OldPasswordFields): OldPasswordFields['fields'] {
  const wrong = (why: string) => new Error(`${what}: ${why}. It takes where the app's events have, or had, a password hash: { fields: { 'user.registered': ['passwordHash'] } }, or { fields: {} } if none ever did`)
  const fields: unknown = (old as { fields?: unknown } | undefined)?.fields
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw wrong('the fields are missing')
  const known = allEventContractTypes()
  for (const [type, paths] of Object.entries(fields)) {
    if (!known.includes(type)) throw wrong(`there is no event type '${type}' with a contract`)
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every((path) => typeof path === 'string' && PATH.test(path))) throw wrong(`'${type}' needs a list of one or more paths, such as 'passwordHash' or 'login.hash'`)
  }
  return fields as OldPasswordFields['fields']
}

/** Whether a value has something at a path: `login.hash`, `logins[].hash`, `*.hash` */
function holdsAt(value: unknown, path: string): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) {
    const [, at, rest] = /^\[(\d*)\]\.?(.+)$/s.exec(path) ?? []
    return rest !== undefined && value.some((element, i) => (at === '' || Number(at) === i) && holdsAt(element, rest))
  }
  return Object.entries(value).some(([key, member]) =>
    [key, '*'].some((step) =>
      path === step ? member !== null && member !== '' : path.startsWith(`${step}.`) ? holdsAt(member, path.slice(step.length + 1)) : path.startsWith(`${step}[`) && holdsAt(member, path.slice(step.length)),
    ),
  )
}

/** Every text in a payload, keys included: one of them is the id of the account */
function* textsOf(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object') for (const [key, member] of Object.entries(value)) yield* (yield key, textsOf(member))
}

const PAGE = 500

/** Goes through the events of the named types once. `accounts`: which of these ids does an event name that holds a password? `reading: false` leaves out how the events are read today, and with
 * it `hidden` */
export async function eventsWithPasswords(fields: OldPasswordFields['fields'], accounts: ReadonlySet<string>, { reading = true } = {}): Promise<{ events: EventsWithPassword[]; named: Set<string> }> {
  const types = Object.keys(fields)
  const found = new Map(types.map((type) => [type, { type, holding: 0, hidden: 0 }]))
  const named = new Set<string>()
  const holds = (type: string, payload: unknown) => fields[type].some((path) => holdsAt(payload, path))
  for (let after = 0; types.length > 0; ) {
    const page = await storageOf().domainEventRowsAfter(after, { types, limit: PAGE })
    const holding = page.map((row) => ({ ...row, payload: JSON.parse(row.payload) as unknown })).filter((row) => holds(row.type, row.payload))
    const present = reading && holding.length > 0 ? new Map((await readDomainEventsAfter(after, { types, limit: PAGE })).map((e) => [e.seq, e.payload])) : undefined
    for (const row of holding) {
      const of = found.get(row.type)!
      of.holding++
      if (present && !holds(row.type, present.get(row.seq))) of.hidden++
      if (accounts.size > 0) for (const text of [row.aggregate_id ?? '', ...textsOf(row.payload)]) if (accounts.has(text)) named.add(text)
    }
    if (page.length < PAGE) break
    after = page[page.length - 1].seq
  }
  return { events: [...found.values()], named }
}
