/**
 * The refusal observer — the one place where an app reacts to a refusal: it counts wrong codes, locks a door, raises an
 * alarm. It is told of every refusal of the gate (a command, a batch, an undo), after the attempt was recorded. A refused
 * query leaves no record and is not told.
 *
 * It is told also when the record could not be written: whoever counts failed attempts must not miss those that arrive
 * while the disk is full or a long write is open.
 *
 * The answer is decided before it is called and stays what it is. The kernel waits for the observer before it answers,
 * because some platforms stop a process that has answered, but no longer than `refusalObserverTimeoutMs`. An observer that
 * throws or takes longer leaves one line on the standard error, which holds, like audit.write_failed, no input and no text
 * of the error.
 *
 * Internal module: the registration is exported through index.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ExecutionRefusal } from './gate-results.js'
import { refusalObserverTimeoutMs } from './options.js'
import { assertOpenFor, assertUnset, defaultKernelState, frozenCopyOf } from './state.js'
import { checkedHook } from './table-check.js'
import type { Identity } from './types.js'

/** What the observer is told about one refusal */
export interface ObservedRefusal {
  /** The name the request came under: a command, registered or not, 'batch' or 'undo' */
  readonly command: string
  /** What the caller is answered. The reason of a batch says which item it was, and `index` too */
  readonly refusal: Readonly<ExecutionRefusal>
  /** The input as the record holds it: what the command's contract declares, without secret fields. Undefined for a command that
   * does not exist, whose input is not kept (`inputNotKept`) */
  readonly input: unknown
  /** The places of the input the contract says nothing about, by name only. In a batch they are on the item */
  readonly undeclaredFields?: readonly string[]
  readonly inputNotKept?: 'no_contract'
  readonly identity: Identity
}
export type RefusalObserver = (refusal: ObservedRefusal) => void | Promise<void>

/** Registers the app's refusal observer — one per assembly. It is a hook: `db` only reads in it, and it writes through
 * `outsideLedger(table)`. It may execute a command; a refusal it causes that way is recorded and not told to it. */
export function registerRefusalObserver(observer: RefusalObserver): void {
  assertOpenFor(defaultKernelState, 'registerRefusalObserver')
  assertUnset(defaultKernelState.refusalObserver, 'registerRefusalObserver')
  if (typeof observer !== 'function') throw new Error('registerRefusalObserver takes a function')
  defaultKernelState.refusalObserver = observer
}

/** Set in the code of an observer: a refusal in there is not told, or one that executes a refused command would never end */
const observing = new AsyncLocalStorage<true>()
const TIMED_OUT = Symbol('timed out')

/** Tells the observer, if there is one. Never throws. `about` is asked only then */
export async function tellObserver(about: () => ObservedRefusal): Promise<void> {
  const { refusalObserver } = defaultKernelState
  if (!refusalObserver || observing.getStore()) return
  const { command, refusal, identity, ...sent } = about()
  const told: ObservedRefusal = { command, refusal: frozenCopyOf({ ...refusal }), ...sent, identity: frozenCopyOf({ ...identity }) }
  const limitMs = refusalObserverTimeoutMs()
  let timer: NodeJS.Timeout | undefined
  try {
    const late = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), limitMs)))
    const heard = observing.run(true, async () => checkedHook(async () => refusalObserver(told)))
    if ((await Promise.race([heard, late])) === TIMED_OUT) complain('refusal_observer.timed_out', command, { limitMs })
  } catch (err) {
    complain('refusal_observer.failed', command, { errorClass: err instanceof Error ? err.constructor.name : typeof err })
  } finally {
    clearTimeout(timer)
  }
}

const complain = (code: string, command: string, facts: Record<string, unknown>): void =>
  console.error(JSON.stringify({ code, command, ...facts, ts: new Date().toISOString() }))
