/**
 * Attempts that did not succeed — refusals, dry runs and redeliveries. Each leaves one record in a table of its own
 * beside the ledger (`StoragePort.attemptLog`), so that recording one waits for no other write and takes no number of the
 * ledger. They are not history the app is rebuilt from: old ones may be deleted, if the app decides so.
 *
 * What a record says is put together in gate-audit.ts; here is how it is written, read and pruned.
 *
 * Internal module: the read and the pruning are exported through index.ts, the append is the gate's.
 */
import { kernelWork } from './kernel-work.js'
import { maskSecrets, pageOf, parsePayload, type PageOptions } from './ledger.js'
import { malformedOption } from './request-options.js'
import { storageOf, type AttemptLogCapability } from './storage.js'
import { kernelWrote } from './table-check.js'

const RESULTS = ['refused', 'dry-run', 'replay'] as const
/** How an attempt ended that wrote nothing: it was refused, it only asked, or it was answered with a stored result */
export type AttemptResult = (typeof RESULTS)[number]

/** What the seal has against the storage engine */
export function attemptLogErrors(log: Partial<AttemptLogCapability> | undefined): string[] {
  if (typeof log?.append === 'function' && typeof log.rows === 'function' && typeof log.deleteBefore === 'function') return []
  return [
    'the registered storage engine has no place for attempts that did not succeed (StoragePort.attemptLog), and the kernel no longer writes them into the ledger — install @sudoke/infra-sqlite or @sudoke/infra-postgres 0.12 or later. What else changes: https://unpkg.com/@sudoke/kernel/docs/upgrading.md',
  ]
}

/** A command's name as it is stored and looked for. It comes from the caller where the command does not exist, and Postgres
 * stores no text with a NUL in it */
const storedName = (command: string): string => String(command).replaceAll('\0', '\uFFFD')

/** Records one attempt — the gate's, through gate-audit.ts. `ts` is the time of the attempt, whenever it is written */
export async function appendAttempt(ts: string, result: AttemptResult, command: string, payload: string): Promise<void> {
  kernelWrote('attempts')
  await storageOf().attemptLog!.append({ ts, result, command: storedName(command), payload })
}

/** One attempt as the kernel read path returns it — payload parsed and masked (secret fields removed) */
export interface AttemptReadRow {
  /** The number of the record in its own sequence — not one of the ledger's */
  seq: number
  ts: string
  result: AttemptResult
  /** The name the request came under: a command, registered or not, 'batch' or 'undo' */
  command: string
  /** The record: subject, masked input and, for a refusal, stage, reason, code and recovery — the shape of a success audit
   * in the ledger. After an erasure input, name and reason are null, and `contentErased` says so */
  payload: unknown
}

/**
 * The attempts that did not succeed, for a screen: refusals, dry runs and redeliveries. The successes are in the ledger
 * (`readLedger({ kind: 'audit' })`), and so are attempts of all kinds that a kernel before 0.15 recorded.
 *
 * The options are those of readLedger with sequences of this table, and `result` and `command` keep only the rows that
 * match, before the limit is counted. Payloads leave without secret fields. Who may see which row is for the caller to
 * decide, as with readLedger.
 *
 * `after` is a place to go on from in a list. It is no subscription: where attempts are recorded side by side (Postgres), a
 * lower number can appear after a higher one.
 */
export async function readAttempts(opts: PageOptions & { result?: AttemptResult; command?: string } = {}): Promise<AttemptReadRow[]> {
  const { after, before, limit, ascending } = pageOf(opts, 'an attempt sequence (an integer)')
  const { result, command } = opts
  if (result != null && !RESULTS.includes(result)) throw malformedOption('result', RESULTS.map((r) => `'${r}'`).join(' or '), result)
  if (command != null && typeof command !== 'string') throw malformedOption('command', 'a command name', command)
  const rows = await storageOf().attemptLog!.rows(after, limit, ascending, {
    ...(before !== undefined ? { before } : {}),
    ...(result != null ? { result } : {}),
    ...(command != null ? { command: storedName(command) } : {}),
  })
  return rows.map((row) => ({ ...row, result: row.result as AttemptResult, payload: maskSecrets(parsePayload(row.payload)) }))
}

/** An ISO-8601 moment: date, time and zone. Without a zone it would mean another moment on every machine */
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
function momentOf(before: unknown): string {
  const time = typeof before === 'string' && MOMENT.test(before) ? Date.parse(before) : Number.NaN
  if (Number.isNaN(time)) throw new Error("pruneAttempts: `before` must be an ISO-8601 time with its zone, e.g. new Date(…).toISOString() — nothing was deleted")
  return new Date(time).toISOString()
}

/**
 * Deletes the attempts recorded before a moment, for good, and answers how many. Only inside a command's `execute`: the
 * app registers the command and says who runs it, how often, and how long records are kept. Without such a command every
 * attempt is kept.
 *
 * The deletion is part of the command. It is undone when the command is refused after it, and the success audit carries
 * `kernelWork: [{ kind: 'attempts.pruned', before, count }]`, so the ledger tells what is no longer there. Rows of
 * the ledger cannot be deleted; what can be erased from them is content (content-erasure.ts).
 */
export async function pruneAttempts(opts: { before: string }): Promise<number> {
  const { count } = await kernelWork('pruneAttempts', async () => {
    const before = momentOf(opts?.before)
    kernelWrote('attempts')
    return { kind: 'attempts.pruned', before, count: await storageOf().attemptLog!.deleteBefore(before) }
  })
  return count
}
