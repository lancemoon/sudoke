/**
 * What still counts — whether an operation in the ledger is in effect, and what undid it. The ledger keeps everything: a
 * change, its undo, the undo of that undo. A judgment about "what happened since" is about the net effect, so an operation
 * that was undone counts for nothing, and neither does the compensation that undid it.
 *
 * Decided by the links on the envelopes alone (undoOfOperationId), never by comparing values: a value that came back by
 * another change is a change.
 *
 *  - an operation is in effect unless a compensation of it is in effect. A compensation is an operation like any other, so
 *    an undo of the undo brings the first one back, and so on to any depth
 *  - a compensation in effect cancels out with what it undid only where BOTH lie after the point the caller judges from. One
 *    whose source came before that point is a change like any other
 *
 * Internal module: not exported through index.ts.
 */
import { operationMetaOf } from './operation-meta.js'
import { storageOf, type LedgerRow } from './storage.js'

/** An operation as a caller names it: `seq` is its first sequence, what undo takes as sourceSeq. The shape of `operation`
 * on write responses */
export interface OperationPointer {
  id: string
  seq: number
}

/** The operation a domain row belongs to. A row without an envelope stands for itself, under the id a compensation of it records */
export const operationIdOf = (row: LedgerRow): string => operationMetaOf(row)?.operationId ?? `legacy:${row.seq}`

// every engine that passed the boot has the capability (assembly.ts)
const ledger = () => storageOf().operationLedger!

async function pointerAt(seq: number): Promise<OperationPointer> {
  return { id: operationIdOf((await storageOf().domainEventRowBySeq(seq))!), seq }
}

/** The compensation that undid an operation, undefined for one that was never undone. The guard of executeUndo allows one */
export async function compensationOf(operationId: string): Promise<OperationPointer | undefined> {
  const [first] = await ledger().compensationsOf(operationId)
  return first === undefined ? undefined : pointerAt(first)
}

/** What became of an operation that was undone: the undo, the undo of that one, and so on */
export interface UndoChain {
  /** The compensation of the operation itself, whatever became of it */
  undoneBy: OperationPointer
  /** The end of the chain, the only one of these operations that can be undone now. Each is undone once at most, so this is how to
   * go one step back: it restores the operation, or undoes it again */
  undoNext: OperationPointer
  /** The operation is in effect again: its undo was undone */
  restored: boolean
}

/** Undefined for an operation that was never undone */
export async function undoChainOf(operationId: string): Promise<UndoChain | undefined> {
  const undoneBy = await compensationOf(operationId)
  if (!undoneBy) return undefined
  let undoNext = undoneBy
  let restored = false
  for (let next = await compensationOf(undoNext.id); next; next = await compensationOf(undoNext.id)) {
    undoNext = next
    restored = !restored
  }
  return { undoneBy, undoNext, restored }
}

/** Judges rows that lie after a sequence: true for a row that counts as a change since then. Asks the engine once per
 * operation, however many rows of it are judged — filter the rows by what matters before asking. */
export function countsAfter(afterSeq: number): (row: LedgerRow) => Promise<boolean> {
  const known = new Map<string, Promise<boolean>>()
  const inEffect = (operationId: string): Promise<boolean> => {
    let answer = known.get(operationId)
    if (!answer) known.set(operationId, (answer = judge(operationId)))
    return answer
  }
  const judge = async (operationId: string): Promise<boolean> => {
    // one compensation is the rule; engines of old versions let a second one through, so all of them are asked
    let seqs = await ledger().compensationsOf(operationId)
    while (seqs.length > 0) {
      const { id } = await pointerAt(seqs[0])
      if (await inEffect(id)) return false
      const own = new Set((await ledger().eventsOfOperation(id)).map((r) => r.seq))
      seqs = seqs.filter((seq) => !own.has(seq))
    }
    return true
  }
  return async (row) => {
    const undid = operationMetaOf(row)?.undoSourceSeq
    // in effect or not, a compensation of something after the point is one half of a pair
    if (undid !== undefined && undid > afterSeq) return false
    return inEffect(operationIdOf(row))
  }
}
