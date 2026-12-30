/**
 * The job of db:status in the child process (app-child.mjs) — asks the engine the app registered how its database is. The engine was opened
 * to look only (the kernel's storage port, capability 8), so the app's assembly usually ended at its first write; by then the storage is
 * registered, and nothing more is needed.
 */
import { pathToFileURL } from 'node:url'

/** The statements the app's tables of @sudoke/identity still need. Nothing when the package is not installed */
async function identityStatus(require, port) {
  let entry
  try {
    entry = require.resolve('@sudoke/identity')
  } catch {
    return undefined
  }
  const identity = await import(pathToFileURL(entry).href)
  const { missing, problem } = await identity.identityTablesStatus()
  return { missing, ...(problem ? { problem, sql: identity.identitySchemaSql(port.kernelSchema) } : {}) }
}

/** What was found, or a sentence that says why nobody can tell */
export async function storageStatus(kernel, { require, stopped, noAnswer }) {
  let port
  try {
    port = kernel.storageOf()
  } catch {
    return `could not tell: the assembly registered no storage${stopped ? ` — it ended with: ${stopped}` : ''}`
  }
  if (typeof port.schemaStatus !== 'function') return 'could not tell: the storage engine of this app has no schemaStatus (StoragePort.schemaStatus) — @sudoke/infra-sqlite and @sudoke/infra-postgres have it from 0.12 on'
  try {
    const status = await port.schemaStatus()
    return { ...status, ...(status.problem && port.schemaSql ? { sql: port.schemaSql() } : {}), identity: await identityStatus(require, port) }
  } catch (err) {
    return `could not tell: the database did not answer — ${noAnswer(err)}`
  }
}
