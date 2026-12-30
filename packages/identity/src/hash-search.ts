/**
 * Where password hashes are that should not be there: in the tables the kernel keeps, and in `users.password`. The vault is not looked at, because it is their place.
 *
 * It goes by the two forms a hash has had (passwords.ts). The older one is `salt:key`; what else looks like it, the revision of a contract
 * (`r2:` and 64 digits), has no salt of that length before the colon.
 *
 * Internal module, except findPasswordHashes and its answer.
 */
import { api } from './kernel.js'
import { isPasswordHash } from './passwords.js'
import { columnsOf, located, onTables } from './tables.js'

const { db, storageOf } = api

const HASH_IN_TEXT = /scrypt\$\d{1,2}\$\d{1,2}\$\d{1,2}\$[0-9a-f]+\$[0-9a-f]+|(?<![0-9a-z:$_-])[0-9a-f]{16,}:[0-9a-f]{64}(?![0-9a-f])/i
/** Whether a text, a payload as JSON for example, holds a hash of either form */
export const holdsPasswordHash = (text: string): boolean => HASH_IN_TEXT.test(text)

/** How many places of one kind are named. It is what one call of the kernel's erasure takes; the count goes on */
const NAMED = 1000
const PAGE = 500

/** Rows that hold a password hash, and which they are: never the hash. `at` names the first 1000 in the form in which dropRetiredContent of the kernel takes a selection */
export interface HashesAt<Place> {
  rows: number
  at: Place[]
}
export interface PasswordHashesFound {
  /** All of them together: 0 when no hash is outside of the vault */
  rows: number
  /** Domain events, by their type and ledger sequence */
  events: Array<{ type: string } & HashesAt<number>>
  /** Audit records, by their ledger sequence. A kernel before 0.15 recorded refusals there too */
  audits: HashesAt<number>
  /** Attempts, by the sequence of their own */
  attempts: HashesAt<number>
  /** What is stored for a resend, by the key of the request */
  storedResults: HashesAt<{ userId: string; act?: string; command: string; requestKey: string }>
  /** Accounts with a hash in `users.password`, by their id */
  users: HashesAt<string>
}

const none = <Place>(): HashesAt<Place> => ({ rows: 0, at: [] })
const add = <Place>(to: HashesAt<Place>, place: Place): void => {
  to.rows++
  if (to.at.length < NAMED) to.at.push(place)
}

/** Every row after row, a page at a time */
async function* pages<Row extends { seq: number }>(read: (after: number, limit: number) => Promise<Row[]>): AsyncGenerator<Row[]> {
  for (let after = 0; ; ) {
    const page = await read(after, PAGE)
    if (page.length > 0) yield page
    if (page.length < PAGE) return
    after = page[page.length - 1].seq
  }
}

/** Looks through the ledger, the attempts, the stored results and `users.password` for password hashes, in both forms there have been. It reads all of it, a
 * page at a time and outside of the write lane, and changes nothing: for a script. Call it with the app assembled, or with its storage registered at least */
export async function findPasswordHashes(): Promise<PasswordHashesFound> {
  const storage = storageOf()
  const [events, audits, attempts] = [new Map<string, HashesAt<number>>(), none<number>(), none<number>()]
  const [storedResults, users]: [PasswordHashesFound['storedResults'], HashesAt<string>] = [none(), none()]
  for await (const page of pages((after, limit) => storage.ledgerRows(after, limit, true)))
    for (const row of page) {
      if (!holdsPasswordHash(row.payload) && !holdsPasswordHash(row.meta ?? '')) continue
      if (row.kind !== 'domain') add(audits, row.seq)
      else add(events.get(row.type) ?? events.set(row.type, none()).get(row.type)!, row.seq)
    }
  if (storage.attemptLog) for await (const page of pages((after, limit) => storage.attemptLog!.rows(after, limit, true))) for (const row of page) if (holdsPasswordHash(row.payload)) add(attempts, row.seq)
  for (let offset = 0; ; offset += PAGE) {
    const rows = (await db
      .prepare(`SELECT subject_id, act, command, request_key, result_json FROM ${kernelTable('idempotency')} ORDER BY subject_id, act, command, request_key LIMIT ${PAGE} OFFSET ${offset}`)
      .all()) as Array<{ subject_id: string; act: string; command: string; request_key: string; result_json: string }>
    for (const r of rows) if (holdsPasswordHash(r.result_json)) add(storedResults, { userId: r.subject_id, ...(r.act ? { act: r.act } : {}), command: r.command, requestKey: r.request_key })
    if (rows.length < PAGE) break
  }
  if ((await columnsOf('users')).has('password'))
    for (const r of (await onTables(() => db.prepare(`SELECT id, password FROM ${located('users')} WHERE password <> '' ORDER BY id`).all())) as Array<{ id: string; password: string }>) if (isPasswordHash(r.password)) add(users, r.id)
  const byType = [...events].sort(([a], [b]) => (a < b ? -1 : 1)).map(([type, found]) => ({ type, ...found }))
  return { rows: [...byType, audits, attempts, storedResults, users].reduce((sum, { rows }) => sum + rows, 0), events: byType, audits, attempts, storedResults, users }
}
const kernelTable = (name: string): string => {
  const { kernelSchema } = storageOf()
  return kernelSchema === undefined ? name : `"${kernelSchema.replace(/"/g, '""')}".${name}`
}
