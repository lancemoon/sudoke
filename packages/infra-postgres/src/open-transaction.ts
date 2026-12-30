import type postgres from 'postgres'
import { within } from './within.js'

/** What this package needs of a connection or of the pool: to send one text with its parameters */
export interface Client {
  unsafe(text: string, args?: readonly unknown[]): PromiseLike<unknown>
}

/** The limit on idling that is in force in a transaction, whoever set it */
export interface IdleLimit {
  /** 0 for none */
  readonly ms: number
  /** What the caller is told when it ended the transaction */
  readonly error: (cause: unknown) => Error
}

const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? '')
/** The driver's and the system's names for a connection that is gone, and the server's for ending one: idle_in_transaction_session_timeout (25P03),
 * the connection exceptions (08), a shutdown or an administrator (57P) */
const LOST_CODES = /^(CONNECTION_|ECONN|EPIPE|ETIMEDOUT|25P03|08|57P)/
const SERVER_SAID_IDLE = '25P03'
/** The word of the server on how bad an error is. Nothing on an error of the driver or the system */
const severityOf = (err: unknown): string | undefined => {
  const { severity, severity_local } = (err ?? {}) as { severity?: string; severity_local?: string }
  return severity ?? severity_local
}
const endsTheSession = (err: unknown): boolean => /^(FATAL|PANIC)$/.test(severityOf(err) ?? '')
/** Whether an error says that the connection is gone. The code alone does not: a function may raise a 08000, and a protocol error (08P01) is one too. The server
 * answers those as an ordinary ERROR, and goes on */
const connectionLost = (err: unknown): boolean => LOST_CODES.test(codeOf(err)) && (severityOf(err) === undefined || endsTheSession(err))

/** How long the driver may take to notice that a connection is gone after a statement on it failed */
const NOTICE_MS = 1000

/** What the server says as it ends a session that was in use. (57P03 is not one of them: a server that is starting) */
const LAST_WORDS = /^(25P0[34]|08|57P0[1245])/

/** One request to the pool, and whether anything of it has begun. Where that cannot be told the answer is yes */
interface Asked<T> {
  answer: PromiseLike<T>
  begun: () => boolean
}

/**
 * Asks something of the pool, and again where the answer was meant for somebody else: the driver keeps what the server said when it ended a session, if a statement
 * ran then, and rejects with it the first thing that is asked of the NEXT session in its place — before it is sent. Each connection of the pool can hold one such answer.
 *
 * **Nothing that has begun is asked again**, whatever the error says: `begun` decides, not a conclusion from the driver's ways. What has begun may have run.
 */
async function askPool<T>(pool: postgres.Sql, ask: () => Asked<T>): Promise<T> {
  for (let left = pool.options.max; ; left--) {
    const { answer, begun } = ask()
    try {
      return await answer
    } catch (err) {
      if (left <= 0 || begun() || !endsTheSession(err) || !LAST_WORDS.test(codeOf(err))) throw err
    }
  }
}

/** The pool for single statements. The driver notes on a statement which session it is handed to (`state`, null until then) just before it writes it to the
 * socket, so one without that note was never sent, and asking again is safe. A driver without the note makes every statement count as begun */
export const poolClient = (pool: postgres.Sql): Client => ({
  unsafe: (text, args = []) =>
    askPool<unknown>(pool, () => {
      const statement = pool.unsafe(text, args as never[])
      return { answer: statement, begun: () => (statement as unknown as { state?: unknown }).state !== null }
    }),
})

/**
 * Runs `fn` in a transaction on a connection of its own. **Every transaction of this package is opened here**, however short it is: the connection may be gone at any
 * moment, and the driver leaves it to its caller to send nothing more then (OpenTransaction). `fn` is entered once at most: it may be the code of an app, and
 * what that sent elsewhere is not taken back.
 */
export async function inTransaction<T>(pool: postgres.Sql, mode: string, fn: (tx: OpenTransaction) => Promise<T>): Promise<T> {
  let current: OpenTransaction | undefined
  try {
    return await askPool(pool, () => ({
      answer: pool.begin(mode, (tx) => (current = new OpenTransaction(tx as unknown as Client)).run(fn)) as Promise<T>,
      begun: () => current !== undefined,
    }))
  } catch (err) {
    throw current ? current.ended(err) : err
  }
}

/**
 * One transaction, seen from the adapter — because the connection can be gone before the code of the transaction is
 * done. The server ends a session that idles in a transaction, on purpose here; a restart or a network does the same.
 * Three things have to be right then, and the driver leaves all of them to its caller:
 *
 * - The code still runs, and asks for more. Nothing of that may reach the pool, where it would be committed by itself, nor the lost connection,
 *   which may serve somebody else by then. Every statement of the code goes through `client`, and that refuses from then on.
 * - The driver sends a COMMIT or a ROLLBACK when the code is done, and on a connection that is gone this throws where nobody can catch it.
 *   So the code of a lost transaction is never reported as done (`run`).
 * - Why it was lost. The server says so on its way out, but the driver hears it only while a statement runs, and an idle session has none. What tells is
 *   the time: how long nothing had been asked when the connection went, against the limit that is in force.
 */
export class OpenTransaction {
  /** Its code still runs, and its statements belong here */
  open = true
  readonly client: Client
  /** Known when the server has said it */
  idleLimit: IdleLimit | undefined
  /** Why there is no transaction any more, while its code may still run */
  #lost: unknown
  /** What its code threw by itself. A hook that calls another service has connections of its own to lose */
  #thrown: unknown
  #running = 0
  /** Since when nothing has been asked, by the monotonic clock; while something runs, how long nothing had been before */
  #quietSince = performance.now()
  #quietBefore = 0
  readonly #connectionGone: Promise<void>
  #gone = false
  #tellGone!: () => void

  constructor(tx: Client) {
    this.#connectionGone = new Promise((resolve) => (this.#tellGone = resolve))
    this.client = { unsafe: (text, args = []) => this.#send(tx, text, args) }
  }

  async #send(tx: Client, text: string, args: readonly unknown[]): Promise<unknown> {
    this.assertNotLost()
    if (this.#running++ === 0) this.#quietBefore = performance.now() - this.#quietSince
    try {
      return await tx.unsafe(text, args)
    } catch (err) {
      if (!connectionLost(err)) throw err
      this.#lost ??= this.#reasonOf(err)
      throw this.#lost
    } finally {
      if (--this.#running === 0) this.#quietSince = performance.now()
    }
  }

  /** For whatever the code of a transaction asks of the adapter */
  assertNotLost(): void {
    if (this.#lost !== undefined) throw this.#lost
  }

  /** The error the server's own word or the clock stands for. The server counts from the moment it has answered, so by the clock here a little may be missing */
  #reasonOf(err: unknown): unknown {
    if (!this.idleLimit) return err
    const { ms, error } = this.idleLimit
    const quiet = this.#running > 0 ? this.#quietBefore : performance.now() - this.#quietSince
    const byTheClock = ms > 0 && quiet >= ms - Math.min(1000, ms / 5)
    return codeOf(err) === SERVER_SAID_IDLE || byTheClock ? error(err) : err
  }

  /** Runs the code of the transaction. If the connection went meanwhile, this never settles: the driver has told its caller already (`ended`), and must send
   * nothing more. */
  async run<T>(fn: (tx: this) => Promise<T>): Promise<T> {
    this.#quietSince = performance.now()
    try {
      return await fn(this)
    } catch (err) {
      this.#thrown = err
      throw err
    } finally {
      this.open = false
      if (this.#lost !== undefined) {
        await within(NOTICE_MS, this.#connectionGone)
        if (this.#gone) await new Promise<never>(() => {})
      }
    }
  }

  /** Takes what the driver rejected the whole transaction with, and answers what the caller is to be told. When the code is not done yet, the
   * connection went */
  ended(err: unknown): unknown {
    if (this.open || (err !== this.#thrown && connectionLost(err))) this.#lost ??= this.#reasonOf(err)
    this.#gone = true
    this.#tellGone()
    return this.#lost ?? err
  }
}
