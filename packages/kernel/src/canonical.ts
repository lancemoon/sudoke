/**
 * Canonical JSON — the kernel's one serialization rule for hashing and comparison: object keys are
 * sorted at every depth, so the same content yields the same bytes no matter the field order
 * (agents rebuild JSON on retries; only array order is meaningfully part of a contract or request).
 *
 * The digest users (catalog revisions, the idempotency input hash, the undo plan hash) all hash the
 * canonical form — never the raw object — which is what makes revisions boot-stable and request
 * hashes retry-stable. The output for plain JSON is part of stored data (idempotency rows) and must never
 * change. Internal module: not exported through index.ts.
 */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** The entries of a record in key order, and a list in name order — the one sort behind every published or
 * hashed collection, so no document and no revision depends on the order things were registered in */
export const sortedEntries = <T>(record: Record<string, T>): Array<[string, T]> => Object.entries(record).sort(([a], [b]) => compareText(a, b))
export const sortedByName = <T extends { name: string }>(list: readonly T[]): T[] => [...list].sort((a, b) => compareText(a.name, b.name))
/** A list whose order and repetitions say nothing (roles, error codes), as it is hashed */
export const sortedSet = (list: readonly string[]): string[] => [...new Set(list)].sort(compareText)

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    // a value that defines its own JSON form (a Date) is hashed AS that form — its enumerable members say
    // nothing ({}), so two different dates would otherwise be one value
    if (typeof (v as { toJSON?: unknown }).toJSON === 'function') return canonicalJson((v as { toJSON(): unknown }).toJSON())
    return `{${sortedEntries(v as Record<string, unknown>).map(([k, val]) => `${JSON.stringify(k)}:${canonicalJson(val)}`).join(',')}}`
  }
  if (typeof v === 'function') return '"[fn]"' // functional parts are declared through behaviorRevision, never captured
  return JSON.stringify(v) ?? 'null'
}
