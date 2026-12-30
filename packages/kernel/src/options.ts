/**
 * Kernel options — the few limits whose right value depends on the app's work, declared once at
 * assembly. Every option has a default, so an app that registers nothing behaves exactly as before.
 * Safety rules (the gate stages, delegation, redelivery rights) are deliberately
 * not options.
 */
import { assertOpenFor, assertUnset, defaultKernelState, frozenCopyOf } from './state.js'

export interface KernelOptions {
  /** The most items one batch may carry (default 20) */
  batchMaxItems?: number
  /** How long the answer to a refused request waits for the refusal observer, in milliseconds (default 1000). Then it is
   * given anyway, and one line on the standard error says so (`refusal_observer.timed_out`) */
  refusalObserverTimeoutMs?: number
  /** Field names that are secrets in this app, beside the built-in rule (any name containing "pass"). This is the safety net
   * under `secret(…)`, which marks a field in its contract: it only hides, and keeps nothing out of an event or a stored
   * result. A field
   * with one of these names — exactly, in any letter case, at any depth — is left out of the audit trail, of
   * ledger reads and of undo previews. Declare it before the first write: a declaration does not reach back into recorded rows, so
   * a secret recorded earlier stays in the stored row (readLedger still hides it). */
  secretFields?: readonly string[]
}

/** The kernel's ceiling for batchMaxItems — a batch holds the write lock for its whole transaction, so
 * every other writer waits for it. Larger jobs are split, or written as one command of their own. */
export const BATCH_MAX_ITEMS_CEILING = 100

type Limit = 'batchMaxItems' | 'refusalObserverTimeoutMs'
const LIMITS: Record<Limit, { default: number; min: number; max: number }> = {
  batchMaxItems: { default: 20, min: 1, max: BATCH_MAX_ITEMS_CEILING },
  // the ceiling is where common platforms end a request
  refusalObserverTimeoutMs: { default: 1000, min: 1, max: 10_000 },
}

/** Declares the app's kernel options — once, before the seal. An unknown name or an out-of-range value
 * fails the boot here, never a request later. */
export function registerKernelOptions(options: KernelOptions): void {
  assertOpenFor(defaultKernelState, 'registerKernelOptions')
  assertUnset(defaultKernelState.options, 'registerKernelOptions')
  const { secretFields, ...limits } = options
  for (const [name, value] of Object.entries(limits)) {
    if (!Object.hasOwn(LIMITS, name)) throw new Error(`Unknown kernel option: ${name} — known options: ${[...Object.keys(LIMITS), 'secretFields'].join(', ')}`)
    if (value === undefined) continue
    const { min, max } = LIMITS[name as Limit]
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`Kernel option ${name} must be an integer from ${min} to ${max}: ${String(value)}`)
  }
  if (secretFields !== undefined && (!Array.isArray(secretFields) || secretFields.length === 0 || secretFields.some((f) => typeof f !== 'string' || !f.trim())))
    throw new Error('Kernel option secretFields must be a non-empty list of field names — omit it when the built-in rule is enough')
  defaultKernelState.options = frozenCopyOf({ ...options })
}

/** The secret-field rule — the one place deciding which field names never leave the system in readable
 * records: the built-in pattern (password-like names) plus what the app declared */
export const isSecretField = (name: string): boolean =>
  /pass(word)?/i.test(name) || (defaultKernelState.options?.secretFields ?? []).some((f) => f.toLowerCase() === name.toLowerCase())

const valueOf = (name: Limit): number => defaultKernelState.options?.[name] ?? LIMITS[name].default

/** The most items one batch may carry in this app: what registerKernelOptions declared, or the default. For a surface
 * that tells its clients the limit; the gate enforces it either way. Read it after the assembly — before that it answers
 * the default */
export const batchMaxItems = (): number => valueOf('batchMaxItems')
export const refusalObserverTimeoutMs = (): number => valueOf('refusalObserverTimeoutMs')
export const DEFAULT_BATCH_MAX_ITEMS = LIMITS.batchMaxItems.default
