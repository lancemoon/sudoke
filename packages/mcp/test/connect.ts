/** A client beside the server under test, in one process: the SDK's own client over its in-memory pair, so that a call goes the whole way */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { loadIdentity } from '@sudoke/kernel'
import type { McpIdentitySource } from '../src/index.js'

export async function clientOf(server: McpServer): Promise<Client> {
  const client = new Client({ name: 'probe', version: '1.0.0' })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(c), server.connect(s)])
  return client
}

/** What one call answers: the kernel's JSON, and whether the tool result is marked as an error */
export async function answerOf(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; body: Record<string, any> }> {
  const res = await client.callTool({ name, arguments: args })
  return { isError: res.isError === true, body: JSON.parse((res.content as { text: string }[])[0].text) }
}

/** Who calls: this account as it is at each call, or the agent under one of its delegations */
export const calling = (userId: string, delegationId?: string): McpIdentitySource => ({ resolveIdentity: () => loadIdentity(userId, { delegationId }) })
export const nobody: McpIdentitySource = { resolveIdentity: async () => null }
