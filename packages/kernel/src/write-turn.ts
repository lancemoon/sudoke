/**
 * Taking a turn to write — every write of the database stands in one line, and the storage gives up on a turn that
 * does not come within its limit (storage.ts, capability 1). Here that becomes the answer the caller gets:
 * `gate.busy`, nothing was run, send it again. It is a state of the moment, not an unexpected error.
 *
 * And what a transaction must not take with it when it is rolled back: the record of a refusal inside it (a command that
 * `execute` asked for). Where the engine has one writer that record is part of the open transaction, because there is no line to wait
 * in from there. The kernel remembers it, and writes it again when the transaction is gone (keepingAttempts).
 *
 * And how long a write had its turn (LaneTime): everybody else who writes waits for that long.
 *
 * Internal module: not exported through index.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { storageOf } from './storage.js'
import { GateError } from './types.js'

/** The port's word for a write whose turn did not come */
export const storageWasBusy = (err: unknown): boolean => err instanceof Error && (err as { code?: unknown }).code === 'STORAGE_BUSY'

/** How long one request holds the write lane, for its record. The clock starts when the turn has come, so waiting for it does not count,
 * and stops when the transaction is over. A success is recorded inside its transaction: what it says is the time until then, without
 * the commit. */
export class LaneTime {
  #since: number | undefined
  #held: number | undefined
  begin(): void {
    this.#since = performance.now()
  }
  end(): void {
    if (this.#since !== undefined) this.#held = performance.now() - this.#since
  }
  /** The member of a record: whole milliseconds, and nothing for a request that never had its turn */
  recorded(): { laneMs?: number } {
    return this.#since === undefined ? {} : { laneMs: Math.round(this.#held ?? performance.now() - this.#since) }
  }
}

/** The write transaction of the gate */
export async function inWriteTurn<T>(lane: LaneTime, run: () => Promise<T>): Promise<T> {
  try {
    return await keepingAttempts(async () => {
      try {
        return await storageOf().immediate(() => {
          lane.begin()
          return run()
        })
      } finally {
        lane.end()
      }
    })
  } catch (err) {
    if (!storageWasBusy(err)) throw err
    throw new GateError(8, 'execute', 'Other writes kept the line busy, and the turn of this one did not come in time — nothing was run. Send the same request again in a moment', { code: 'gate.busy' })
  }
}

/** Whether a write ended because its turn never came. Nobody then looks for a stored result of a concurrent run: nothing
 * of this one ran, and on an engine whose reads share the line the look would only wait in it again. The retry
 * the caller is asked for finds the result, if there is one. */
export const turnNeverCame = (err: unknown): err is GateError => err instanceof GateError && err.code === 'gate.busy'

/** The open transaction of the kernel, with the writing of each record that would be lost with it */
const transaction = new AsyncLocalStorage<{ open: boolean; readonly again: Array<() => Promise<void>> }>()

/** Runs one transaction. If it fails, the records that went with it are written again, in their order, before the error goes on. A
 * transaction inside another one is part of that, and so are its records. */
export async function keepingAttempts<T>(transact: () => Promise<T>): Promise<T> {
  if (transaction.getStore()?.open) return transact()
  const at = { open: true, again: [] as Array<() => Promise<void>> }
  try {
    return await transaction.run(at, transact)
  } catch (err) {
    at.open = false
    for (const write of at.again) await write()
    throw err
  } finally {
    at.open = false
  }
}

/** Said after a record was written as a part of the open transaction, if there is one, or could not be because that transaction is going to
 * be rolled back. Answers whether there is one. `again` must not throw */
export function writeAgainIfRolledBack(again: () => Promise<void>): boolean {
  const at = transaction.getStore()
  if (!at?.open || storageOf().attemptLog!.outsideWriteLane) return false
  at.again.push(again)
  return true
}
