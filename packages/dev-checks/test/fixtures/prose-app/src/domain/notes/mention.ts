// counts read from events feed the nightly audit — a comment mention must not flag
/* block comment: the ledger is the events table, but this prose is not SQL */
import { EventEmitter } from "events" // Node built-in module — double quotes, must not flag

export const noteExplainer = 'reads recent rows from events for the audit display'
export const backtickExplainer = `explains what the projector keeps from events after a replay`
export const auditTail = new EventEmitter()
