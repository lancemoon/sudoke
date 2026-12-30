/**
 * A database that is not prepared for this version — code that was deployed before the schema step, or a schema the storage
 * engine could not bring up to date. The engine finds out when it is first used, and until somebody acts every request
 * ends here. So it is neither an unexpected error nor a state of the moment: the caller gets a code of its own and a fixed
 * sentence that says nothing about the database, and the operator the engine's whole diagnosis on the standard error.
 *
 * The engine says it as an error with `code: 'STORAGE_NOT_PREPARED'` (storage.ts, capability 6). Its text is written for the operator, so
 * unlike the text of an unexpected error (incidents.ts) it is printed. Here is the one place where it becomes a refusal; a
 * read with no refusal shape (readLedger, a rebuild) throws the engine's error as it is.
 *
 * Internal module: not exported through index.ts.
 */
import { withCause } from './incidents.js'
import { defaultKernelState } from './state.js'
import { GateError } from './types.js'

const NOT_PREPARED = 'gate.storage_not_prepared'
/** The outage lasts and every request meets it: the line comes back once in this time, so that it neither floods the log nor
 * stays far above its end */
const SAID_AGAIN_MS = 60_000

/** The port's word for a store without the kernel's tables as this version needs them */
export const storageWasNotPrepared = (err: unknown): err is Error => err instanceof Error && (err as { code?: unknown }).code === 'STORAGE_NOT_PREPARED'

/** Tells the operator, once a minute at most for one diagnosis */
export function tellNotPrepared(err: Error): void {
  const told = defaultKernelState.notPreparedTold
  const now = performance.now()
  if (told?.hint === err.message && now - told.at < SAID_AGAIN_MS) return
  defaultKernelState.notPreparedTold = { hint: err.message, at: now }
  console.error(JSON.stringify({ code: NOT_PREPARED, hint: err.message, ts: new Date().toISOString() }))
}

/** The refusal of a request that met it, with the operator told — nothing when `err` is something else */
export function notPreparedRefusal(err: unknown): GateError | undefined {
  if (!storageWasNotPrepared(err)) return undefined
  tellNotPrepared(err)
  return withCause(new GateError(8, 'execute', 'The database is not prepared for this version of the app — nothing was run. The operator finds what is missing on the standard error', { code: NOT_PREPARED }), err)
}
