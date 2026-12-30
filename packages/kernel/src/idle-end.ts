/**
 * A write that waited too long for something other than the database while it had its turn — a command whose hook calls a slow
 * service, say. The storage engine ends such a write when nothing was asked of the database for longer than its limit, because everybody
 * else who writes stands behind it. The caller gets a code of its own and a fixed sentence.
 *
 * The engine says it as an error with `code: 'STORAGE_IDLE_LIMIT'` (storage.ts, capability 9). Here is the one place where it becomes a refusal.
 * It is no `gate.busy`: this write was running, and was too slow itself. So the advice is to stop and not to send it again: the
 * same command would wait for the same thing, and what it already asked for outside would be asked for twice.
 *
 * Internal module: not exported through index.ts.
 */
import { withCause } from './incidents.js'
import { GateError } from './types.js'

/** The port's word for a write that was ended because it idled */
export const storageEndedIdle = (err: unknown): err is Error => err instanceof Error && (err as { code?: unknown }).code === 'STORAGE_IDLE_LIMIT'

/** The refusal of a request that met it — nothing when `err` is something else */
export const idleRefusal = (err: unknown): GateError | undefined =>
  storageEndedIdle(err)
    ? withCause(new GateError(8, 'execute', 'The command waited too long for something other than the database while every other write stood behind it, and was ended — nothing was saved. What it had already sent elsewhere is not taken back, so do not simply send it again', { code: 'gate.idle_limit' }), err)
    : undefined
