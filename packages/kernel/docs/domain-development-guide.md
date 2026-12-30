# Domain development guide

How to write the business half of an app: commands, events, queries, rights and the assembly. The files printed here form
one small app. The kernel's tests assemble and run them as they stand, so you can copy any of them to start.

0. [Five rules](#0-five-rules)
1. [From a request to a command](#1-from-a-request-to-a-command)
2. [The files of a domain](#2-the-files-of-a-domain)
3. [A command](#3-a-command)
4. [Events and projections](#4-events-and-projections)
5. [Queries](#5-queries)
6. [Steps that must come in order](#6-steps-that-must-come-in-order)
7. [Who may touch what](#7-who-may-touch-what)
8. [Accounts and delegations](#8-accounts-and-delegations)
9. [Undo](#9-undo)
10. [Assembly](#10-assembly)
11. [Checking your work](#11-checking-your-work)

## 0. Five rules

1. **Every write is a command.** `execute` returns events and changes nothing itself. The kernel applies your
   projection rules and records the audit in the same transaction.
2. **A refusal is a `GateError` with a registered code**, never a plain `Error`.
3. **An addition has all its parts**: the definition, its line in the registry, and a test that shows one success and one
   refusal. A new event type also has a contract, a projection rule and an undo answer.
4. **A new command starts from a one-page request**, not from code.
5. **One file, one command**: `commands/<object>/<verb>.ts`. The name is the path: `client.setRegion` is in
   `commands/client/setRegion.ts`.

The first three are the kernel's rules. The last two are the way this guide works, and so is its layout
([§2](#2-the-files-of-a-domain)), which adds one part: a line in both surface maps. `npm run check:app` and `npm run check:domain` find missing parts ([§11](#11-checking-your-work)).

## 1. From a request to a command

Write the request in plain language: one sentence (*why it hurts → who does what → what is true afterwards*), a
procedure, and rules. Each part becomes something in the code:

| In the request | Becomes |
|---|---|
| the action | a command |
| the desired outcome | an event |
| the procedure | nothing (one step) · a transition table (steps with a waiting state) · a batch (all at once) |
| the rules | checks at the matching stage: rights, preconditions, invariants, transitions |

- If the sentence needs "and", it is two requests.
- A rule must be expressible as a refusal: "a closed client cannot be changed", not "manage it properly".
- When something is missing that only the user can decide (a policy, an operational fact, what to store), ask. One question
  at a time, with options and a recommendation. Write the answer into the request.

| Why it hurts | Action | Outcome | Rules | Command |
|---|---|---|---|---|
| reports mix home and foreign clients | a manager sets the region | the client counts for that region | only their own clients · not the region it already has | `client.setRegion` |
| a folder sits under the wrong parent | an admin moves it | everything below it moves along | no cycles · no duplicate names | `folder.move` |
| a colleague left | an admin deactivates the account | sign-in and rights end at once | the history stays · can be reactivated | `user.setActive` |

## 2. The files of a domain

```
src/
  assemble.ts                     registers everything, seals                        §10
  domain/
    commands/index.ts             the list of commands                               §3
    commands/<object>/<verb>.ts   one command each                                   §3
    queries/<name>.ts             one query each                                     §5
    event-contracts.ts            the payload of every event type                    §4
    app-projector.ts              how events change the read tables                  §4
    error-codes.ts                the app's refusal codes                            §3
    transitions.ts                state machines                                     §6
    app-policy.ts                 who may touch what                                 §7
    undo.ts                       what can be undone                                 §9
    command-input-map.ts          input and output types for the surface             §3
    schema.ts                     the read tables                                    §4
```

Another layout works as well. If you keep this one, `"layoutChecks": true` lets `check:domain` check it
([§11](#11-checking-your-work)).

## 3. A command

<!-- runnable: src/domain/commands/client/setRegion.ts -->
```ts
import { z } from 'zod'
import { GateError, type CommandDefinition } from '@sudoke/kernel'
import { requireClient } from '../../clients.js'

const region = z.enum(['domestic', 'overseas'])
const input = z.object({
  clientId: z.uuid().describe('client id'),
  region: region.describe('where the client belongs from now on'),
}).strict()
const output = z.object({
  clientId: z.uuid().describe('client id'),
  region: region.describe('the region after the change'),
}).strict()

export const clientSetRegion: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'client.setRegion',
  version: '1.0.0',
  description: "Change a client's region",
  example: 'POST /api/commands/client.setRegion {"clientId":"…","region":"overseas"}',
  allowedRoles: ['admin', 'manager'],
  scope: 'client',
  targetOf: (i) => i.clientId,
  input,
  output,
  errors: ['client.not_found', 'client.same_region'],
  precondition: async (i) => void (await requireClient(i.clientId)),
  invariants: async (i) => {
    if ((await requireClient(i.clientId)).region === i.region)
      throw new GateError(6, 'invariant', `The client is ${i.region} already — nothing to change`, { code: 'client.same_region' })
  },
  execute: async (i, me) => {
    const { region: oldRegion } = await requireClient(i.clientId)
    return {
      events: [{
        type: 'client.regionChanged',
        aggregate_type: 'client',
        aggregate_id: i.clientId,
        payload: { clientId: i.clientId, oldRegion, newRegion: i.region, changedBy: me.userId },
      }],
      result: { clientId: i.clientId, region: i.region },
    }
  },
}
```

| Field | Stage | |
|---|---|---|
| `name` | 0 | `object.verb`. Never changes once deployed: it is how callers know the command |
| `version` | 4 | semver of the contract. Required |
| `description` · `example` | — | the manual an agent reads. Required |
| `allowedRoles` | 3 | at least one registered role |
| `allowedAssurances` | 3 | optional: how strongly the session must have signed in |
| `scope` · `targetOf` | 2, 3 | `'none'`, or a kind your policy understands plus how to find the target in the input |
| `input` | 4 | `.describe()` every field. `.strict()` refuses unknown ones |
| `precondition` | 5 | is the world in a state where this makes sense? |
| `invariants` | 6 | the rules of the request |
| `transition` | 7, 8 | [§6](#6-steps-that-must-come-in-order) |
| `execute` | 8 | returns `{ events, result }` |
| `output` | 8 | checked before the commit. `z.null()` when there is nothing to return |
| `errors` | — | the codes this command may refuse with |
| `destructive` | — | `false` when it only adds data: a hint for clients that ask before risky calls |
| `behaviorRevision` | — | bump it when the meaning changes but no schema does |

- **Everything that reads storage is `async`.** `targetOf` is not, and it may be called before the input is validated.
- **These functions read; they do not write.** `db` answers `get` and `all` in them, and refuses `run` and `exec` with
  `gate.direct_write`. Return an event, and let its rule write ([§4](#4-events-and-projections)).
- **`requestKey`, `dryRun` and `contract` are reserved** for the gate. An input that declares one is refused at registration.
- `invariants` and `execute` receive the identity of that moment: its `scopes` are what your policy's `scopesFor` answers
  inside the transaction.
- **Keep network calls out of `precondition`, `invariants` and `execute`.** They run inside the write transaction. Every
  other writer waits, and after a few seconds gets `gate.busy`. After 30 seconds without a statement (the default) the command
  itself is rolled back (`gate.idle_limit`), and what it sent elsewhere stays sent. Instead ask with a dry run, call the outside, then
  send the command with the answer in its input.
- **A password goes into the vault**, with `await setPassword(…)`, and into no event ([§8](#8-accounts-and-delegations)).

Shared checks live beside the commands. A refusal carries the code and, where it helps, the query that shows the current
state:

<!-- runnable: src/domain/clients.ts -->
```ts
import { db, GateError } from '@sudoke/kernel'

export interface Client { id: string; name: string; region: 'domestic' | 'overseas'; status: 'active' | 'closed'; manager_id: string | null }

export async function requireClient(id: string): Promise<Client> {
  const client = (await db.prepare('SELECT * FROM clients WHERE id = ?').get(id)) as Client | null | undefined
  if (!client)
    throw new GateError(5, 'precondition', 'This client does not exist — pick one from the list', { code: 'client.not_found', recovery: { query: 'clients' } })
  return client
}
```

<!-- runnable: src/domain/error-codes.ts -->
```ts
import type { ErrorCodeDefinition } from '@sudoke/kernel'

/** The sentence at the throw may be reworded; the code stays. canForce marks a warning that force: true may override */
export const errorCodes: Record<string, ErrorCodeDefinition> = {
  'client.not_found': { description: 'No such client', recovery: 'refresh' },
  'client.same_region': { description: 'The client has this region already', recovery: 'stop' },
  'client.name_taken': { description: 'Another client has this name', recovery: 'fix_input' },
  'client.not_yours': { description: 'Someone else looks after this client', recovery: 'stop' },
  'client.close_is_final': { description: 'Closing a client cannot be taken back', recovery: 'fix_input', canForce: true },
  'client.no_undo': { description: 'Registering and closing a client are not undone', recovery: 'stop' },
  'delegation.not_found': { description: 'No such delegation of yours', recovery: 'stop' },
  'delegation.no_undo': { description: 'Rights are granted and revoked by commands, never undone', recovery: 'stop' },
  'user.wrong_password': { description: 'The current password does not match', recovery: 'fix_input' },
}
```

A command that creates something makes the new id in `execute`:

<!-- runnable: src/domain/commands/client/register.ts -->
```ts
import { z } from 'zod'
import { db, GateError, type CommandDefinition } from '@sudoke/kernel'

const input = z.object({
  name: z.string().trim().min(1).max(80).describe('the name on the contract'),
  region: z.enum(['domestic', 'overseas']).describe('where the client belongs'),
  managerId: z.uuid().nullable().describe('the account that looks after the client, or null'),
}).strict()
const output = z.object({ clientId: z.uuid().describe('the new client') }).strict()

export const clientRegister: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'client.register',
  version: '1.0.0',
  description: 'Register a client',
  example: 'POST /api/commands/client.register {"name":"Daehyun","region":"domestic","managerId":null}',
  allowedRoles: ['admin'],
  scope: 'none',
  destructive: false,
  input,
  output,
  errors: ['client.name_taken'],
  invariants: async (i) => {
    if (await db.prepare('SELECT id FROM clients WHERE name = ?').get(i.name))
      throw new GateError(6, 'invariant', `A client named "${i.name}" exists already — choose another name`, { code: 'client.name_taken' })
  },
  execute: async (i) => {
    const clientId = crypto.randomUUID()
    return {
      events: [{ type: 'client.registered', aggregate_type: 'client', aggregate_id: clientId, payload: { clientId, ...i } }],
      result: { clientId },
    }
  },
}
```

A command exists once it is in the list. REST routes and MCP tools follow by themselves; the surface also needs its
types:

<!-- runnable: src/domain/commands/index.ts -->
```ts
import type { CommandDefinition } from '@sudoke/kernel'
import { clientClose } from './client/close.js'
import { clientRegister } from './client/register.js'
import { clientSetRegion } from './client/setRegion.js'
import { delegationIssue } from './delegation/issue.js'
import { delegationRevoke } from './delegation/revoke.js'
import { userChangePassword } from './user/changePassword.js'

export const commands: CommandDefinition[] = [clientRegister, clientSetRegion, clientClose, delegationIssue, delegationRevoke, userChangePassword]
```

<!-- runnable: src/domain/command-input-map.ts -->
```ts
import type { CommandDefinition } from '@sudoke/kernel'
import type { clientClose } from './commands/client/close.js'
import type { clientRegister } from './commands/client/register.js'
import type { clientSetRegion } from './commands/client/setRegion.js'
import type { delegationIssue } from './commands/delegation/issue.js'
import type { delegationRevoke } from './commands/delegation/revoke.js'
import type { userChangePassword } from './commands/user/changePassword.js'

type InputOf<D> = D extends CommandDefinition<infer I, any> ? I : never
type OutputOf<D> = D extends CommandDefinition<any, infer O> ? O : never

/** Types only: importing this file pulls no kernel code into the surface's bundle */
export interface CommandInputs {
  'client.register': InputOf<typeof clientRegister>
  'client.setRegion': InputOf<typeof clientSetRegion>
  'client.close': InputOf<typeof clientClose>
  'delegation.issue': InputOf<typeof delegationIssue>
  'delegation.revoke': InputOf<typeof delegationRevoke>
  'user.changePassword': InputOf<typeof userChangePassword>
}
export interface CommandOutputs {
  'client.register': OutputOf<typeof clientRegister>
  'client.setRegion': OutputOf<typeof clientSetRegion>
  'client.close': OutputOf<typeof clientClose>
  'delegation.issue': OutputOf<typeof delegationIssue>
  'delegation.revoke': OutputOf<typeof delegationRevoke>
  'user.changePassword': OutputOf<typeof userChangePassword>
}
```

### Schemas

Contracts are zod 4. The kernel publishes their structure, so callers learn types, required fields and limits from it.

- **`.default(v)` and `.prefault(v)` are different contracts.** `.default` answers a missing field with `v` as it is;
  `.prefault` sends `v` through the checks first.
- Prefer `z.uuid()`, `z.email()`, `z.iso.datetime()` over the method forms.
- A `.refine()` or `.transform()` shows only *that* it is there. When its body changes meaning, raise `behaviorRevision`.
- Keep to what JSON can carry. The catalog shows `z.map`, `z.set` and the like as `unsupported(…)`. A contract the kernel
  cannot read at all, such as one with a `z.symbol()`, does not boot.
- **A default function answers the same value on every call, or one that comes from the clock or from chance.**
  `.default(() => [])` is published as its value. Of `.default(() => crypto.randomUUID())`, or of today's date, the contract
  says only that it is dynamic, and the boot lists it (`assembly.dynamic_default`). When a dynamic default begins to mean
  something else, raise `behaviorRevision`. In a default function
  - use no value that differs by server or process, such as a host name, a setting or a time taken once at the start:
    servers would disagree about the revision. Compute it in the handler (`execute`);
  - have no side effects, and build no state from the clock. zod calls the function whenever a value is missing, and the
    kernel twice at boot, once with clocks more than a year ahead;
  - on Workers, write `.default(() => Date.now())`, and never use a clock taken before (`const now = Date.now`). That clock
    stands at 0 while a module starts, and the kernel records the 0 without a warning.

The details: [what a revision contains](reference.md#what-a-revision-contains).

### Marking secrets and personal data

Mark a field with `secret(schema)` when its value must not be kept, and with `personal(schema)` when it is about a
person:

<!-- runnable: marks.ts -->
```ts
import { z } from 'zod'
import { personal, secret } from '@sudoke/kernel'

/** An account that starts with a password somebody has to hand over */
export const accountOpenInput = z.strictObject({
  email: personal(z.email()),
  invitation: secret(z.string()),
  phones: z.array(personal(z.string())).default([]),
})
export const accountOpenOutput = z.strictObject({ id: z.uuid(), temporaryCode: secret(z.string()) })
/** An event may hold personal data and never a secret */
export const accountOpened = z.strictObject({ id: z.uuid(), email: personal(z.email()) })
```

A name rule also hides fields with "pass" in their name and those listed in `secretFields`. It is only a safety net, so mark
what is secret:

| Where a value could stay | Name rule | `secret(…)` | `personal(…)` |
|---|---|---|---|
| the audit of a success | left out | left out | kept |
| `attempts`, and what the refusal observer is told | left out | left out | kept |
| the stored result of a request with a `requestKey` | **kept** | left out | kept |
| an event in the ledger | **kept**, with a warning at boot | the boot fails | kept |
| `readLedger` and `readAttempts` | hidden, also in old rows | not looked at: there should be nothing left to hide | shown |
| the values in an undo preview | hidden, with the group around it | hidden, with the group around it, if the compensation command's input has the mark | shown |

- **A secret in a result is answered once.** A resend with the same `requestKey` gets the stored result without it, and
  `omitted: ['temporaryCode']`. Give the caller a command that issues a new one.
- **A secret has no place in an event**: every projection rule, every reader of the ledger and every backup would get it.
  Keep the value in a table outside the ledger, and only a reference to it in the event.
- **Mark the fields, not the object around them.** A mark on a `z.string()` survives everything. One on a whole object is
  lost silently by `.strict()`, `.extend()`, `.pick()`, `.partial()` and [others](reference.md#marks). If the whole object
  has to be marked, put the mark last: `secret(z.object({…}).strict())`.
- A mark works in nested objects, unions and lists, and inside or outside of `.optional()`, `.nullable()` and `.default()`.
  A marked element of a list becomes `null`, so the others keep their positions. A field that one option of a union marks is
  marked in all of them. A mark on a whole input or output covers all of it.
- **A mark does not find** a secret inside a text that is not marked, or in a field declared as `z.any()`. A sentence of
  your own in a `refine` or a `GateError` is recorded as you write it: do not quote a marked value.
- **A record keeps only what the contract knows.** A mistyped field is named, and its value is not kept
  ([what is recorded](reference.md#what-is-recorded)).
- Marks are part of the revision: after adding one, clients read the catalog again. On a query a mark is published and does
  nothing else, because reads are not recorded.
- `personal` changes nothing about how a value is recorded. It says which fields go when
  [a person's data has to go](#erasing-a-persons-data).

## 4. Events and projections

An event states what happened, with every field a reader will need later, and never a whole table row. It is kept forever
and cannot be corrected, so put no secret in it: no token, no password hash ([marks](#marking-secrets-and-personal-data)).

<!-- runnable: src/domain/event-contracts.ts -->
```ts
import { z } from 'zod'

const region = z.enum(['domestic', 'overseas'])

/** Every event type the app writes. A payload that breaks its contract never reaches the ledger */
export const eventContracts = {
  'client.registered': z.object({ clientId: z.uuid(), name: z.string(), region, managerId: z.uuid().nullable() }).strict(),
  'client.regionChanged': z.object({ clientId: z.uuid(), oldRegion: region, newRegion: region, changedBy: z.string() }).strict(),
  'client.closed': z.object({ clientId: z.uuid(), closedBy: z.string() }).strict(),
  'delegation.issued': z.object({
    id: z.uuid(), subjectId: z.string(), name: z.string(), scopes: z.array(z.string()), issuedAt: z.string(), expiresAt: z.string(),
  }).strict(),
  'delegation.revoked': z.object({ id: z.uuid(), revokedAt: z.string() }).strict(),
  'user.passwordChanged': z.object({ userId: z.string() }).strict(), // that it happened, and nothing of the password
}
```

**The ledger records what the contract makes of the payload**, not the object `execute` returned: declared fields only,
with the contract's defaults and transforms applied. Write every object of a contract with `.strict()`, nested ones too. A
field you forgot to declare is then refused in your first test. An object that would drop the field in silence does not boot;
the message names the contract and the place. Use `z.looseObject(…)` only where the event must keep fields nobody can name in
advance.

Rules fill the read tables, and the rules alone can rebuild them:

<!-- runnable: src/domain/app-projector.ts -->
```ts
import { db, type AppProjector } from '@sudoke/kernel'
import { identityOutsideTables } from '@sudoke/identity'

export const appProjector: AppProjector = {
  initTables: ['clients', 'delegations'],
  preservedTables: [],
  outsideTables: [...identityOutsideTables, { table: 'users', reason: 'accounts are created by ensureUser, and no event tells of them' }],
  rules: (on) => {
    on.tables({ writes: ['clients'] }, () => {
      on('client.registered', async (e) => {
        await db.prepare('INSERT INTO clients (id, name, region, status, manager_id) VALUES (?, ?, ?, ?, ?)').run(e.clientId, e.name, e.region, 'active', e.managerId)
      })
      on('client.regionChanged', async (e) => {
        await db.prepare('UPDATE clients SET region = ? WHERE id = ?').run(e.newRegion, e.clientId)
      })
      on('client.closed', async (e) => {
        await db.prepare('UPDATE clients SET status = ? WHERE id = ?').run('closed', e.clientId)
      })
    })
    on.tables({ writes: ['delegations'] }, () => {
      on('delegation.issued', async (e) => {
        await db.prepare('INSERT INTO delegations (id, subject_id, name, scopes, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)')
          .run(e.id, e.subjectId, e.name, JSON.stringify(e.scopes), e.issuedAt, e.expiresAt)
      })
      on('delegation.revoked', async (e) => {
        await db.prepare('UPDATE delegations SET revoked_at = ? WHERE id = ?').run(e.revokedAt, e.id)
      })
    })
    on('user.passwordChanged', async () => {}, { writes: [] })
  },
}
```

**List each of your tables once, as one of three kinds:**

| List | The table | In a replay |
|---|---|---|
| `initTables` | is filled by projection rules and nothing else | emptied and filled again |
| `preservedTables`, with a reason | is updated by rules, but something else fills it too | keeps its rows, and the rules that run write to it again. The reason has to cover that |
| `outsideTables`, with a reason | is explained by no event, and no rule writes it: a queue, a cache, a table another system owns | not touched |

**Declare which tables each rule writes:**

- `on.tables({ writes: […] }, () => { … })` declares it for all the rules inside.
- `on('client.closed', apply, { writes: ['clients', 'stats'] })` declares it for one rule, and *replaces* what its group says.
  `writes: []` means that the rule changes no table.
- A rule that deletes also names the tables whose foreign keys carry the deletion on (`ON DELETE CASCADE`, `SET NULL`).
- A rule that reads another table of `initTables` names it in `reads`: the two are then rebuilt together. Tables of the
  other two lists may stand there too, but no rebuild empties them, so a replay begins with today's rows, and the boot
  points that out ([when it is acceptable](reference.md#6-projections-and-replay)).
- The app does not boot with a rule that writes an unlisted table, or with an init table that no rule fills.

**`users` and `delegations` are declared like the others.** Here events fill `delegations`, and `ensureUser` creates the
accounts, so `users` is outside the ledger. With commands and rules for the other accounts it belongs in `preservedTables`
([§8](#8-accounts-and-delegations)). `identityOutsideTables` is the password vault of `@sudoke/identity`.

<!-- runnable: src/domain/schema.ts -->
```ts
import { db } from '@sudoke/kernel'

export async function ensureAppSchema(): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, region TEXT NOT NULL, status TEXT NOT NULL, manager_id TEXT
  )`)
}
```

- A rule runs again on every replay: use `ctx.ts` for times, never the clock, chance or the network.
- Every event type needs a rule, even an empty one. The app does not boot without it.
- `await` every statement. A forgotten one runs outside the transaction.
- `get` answers `undefined` on SQLite and `null` on Postgres when there is no row. Test with `!row`.

**Tables outside the ledger** hold rows that no event explains and no replay brings back: a queue of mails to send, a
counter of failed attempts, a cache. List such a table in the projector, and write it from a hook through a handle of its
own:

```ts
import { outsideLedger } from '@sudoke/kernel'

// in the projector: outsideTables: [{ table: 'mail_queue', reason: 'mails wait here until they are sent' }]

const mails = outsideLedger('mail_queue') // or 'public.mail_queue'

// in execute: the mail is queued if the command commits, and only then
await mails.prepare('INSERT INTO mail_queue (id, client_id) VALUES (?, ?)').run(crypto.randomUUID(), i.clientId)
```

- Write from `execute`: the row is committed or rolled back with the command. A dry run, an undo preview, a query and the
  policy's first look at a request have no such transaction, so what a hook writes there stays.
- Put what a screen or a rule relies on into an event. These rows have no history, no undo and no audit.
- To count refused requests, such as wrong codes, write from the [refusal observer](reference.md#the-refusal-observer): a
  row that `execute` wrote is rolled back with the refusal.
- `db` still writes in projection rules, and outside a kernel call: the schema above, a migration, a script, a route of your
  own.

**History screens show one sentence per event**, written by the surface in its users' language. A surface in the same
repository can take the event types from the domain, as a type only. The compiler then reports an event without a sentence:

<!-- runnable: surface/main/src/summary.ts -->
```ts
import type { eventContracts } from '../../../src/domain/event-contracts.js'

type EventType = keyof typeof eventContracts

const sentences: Record<EventType, (e: any) => string> = {
  'client.registered': (e) => `Registered ${e.name}`,
  'client.regionChanged': (e) => `Region changed from ${e.oldRegion} to ${e.newRegion}`,
  'client.closed': () => 'Closed the client',
  'delegation.issued': (e) => `Gave ${e.name} access until ${e.expiresAt.slice(0, 10)}`,
  'delegation.revoked': () => 'Took the access back',
  'user.passwordChanged': () => 'Changed the password',
}

export const summarize = (type: string, e: any): string =>
  Object.hasOwn(sentences, type) ? sentences[type as EventType](e) : type
```

**To read past events in a command**, use the kernel's functions, never the `events` table:

```ts
const later = await readDomainEventsAfter(seq, { types: ['client.regionChanged'], aggregateIds: [clientId] })
```

All of them are in [Reads](reference.md#5-reads). Their payloads are complete, so never show them to a person; screens use
`readLedger`.

### Changing the shape of an event

A recorded event stays as it was written. Say how a payload of one version becomes one of the next, and every reader sees
only the present shape.

Here a contact was first recorded with one `fullName`:

<!-- runnable: event-translations.ts -->
```ts
import { z } from 'zod'
import { registerEventContracts, registerEventTranslations, registerEventVersions } from '@sudoke/kernel'

export function registerContactEvents(): void {
  // 1. the contract says what is written from now on
  registerEventContracts({
    'contact.added': z.object({ contactId: z.string(), givenName: z.string(), familyName: z.string() }).strict(),
  })
  // 2. its version goes up by one
  registerEventVersions({ 'contact.added': 2 })
  // 3. one step per version, under the version it READS
  registerEventTranslations({
    'contact.added': {
      1: ({ fullName, ...rest }: { contactId: string; fullName: string }) => {
        const [givenName, ...others] = fullName.split(' ')
        return { ...rest, givenName, familyName: others.join(' ') }
      },
    },
  })
}
```

Then:

4. **Change the readers** to the new shape and nothing else: projection rules, undo declarations and handlers, commands
   that read past events, the sentences of history screens. Remove their fallbacks for the old shape.
5. **Check the steps against real events.** `verifyEventTranslations()` on a restored backup translates every old event of
   the ledger and compares it with the present contract. `[]` means that all of them fit
   ([operations](operations-guide.md#when-the-shape-of-an-event-changes)).
6. **Rebuild** the tables whose rules now fill something new.

Rules for a step:

- **It is a pure, synchronous function of the payload.** No database, no clock, no randomness: an event has to read the same
  in a year. `db`, `outsideLedger`, `storageOf()` and a promise are refused, reads too. The kernel cannot see a
  `Date.now()`; leave it out yourself.
- **It leads one version up.** For the next change add `2: …` and leave the first step alone: a row of version 1 goes
  through both. The app does not boot while a step is missing.
- **It fills in everything the contract would fill in**, defaults included. Only what is written passes the contract, not
  what is read.
- For what the old event never knew, put `null` there and let the contract allow it.
- If a step throws, the read fails, and the command or replay with it. No reader gets a payload that was not translated.

**An added optional field needs no version and no translation; everything else needs both.** An old event without the field
still fits the contract. The [release check](operations-guide.md#8-releases-and-their-manifests) draws the line for you:

| Change | Release check |
|---|---|
| a new field that is `.optional()`, `.nullish()` or `z.exactOptional(…)`, at the top or in a nested strict object, a list or a union | passes |
| a new field with a default | reported: nothing fills the value into an old event, although the contract promises it. Make the field optional, or raise the version and let the step fill it in |
| a required field; a field removed, renamed or of another type; any other constraint; required made optional or the reverse | reported |
| a field added to an open object (`z.looseObject`) | reported: old events may hold something else under that name |

### Erasing a person's data

No row of the ledger is ever deleted, but its content can go: `erasePersonalContent` blanks the fields that the contracts
mark `personal(…)`. It works only inside a command's `execute`, so the gate decides who may do it, it commits or rolls back
with the command, and the ledger tells that it was done.

<!-- runnable: erase-contact.ts -->
```ts
import { z } from 'zod'
import { db, erasePersonalContent, personal, type CommandDefinition, type ProjectionRules } from '@sudoke/kernel'

export const contactContracts = {
  'contact.registered': z.strictObject({ contactId: z.string(), name: personal(z.string()), email: personal(z.email()), plan: z.string() }),
  'contact.erased': z.strictObject({ contactId: z.string() }), // it names nobody
}

export const contactRules = (on: ProjectionRules): void =>
  on.tables({ writes: ['contacts'] }, () => {
    // in a replay after an erasure name and email are null here: the columns have to allow it
    on('contact.registered', async (p) => {
      await db.prepare('INSERT INTO contacts (id, name, email, plan) VALUES (?, ?, ?, ?)').run(p.contactId, p.name, p.email, p.plan)
    })
    // the live table: the kernel erases what was recorded, and this event blanks what is read
    on('contact.erased', async (p) => {
      await db.prepare('UPDATE contacts SET name = NULL, email = NULL WHERE id = ?').run(p.contactId)
    })
  })

export const eraseContact: CommandDefinition<{ contactId: string }> = {
  name: 'contact.erase', version: '1.0.0', allowedRoles: ['manager'], scope: 'none', destructive: true,
  description: 'Erase the personal data of a contact, in the history too. It cannot be undone',
  example: 'contact.erase {"contactId":"c1"}',
  input: z.strictObject({ contactId: z.string() }),
  output: z.object({ events: z.number(), fields: z.number() }),
  execute: async ({ contactId }) => {
    const { events, fields } = await erasePersonalContent({ aggregates: [{ aggregateType: 'contact', aggregateId: contactId }] })
    return {
      events: [{ type: 'contact.erased', aggregate_type: 'contact', aggregate_id: contactId, payload: { contactId } }],
      result: { events, fields },
    }
  },
}
```

The success audit has `kernelWork: [{ kind: 'content.personal_erased', events: 1, fields: 2, audits: 1, … }]`: counts and
never a value. Each changed event says in `contentErased` which command run did it, when, and which fields.

**What goes with the event.** The input and the result of the command that wrote it may hold the same name. For every
selected event the kernel therefore also erases the input and the subject's name in the audit record of its operation, and
the personal fields of the stored result.

- Records that belong to no selected event have to be selected themselves: attempts, commands without an event, and audit
  records from before 0.15 ([which rows a selection covers](reference.md#erasing-content)).
- The record of a refusal also loses its sentence, because it may hold a name. It keeps the stage and the code.
- If one operation wrote events about several people, such as an import, its audit record and stored result lose what they
  say about the others too; the events of the others stay. `sharedOperations` in the answer counts such operations.

What your app has to do:

- **Select everything that is about the person.** The kernel does not know. An order that repeats the customer's name is a
  target of its own: add it to `aggregates`.
- **Let rules, translations and handlers take the null.** A field marked personal can be `null` in any past event, whatever
  its contract says. `verifyProjectionTables()` on a copy, after an erasure there, finds the rules that cannot.
- **Blank the read tables with an event**, as above. The kernel does not do it and cannot tell that it is missing: the live
  rows then keep the data until the next rebuild.
- **Tell clients not to resend.** A resend of an old request is still answered, and its input is recorded as an attempt: the
  data is back. Erase or prune the attempts once more after a while ([operations](operations-guide.md#erasing-content)).
- **Declare the undo of the erasing event as `unavailable`.** An earlier change whose old value was erased cannot be undone
  either. `registerFieldUndo` answers `undo.content_erased`; a handler of your own checks `contentErased` of its source
  events and answers a blocker with that code.
- **Keep personal data out of the id of a target and out of request keys.** Those are never erased.
- **Erase what your refusal observer stored.** It was told the sentence and the input.

### Removing a retired field for good

[A new version](#changing-the-shape-of-an-event) that drops a field hides it from every reader, but the old rows still hold
it. When it must not be there, such as a password hash, use `dropRetiredContent`. It records old events again in the present
shape, and takes out of those of the present version what a strict contract does not declare. It takes the same selection as
`erasePersonalContent`, and touches neither personal fields nor the sentence of a refusal.

<!-- runnable: drop-retired.ts -->
```ts
import { z } from 'zod'
import { dropRetiredContent, readLedger, type CommandDefinition } from '@sudoke/kernel'

const PAGE = 1000

/** One page of the ledger. Call it with `after: 0`, then with the `next` it answers, until that is null */
export const dropRetired: CommandDefinition<{ after: number }> = {
  name: 'ledger.dropRetired', version: '1.0.0', allowedRoles: ['manager'], scope: 'none', destructive: true,
  description: 'Remove from the ledger what the contracts of today no longer hold. It cannot be undone',
  example: 'ledger.dropRetired {"after":0}',
  input: z.strictObject({ after: z.number().int().min(0) }),
  output: z.object({ next: z.number().nullable(), events: z.number(), audits: z.number() }),
  execute: async ({ after }) => {
    const rows = await readLedger({ after, limit: PAGE })
    if (rows.length === 0) return { events: [], result: { next: null, events: 0, audits: 0 } }
    const numbersOf = (kind: string) => rows.filter((r) => r.kind === kind).map((r) => r.seq)
    const { events, audits } = await dropRetiredContent({ events: numbersOf('domain'), audits: numbersOf('audit') })
    return { events: [], result: { next: rows.length < PAGE ? null : rows[rows.length - 1].seq, events, audits } }
  },
}
```

- **If the contract is open** (`z.looseObject`, `.catchall`, `z.any()`), nothing tells a retired field from one accepted on
  purpose, and a translation like `(p) => ({ ...p, plan: 'free' })` carries it along. Such events are refused until you name
  the fields: `dropRetiredContent(selection, { fields: { 'contact.registered': ['passwordHash'] } })`
  ([paths, and what else they reach](reference.md#naming-the-fields-to-drop)).
- **Run `verifyEventTranslations()` first.** What a translation answers has to fit the present contract, or the command
  fails and changes nothing. Afterwards the row is all there is: a field the translation forgot is lost.
- **The input in audit records and the stored results** keep what they would keep if they were recorded today. A field that
  the output lets through because it is not strict stays until you name it (`undeclaredLeft` counts such results). Of a
  command that no longer exists the whole input and result go.
- Leave the translation registered. Other rows and other databases still need it.

Both erasures are final. How to go about them on a live system: [operations](operations-guide.md#erasing-content).

## 5. Queries

<!-- runnable: src/domain/queries/clients.ts -->
```ts
import { z } from 'zod'
import { db, type QueryDefinition } from '@sudoke/kernel'
import { mayRead } from '../app-policy.js'
import type { Client } from '../clients.js'

export const clients: QueryDefinition = {
  name: 'clients',
  version: '1.0.0',
  description: 'The clients the caller may see, by name',
  scope: 'client.read', // the app policy judges each call, like a command's
  params: {
    clientId: z.uuid().optional().describe('only this client'),
    region: z.enum(['domestic', 'overseas']).optional().describe('only this region'),
  },
  targetOf: ({ clientId }) => clientId, // undefined: the caller's whole range
  callerScoped: true, // a promise: for the whole range, the handler returns only rows the caller may see
  targetOfRow: (row: { id: string }) => row.id, // and the kernel checks it
  output: z.array(
    z.object({ id: z.uuid(), name: z.string(), region: z.string(), status: z.string(), managerId: z.uuid().nullable() }).strict(),
  ),
  handler: async ({ clientId, region }, me, frame) => {
    const rows = (await db.prepare('SELECT * FROM clients ORDER BY name').all()) as Client[]
    return rows
      .filter((c) => mayRead(me!, c.id, frame?.delegationTargets) && (!clientId || c.id === clientId) && (!region || c.region === region))
      .map((c) => ({ id: c.id, name: c.name, region: c.region, status: c.status, managerId: c.manager_id }))
  },
}
```

**Who may ask**

- `allowedRoles` limits a query to roles; leaving it out opens it to everyone signed in. Never check the role inside the
  handler: the catalog would promise something else.
- `public: true` answers without a login. Use it for what a login screen needs and little else.
- **`scope` and `targetOf`** are for a query that reads something of one target. The kernel asks the delegation and then your
  policy's `authorize` before the handler runs, on every surface. `targetOf` may be `async`, for a target that has to be
  looked up.
- Leave `scope` out when the answer belongs to no target. An agent whose delegation is limited to targets then cannot call
  the query at all.

**Which rows**

- **A call without a target** asks for the caller's whole range. `authorize` gets `undefined` and allows it, or refuses it
  ("name one client"). The handler then filters the rows, by the caller's scope and by `frame.delegationTargets`: the targets
  an agent is limited to, or `undefined` when its delegation limits none.
- **`callerScoped: true`** is the promise that the handler does so. Without it, an agent limited to targets has to name one.
- **`targetOfRow`** lets the kernel hold the handler to that promise. If one row is outside, the caller gets
  `query.scope_violation` and none of the rows. In tests, `scopeViolations(name, result, me)` names the rows' targets.
- **`rowsOf`** says where the rows are in an answer like `{ items: […], total }`: `rowsOf: (page) => page.items`. Without it
  the kernel takes the whole object for one row and checks none of the items. Join several lists:
  `rowsOf: (r) => [...r.mine, ...r.shared]`.
- When an answer has rows and none names a target, nothing was checked. `scopeViolations` says so in one line, and the
  standard error once (`row_check.no_target`). It can be a false alarm where rows without a target are right
  ([what to do, and what counts as empty](reference.md#5-reads)).

**Sums, and rows about people who belong to several targets, cannot be checked this way.** Declare no `targetOfRow` there:

- **Filter by the caller's own range first**, the targets this person may see, and then by `frame.target` and
  `frame.delegationTargets`. For a person who names no target **both are `undefined`**: a handler that goes by them alone
  answers the sum over everybody's targets, and nothing in the kernel notices.
- **Write a test for it.** Ask **as a person, not through a delegation, and without a target**: somebody who may see A only,
  with data of B in the database. Compare the numbers. Then ask once more as an agent limited to A.

**Everything else**

- A query reads. `db` refuses to write in `targetOf`, `targetOfRow`, `rowsOf` and the handler, as it does in a command. To
  fill a cache on the way, write through `outsideLedger(table)`.
- Parameters arrive as text from a URL. `z.coerce.number()` turns them into numbers.
- To refuse, for a missing record for example, throw a `GateError` with a registered code, from the handler or from
  `targetOf`. Any other exception tells the caller to try again later.
- `output` is published, and compared with real answers by your tests (`contractViolations`), not on every call.

## 6. Steps that must come in order

When something waits between steps, write the steps down as a table instead of testing the status in every command. Stage 7
enforces it, and the catalog shows callers which step is legal next.

Before the run, a rule must lead away from the current status. After your projection rules ran, still in the same
transaction, the kernel asks `current` again. Unless the status is one such a rule leads to, everything is taken back with
`gate.transition_mismatch`. A dry run ends before the run, so it cannot see a mismatch.

<!-- runnable: src/domain/transitions.ts -->
```ts
import type { TransitionRule } from '@sudoke/kernel'

export const clientTransitions: TransitionRule[] = [
  { from: 'active', to: 'closed', command: 'client.close', roles: ['admin'] },
]
```

<!-- runnable: src/domain/commands/client/close.ts -->
```ts
import { z } from 'zod'
import { GateError, type CommandDefinition } from '@sudoke/kernel'
import { requireClient } from '../../clients.js'

const input = z.object({
  clientId: z.uuid().describe('client id'),
  force: z.boolean().optional().describe('true after the person confirmed that closing is final'),
}).strict()
const output = z.object({ clientId: z.uuid() }).strict()

export const clientClose: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'client.close',
  version: '1.0.0',
  description: 'Close a client for good. Refuses once as a warning; send force: true to confirm',
  example: 'POST /api/commands/client.close {"clientId":"…","force":true}',
  allowedRoles: ['admin'],
  scope: 'none',
  input,
  output,
  errors: ['client.not_found', 'client.close_is_final'],
  transition: {
    machine: 'client',
    command: 'client.close',
    current: async (i) => ({ id: i.clientId, status: (await requireClient(i.clientId)).status }),
  },
  invariants: async (i) => {
    if (!i.force) throw new GateError(6, 'invariant', 'Closing a client is final. Send force: true to close it', { code: 'client.close_is_final' })
  },
  execute: async (i, me) => ({
    events: [{ type: 'client.closed', aggregate_type: 'client', aggregate_id: i.clientId, payload: { clientId: i.clientId, closedBy: me.userId } }],
    result: { clientId: i.clientId },
  }),
}
```

- **Several rules from one status**, such as approve or reject: without more, any of them will do. When the caller chooses,
  say how: `target: (i) => i.decision`. A choice the table does not allow is refused before anything runs, and the run
  must end exactly there. No field name has a meaning of its own.
- **A command that creates its target** has none before the run. `current` receives the command's result as its second
  argument, and only the second time: `current: async (i, made) => made ? { id: made.id, status: await statusOf(made.id) } :
  { id: null, status: 'none' }`, with a rule `{ from: 'none', to: 'draft', … }`.
- **A command that deletes its target** needs a name for "gone": let `current` answer a status such as `'deleted'` when the
  row is missing, and let the rule lead there.

`client.close` also shows the **warning pattern** for work that is hard to take back: refuse once with a `canForce` code, run
when the caller comes back with `force: true`. If the thing disappears, leave a snapshot in the event so that it can be
restored.

## 7. Who may touch what

`allowedRoles` answers "may a manager do this at all". Your policy answers "may *this* manager do it to *this* client".

Commands with a `scope` other than `'none'` ask it at the request and again inside the transaction, queries with a `scope`
before they read. Every write asks `scopesFor` once more, with or without a `scope`, so keep that to a short read.

<!-- runnable: src/domain/app-policy.ts -->
```ts
import { db, type AppPolicy, type Identity } from '@sudoke/kernel'

export const appPolicy: AppPolicy = {
  /** What an account is responsible for. Becomes identity.scopes */
  scopesFor: async (role, userId) =>
    role === 'admin' ? ['*'] : ((await db.prepare('SELECT id FROM clients WHERE manager_id = ?').all(userId)) as { id: string }[]).map((c) => c.id),
  /** Stage 3: may this caller act on this target, or read it? null means yes */
  authorize: async (me, scope, clientId) => {
    if (clientId === undefined && scope === 'client.read') return null // a list: the handler returns the caller's own
    return me.scopes.includes('*') || (clientId !== undefined && me.scopes.includes(clientId))
      ? null
      : { reason: 'Someone else looks after this client', code: 'client.not_yours' }
  },
  /** Stage 2: does a delegation written as "client.setRegion:<client id>" or "read:clients:<client id>" cover this target? */
  delegationCovers: async (clientId, targets) => targets.includes(clientId),
}

/** The same rule for one row: the caller's own clients, and for an agent limited to some, only those. The kernel read
 * `delegated` off the delegation; never work it out from the entries yourself */
export function mayRead(me: Identity, clientId: string, delegated?: readonly string[]): boolean {
  const own = me.scopes.includes('*') || me.scopes.includes(clientId)
  return own && (!delegated || delegated.includes(clientId))
}
```

`authorize` also receives `me.session`, for rules about how strongly someone signed in.

## 8. Accounts and delegations

The kernel asks who somebody is at every request and again when a write runs, so a change of role, a deactivated account or
a revoked delegation counts at once. It asks an **identity source** that the app registers. Here that is
[`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity), with accounts in a table of the app's database. With an
identity provider it is [a function of yours](integration-guide.md#5-authenticating-callers-yourself), and there is no table
of accounts.

| Table | Columns | Whose |
|---|---|---|
| `users` | `id` · `email` · `name` · `role` · `status` (`active`; anything else is refused) · `password` (unused, stays empty) | `@sudoke/identity` |
| `user_credentials` | password hashes, the vault. Written by `setPassword`, `removePassword`, `ensureUser` and a login | `@sudoke/identity` |
| `delegations` | `id` · `subject_id` (whose rights) · `name` (the agent) · `scopes` (JSON list) · `issued_at` · `expires_at` · `revoked_at` | the kernel |

**`users` and `delegations` are filled by your events:**

- `user.register`, `user.setRole` and `user.setActive` are ordinary commands whose projection rules write `users`.
- The very first account comes from `ensureUser`, and no event tells of it. So the table is one of `preservedTables`, and the
  rule for a new account inserts **or updates** ([example](https://unpkg.com/@sudoke/identity/README.md#passwords-and-the-vault));
  otherwise a rebuild stops at the rows that are still there.
- On Postgres with a kernel schema of its own, write `sudoke.users` and `sudoke.delegations`.
- An account whose role `registerRoles` does not list is nobody.

**A password is in no event.** The event says that it changed. The hash goes into the vault, in the same transaction:

<!-- runnable: src/domain/commands/user/changePassword.ts -->
```ts
import { z } from 'zod'
import { GateError, secret, type CommandDefinition } from '@sudoke/kernel'
import { checkPassword, setPassword } from '@sudoke/identity'

const input = z.object({
  current: secret(z.string()).describe('the password of today'),
  next: secret(z.string().min(10)).describe('the new one, at least ten characters'),
}).strict()

export const userChangePassword: CommandDefinition<z.infer<typeof input>, null> = {
  name: 'user.changePassword',
  version: '1.0.0',
  description: 'Change your own password',
  example: 'POST /api/commands/user.changePassword {"current":"…","next":"…"}',
  allowedRoles: ['admin', 'manager'],
  scope: 'none',
  input,
  output: z.null(),
  errors: ['user.wrong_password'],
  invariants: async (i, me) => {
    // an agent acts for its owner, but does not take the account over
    if (me.delegation) throw new GateError(2, 'delegation', 'An agent cannot change the password of its owner', { code: 'gate.delegation_denied' })
    if (!(await checkPassword(me.userId, i.current)))
      throw new GateError(6, 'invariant', 'The current password does not match', { code: 'user.wrong_password' })
  },
  execute: async (i, me) => {
    await setPassword(me.userId, i.next)
    return { events: [{ type: 'user.passwordChanged', aggregate_type: 'user', aggregate_id: me.userId, payload: { userId: me.userId } }], result: null }
  },
}
```

A command that creates an account calls `setPassword` the same way and answers a temporary password in a field marked
`secret`. One that takes a password away calls `removePassword(userId)`.

**A delegation** lends an agent part of one person's rights, and only what its entries say:

| Entry | Commands | Queries |
|---|---|---|
| `'*'` · `'*:target'` | all · all, for this target | all · all, for this target |
| `'command'` · `'command:target'` | this one · for this target | none |
| `'read:*'` · `'read:*:target'` | none | all · all, for this target |
| `'read:query'` · `'read:query:target'` | none | this one · for this target |

- An agent that may write a client may therefore not read it unless an entry says so.
- An entry with a target never covers a command or query without a `scope`: nothing would prove the target.
- Where your code has to know what an entry covers, such as a screen that lists delegations, ask `delegationGrantOf(entry)`
  and do not take the text apart ([reference](reference.md#3-identity)).

<!-- runnable: src/domain/commands/delegation/issue.ts -->
```ts
import { z } from 'zod'
import { secret, type CommandDefinition } from '@sudoke/kernel'
import { issueDelegationToken } from '@sudoke/identity'

const input = z.object({
  name: z.string().trim().min(1).max(40).describe('who will act — shown in the history as the actor'),
  scopes: z.array(z.string().min(1)).max(20).describe("what it may do: 'client.setRegion' or 'client.setRegion:<client id>', and what it may read: 'read:clients' or 'read:clients:<client id>'"),
  days: z.number().int().min(1).max(365).describe('valid for this many days'),
}).strict()
const output = z.object({ id: z.uuid(), token: secret(z.string()).describe('shown once — it is not stored'), expiresAt: z.string() }).strict()

export const delegationIssue: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'delegation.issue',
  version: '1.0.0',
  description: 'Give an agent part of your own rights, for a limited time',
  example: 'POST /api/commands/delegation.issue {"name":"night-runner","scopes":["client.setRegion","read:clients"],"days":30}',
  allowedRoles: ['admin', 'manager'],
  scope: 'none',
  input,
  output,
  execute: async (i, me) => {
    const id = crypto.randomUUID()
    const issuedAt = new Date()
    const expires = new Date(issuedAt.getTime() + i.days * 86_400_000)
    const expiresAt = expires.toISOString()
    return {
      events: [{
        type: 'delegation.issued', aggregate_type: 'delegation', aggregate_id: id,
        payload: { id, subjectId: me.userId, name: i.name, scopes: i.scopes, issuedAt: issuedAt.toISOString(), expiresAt },
      }],
      result: { id, token: issueDelegationToken({ id, subjectId: me.userId, name: i.name, scopes: i.scopes }, expires), expiresAt },
    }
  },
}
```

<!-- runnable: src/domain/commands/delegation/revoke.ts -->
```ts
import { z } from 'zod'
import { db, GateError, type CommandDefinition } from '@sudoke/kernel'

const input = z.object({ id: z.uuid().describe('delegation id') }).strict()

export const delegationRevoke: CommandDefinition<z.infer<typeof input>, null> = {
  name: 'delegation.revoke',
  version: '1.0.0',
  description: 'Take a delegation back. The agent is refused from the next request on',
  example: 'POST /api/commands/delegation.revoke {"id":"…"}',
  allowedRoles: ['admin', 'manager'],
  scope: 'none',
  input,
  output: z.null(),
  errors: ['delegation.not_found'],
  invariants: async (i, me) => {
    if (!(await db.prepare('SELECT id FROM delegations WHERE id = ? AND subject_id = ? AND revoked_at IS NULL').get(i.id, me.userId)))
      throw new GateError(6, 'invariant', 'You have no such active delegation', { code: 'delegation.not_found' })
  },
  execute: async (i) => ({
    events: [{ type: 'delegation.revoked', aggregate_type: 'delegation', aggregate_id: i.id, payload: { id: i.id, revokedAt: new Date().toISOString() } }],
    result: null,
  }),
}
```

The token is answered once. It is marked with `secret(…)`, so it is in no stored result, and a resend with the same
`requestKey` answers `omitted: ['token']` instead. If the first answer was lost, revoke that delegation and issue a new
one.

## 9. Undo

Every event type needs an answer, or the app does not boot: how it is undone, or why not. For ordinary changes, declare the
previous value and the command that restores it:

<!-- runnable: src/domain/undo.ts -->
```ts
import { db, queryAccessOf, registerFieldUndo, registerUndoPolicies, registerUndoReadGate, registerUndoTouches, GateError } from '@sudoke/kernel'
import { mayRead } from './app-policy.js'
import { clients } from './queries/clients.js'

export function registerUndo(): void {
  // who may learn about a past operation of a client: whoever may read the client
  registerUndoReadGate(async (source, me) => {
    const client = source.events.find((e) => e.aggregateType === 'client')
    const access = queryAccessOf(clients, me)
    const delegated = access.visible && access.restriction?.type === 'delegation-targets' ? access.restriction.targets : undefined
    if (client && !(access.visible && mayRead(me, client.aggregateId, delegated))) throw new GateError(3, 'policy', 'Someone else looks after this client', { code: 'client.not_yours' })
  })
  registerFieldUndo({
    id: 'client-region-undo', version: '1.0.0', command: 'client.setRegion',
    events: {
      'client.regionChanged': { fields: { region: (p) => p.oldRegion }, input: (e) => ({ clientId: e.aggregateId, region: e.payload.oldRegion }) },
    },
    current: async (id) => ((await db.prepare('SELECT region FROM clients WHERE id = ?').get(id)) ?? null) as { region: string } | null,
  })
  registerUndoPolicies({
    'client.registered': { kind: 'unavailable', category: 'irreversible', code: 'client.no_undo', reason: 'Close the client instead' },
    'client.closed': { kind: 'unavailable', category: 'irreversible', code: 'client.no_undo', reason: 'A closed client stays closed. Register it again' },
    'delegation.issued': { kind: 'unavailable', category: 'security', code: 'delegation.no_undo', reason: 'Revoke the delegation instead' },
    'delegation.revoked': { kind: 'unavailable', category: 'security', code: 'delegation.no_undo', reason: 'Issue a new delegation instead' },
    'user.passwordChanged': { kind: 'unavailable', category: 'security', code: 'undo.unavailable', reason: 'Nothing keeps the old password. Change it again' },
  })
  // what every other event touches, so that a later change blocks an undo it would overwrite
  registerUndoTouches({ 'client.registered': '*', 'client.closed': '*', 'delegation.issued': [], 'delegation.revoked': [], 'user.passwordChanged': [] })
}
```

Which types to open, and how to plan deletes and merges: [undo scope guide](undo-scope-guide.md).

## 10. Assembly

One function puts everything together. Storage comes first, the seal last. It starts no server and adds no data: tests and
tools call it too.

<!-- runnable: src/assemble.ts -->
```ts
import {
  registerAppPolicy, registerAppProjector, registerCommand, registerErrorCodes, registerEventContracts, registerQuery,
  registerRoles, registerStorage, registerTransitionMachine, sealRegistries, storageOf,
} from '@sudoke/kernel'
import { ensureIdentityTables, registerIdentity } from '@sudoke/identity'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { appPolicy } from './domain/app-policy.js'
import { appProjector } from './domain/app-projector.js'
import { commands } from './domain/commands/index.js'
import { errorCodes } from './domain/error-codes.js'
import { eventContracts } from './domain/event-contracts.js'
import { clients } from './domain/queries/clients.js'
import { ensureAppSchema } from './domain/schema.js'
import { clientTransitions } from './domain/transitions.js'
import { registerUndo } from './domain/undo.js'

export async function assembleApp(): Promise<void> {
  registerStorage(sqliteStorage({ dataDir: process.env.APP_DATA_DIR, jwtSecret: process.env.APP_JWT_SECRET }))
  // who somebody is: accounts, passwords, and tokens signed with the engine's secret (APP_JWT_SECRET, or the file it keeps without one)
  registerIdentity({ secret: storageOf().jwtSecret() })
  await ensureIdentityTables()
  await ensureAppSchema()

  registerRoles(['admin', 'manager'])
  registerErrorCodes(errorCodes)
  registerEventContracts(eventContracts)
  registerAppProjector(appProjector)
  registerAppPolicy(appPolicy)
  for (const command of commands) registerCommand(command)
  registerTransitionMachine('client', clientTransitions)
  registerQuery(clients)
  registerUndo()

  sealRegistries()
}
```

**On Postgres** change the storage line and spell table names with their schema. Give the kernel a schema of its own, above
all where the app's schema is served by a data API (Supabase `public`): the ledger and the stored results must not be
reachable around the gate.

```ts
registerStorage(postgresStorage({ url: process.env.APP_DATABASE_URL!, schema: 'sudoke', jwtSecret: process.env.APP_JWT_SECRET }))
// and in the projector: initTables: ['public.clients', 'sudoke.delegations'], in `writes` too; outsideTables: 'sudoke.users'
```

Connections, migrations and pool sizes: the
[`@sudoke/infra-postgres` README](https://www.npmjs.com/package/@sudoke/infra-postgres). Screens, REST, MCP, and
[Next.js, Workers and hot reload](integration-guide.md#6-serverless-and-hot-reload): the
[integration guide](integration-guide.md).

**Releases.** `registerCatalogRelease({ catalogVersion, previousRevisions, changes })` tells callers what changed.

- An addition raises the minor version. Removing or renaming something, or making an optional field required, raises the
  major one.
- Changing the shape of an event raises its version in `registerEventVersions` and
  [needs a translation](#changing-the-shape-of-an-event).
- A [release manifest](operations-guide.md#8-releases-and-their-manifests) lets a check hold you to both.

## 11. Checking your work

```bash
npm install -D @sudoke/dev-checks
```

```jsonc
// package.json
"scripts": {
  "check:app": "node node_modules/@sudoke/dev-checks/check-app.mjs",
  "collect:lines": "node node_modules/@sudoke/dev-checks/collect-lines.mjs -- npm run smoke",
  "check:domain": "node node_modules/@sudoke/dev-checks/check-domain.mjs",
  "catalog:dump": "node node_modules/@sudoke/dev-checks/catalog-dump.mjs --out catalog.json",
  "catalog:view": "node node_modules/@sudoke/dev-checks/catalog-view.mjs catalog.json --out catalog.html"
},
"sudoke": { "dataDirEnv": "APP_DATA_DIR", "layoutChecks": true } // layoutChecks: only with the folders of §2
```

| Script | |
|---|---|
| `check:app` | assembles the app in a temporary folder: does it boot, what does the kernel remark on, is there one kernel and one zod? |
| `collect:lines` | runs your smoke test and fails when the kernel reported a defect in the app's code, such as a hook that tried to write, even if the hook hid the refusal |
| `check:domain` | reads the sources: does anything touch the kernel's tables directly? With `layoutChecks` also: is every command where its name says, in the registry and in the surface maps? |
| `catalog:dump` | writes everything the app registers as JSON. Commit the file, and every change of a contract shows up in the diff |
| `catalog:view` | turns that file into a page |

`check:ledger` and `db:status` are for a copy of real data and for the step before a deployment
([all tools](https://unpkg.com/@sudoke/dev-checks/README.md)).

**Test each command twice**: once it succeeds, once it is refused, with the `code`. Assemble against a temporary folder,
never against real data:

```ts
process.env.APP_DATA_DIR = mkdtempSync(join(tmpdir(), 'app-test-'))
await assembleApp()
const refused = await executeCommand('client.setRegion', { clientId, region: 'domestic', contract: contractOf('client.setRegion') }, manager)
assert.equal(refused.code, 'client.same_region')
```

**Rebuild once in your test run.** Call `rebuildProjections()` and compare the tables before and after: a rule that looks at
the clock shows up here. Then expect `verifyTableGroups({ rowsOf })` to answer `[]`. It rebuilds each group alone as well, and
finds a rule that reads or writes a table without declaring it, and a foreign key that
[stops a rebuild](operations-guide.md#4-rebuilding-the-read-tables).

**Check the table declarations.** The kernel does not read your SQL, so only a run shows whether a rule writes what it
declares:

- `enableTableCheck()`, called before you assemble the app for its tests, lets the engine watch every rule and hook. A table
  that changes without being declared fails the command with `gate.undeclared_write`.
- `verifyProjectionTables()`, called at the end, replays everything the tests wrote and lists the rules that stray. It does
  not need the switch, and leaves the tables as they were.

```ts
enableTableCheck() // tests and staging only: it makes every write slower
await assembleApp()
// … the tests …
assert.deepEqual(await verifyProjectionTables(), [])
assert.deepEqual(await verifyTableGroups({ rowsOf: (table) => db.prepare(`SELECT * FROM ${table}`).all() }), [])
```

### Do and don't

| Don't | Do |
|---|---|
| `await db.prepare('UPDATE clients …').run(…)` in `execute` | return an event, and let the projection rule write. For a table no event explains: `outsideLedger(table)` |
| `SELECT … FROM events` | `readDomainEventsAfter(seq, { aggregateIds: [id] })` |
| a second command that does almost the same | one command whose rules say when it applies |
| rename a deployed command | add the new one, mark the old one `deprecated` |
| an undo-only command where an ordinary one can do it | declare the existing command as the compensation |
