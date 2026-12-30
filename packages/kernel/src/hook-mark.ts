/**
 * The mark on running hooks — how `db` knows whether it is being used by code that judges or executes a request. Such
 * code reads. What it wants changed it returns as an event, which a projection rule applies, or it writes to a table
 * outside the ledger through `outsideLedger` (storage.ts), where the intent is in plain sight.
 *
 * The entry points put the mark on (gate.ts · queries.ts · undo.ts, through atEntry of table-check.ts), once for everything they run: a hook that is added
 * later is marked without anyone remembering it. It is lifted around the one thing the kernel runs on the way that is
 * no hook, a projection rule. Around `execute` it says so, for the work only `execute` may ask of the kernel
 * (kernel-work.ts). The mark belongs to the async context, not to the
 * moment: code of the app that runs beside a request is not marked, and work a hook started without waiting for it is.
 *
 * It does not read SQL. A `get` or `all` whose statement writes (INSERT … RETURNING) passes here, and is found by the
 * table check (table-check.ts), which asks the engine what changed.
 *
 * Every refused write leaves one JSON line on the standard error, written here, where the write is refused: a hook may
 * catch the refusal, and then nothing else says that its write is missing. The mark carries what is running for it.
 *
 * An event translation (event-translations.ts) has a mark of its own, and a stricter one: it is a function of the payload, so
 * every use of a handle is refused there, reads included.
 *
 * Internal module: not exported through index.ts.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { framesOf } from './incidents.js'
import type { KernelWork } from './kernel-work.js'
import { GateError } from './types.js'

/** What a request runs, in the words of the incident lines: a command, a query, or an entry of undo ('undo.preview') */
export type Running = { command: string } | { query: string }

/** Present while hooks run: what they belong to, the stage a refusal is answered at, and in `execute` its kernel work */
const mark = new AsyncLocalStorage<{ running: Running; stage: number; work?: KernelWork } | undefined>()

const DIRECT_WRITE = 'gate.direct_write'
/** What the table check answers with */
export const UNDECLARED_WRITE = 'gate.undeclared_write'

/** Runs one request, or one item of a batch: everything in it counts as hooks, at stage 8 unless atStage says otherwise */
export const asHooks = <T>(running: Running, run: () => T): T => mark.run({ running, stage: 8 }, run)

/** Names the stage of one kind of hook. Outside a request it changes nothing: an app may call its own policy */
export const atStage = <T>(stage: number, run: () => T): T => {
  const at = mark.getStore()
  return at ? mark.run({ ...at, stage }, run) : run()
}

/** Marks the code of one `execute` within its request. A command that execute asks for in turn gets a mark of its own */
export const inExecute = <T>(work: KernelWork, run: () => T): T => {
  const at = mark.getStore()
  return at ? mark.run({ ...at, work }, run) : run()
}
export const workOfExecute = (): KernelWork | undefined => mark.getStore()?.work

/** What is running and at which stage, where hooks run — nothing elsewhere */
export const hookRunning = (): { name: string; stage: number } | undefined => {
  const at = mark.getStore()
  return at && { name: 'command' in at.running ? at.running.command : at.running.query, stage: at.stage }
}

/** Lifts the mark for what the kernel runs during a request and is not a hook */
export const notAsHook = <T>(run: () => T): T => mark.run(undefined, run)

/** Refuses a write through `db` where hooks run. It throws at once instead of answering a rejected promise: a hook that
 * cannot wait (targetOf), or forgot to, is stopped as well. `asked` is the function the hook called: the frames in the
 * line start at its caller. Like an incident's line it holds no text: not the statement, no values */
export function assertMayWrite(asked: (...args: never[]) => unknown): void {
  const at = mark.getStore()
  if (!at) return
  const site = new Error()
  Error.captureStackTrace(site, asked)
  console.error(JSON.stringify({ code: DIRECT_WRITE, ...at.running, stage: at.stage, at: framesOf(site), ts: new Date().toISOString() }))
  throw new GateError(
    at.stage,
    'execute',
    'A hook tried to write through db — hooks only read. Return an event and let its projection rule change the read table, or write to a table outside the ledger through outsideLedger(table) (defect in the hook)',
    { code: DIRECT_WRITE },
  )
}

/** That refusal or the table check's, where the kernel catches what a hook throws and would make something else of it */
export const isForbiddenWrite = (err: unknown): boolean => err instanceof GateError && (err.code === DIRECT_WRITE || err.code === UNDECLARED_WRITE)

// ===== event translations =====

/** Present while a translation runs. It keeps the refusal, so that a translation which caught it fails all the same */
const translating = new AsyncLocalStorage<{ refused?: Error }>()
/** `error.code` of that refusal */
export const HANDLE_USED = 'EVENT_TRANSLATION_USED_HANDLE'

/** Runs one step of a translation */
export function inTranslation<T>(step: () => T): T {
  const at: { refused?: Error } = {}
  const answer = translating.run(at, step)
  if (at.refused) throw at.refused
  return answer
}

/** Refuses every use of the storage inside a translation. A plain error: the read it belongs to fails, and what becomes of
 * that is decided where the read was asked for. `asked` as in assertMayWrite */
export function assertNotTranslating(asked: (...args: never[]) => unknown): void {
  const at = translating.getStore()
  if (!at) return
  if (!at.refused) {
    at.refused = Object.assign(new Error('it asked the database — a translation is a function of the payload alone, or an old event would read differently from one day to the next'), { code: HANDLE_USED })
    Error.captureStackTrace(at.refused, asked)
  }
  throw at.refused
}
