# @sudoke/kernel

The execution core of SUDOKE (Surface · Domain · Kernel), a structure for business apps that people and AI agents use
side by side.

Every write is one named command, whether it comes from a screen, a script or an agent. It passes the same nine-stage
gate, is recorded in an append-only ledger, and answers with a result the caller can act on. A refusal is such a result
too.

| Layer | Owns | Where it lives |
|---|---|---|
| **Surface** | screens, REST routes, MCP servers, jobs | your app; [`@sudoke/mcp`](https://www.npmjs.com/package/@sudoke/mcp) makes an MCP server of what is registered |
| **Domain** | commands, queries, rules, events, rights | your app |
| **Kernel** | the gate, the ledger, idempotent resends, undo, the self-describing catalog | this package |
| **Physical layer** | one storage engine behind the kernel's storage port | [`@sudoke/infra-sqlite`](https://www.npmjs.com/package/@sudoke/infra-sqlite) · [`@sudoke/infra-postgres`](https://www.npmjs.com/package/@sudoke/infra-postgres) |
| **Identity** | how a person or an agent proves who they are | [`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity) (passwords and tokens), or an identity provider of your choice |

The kernel knows no business terms, imports no storage engine and checks no password. Your app registers all three.

## Install

```bash
npm install @sudoke/kernel @sudoke/infra-sqlite @sudoke/identity zod
```

- The package is plain ESM JavaScript with type declarations. It needs no loader and no `transpilePackages` entry.
- Contracts are **zod 4** schemas (`^4.6.7`). A zod 3 schema is refused when it is registered.
- `@sudoke/infra-sqlite` needs Node 22.13 or newer (`node:sqlite`).
- Raise the kernel, the physical layer, `@sudoke/identity` and `@sudoke/mcp` in one step: the packages of one release
  belong together. npm refuses a new installation that mixes releases. In an app that is installed already it may only
  warn, and the app stops when it starts.

## Quick start

One file: a command with one rule, called twice. The second call breaks the rule.

<!-- runnable: app.ts -->
```ts
import { z } from 'zod'
import {
  GateError, PROTOCOL_VERSION, commandRevisionOf, db, executeCommand, loadIdentity,
  registerAppProjector, registerCommand, registerErrorCodes, registerEventContracts, registerRoles,
  registerStorage, registerUndoPolicies, registerUndoReadGate, sealRegistries,
} from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { ensureIdentityTables, ensureUser, registerIdentity } from '@sudoke/identity'

// 1. Storage first, then where accounts come from, then the app's own read table
const secret = process.env.APP_SECRET ?? 'only good enough for an example'
registerStorage(sqliteStorage({ dataDir: './data', jwtSecret: secret }))
registerIdentity({ secret })
await ensureIdentityTables()
await db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, name TEXT NOT NULL)')

// 2. What the app declares
registerRoles(['clerk'])
registerErrorCodes({ 'item.name_taken': { description: 'Another item has this name', recovery: 'fix_input' } })
registerEventContracts({ 'item.created': z.object({ id: z.string(), name: z.string() }).strict() })
registerAppProjector({
  initTables: ['items'], // emptied and rebuilt from the ledger on a replay
  preservedTables: [],
  rules: (on) => on.tables({ writes: ['items'] }, () => { // every rule says which tables it writes
    on('item.created', async (e) => { await db.prepare('INSERT INTO items (id, name) VALUES (?, ?)').run(e.id, e.name) })
  }),
})
registerUndoPolicies({
  'item.created': { kind: 'unavailable', category: 'irreversible', code: 'undo.unavailable', reason: 'This example has no delete command' },
})
registerUndoReadGate(async () => {}) // who may learn about past operations — here, everyone signed in
registerCommand({
  name: 'item.create',
  version: '1.0.0',
  description: 'Create an item',
  example: 'POST /api/commands/item.create {"name":"Stapler"}',
  allowedRoles: ['clerk'],
  scope: 'none',
  input: z.object({ name: z.string().trim().min(1).describe('the name people use') }).strict(),
  output: z.object({ id: z.string() }),
  errors: ['item.name_taken'],
  invariants: async (input) => {
    if (await db.prepare('SELECT id FROM items WHERE name = ?').get(input.name))
      throw new GateError(6, 'invariant', `"${input.name}" already exists — choose another name`, { code: 'item.name_taken' })
  },
  execute: async (input) => {
    const id = crypto.randomUUID()
    return {
      events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: input.name } }],
      result: { id },
    }
  },
})
sealRegistries() // judges the whole assembly, then freezes it

// 3. A request
const clerk = (await loadIdentity(await ensureUser('clerk@example.com', 'Clerk', 'clerk', 'change-me')))!
const contract = { commandVersion: '1.0.0', commandRevision: commandRevisionOf('item.create')!, protocolVersion: PROTOCOL_VERSION }

console.log(await executeCommand('item.create', { name: 'Stapler', contract }, clerk))
// { ok: true, result: { id: '…' }, events: ['item.created'], operation: { id: 'op_…', seq: 1 }, meta: { … } }
console.log(await executeCommand('item.create', { name: 'Stapler', contract }, clerk))
// { ok: false, stage: 6, stageName: 'invariant', reason: '"Stapler" already exists — choose another name',
//   code: 'item.name_taken', recovery: { action: 'fix_input' } }
```

`execute` returns events and never writes. The kernel applies your projection rule, checks the result against `output`,
and records the audit in the same transaction.

## The nine stages

| # | `stageName` | Asks |
|---|---|---|
| 0 | `registry` | Does this command exist? |
| 1 | `identify` | Who is calling? (the surface asks; an unidentified caller never reaches the gate) |
| 2 | `delegation` | Does the agent's delegation cover this command and target? |
| 3 | `policy` | Do the role, the session and the assigned scope allow it? |
| 4 | `schema` | Is the request readable, and does it match the current contract? |
| 5 | `precondition` | Is the world in a state where this makes sense? |
| 6 | `invariant` | Does it keep the rules that must never break? |
| 7 | `transition` | Is this a legal next step from the current status? |
| 8 | `execute` | Write the events, apply the projections, check the result — all or nothing |
| 9 | — | Audit: every attempt of an identified caller leaves one record. A success is recorded in the ledger, anything else beside it |

Stages 2 and 3 are asked twice: when the request arrives, and again inside the write transaction. Rights that were
withdrawn in between refuse the write.

A refusal is a result, never an exception:

- `code` is stable, for machines.
- `reason` is a sentence, for people.
- `recovery.action` says what to do next: `refresh` · `fix_input` · `reauthenticate` · `retry` · `stop`.

## Documentation

All pages ship inside the package (`node_modules/@sudoke/kernel/docs/`), so an agent needs only the installed files.

| You want to | Read |
|---|---|
| write commands, queries, projections | [Domain development guide](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md) |
| connect REST, MCP or an identity provider of your own | [Integration guide](https://unpkg.com/@sudoke/kernel/docs/integration-guide.md) |
| let agents use the app over MCP | [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md) |
| build screens | [Surface development guide](https://unpkg.com/@sudoke/kernel/docs/surface-development-guide.md) |
| decide what can be undone | [Undo scope guide](https://unpkg.com/@sudoke/kernel/docs/undo-scope-guide.md) |
| look up an API, a rule or an error code | [Reference](https://unpkg.com/@sudoke/kernel/docs/reference.md) |
| run an app in production | [Operations guide](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md) |
| upgrade an app | [Upgrading — start here](https://unpkg.com/@sudoke/kernel/docs/upgrading.md) |
| support another database | [Storage port](https://unpkg.com/@sudoke/kernel/docs/storage-port.md) |

[`@sudoke/dev-checks`](https://www.npmjs.com/package/@sudoke/dev-checks) checks the assembled app, its ledger and its
database, and shows everything the app registered on one HTML page.

## What the kernel guarantees

- **All or nothing.** A write is applied whole or not at all: events, read tables, the stored result and the audit
  record.
- **An append-only ledger.** No entry is deleted or reordered. Undo is a new, linked write. The tables in
  `initTables` can be rebuilt from the ledger alone. Personal content can be erased from an entry, by a command that is
  recorded itself.
- **Safe resends.** A resend with the same `requestKey` answers the stored result and runs nothing.
- **Rights at the moment of execution**, for resends and undo too.
- **Contracts that hold.** An event or a result that breaks its declared contract never commits.
- **A catalog that matches the code.** An inconsistent assembly does not boot.

Not guaranteed:

- Other processes are not told that a catalog changed. Compare revisions on reconnect.
- A change of meaning that leaves the shape intact goes unnoticed. Declare it with `behaviorRevision`.
- The kernel judges no business data.
- Inside hooks `db` only reads. Outside a kernel call, in a script for example, writing to `events`, `idempotency` or
  `attempts` through `db` bypasses all of the above. The kernel does not prevent it; `check:domain` reports it.

## Versions

While the version is 0.x, a minor bump may break and a patch never does. `^0.16.0` stays on 0.16.

Nothing tells an app that a new version is out. Ask with `npm outdated`, column `Latest`. Then read
[Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md) at that address, for what each version asks of an app:
the copy in `node_modules` ends at the installed version. What each version changed is in
[Changes by version](https://unpkg.com/@sudoke/kernel/docs/kernel-upgrade-guide.md).

## Working on the kernel itself

```bash
npm run typecheck   # sources and tests
npm test            # runs the sources directly — no build needed, temporary databases only
npm run build       # dist/ — what the package publishes
npm run validate:releases <previous.json|null> <current.json>   # release-manifest check (repository only)
```

Inside the repository the packages read each other's sources through the private export condition `@sudoke/source`.
Consumers always get `dist/`. Everything the packages publish is English: sources, refusal sentences, documentation.

## License

[Apache-2.0](https://unpkg.com/@sudoke/kernel/LICENSE)
