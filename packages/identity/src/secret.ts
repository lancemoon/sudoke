/**
 * The secret the tokens are signed with: a value the app has at its assembly, or a function that is asked for it at the first use, where the platform hands it out
 * later (with a request, on Workers).
 *
 * A function that has no good answer is a defect of the deployment, and nobody's wrong password. So it is a refusal of its own, for every use alike, and the operator learns on the
 * standard error what is missing. Neither has the value, nor the text of an error the function threw: that may quote what it was given.
 *
 * Internal module, except the type of the option.
 */
import { api } from './kernel.js'

const { GateError } = api

/** What HS256 asks of its key (RFC 7518, 3.2): as many bytes as the signature has */
const SECRET_BYTES = 32
export const isShort = (key: Uint8Array): boolean => key.length < SECRET_BYTES
export const SHORT_SECRET = {
  code: 'identity.short_secret',
  hint: `The secret that tokens are signed with is shorter than ${SECRET_BYTES} bytes. Whoever has one token can try secrets against it, and one that is found signs in as anybody. Set a random one, for example the output of: openssl rand -hex 32 — everybody signs in again after the change, and tokens of agents have to be issued anew`,
}

export type TokenSecret = string | Uint8Array | (() => string | Uint8Array)

const bytesOf = (value: unknown): unknown => (typeof value === 'string' ? new TextEncoder().encode(value) : value)

/** What registerIdentity was given, as the question for the key. A value is judged here, a function is not called yet */
export function tokenKey(secret: TokenSecret): () => Uint8Array {
  if (typeof secret === 'function') {
    if ((secret as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === 'AsyncFunction') throw new Error('registerIdentity: secret is an async function, and a promise is no secret — wait for the value where the app gets it, and let the function answer what is there')
    return askedAtFirstUse(secret)
  }
  const key = bytesOf(secret)
  if (!(key instanceof Uint8Array) || key.length === 0) throw new Error('registerIdentity: secret is missing or empty — tokens signed with nothing could be made by anybody')
  return () => key
}

/** An answer is kept once it is good. Until then every use asks again */
function askedAtFirstUse(ask: () => unknown): () => Uint8Array {
  let kept: Uint8Array | undefined
  const told = new Map<string, number>()
  return () => {
    if (kept) return kept
    const answer = answerOf(ask)
    if (typeof answer === 'string') {
      tellUnavailable(told, answer)
      throw new GateError(8, 'execute', 'This app has no secret to sign or check tokens with, so nobody can be identified — nothing was run. The operator finds what is missing on the standard error', { code: 'gate.execution_failed' })
    }
    if (isShort(answer)) console.error(JSON.stringify({ ...SHORT_SECRET, ts: new Date().toISOString() }))
    return (kept = answer)
  }
}

/** The key, or in words what is wrong with the answer */
function answerOf(ask: () => unknown): Uint8Array | string {
  let answer: unknown
  try {
    answer = ask()
  } catch (err) {
    return `it threw (${err instanceof Error ? err.constructor.name : typeof err})`
  }
  if (answer === undefined || answer === null) return 'it answered nothing'
  if (typeof (answer as { then?: unknown }).then === 'function') {
    Promise.resolve(answer).catch(() => {}) // nobody waits for it, and it must not end the process
    return 'it answered a promise, which is no secret: wait for the value where the app gets it'
  }
  const key = bytesOf(answer)
  if (!(key instanceof Uint8Array)) return 'what it answered is neither text nor bytes'
  return key.length > 0 ? key : 'what it answered is empty'
}

/** Every request meets the defect until somebody acts, so the line comes back once in this time for each cause */
const SAID_AGAIN_MS = 60_000
function tellUnavailable(told: Map<string, number>, why: string): void {
  const [now, last] = [performance.now(), told.get(why)]
  if (last !== undefined && now - last < SAID_AGAIN_MS) return
  told.set(why, now)
  console.error(JSON.stringify({ code: 'identity.secret_unavailable', hint: `The secret for the tokens could not be had from the function given to registerIdentity ({ secret }): ${why}. Until it answers the value, nobody can log in and no token is accepted. See that the secret is set for this deployment, and that the function is not used before the value is there`, ts: new Date().toISOString() }))
}
