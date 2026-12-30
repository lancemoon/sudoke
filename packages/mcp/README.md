# @sudoke/mcp

An [MCP](https://modelcontextprotocol.io) server for an app on
[`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel). Its tools come from what the app has registered: a
command you add is a tool, with nothing written for it. Agents pass the same gate as people.

```bash
npm install @sudoke/kernel @sudoke/mcp @modelcontextprotocol/sdk zod
```

- The app needs **one copy each** of the kernel and zod. Check with `npm ls @sudoke/kernel zod`. This package asks for
  them as peers, and npm refuses a new installation with a kernel it does not fit. Where the package manager lets it
  pass, as npm may in an app that is installed already, `buildMcpServer` stops and says which package to raise.
- `@modelcontextprotocol/sdk` comes with this package. Install it yourself as well when you import a transport from it,
  as below.
- An app without an MCP server installs none of this.

**Upgrading:** all `@sudoke` packages move in one step. [Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md)
lists what each version asks of an app.

1. [Over HTTP](#over-http)
2. [The tools](#the-tools)
3. [Who is calling](#who-is-calling)
4. [Publishing less](#publishing-less)
5. [What a client is told](#what-a-client-is-told)

## Over HTTP

Build a server per request; nothing needs to stay in memory. Import the route after the app is assembled:

<!-- runnable: mcp.ts -->
```ts
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { buildMcpServer } from '@sudoke/mcp'
import { identityFromToken } from '@sudoke/identity'

const appInfo = {
  name: 'stockroom', version: '1.0.0', catalogVersion: '1.0.0',
  instructions: 'Items of the stockroom. Use it to look up or add an item.',
}

export async function handleMcp(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  const resolveIdentity = () => identityFromToken(request.headers.get('authorization') ?? undefined)
  const server = await buildMcpServer(appInfo, { resolveIdentity })
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  try {
    await server.connect(transport)
    const answer = await transport.handleRequest(request)
    return new Response(await answer.arrayBuffer(), { status: answer.status, headers: answer.headers })
  } finally {
    await server.close()
  }
}
```

Over **stdio** the standard output is the protocol. Log to the standard error only.

## The tools

`buildMcpServer(appInfo, { resolveIdentity }, options?)` answers the SDK's `McpServer`, ready to be connected.

| Tool | What it does |
|---|---|
| `cmd_…`, one per command | runs the command through the gate. `item.create` becomes `cmd_item_create`; `mcpToolNameOf(commandName)` is the rule |
| `query_…`, one per query | runs the query. `items` becomes `query_items` |
| `batch` | several commands, all or none |
| `catalog` · `command_contract` | what this caller may use, and how · the exact contract of one command |
| `catalog_status` · `catalog_changes` | whether something changed, and what |
| `undo_status` · `undo_preview` · `undo_execute` | [undo](https://unpkg.com/@sudoke/kernel/docs/undo-scope-guide.md) |

- **Arguments go to the gate as they were sent.** The input schema describes them to the client and judges nothing, so a
  request is refused in the same words as on every other surface, and recorded like there.
- **A refusal is a result**: the kernel's JSON (`ok: false`, `code`, `recovery`), marked as a tool error.
- **The list shows what this caller may use.** A hidden tool called anyway is refused by the gate.

## Who is calling

`resolveIdentity` answers who the caller is now, or `null` for nobody. It is asked when the server is built and again on
**every** list and call, so a revoked delegation or an expired token takes effect at once. A server for nobody is
`{ resolveIdentity: async () => null }`.

- With `@sudoke/identity` it is `identityFromToken(header)`, as above.
- With an identity provider, verify its token yourself and load the account through the kernel
  ([how](https://unpkg.com/@sudoke/kernel/docs/integration-guide.md#5-authenticating-callers-yourself)).
- A function that throws has identified nobody, and the caller is told to sign in again. The exception is a `GateError`,
  which is answered as it is. Let the one of `loadIdentity` pass: it says that the accounts cannot be read, and tells
  the caller to retry.
- **Give agents a delegation, not a person's token**
  ([delegations](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md#8-accounts-and-delegations)).

## Publishing less

By default everything is published. Each surface may choose:

```ts
const server = await buildMcpServer(appInfo, { resolveIdentity }, {
  expose: { commands: ['order.create', 'order.cancel'], queries: ['orders'], undo: false },
  writesDisabled: () => process.env.MCP_WRITES_DISABLED === 'true',
})
server.registerTool('review_order', …) // a tool of your own, beside the derived ones
```

- **`expose`**: a list publishes only its names; a list left out publishes everything. An unregistered name stops the
  build. An unlisted command counts as unknown in the other tools of this surface too. The list never grants anything.
- While the undo tools are published, they act on **any** operation the caller may undo, listed or not.
- **`writesDisabled`** is a stop switch, asked before every write, dry runs included. The refusal is
  `surface.writes_disabled`. Reads go on. A switch that throws counts as disabled.
- **Tools of your own**: register them before connecting the server. They authenticate and authorize themselves, write
  through `executeCommand`, and check the stop switch themselves.

## What a client is told

- `instructions` says what the server is for; clients that load tools on demand decide by it. It is sent before anyone
  is identified: no secrets, no personal facts.
- Derived tools carry hints: reads say `readOnlyHint`, writes say `destructiveHint`. Declare `destructive: false` on a
  command that only adds data. A client may use them to decide when to ask the user; they are never a check.
- Descriptions of fields come from `.describe()` in the contract. They are lost when a second, older copy of zod is
  installed. When contracts were made by another version than this package has, the standard error says so once
  (`mcp.zod_copies`). It cannot see the copy of the MCP SDK;
  [`check:app`](https://unpkg.com/@sudoke/dev-checks/README.md) finds that one.
- **A list calls the default functions** of the contracts, `.default(() => …)`: twice for each such field, on every
  `tools/list`, also for tools the caller does not see. The value read is listed as the default, so a random or dated
  one is that of the moment. A default function has no side effects
  ([what a contract may hold](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md)); keep it cheap as
  well.

## License

[Apache-2.0](https://unpkg.com/@sudoke/mcp/LICENSE)
