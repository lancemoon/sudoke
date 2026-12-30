/**
 * Kernel work inside `execute` — the few writes the kernel offers a command that are neither an event nor a table of the
 * app. The command asks for one while it executes, so it runs in the command's transaction and under the command's
 * permission, and what was done is written into the success audit of the same command without the command's help. The
 * ledger then knows it, or neither the work nor the record of it happened.
 *
 * Each kind of work is a function of its own that calls `kernelWork`: `pruneAttempts` (attempts.ts), `erasePersonalContent` and
 * `dropRetiredContent` (content-erasure.ts).
 *
 * Internal module: not exported through index.ts.
 */
import { inExecute, workOfExecute } from './hook-mark.js'

/** What the success audit says about one piece of work, under `kernelWork`: its kind and the facts */
export interface KernelWorkEntry {
  kind: string
  [fact: string]: string | number
}

/** The work of one running `execute` */
export interface KernelWork {
  /** The operation of the command: what it writes, and what the work notes on the rows it changes */
  readonly operationId: string
  open: boolean
  readonly asked: Array<Promise<KernelWorkEntry>>
}

/** Runs one `execute` and answers what the kernel did for it. Work the command did not wait for is waited for here: it
 * belongs to this transaction, and its record to this audit. For the same reason a piece of work that failed fails the
 * command, also when the command caught the error. */
export async function withKernelWork<T>(operationId: string, execute: () => T | Promise<T>): Promise<{ out: T; done: KernelWorkEntry[] }> {
  const work: KernelWork = { operationId, open: true, asked: [] }
  let out: T
  try {
    out = await inExecute(work, execute)
  } finally {
    work.open = false // what execute left running may not ask for more
    await Promise.allSettled(work.asked) // also before a rollback: nothing may arrive after it
  }
  return { out, done: await Promise.all(work.asked) }
}

/** Does one piece of work for the running `execute`. Throws everywhere else: in the other hooks, in a projection rule, and
 * outside a command there is no transaction it could belong to, or no audit that would tell of it. Pieces that were asked for side by
 * side run one after the other: two of them may change the same row. */
export function kernelWork<E extends KernelWorkEntry>(what: string, run: (operationId: string) => Promise<E>): Promise<E> {
  const work = workOfExecute()
  if (!work?.open) throw new Error(`${what} works only inside a command's execute, and only until it returns — register a command for it, so that the gate decides who may do it and the ledger tells that it was done`)
  const before = work.asked.at(-1) ?? Promise.resolve()
  const entry = before.then(() => run(work.operationId)) // where the one before failed the command fails, and nothing more is done
  work.asked.push(entry)
  return entry
}
