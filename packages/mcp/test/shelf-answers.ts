/** What a client gets from the shelf app: the tool list of three callers, and an answer of each kind of tool */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { commandRevisionOf, PROTOCOL_VERSION, type Identity } from '@sudoke/kernel'
import { assembleShelf, steady } from './shelf-app.js'
import { clientOf } from './connect.js'

type Build = (appInfo: { name: string; version: string; catalogVersion: string }, caller: { resolveIdentity: () => Promise<Identity | null> }) => Promise<McpServer>

export async function shelfAnswers(build: Build) {
  const f = await assembleShelf()
  const connect = async (who: Identity | null) => clientOf(await build({ name: 'shelf', version: '1.0.0', catalogVersion: '1.0.0' }, { resolveIdentity: async () => who }))
  const contract = (name: string, commandVersion = '1.0.0') => ({ commandVersion, commandRevision: commandRevisionOf(name), protocolVersion: PROTOCOL_VERSION })
  const [keeper, reader, nobody] = [await connect(f.keeper), await connect(f.reader), await connect(null)]
  const answers: Array<{ tool: string; asked: string; isError: boolean; text: string }> = []
  const call = async (tool: string, args: Record<string, unknown>, client = keeper, asked = 'the keeper') => {
    const { content, isError } = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean }
    answers.push({ tool, asked, isError: isError === true, text: steady(content[0].text, f.keeper) })
    return JSON.parse(content[0].text)
  }
  const add = { id: 'b1', title: ' Emma ', contract: contract('book.add') }
  await call('cmd_book_add', { ...add, dryRun: true })
  await call('cmd_book_add', { ...add, requestKey: 'k1' })
  await call('cmd_book_add', { ...add, requestKey: 'k1' })
  await call('cmd_book_add', { ...add, title: '' })
  await call('cmd_book_add', add, nobody, 'nobody')
  await call('cmd_shelf_close', { contract: contract('shelf.close') })
  const changed = await call('cmd_book_change_title', { id: 'b1', title: 'Persuasion', contract: contract('book.changeTitle', '1.2.0') })
  await call('batch', { commands: [{ name: 'book.add', input: { id: 'b2', title: 'Utopia', contract: contract('book.add') } }] })
  await call('batch', { commands: [] })
  await call('query_books', { search: 'e' })
  await call('query_openingHours', {}, nobody, 'nobody')
  await call('query_readers', {})
  await call('catalog', {})
  await call('command_contract', { command: 'book.add' })
  await call('command_contract', { command: 'shelf.close' })
  await call('catalog_status', {})
  await call('catalog_changes', { since: 'r2:of-another-time' })
  await call('undo_status', { sourceSeqs: [changed.operation.seq] })
  const { planHash } = await call('undo_preview', { sourceSeq: changed.operation.seq })
  await call('undo_execute', { sourceSeq: changed.operation.seq, expectedPlanHash: 'u1:another' })
  await call('undo_execute', { sourceSeq: changed.operation.seq, expectedPlanHash: planHash })
  const lists = { keeper: (await keeper.listTools()).tools, reader: (await reader.listTools()).tools.map((t) => t.name), nobody: (await nobody.listTools()).tools.map((t) => t.name) }
  for (const client of [keeper, reader, nobody]) await client.close()
  f.storage.close()
  return { lists, answers }
}
