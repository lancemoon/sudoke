/**
 * Unexpected errors — what the kernel does with something thrown that is not a stated refusal. Its text belongs to
 * whoever wrote the code that threw: a driver puts connection strings, addresses and row values into it. The caller
 * may be an agent and an audit row is kept for good, so neither gets the text. Both get a fixed sentence and an
 * incident number, and the standard error gets one JSON line under the same number.
 *
 * The line keeps the discipline of the audit.write_failed line: the error's class, its short machine code and the
 * place it was thrown at, never its text — logs travel further than the process does. The original stays reachable
 * for code in the same process, as the non-enumerable `cause` of the refusal: an app that wants the text in its own
 * log writes it there, knowing where that log goes.
 *
 * Internal module: not exported through index.ts.
 */
import { randomBytes } from 'node:crypto'

const FRAMES_SHOWN = 5
/** What a driver's or the system's error code looks like (ECONNREFUSED, 23505) — anything longer or freer may be text */
const MACHINE_CODE = /^[A-Z0-9_]{2,40}$/

/** A thrown value may be anything, a proxy or an object with a throwing getter included */
const read = <T>(get: () => T): T | undefined => {
  try {
    return get()
  } catch {
    return undefined
  }
}

/** The stack without its message: the frames only, and only after the message was cut out — a message may hold lines
 * that look like frames */
export function framesOf(err: unknown): string[] {
  const stack = read(() => (err as Error).stack)
  const message = read(() => (err as Error).message)
  if (typeof stack !== 'string' || typeof message !== 'string') return []
  const at = message ? stack.indexOf(message) : 0
  if (at < 0) return [] // the message was changed after the stack was taken: what is text and what is not cannot be told
  return stack
    .slice(at + message.length)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '))
    .slice(0, FRAMES_SHOWN)
}

/** Records one unexpected error on the standard error (stdout belongs to an MCP server over stdio) and answers the
 * number that response, audit row and line share. `refusal` is the code the caller gets. */
export function recordIncident(err: unknown, about: { refusal: string; stage: number; command?: string; query?: string }): string {
  const incident = 'inc_' + randomBytes(9).toString('base64url')
  const errorCode = read(() => (err as { code?: unknown }).code)
  console.error(
    JSON.stringify({
      code: 'error.unclassified',
      incident,
      ...about,
      errorClass: read(() => (err instanceof Error ? err.constructor.name : typeof err)) ?? 'unknown',
      ...(typeof errorCode === 'string' && MACHINE_CODE.test(errorCode) ? { errorCode } : {}),
      at: framesOf(err),
      ts: new Date().toISOString(),
    }),
  )
  return incident
}

/** Attaches the original where code can read it and no serializer, spread or audit row will find it */
export const withCause = <T extends object>(target: T, cause: unknown): T =>
  Object.defineProperty(target, 'cause', { value: cause, enumerable: false, writable: true, configurable: true })
