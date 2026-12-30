/** Fills the ledger of the tools fixture through the gate — started by the tests as a process of its own */
import { commandRevisionOf, executeBatch, executeCommand, PROTOCOL_VERSION, storageOf } from '@sudoke/kernel'
import { assembleApp, me } from './assemble.ts'

await assembleApp()
const input = (name: string, fields: Record<string, unknown>) => ({ ...fields, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf(name)!, protocolVersion: PROTOCOL_VERSION } })
const run = async (name: string, fields: Record<string, unknown>) => {
  const answer = await executeCommand(name, input(name, fields), me)
  if (!answer.ok) throw new Error(JSON.stringify(answer))
}
await run('item.create', { id: 'a', name: 'A' })
await run('item.label', { id: 'a', label: 'blue' })
await run('item.create', { id: 'b', name: 'B' }) // after the label: what a rule finds in items depends on when it looks
await run('item.count', { id: 'a' })
const batch = await executeBatch([{ name: 'item.count', input: input('item.count', { id: 'a' }) }, { name: 'item.count', input: input('item.count', { id: 'b' }) }], me)
if (!batch.ok) throw new Error(JSON.stringify(batch))
const twice = await executeCommand('item.create', input('item.create', { id: 'a', name: 'again' }), me) // the key is taken: refused in the lane
if (twice.ok) throw new Error('a second item with one id')
await storageOf().close?.()
