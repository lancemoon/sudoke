/**
 * Request options — requestKey·dryRun·contract, the three names that ride beside the business input of a
 * write. The kernel strips them before the schema (so even a .strict() business schema never sees them) and
 * leaves them out of permission targets. No business schema can therefore catch a bad one, which makes this
 * module the only place that can: an option it cannot read is REFUSED (stage 4, fix_input), never ignored.
 * Ignoring one changes what the caller asked for — `dryRun: "true"` would run the write for real, and a
 * numeric requestKey would drop the retry protection without a word.
 *
 * "Not sent" is undefined or null (and, for the key, the empty string): the spellings clients use for an
 * option they do not set.
 *
 * Internal module: only REQUEST_KEY_MAX_LENGTH is exported through index.ts.
 */
import { GateError, type ContractMeta } from './types.js'

/** Names reserved at the top level of every command input (registerCommand refuses an input declaring one) */
export const REQUEST_OPTIONS: readonly string[] = ['requestKey', 'dryRun', 'contract']

/** The longest requestKey a write accepts, in characters. A longer key is refused, never shortened: two
 * keys that differ only past the cut would be one key, and the second request would be answered with the
 * first one's stored result without ever running. */
export const REQUEST_KEY_MAX_LENGTH = 100

export interface RequestOptions {
  requestKey?: string
  dryRun: boolean
  contract?: ContractMeta
  /** the contract field was present but malformed — refused as contract_required, never silently ignored */
  contractMalformed: boolean
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const notSent = (v: unknown): v is undefined | null => v === undefined || v === null
const kindOf = (v: unknown): string => (Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`)

/** The stage-4 refusal of one unreadable request member — the sentence names it, and that nothing ran */
export const malformedOption = (name: string, expected: string, value: unknown): GateError =>
  new GateError(4, 'schema', `${name} must be ${expected} (received ${notSent(value) ? 'nothing' : kindOf(value)}) — nothing was executed`, { code: 'gate.schema_invalid' })

export function requestKeyOf(value: unknown): string | undefined {
  if (notSent(value) || value === '') return undefined
  if (typeof value !== 'string') throw malformedOption('requestKey', 'a string', value)
  if (value.length > REQUEST_KEY_MAX_LENGTH)
    throw new GateError(4, 'schema', `requestKey is ${value.length} characters long — at most ${REQUEST_KEY_MAX_LENGTH} (use a shorter unique key, e.g. a UUID)`, {
      code: 'gate.schema_invalid',
    })
  return value
}

function dryRunOf(value: unknown): boolean {
  if (notSent(value)) return false
  if (typeof value !== 'boolean') throw malformedOption('dryRun', 'true or false', value)
  return value
}

/** Whether an option was asked for at all, in any spelling — for the places that do not support it */
export const dryRunAsked = (value: unknown): boolean => !notSent(value) && value !== false
const requestKeyAsked = (value: unknown): boolean => !notSent(value) && value !== ''

const CONTRACT_MEMBERS = ['commandVersion', 'commandRevision', 'protocolVersion'] as const
const contractOf = (value: unknown): Pick<RequestOptions, 'contract' | 'contractMalformed'> => {
  if (isRecord(value) && CONTRACT_MEMBERS.every((m) => typeof value[m] === 'string')) return { contract: value as unknown as ContractMeta, contractMalformed: false }
  return { contractMalformed: value !== undefined }
}

/** Splits a single write into its options and its business body. Throws the refusal of an unreadable
 * requestKey or dryRun; a malformed contract is reported, because the contract check words that one. */
export function splitRequest(raw: unknown): RequestOptions & { body: unknown } {
  if (!isRecord(raw)) return { dryRun: false, contractMalformed: false, body: raw }
  const { requestKey, dryRun, contract, ...body } = raw
  const key = requestKeyOf(requestKey)
  return { ...(key !== undefined ? { requestKey: key } : {}), dryRun: dryRunOf(dryRun), ...contractOf(contract), body }
}

/** Splits one batch item. Items carry a contract but neither of the other options — those identify the
 * whole batch — so one that was asked for is reported by name, whatever its spelling. */
export function splitBatchItem(raw: unknown): Pick<RequestOptions, 'contract' | 'contractMalformed'> & { body: unknown; unsupported?: 'requestKey' | 'dryRun' } {
  if (!isRecord(raw)) return { contractMalformed: false, body: raw }
  const { requestKey, dryRun, contract, ...body } = raw
  const unsupported = requestKeyAsked(requestKey) ? 'requestKey' : dryRunAsked(dryRun) ? 'dryRun' : undefined
  return { ...contractOf(contract), body, ...(unsupported ? { unsupported } : {}) }
}

/** The value the idempotency hash covers — the business input plus the contract identity when one was sent: a
 * resend under the same key must carry the same contract (a new contract on a stored key is an input
 * conflict, never a replay). canonicalJson sorts keys, so option spelling and field order never change it. */
export const hashBodyOf = (body: unknown, contract?: ContractMeta): unknown => (contract ? { contract, body } : body)
