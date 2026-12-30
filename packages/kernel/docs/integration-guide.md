# Integration guide — REST, MCP and identity

How a surface connects to the kernel. A surface does four things: it finds out who is calling, hands the
request over **exactly as received**, returns what the kernel answered, and serves the catalog. It
re-implements no rule: every check you add here is a second opinion that will disagree with the gate one day.

1. [A REST surface](#1-a-rest-surface)
2. [The client](#2-the-client)
3. [History and polling](#3-history-and-polling)
4. [MCP](#4-mcp)
5. [Authenticating callers yourself](#5-authenticating-callers-yourself)
6. [Serverless and hot reload](#6-serverless-and-hot-reload)

## 1. A REST surface

The whole surface, on the web-standard `Request` and `Response`. It runs on Node, Workers, Next.js route
handlers and most frameworks; import it after the app is assembled. The login and the token are those of
[`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity); with an identity provider the two lines that use them
[look different](#5-authenticating-callers-yourself), and nothing else does.

<!-- runnable: rest.ts -->
```ts
import {
  buildCatalogDocument, catalogStatus, executeBatch, executeCommand, executeQuery, executeUndo,
  previewUndo, unauthenticated, undoStatus,
} from '@sudoke/kernel'
import { identityFromToken, login } from '@sudoke/identity'

/** A status for proxies, logs and monitors. Clients read the body: `code` and `recovery` say more than a status can */
const BY_STAGE: Record<number, number> = { 0: 404, 1: 401, 2: 403, 3: 403, 4: 400 }
/** The app is at fault, or was too slow — not the caller */
const OWN_FAULT = ['gate.idle_limit', 'gate.direct_write', 'gate.undeclared_write', 'gate.erasure_fields_invalid', 'query.scope_violation']
const statusOf = (answer: { ok?: boolean; stage?: number; code?: string }): number => {
  if (answer.ok !== false) return 200
  if (answer.code?.endsWith('.execution_failed') || OWN_FAULT.includes(answer.code ?? '')) return 500
  if (answer.code === 'gate.busy' || answer.code === 'gate.storage_not_prepared') return 503
  return BY_STAGE[answer.stage ?? 8] ?? 409
}
const reply = (answer: object, status = statusOf(answer)) => Response.json(answer, { status })
const notFound = () => reply({ ok: false, reason: 'No such route' }, 404)

export async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const [, api, kind, name = ''] = url.pathname.split('/') // /api/commands/item.create
  if (api !== 'api') return notFound()
  const body = request.method === 'POST' ? await request.json().catch(() => undefined) : undefined

  if (request.method === 'POST' && kind === 'auth' && name === 'login') {
    const session = await login(body?.email, body?.password)
    return session
      ? reply(session)
      : reply({ ok: false, stage: 1, stageName: 'identify', reason: 'Wrong email or password', code: 'auth.login_failed', recovery: { action: 'fix_input' } }, 401)
  }

  const me = await identityFromToken(request.headers.get('authorization') ?? undefined)
  // public queries answer without a login; the kernel refuses the others
  if (request.method === 'GET' && kind === 'queries') return reply(await executeQuery(name, Object.fromEntries(url.searchParams), me))
  if (!me) return reply(unauthenticated('Sign in first'))

  if (request.method === 'GET' && kind === 'catalog') return reply(buildCatalogDocument(me))
  if (request.method === 'GET' && kind === 'status') return reply(catalogStatus(me))
  if (request.method !== 'POST') return notFound()
  if (kind === 'commands') return reply(await executeCommand(name, body, me)) // the body as it came — never cleaned up here
  if (kind === 'batch') return reply(await executeBatch(body?.commands, me, body?.requestKey, body?.dryRun))
  if (kind === 'undo' && name === 'status') return reply(await undoStatus(body, me))
  if (kind === 'undo' && name === 'preview') return reply(await previewUndo(body, me))
  if (kind === 'undo' && name === 'execute') return reply(await executeUndo(body, me))
  return notFound()
}
```

- **Never clean up a request.** A line like `dryRun: body.dryRun === true` turns a client's `"true"` into a
  real write. Pass everything on: the kernel refuses what it cannot read, in the same words on every surface,
  and records it.
- **Throttle the login.** Nothing counts failed attempts for you. Limit them per account and per address.
- **Limit the body size** and the request rate where your platform does it best.
- An **exception** from one of these calls means the assembly or the storage is broken. Answer 5xx and look at
  the log. (`gate.storage_not_prepared` says that the database lacks its schema step. `login` and `identityFromToken` throw it as a
  `GateError`, and so they do while the app has no secret for its tokens; `refusalShapeOf` makes an answer of it.) That includes `identityFromToken`: it answers `null` only for a token that identifies nobody, and
  throws when the accounts cannot be read. Never turn that into a 401 — a client that reads 401 signs the
  person out.
- A route that answers **something of its own** refuses in the kernel's words with the
  [surface tools](surface-development-guide.md#routes-you-write-by-hand).

## 2. The client

One function sends every write, so contracts and request keys are handled in one place.

<!-- runnable: client.ts -->
```ts
type Catalog = { protocolVersion: string; commands: { name: string; version: string; revision: string }[] }
type Answer = { ok: boolean; code?: string; reason?: string; result?: unknown; operation?: { id: string; seq: number } }

export function client(token: string, send: typeof fetch = fetch, base = '') {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const loadCatalog = async () => (await (await send(`${base}/api/catalog`, { headers })).json()) as Catalog
  let catalog: Promise<Catalog> | undefined

  return {
    /** `requestKey` belongs to the person's intention: make one per click and reuse it when you resend */
    async run(name: string, input: Record<string, unknown>, requestKey: string = crypto.randomUUID()): Promise<Answer> {
      const { protocolVersion, commands } = await (catalog ??= loadCatalog())
      const command = commands.find((c) => c.name === name)
      if (!command) return { ok: false, code: 'gate.unknown_command', reason: `${name} is not available to you` }
      const contract = { commandVersion: command.version, commandRevision: command.revision, protocolVersion }
      const res = await send(`${base}/api/commands/${name}`, { method: 'POST', headers, body: JSON.stringify({ ...input, requestKey, contract }) })
      const answer = (await res.json()) as Answer
      if (answer.code === 'gate.contract_changed') catalog = undefined // learn the new contract before the next try
      return answer
    },
  }
}
```

- **`gate.contract_changed` means: read again, then decide.** Resending at once with the new revision passes
  the check and may still do something else than the user meant — an amount that is now in cents, say. Resend
  without asking only when you can prove the meaning did not change. It is told only to a caller who may run the command;
  the others get the refusal of their role or delegation, whatever contract they send.
- **Expect it once per command after some kernel upgrades.** When the way revisions are computed changes, every revision moves
  although no contract did (`r1:…` → `r2:…` in 0.15). The recovery is the same.
- **After a lost response, resend the same request with the same `requestKey`**, and with the `contract` it was built with. The kernel
  answers the stored result. The contract is part of the request: with a newer revision under the same key it is another one, and
  refused with `gate.idempotency_key_conflict`. A client that keeps requests across a reload keeps their contract too. If the old one
  is refused with `gate.contract_changed`, the request had not run.
- **A secret is answered once.** A temporary password or a new token is marked secret in the catalog (`marks: ['secret']`) and is not in
  the stored result. A resend succeeds without it and names it in `omitted: ['temporaryCode']`. Do not show an empty field:
  say that the work is done and the code cannot be shown again, and offer to issue another one.
- **After `gate.busy`, wait a second or two and resend with the same `requestKey`.** Nothing was run; other writes
  were in the way. **After `gate.idle_limit` do not**: the command was too slow by itself, and may already have asked somebody outside for something.
- **Reload the catalog** when `meta.catalogRevision` or `meta.viewRevision` in an answer differs from the one
  you hold. `viewRevision` also moves when the user's rights do.
- **Ask first with `dryRun: true`** to explain why a button is disabled, or before a risky step.
- **"Undo" right after a write** starts from the answer's `operation.seq`. Never search the history for it.
- Show `reason` to people; decide by `code` and `recovery.action`.

## 3. History and polling

Show the ledger through a query, so that the same rights and the same catalog apply to it:

<!-- runnable: history.ts -->
```ts
import { z } from 'zod'
import { readLedger, registerQuery } from '@sudoke/kernel'

registerQuery({
  name: 'history', version: '1.0.0', clientScoped: false, allowedRoles: ['clerk'],
  description: 'Domain events, newest first. Pass the oldest seq you hold as before to read further back',
  params: { before: z.coerce.number().int().positive().optional() },
  output: z.array(z.object({ seq: z.number(), ts: z.string(), type: z.string(), payload: z.unknown() }).loose()),
  handler: async ({ before }) => readLedger({ kind: 'domain', ascending: false, limit: 50, ...(before ? { before: Number(before) } : {}) }),
})
```

`readLedger` removes secret fields. It does not know who may see which row: filter in the handler. To react to
changes, poll with `after` = the last sequence you saw, in ascending order — sequences become visible in
commit order, so none is skipped.

A screen that shows attempts, for support or for an audit, reads two places: successes are in the ledger, and refusals,
dry runs and redeliveries are not. (Those recorded before 0.15 are, and `readLedger` goes on returning them.)

<!-- runnable: attempts.ts -->
```ts
import { z } from 'zod'
import { readAttempts, readLedger, registerQuery } from '@sudoke/kernel'

registerQuery({
  name: 'attempts', version: '1.0.0', clientScoped: false, allowedRoles: ['clerk'],
  description: 'The latest attempts to write, successful or not, newest first',
  params: {},
  output: z.array(z.object({ ts: z.string(), payload: z.unknown() })),
  handler: async () => {
    const newest = { ascending: false, limit: 50 }
    const rows = [...(await readLedger({ ...newest, kind: 'audit' })), ...(await readAttempts(newest))]
    return rows.sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 50).map(({ ts, payload }) => ({ ts, payload }))
  },
})
```

To react to a refusal when it happens, register a [refusal observer](reference.md#the-refusal-observer).

## 4. MCP

An MCP server is a package of its own, [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md), built on what the kernel exports. It turns every
command and query into a tool, beside `catalog` · `catalog_status` · `catalog_changes` · `command_contract` · `batch` · `undo_status` ·
`undo_preview` · `undo_execute`:

```ts
import { buildMcpServer } from '@sudoke/mcp'

const server = await buildMcpServer(appInfo, { resolveIdentity }) // who is calling, asked again on every list and call
```

Its README has the whole [HTTP route](https://unpkg.com/@sudoke/mcp/README.md#over-http), how to
[publish less](https://unpkg.com/@sudoke/mcp/README.md#publishing-less) and the stop switch for writes. The rules above hold for it
too: it hands requests on as they were sent, and refuses in the kernel's words. An app that writes its own MCP server, or has none, does not install it.

## 5. Authenticating callers yourself

The kernel checks no password and no token. It asks one question, "who is this id now", and the app registers what answers it.
`@sudoke/identity` is one answer. An app whose accounts live in an identity provider writes its own and installs no such package.

**Accounts stay where they are.** Register an identity source that reads the provider's:

```ts
registerIdentitySource({
  accountById: async (id) => {
    const account = await readProviderAccount(id)
    return account && { id: account.id, name: account.name, role: account.role, active: account.status === 'active' }
  },
})
```

- The kernel asks it for every identity, and once more **inside the transaction of every write**. A role that was taken away counts at once,
  unless the source keeps an old answer.
- `role` has to be a registered one. With any other, and with `active` other than `true`, the account is nobody. An
  unregistered role is said once on the standard error (`identity.role_not_registered`).
- It runs while the kernel handles a request, where `db` refuses to write ([reference](reference.md#5-reads)). What it wants to note
  on the way, such as the time an account was last seen, it writes through `outsideLedger(table)`.
- When the accounts cannot be read, let the error out. The caller is then told to retry. `undefined` means that there is no such account.

**Verify the provider's token yourself**, with the provider's keys, audience and expiry. Then let the kernel
load the account, and add what only the session knows:

```ts
async function identityOf(token: string): Promise<Identity | null> {
  const { payload } = await jwtVerify(token, providerJwks, { audience: 'authenticated' }) // your provider's audience
  const identity = await loadIdentity(String(payload.sub))        // role and status, from the source above
  return identity && { ...identity, session: { assurance: String(payload.aal ?? 'aal1') } }
}

const server = await buildMcpServer(appInfo, { resolveIdentity: () => identityOf(bearerTokenOf(request)) })
```

An agent of yours acts under a [delegation](domain-development-guide.md#8-accounts-and-delegations). Once your surface knows which one,
`loadIdentity(ownerId, { delegationId })` answers the agent's identity: the owner's rights, narrowed to the entries of the row, and `null` when the
delegation is not this owner's, revoked or expired. **Pass the delegation whenever there is one**: without it the answer is the owner, with every right.

Never use the provider's signing secret as that of `@sudoke/identity` to make its tokens pass
`identityFromToken`: that function knows nothing of audiences or assurance levels.

A resolver that answers `null` or throws has identified nobody, and the caller is told to sign in again. One
error is different: when the accounts cannot be read, `loadIdentity` throws a `GateError` that says so. Let it
pass, as `identityOf` above does. The MCP surface answers it as `gate.execution_failed` with
`recovery: retry`, and a REST surface answers 5xx: a database that is down must not sign everybody out.

**Require a strong session** where it matters:

```ts
{ name: 'user.setRole', allowedRoles: ['admin'], allowedAssurances: ['aal2'], … }
```

- A session whose `assurance` is not in the list is refused with `gate.assurance_required` (queries:
  `query.assurance_required`) and `recovery: reauthenticate` — the moment to start your second factor.
- The kernel compares names only. If `aal3` implies `aal2`, list both.
- An identity without an assurance, such as one from `identityFromToken`, never meets a requirement.
- Such commands are hidden from weaker sessions, in the catalog and in the tool list, and a stored result is
  not replayed to one.
- Rules that need more than a list ("a second factor only for other people's records") belong in your policy's
  `authorize`, which receives the same identity.

**Give agents a delegation, not a person's token.** A
[delegation](domain-development-guide.md#8-accounts-and-delegations) covers named commands, queries and targets until a
date, can be revoked, and names the agent in the audit.

## 6. Serverless and hot reload

- **Assemble once per module instance**: a module-level call, or a memoized promise that every route imports.
  Never assemble inside a request — the registries are sealed after the first execution, and registering twice
  throws.
- **Under a dev server that re-evaluates modules**, keep the assembled handle on `globalThis` and reuse it.
- **Postgres pools are per instance.** Size them for the platform:
  `postgresStorage({ …, options: { max: 1 } })` behind a transaction pooler. Keep `prepare: false`, the
  default.
- **Run the DDL in a migration** and pass `ensureSchema: false`, so a cold start changes nothing. Apply it before the code goes out:
  until then every request is refused ([operations](operations-guide.md#3-boot-and-schema-changes)).
- **Mind the CPU limit.** One password hash takes 150–200 ms and 32 MiB.
- On **Cloudflare Workers** a connection belongs to the request that opened it: register
  [`requestPostgresStorage`](https://unpkg.com/@sudoke/infra-postgres/README.md#a-connection-per-request) and open its scope in each handler.
