# Kernel reference

The public API of `@sudoke/kernel` and the contracts behind it. To learn how to build something, start with
the [domain guide](domain-development-guide.md) or the [integration guide](integration-guide.md); this page is
for looking things up.

1. [Assembly](#1-assembly)
2. [Kernel options](#2-kernel-options)
3. [Identity](#3-identity)
4. [Writes](#4-writes)
5. [Reads](#5-reads)
6. [Projections and replay](#6-projections-and-replay)
7. [Undo](#7-undo)
8. [Catalog, versions and revisions](#8-catalog-versions-and-revisions)
9. [Common error codes](#9-common-error-codes)

## 1. Assembly

There is one kernel per process. An app registers what it is made of, once, and then seals it.

| Function | Registers | Required |
|---|---|---|
| `registerStorage(port)` | the physical layer — **first**, before anything uses `db` | yes |
| `registerIdentitySource({ accountById })` | where accounts come from ([§3](#3-identity)) | yes, unless there is nothing but public queries |
| `registerKernelOptions({…})` | the limits in [§2](#2-kernel-options) | no |
| `registerRoles([…])` | the app's role names | before any definition that names a role |
| `registerErrorCodes({…})` | the app's refusal codes: description, recovery, optional `canForce` | for every code a definition declares |
| `registerEventContracts({…})` | the payload schema of each event type | for every event type that is written |
| `registerEventVersions({…})` | a payload format version other than 1 | no |
| `registerEventTranslations({…})` | how a payload of one version is read as the next: `{ type: { 1: (payload) => …, 2: … } }`, each step under the version it reads ([§5](#translated-events)) | for every event type above version 1: all steps from 1 on |
| `registerAppProjector({…})` | how events change the read tables | yes, as soon as a command writes events |
| `registerTransitionMachine(name, rules)` | a state machine's `{from, to, command, roles}` rules | for commands with `transition` |
| `registerAppPolicy({…})` | what a scope means: `scopesFor` · `authorize` · `delegationCovers` | for commands and queries whose `scope` is not `'none'` |
| `registerCommand(def)` · `registerQuery(def)` | one capability each | — |
| `registerUndoPolicies({…})` | one answer per event type: `supported` or `unavailable` | for every event type |
| `registerFieldUndo({…})` · `registerUndoTouches({…})` · `registerUndoHandler({…})` | how supported events are undone ([§7](#7-undo)) | for `supported` policies |
| `registerUndoReadGate(fn)` | who may learn about an operation, app-wide | unless every policy has its own `mayRead` |
| `registerAppProtocol([…])` | the app's lines of the published usage rules | no |
| `registerCatalogRelease({…})` | the catalog version and what this release changed | no |
| `registerAssemblyDiagnostic({…})` | a finding of a package or of the app about this assembly, for the [list below](#1-assembly): `{ code, severity: 'warning', hint, detail? }` | no |
| `sealRegistries()` | judges the assembly and freezes it | implied by the first execution |

Storage, identity source, options, policy, projector, protocol, read gate and release exist **once**: a second call fails
instead of replacing the first. Names may be registered in any order unless the table says otherwise;
references between them are resolved at the seal.

**The seal** fails with the full list of problems — never with a partly working app — when:

- a transition rule names an unknown command, grants a role the command does not allow, or a command's
  transition has no rule;
- a command or query has no semver `version`, or a command has an empty description or no `example`;
- a command declares an unregistered error code;
- a command or query has a scope but no `targetOf`, or needs a policy that is not registered, or a query has a
  `targetOfRow` but no scope, or `rowsOf` but no `targetOfRow`;
- an event type has no undo policy, no read decision, or no projection rule — or event types are registered
  and no projector is;
- there is no identity source, but a command, or a query that is not `public`;
- an event contract holds an object that drops undeclared fields in silence: one that is neither strict (`.strict()`,
  `z.strictObject`) nor open on purpose (`z.looseObject`, `.catchall`), at any depth. The message names the contracts
  and the paths;
- the table lists and the rules contradict each other: a table in two lists, a rule that writes a table in none or one
  outside the ledger, a `reads` that is in none, a table of `initTables` that no rule writes, or an
  `outsideLedger` name that is not in `outsideTables`;
- an event contract has a field marked [secret](#marks), at any depth;
- an undo policy, handler or version refers to something that does not exist;
- the [translations](#translated-events) of an event type do not lead from version 1 to its present one: a step is missing, one reads
  the present version or a later one, no version is registered, or the event type has no contract;
- the storage engine lacks the operation ledger, or a projection table cannot exist on it, or the table check is on and
  the engine cannot observe tables.

What the seal accepts but finds worth saying is a **diagnostic**. It prints each one once, as one JSON line on the
standard error, and `assemblyDiagnostics()` answers the same list as data:

```ts
{ code: 'assembly.…', severity: 'warning', hint: '…', detail: { … } }
```

`code` is stable, `hint` is for people, and the members of `detail` depend on the code. The printed line has `code`,
`hint`, the members of `detail` and a time, `ts`. Before the seal the function answers what the seal would print; it
prints and seals nothing itself. The same assembly always gives the same list, and an empty one means there is nothing
to say.

| `code` | Found | `detail` |
|---|---|---|
| `assembly.secret_name_in_event` | fields of event contracts that are named like secrets. Display reads hide them, the ledger keeps them | `contracts`: event type → paths |
| `assembly.secret_name_in_output` | fields of command outputs that are named like secrets and not marked. They are in stored results | `commands`: name → paths. In both lists a field that can only be true or false, null, or a text its contract lists (`z.literal`, `z.enum`) is left out: it holds no secret |
| `assembly.dynamic_default` | defaults that are another value at each call, or at another time. The value is not part of the revision | `contracts`: contract → paths |
| `assembly.clock_not_replaceable` | defaults that are taken for constants although one of them may come from the clock: this runtime does not let the global `Date` or `Temporal.Now` be replaced ([why](#what-a-revision-contains)) | `contracts`: contract → paths; `clocks`: `'Date'`, `'Temporal.Now'` or both |
| `assembly.rule_reads_unrebuilt_table` | projection rules that read a table no rebuild fills ([§6](#6-projections-and-replay)) | `rules`: event type → tables |
| `assembly.table_check_on` | the [table check](#6-projections-and-replay) is on | — |
| `identity.short_secret` | `@sudoke/identity`: the secret that signs the tokens has fewer than 32 bytes | — |

`assembly.` is the kernel's. **Whatever else takes part in the assembly adds findings of its own** with `registerAssemblyDiagnostic`, before the seal: the code is `namespace.name` in lower case with another namespace, there is one finding for each
code, and `detail` has no member named `code`, `hint` or `ts`. They come after the kernel's, ordered by code, and are printed, listed and frozen like them. A finding holds nothing secret.

After the seal every `register*` throws. Definitions, rules, tables, codes and options are kept as frozen
copies: changing your own object later changes nothing, and changing what the kernel hands out throws a
`TypeError`. The schemas and functions inside them are the ones you passed, and the app policy, the identity source and the storage
port are used as given, so never replace a member of those after the boot.

`catalogConsistencyErrors()` returns the reasons for a refusal without sealing. `registriesSealed()` tells whether the
seal has happened. `resetKernelForTests()` starts over, in tests only.

`KERNEL_VERSION` is the version of the kernel that is running. The shipped engines, `@sudoke/identity` and `@sudoke/mcp` look at it when they are first used and refuse a kernel they are not made for.

## 2. Kernel options

```ts
registerKernelOptions({ batchMaxItems: 50, refusalObserverTimeoutMs: 500, secretFields: ['pin', 'apiKey'] })
```

| Option | Default | Allowed | Meaning |
|---|---|---|---|
| `batchMaxItems` | 20 | 1 – 100 | commands per batch. A batch holds the write lock until it ends |
| `refusalObserverTimeoutMs` | 1000 | 1 – 10,000 ms | how long the answer to a refusal waits for the [refusal observer](#the-refusal-observer) |
| `secretFields` | none | field names | left out of the audit, of recorded attempts, of `readLedger`, `readAttempts` and undo previews, beside the built-in rule (any name containing "pass"). Matches the whole name in any letter case, at any depth |

### Marks

`secret(schema)` and `personal(schema)` answer the same schema with a mark on it; the schema you pass in stays unmarked. What each
one covers, beside the name rule of `secretFields`, is in the
[domain guide](domain-development-guide.md#marking-secrets-and-personal-data).

- `describeShape`, and with it the catalog's outputs and query parameters, shows `marks: ['secret']` beside `shape` on a field, and
  `{ marks, shape }` where there is no field. The catalog entry of a command lists its marked inputs by path:
  `inputMarks: { personal: ['email'], secret: ['invitation'] }`. `commandContractShape` has them at their places, so a mark
  that comes or goes moves the revision. A contract without marks has none of these members.
- Paths are written `device.key`, `rows[].code`, `pair[0]`, `labels.*` (any key of a record), and `(root)` for the whole contract.
- `validateReleaseManifest` does not count a mark that comes or goes as a break.
- **Mark the fields, not the object around them.** A mark on a single value (`secret(z.string())`) stays through everything zod does
  with it: checks, `.optional()`, `.default()`, `.transform()`, and `.extend()`, `.pick()` or `.partial()` of the object it is in.
  A mark on something larger is lost by the methods that make another schema of it. The kernel cannot notice that, because
  what they answer is an ordinary schema without a mark.

  | The mark is on | Lost by |
  |---|---|
  | an object | `strict` `strip` `loose` `passthrough` `catchall` `extend` `safeExtend` `merge` `pick` `omit` `partial` `required` |
  | an enum | `exclude` `extract` |
  | a list | `element` |
  | something optional, nullable or with a default | `unwrap` `removeDefault` |

  Where the whole object has to be marked, put the mark last. The catalog entry shows whether it is there (`inputMarks`).

### The name rule

Declare `secretFields` before the first write: a secret recorded earlier stays in the stored row (`readLedger` and
`readAttempts` still hide it) until [`dropRetiredContent`](#erasing-content) removes it. Masking works on field names; a secret inside a
sentence is not found.

## 3. Identity

Every entry point takes an `Identity`. Who builds it is the surface's decision.

```ts
interface Identity {
  userId: string; name: string; role: string
  scopes: string[]                  // the assigned business scope, from your policy's scopesFor. A write computes it again
  act?: string                      // the agent's name, under a delegation
  delegation?: { id; name; scopes } // what the delegation covers
  session?: { assurance?: string }  // how strongly this session signed in — set by the surface
}
```

**The kernel verifies nothing.** It knows who an id is *now* and what it may do. How somebody proved to be that id, with a
password, a token or a session, is known by the surface, or by a package such as
[`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity) (login, user and agent tokens, a password vault).

| Function | |
|---|---|
| `registerIdentitySource({ accountById })` | the identity port. `accountById(userId)` answers `{ id, name, role, active }`, or nothing for nobody |
| `loadIdentity(userId)` | the identity of an account, with `scopes` from your policy. `null` for nobody |
| `loadIdentity(ownerId, { delegationId })` | the identity of the agent that acts under this delegation. `null` when it is not this owner's, revoked, expired or damaged. Without the option the answer is the owner, with every right |
| `currentIdentityOf(identity)` | the same identity read again, as the gate does inside the transaction. `scopes` and `session` stay as they are |
| `unauthenticated(reason)` | the refusal for somebody who is not identified |

- **The identity source is asked at every request, and once more in the transaction of every write.** It reads, and `db` refuses to write in it
  like in any hook. An answer it keeps for a minute lets a demoted account act for that minute.
- **It fails closed.** `active` has to be `true`, and `role` a registered one. The seal does not know the roles in your accounts, so one that is not registered is told
  to the operator when it is met: one line on the standard error for each such role, `{"code":"identity.role_not_registered","role":"…"}`,
  without saying whose it is.
- **Delegations are the kernel's.** Revocation, expiry and the entries are read from the row on every request, whatever a
  token says, and the audit records the agent as the actor. What an entry grants:

  | Entry | Grants |
  |---|---|
  | `'*'` · `'*:target'` | every command and every query · for this target only |
  | `'command.name'` · `'command.name:target'` | this command. **No query** |
  | `'read:*'` · `'read:*:target'` | every query. No command |
  | `'read:query'` · `'read:query:target'` | this query |

  What a target means is decided by your policy's `delegationCovers`. An entry with a target never covers a
  command or query without a `scope`. `read` is therefore no name for a command, and a query's name holds no `:`; both
  are refused at registration.

  **`delegationGrantOf(entry)`** reads one entry, the way the gate and `executeQuery` do, and answers `{ commands, queries, name, target? }`. Use it
  wherever an app has to know what an entry covers. Cut at the first colon, `'read:*'` looks like something limited to the target `*`.

  | Entry | `commands` | `queries` | `name` | `target` |
  |---|---|---|---|---|
  | `'*:T1'` | `true` | `true` | `'*'` | `'T1'` |
  | `'client.close'` | `true` | `false` | `'client.close'` | — |
  | `'read:*'` | `false` | `true` | `'*'` | — |
  | `'read:clients:region:north'` | `false` | `true` | `'clients'` | `'region:north'` |

  `name` is `'*'` for all of them. `target` is only there when the entry has one, and is then the entry's own text: compare it with `undefined`, because an
  entry that ends in a colon is limited to an empty one. The function does not look whether the command or query exists.
- **`session` is the surface's.** Add it to what `loadIdentity` answers. An identity provider of your own:
  [Authenticating callers yourself](integration-guide.md#5-authenticating-callers-yourself).
- **What a command's hooks receive.** `invariants` and `execute` get the identity of the moment they run, not the one the request
  came with: role, delegation and account read again, and `scopes` answered by your policy's `scopesFor` inside the
  transaction, the value `authorize` has just judged. In a batch that is done for every item, after the items before it.
  Without a policy `scopes` is `[]`. `session` stays the request's. A query's handler gets the identity of its request.

`null` always means that the id identifies nobody. When the accounts **cannot be read**,
`loadIdentity` throws instead: a `GateError` with `gate.execution_failed` and
`recovery: retry`, the source's error as its `cause`. An outage is not a verdict. Answer it with a 5xx, never
with "sign in again". A source whose tables are missing says so with an error whose `code` is `'STORAGE_NOT_PREPARED'`; it becomes
`gate.storage_not_prepared`, and its text goes to the standard error.

## 4. Writes

```ts
executeCommand(name, input, identity)                        // one command
executeBatch([{ name, input }, …], identity, requestKey?)    // several, all or nothing
```

Both always resolve to an `ExecutionResult` — success or refusal. They throw only when the assembly itself is
broken.

### Request options

Three names travel beside the business input and never reach the command. A command whose input declares one
of them is refused at registration.

| Option | Meaning | Malformed |
|---|---|---|
| `contract` | `{ commandVersion, commandRevision, protocolVersion }` — the contract the call was built against. **Required on every write** | `gate.contract_required` |
| `requestKey` | identifies the request across resends. At most 100 characters (`REQUEST_KEY_MAX_LENGTH`); a UUID is ideal | `gate.schema_invalid` |
| `dryRun` | `true` runs stages 1–7 and writes nothing but the record of the attempt | `gate.schema_invalid` |

An option is "not sent" when it is `undefined` or `null` (for `requestKey` also `''`). Anything else that is
not the right type is **refused, never ignored**: `dryRun: "true"` does not run the write for real, and a
numeric `requestKey` does not quietly drop the protection against running twice. Surfaces pass options on
exactly as they received them.

`force: true` is different: it is an ordinary input field that a command declares when one of its refusals may
be overridden (`canForce`).

### Success

| Member | |
|---|---|
| `result` | what the command returned, checked against its `output` |
| `events` | the event types written |
| `operation` | `{ id, seq }` — pass `seq` to undo. Only when events were written |
| `meta` | the contract revisions that are current **now** |
| `replayed` · `producedBy` | this is a stored result, and the contract that produced it |
| `dryRun` | the checks passed; nothing was written |
| `results` | per item, for a batch |
| `omitted` | on a stored result: the paths of the fields that are not in it, because the output marks them as secret or because they were [erased](#erasing-content) since. In a batch, on the item |

### Refusal

```ts
{ ok: false, stage: 6, stageName: 'invariant', reason: '…', code: 'item.name_taken', recovery: { action: 'fix_input' } }
```

`stage` and `stageName` say which check refused. `code` is stable while `reason` may be reworded, so programs
read the code and people read the reason. `recovery.query` may name the query to re-read. `canForce: true`
marks a warning: resend with `force: true` to go ahead. In a batch, `index` names the refused item.

What a hook throws is refused too: a `GateError` with a code keeps its stage, code and sentence. Anything else
— any other error, or a `GateError` without a code — is an **unexpected error**. It becomes a refusal of the
stage it was thrown in, with a common code, a fixed sentence and an `incident` number. The error's own text
never leaves the process, because drivers write connection strings and row values into theirs:

- the response and the record of the attempt carry the same `incident` (`inc_…`);
- one JSON line on the standard error (`"code":"error.unclassified"`) carries it too, with the command or query, the
  stage, the error's class and short machine code, and where it was thrown;
- the original error is the refusal's `cause`. It is not enumerable, so `JSON.stringify` and a spread leave it
  out. To have the text in your own log, write `result.cause` there; never answer with it.

### What is recorded

Every attempt leaves one record: who (for an agent, on whose behalf), the command, the input, the outcome.

**Of the input a record holds what the command's contract declares**, because only of that anybody can say whether it is a secret:

- Without what the contract marks as [secret](#marks), and without what the name rule finds. Where something inside is marked, a value of
  another shape than the declared one is left out whole, and so is one in front of a `preprocess`, a codec or a pipe that only makes the
  marked shape out of it.
- What the contract does not know is named in `undeclaredFields`, without its value: `['devcie', 'rows[].colour']`. The list ends after
  20 names. Below a record, and in an object with a marked field, the name is `*`: a key there may be a value.
- A command that does not exist, or no longer, has no contract. Its record has `inputNotKept: 'no_contract'` and no `input`.
- `requestKey`, `dryRun` and `contract` are recorded as they were sent.
- In a batch `input` is the list of the items, `{ name, input }`, each by the contract of its own command, with `undeclaredFields` (from
  the item on: `input.devcie`) or `inputNotKept` where they apply.

| Outcome | Where | When |
|---|---|---|
| success | the ledger, an audit row | in the command's transaction. If it cannot be written, nothing is |
| refusal · dry run · redelivery | the table `attempts` | after the fact. If it cannot be written, the answer stays the same and one line on the standard error says so |

A batch and an undo that did not succeed are one attempt each, under the names `batch` and `undo`.

**`laneMs`** says how long the attempt held the [write lane](operations-guide.md#who-holds-the-write-lane), in whole milliseconds: from its turn until the record is written, or, for a refusal, until its transaction
was over. A refusal before the turn, a dry run and a redelivery have none. A batch has one figure, on the audit of its last item, beside `batchItems`. It is a number
about the run: no answer, no stored result and no revision contains it.

**An attempt is what reaches the gate with an identity.** These refusals leave no record:

- stage 1, `auth.token_invalid`: no token, or one that identifies nobody. There is no one to record it for. The same goes for a failed
  login, and for a token whose account could not be read;
- what a surface refuses before it calls the gate: on MCP a write while writes are paused (`surface.writes_disabled`), and a
  command this surface does not publish;
- reads: queries, `previewUndo` and `undoStatus`.

To count wrong passwords or bad tokens, count them in the surface.

A refusal inside a command, of another one that `execute` asked for, has its record also when the outer command fails and is rolled
back.

### The refusal observer

`registerRefusalObserver(fn)` is the place to react to refusals: count wrong codes, lock a door, raise an alarm. One per
assembly, registered before the seal.

```ts
registerRefusalObserver(async ({ command, refusal, input, identity }) => {
  if (command === 'device.pair' && refusal.code === 'device.wrong_code')
    await outsideLedger('pairing_misses').prepare('INSERT INTO pairing_misses (user_id, at) VALUES (?, ?)').run(identity.userId, new Date().toISOString())
})
```

- It is told of every refusal of a command, a batch or an undo, once, after the attempt was recorded; also when it could not be
  recorded. Not of dry runs that passed, redeliveries and refused queries.
- `refusal` is what the caller gets, `input` what the record holds, with `undeclaredFields` and `inputNotKept` beside it where the
  record has them ([what is recorded](#what-is-recorded)). A batch has the `command` `'batch'` and the
  whole list as `input`; `refusal.index` and the beginning of `reason` name the item.
- What the observer keeps is yours. It got the sentence and the input when the refusal happened, and [an erasure](#erasing-content) does not
  reach a table the app writes.
- **It cannot change the answer.** The kernel waits for it, because some platforms stop a process that has answered, but no longer
  than `refusalObserverTimeoutMs`. When it throws or takes longer, the answer goes out and one line is left
  ([Watching an app](operations-guide.md#7-watching-an-app)). It can only be left behind where it awaits something: a loop that
  blocks the process blocks the answer. The wait comes on top of `writeWaitMs` and `auditWaitMs` where those were used up.
- It is a hook: `db` only reads in it, `outsideLedger(table)` writes. It may execute a command. A refusal it causes that way is
  recorded, and it is not told. What the command writes is the command's, also for the [table check](#6-projections-and-replay).

### Order of judgment

1. Read the options. Look up the command.
2. With a `requestKey`: if this caller already succeeded with it, answer the stored result (see *Resends*).
3. Delegation, role and session. Who may not run the command is told that, with a `requestKey` and without one, and not which
   contract is current.
4. Compare the contract (`gate.contract_required` · `gate.contract_changed`), then the scope and the input schema. The target of a
   delegation is judged here where the input of step 3 did not show it, because the client knew an older field name.
5. Inside one transaction that holds the write lock: rights again, precondition, invariants, transition,
   `execute`, event contracts, projections, output contract, the status the transition promised, audit, stored
   result.

Nothing before step 5 writes anything. A failure inside step 5 undoes all of it.

### Resends

A row is stored per (account, agent, command, `requestKey`). A resend:

- with the same input and contract answers the stored result, even if today's schema would refuse that input;
- with anything different is `gate.idempotency_key_conflict`. The `contract` counts: send the request again as it was built, also when
  the command has a new revision since;
- is judged against **today's** rights, using the role, scope and target recorded with the result. A result
  whose rights cannot be proven any more is refused, not re-run;
- still answers after the command was removed, as long as the recorded rights hold.

Two identical requests arriving together run once; the slower one answers the stored result.

**What the output marks as [secret](#marks) is in the first answer only.** The stored result is without it, and the resend says
so: `{ ok: true, replayed: true, result: { id: '…' }, omitted: ['temporaryCode'], … }`. Such a result does not fulfil its own
`output` contract, and it is not checked against it. When the whole output is marked there is no `result`, and `omitted` is
`['(root)']`. Fields that were [erased](#erasing-content) from the stored result are named in the same way.

### Batches

Every item is judged like a single write and carries its own `contract`. One refusal rolls everything back.
Items carry no `requestKey` or `dryRun` — the key belongs to the whole batch, and commands are dry-run one by
one (`gate.option_not_supported`). Each item is its own operation, so undo works per item.

### Surface tools

For a surface you write by hand, so that it answers like the kernel's own. An
[example](surface-development-guide.md#routes-you-write-by-hand) uses all four.

| Function | Answers |
|---|---|
| `refusalShapeOf(gateError, index?)` | the refusal as shown above, with the recovery its code is registered with. `index` marks an item of a batch |
| `toGateError(error, stage, stageName, name)` | anything thrown, as a `GateError`. One with a code stays as it is; an unexpected error is recorded on the standard error and gets an `incident`. Pass `8, 'execute'` for work of your own; `name` tells the operator what was running |
| `commandAccessRefusalOf(command, identity)` | the refusal of a caller who may not use the command at all — role, session, delegation — or `undefined`. The target of a call is judged by the gate only |
| `batchMaxItems()` | how many commands one batch may carry in this app |

## 5. Reads

**Queries.** `executeQuery(name, params, identity | null)` answers `{ ok: true, result }` or a refusal. What a definition
says about who may read what:

| Field | Meaning |
|---|---|
| `public` | `true`: anyone may call it, signed in or not. Excludes `scope`, `allowedRoles` and `allowedAssurances` |
| `allowedRoles` · `allowedAssurances` | as on commands. Left out: every role, every session |
| `scope` | the kind of target your policy judges. `'none'`, the default, judges none |
| `targetOf(params)` | the target of a call, or `undefined` for a call that names none (a list). May be `async` |
| `clientScoped` | what a delegation limited to targets gets for a call without one. `false`: a refusal. `true`: the answer of the handler, and with it the promise that this returns only what the caller may see |
| `targetOfRow(row)` | the target of one row of the result; lets the kernel check the rows. Needs a `scope` |
| `rowsOf(result)` | the array of rows inside a result that wraps them: `(page) => page.items` for `{ items, total }`, or several lists in one: `(r) => [...r.mine, ...r.shared]`. Needs `targetOfRow` |
| `handler(params, identity, frame)` | `frame.target`: the target that was judged. `frame.delegationTargets`: the targets the delegation is limited to for this query, `undefined` when it limits none. **For a person who names no target both are `undefined`**: the caller's own range is the handler's to apply |

The order of judgment. As in the gate, the lowest stage answers first: broken parameters are reported only to a caller
who may use the query.

| Stage | Question | Code |
|---|---|---|
| 0 | Is there such a query? | `query.unknown` |
| 1 | Is somebody signed in? | `auth.token_invalid` |
| 2 | Does an entry of the delegation cover this query, and this target? | `query.delegation_denied` |
| 3 | Role and session; then the policy: `authorize(identity, scope, target)` | `query.role_denied` · `query.assurance_required` · the policy's code or `policy.denied` |
| 4 | Do the parameters fit their schemas? | `query.params_invalid` |
| 8 | The handler runs. Are its rows inside the range? | `query.execution_failed` · `query.scope_violation` |

- Public queries skip stages 1 to 3, for an agent too.
- **A delegation limited to targets** reads only queries with a `scope`. A call that names no target passes only where
  `clientScoped` is `true`; the handler then filters by `frame.delegationTargets`, after the range of the person behind it.
- **Without a target** the policy is asked with `undefined`. It allows the whole range or refuses the call.
- **`targetOfRow`** is asked for each element of a list, or once for a result that is not a list; `null` is no row. With
  `rowsOf` it is asked for each element of the array that function answers. Declare it for every paged result: without
  it, `{ items, total }` is one row, and its items are not checked. If `rowsOf` answers something other than an array, the query
  fails with `query.execution_failed` and an `incident`, and `scopeViolations` rejects. Every distinct target is judged once per call, by the delegation and the policy. One outside discards the whole answer. A
  row without a target (`undefined`) is a violation for a delegation limited to targets and is not judged for others.
- **An answer with rows of which none names a target was not checked.** For a person it leaves as it is, and the standard error has one line, once for each
  query and process: `{"code":"row_check.no_target","query":"…","hint":"…"}`. `scopeViolations` answers one line that says so, every
  time. Usually `rowsOf` is missing, or `targetOfRow` reads a field the row does not have. An empty answer is quiet, **for a person and for a delegation without targets**:
  - `null`, an empty list, and whatever `rowsOf` finds no rows in;
  - without `rowsOf`, an object in which there is nothing but empty lists, `null`, `0`, `''` and `false`. A plain value directly beside a list (a total, a page
    number) does not count either, so `{ items: [], total: 57 }` is empty, and `{ store: { name: 'B' }, items: [] }` is not.

  For a delegation limited to targets, an object without `rowsOf` is one row without a target, also when its list is empty: `{ items: [], total: 0 }` is refused with
  `query.scope_violation`. With `rowsOf` there is no row in it, and it passes.
- **Rows without a target can be right**, in a history for instance that has records of a store and records of an account. If all rows of one answer are of that kind, the line
  comes although nothing is wrong, `scopeViolations` answers it too, and `collect:lines` counts it as a defect. Keep `targetOfRow`, because it goes on checking the other rows. Let
  the data of your tests have a row with a target in each answer, or run `collect:lines` with `--allow row_check.no_target`, which silences it for all queries. For a delegation limited to
  targets the handler has to leave such rows out: one of them discards the answer.
- **What the rows cannot show, this check does not see**: a sum, a row about somebody who belongs to several targets. Such a query has to filter **by the caller's own range first**,
  then by `frame.target` and `frame.delegationTargets`. For a person who names no target both are `undefined`: a handler that goes by them alone answers for all targets, and the kernel cannot tell. A test of its own has to show that it does not, asked as a
  person, not through a delegation, and without a target. Leave `targetOfRow` out there.
- `targetOf` and the handler refuse by throwing a `GateError` with a registered code. Any other exception is
  `query.execution_failed` with an `incident` number, like an unexpected error in a command.
- The identity is judged as you pass it. Build it anew for every request, with `loadIdentity`; one that you keep
  keeps its old rights.

| Function | Answers |
|---|---|
| `queryAccessOf(query, identity)` | `{ visible, restriction? }`, like `commandAccessOf`: may this caller use the query, and for which targets |
| `queryAccessRefusalOf(query, identity)` | the refusal behind `visible: false`, or `null`. For a read path that calls a handler without `executeQuery` |
| `contractViolations(name, result)` | how a real result differs from the declared `output`. For tests |
| `scopeViolations(name, result, identity)` | a promise of one line per target in the result that this caller may not see, or one line that says why the rows could not be checked. For tests |

The first two know the role, the session and the delegation's entries, not the target of a call. A read path of your own
has to judge that target itself, and to pass a `frame` when the delegation is limited to targets: a handler called
without one believes that nothing limits it.

**The ledger, for logic.** Commands, undo planners and projections read past events through these, never
through the `events` table:

| Function | Answers |
|---|---|
| `readDomainEvent(seq, expectedType?)` | the domain event at that sequence, or `undefined`. A different type throws |
| `readLatestDomainEvent(type, aggregateId)` | the newest event of one type on one target |
| `readDomainEventsAfter(seq, { types, aggregateIds, limit, inEffect })` | everything after a sequence, oldest first, **without a default limit**. `inEffect: true` leaves out changes that were undone since, together with their undos ([what counts](#what-counts-as-a-later-change)); it looks up every operation it finds, so name `types` and `aggregateIds` with it. `limit` is applied after that: it counts the changes that are left |
| `eventPayloadBefore(type, aggregateId, ctx)` | inside projection rules: the payload before the event being applied |

The payload is what the event's contract made of it at the time of writing: declared fields only, defaults and
transforms applied. It comes in the present shape of the event type ([below](#translated-events)). The functions see the same moment as their caller: inside a write or an undo preview, that transaction. Payloads are
complete, secrets included — never show them.

**The ledger, for people.** `readLedger({ after, before, limit, ascending, kind })` returns events and the audit
records of successes with secret fields removed. (Refusals, dry runs and redeliveries are among them only if a kernel before
0.15 recorded them.) `after` and `before` are exclusive sequences; `kind` is `'domain'` or
`'audit'`. An option that is `null` counts as not given; one of the wrong kind — text, a fraction, a negative
`limit` — throws a `GateError` with `gate.schema_invalid`. Poll with `after`; page a history backwards with
`ascending: false` and `before`. Which rows a caller may see is for the surface to decide.

Domain events carry `eventVersion` and, where it differs, `recordedVersion`, and [`contentErased`](#erasing-content) where something was erased.
The context of a projection rule has the last two in a replay only: a live event is written in the present shape, and nothing was erased from it.
`meta` is the envelope as recorded.

### Translated events

An event recorded in an older version is translated wherever the kernel hands out its payload: in a replay, by the four functions
above and `readLedger`, and in the `source.events` of an undo, which `mayRead`, `mayPreview`, `plan` and the declarations of
`registerFieldUndo` receive. Reading does not touch the row in the ledger, and an event of the present version costs nothing
extra ([guide](domain-development-guide.md#changing-the-shape-of-an-event)).

| Member | |
|---|---|
| `eventVersion` | the version of the shape the payload **has**: always the present one, 1 where none is registered |
| `recordedVersion` | the version it was recorded in. Only there when it is another one. An event without a version counts as 1 |

- **A step that fails fails the read.** That is a step that throws, uses a database handle, or answers a promise or nothing. A replay throws and
  leaves the tables alone; a command, a query or an undo answers like after any unexpected error, with an `incident`. The error names the event
  type, the sequence and the version, and holds the original as `cause`. Its `code` is `EVENT_TRANSLATION_FAILED`.
- **An event of a later version than the app knows** fails the read as well, with `EVENT_FROM_LATER_VERSION`. It means that a newer
  version of the app wrote to this ledger.
- An event type without a contract has no present shape: its events are read as recorded, with their own version.
- Reads do not compare a translated payload with the contract. `verifyEventTranslations()` does, for the whole ledger.
- The methods of `storageOf()` and SQL on the `events` table answer rows as they were recorded.

`verifyEventTranslations()` answers what is wrong with the older events, `[]` when nothing is. It only reads. Each entry is
`{ event, recordedVersion, problem, times, examples }`, where `examples` are the first ten, `{ seq, issues?, step? }`:

| `problem` | |
|---|---|
| `contract` | the present contract does not accept the translated payload. `issues` say where, as `{ path, code }`, without a value. `missing_default`: the contract would fill the field in, so the step has to. In an event with [`contentErased`](#erasing-content) a null in a field marked personal is not reported |
| `failed` | the step from version `step` threw or answered no payload. `readDomainEvent(seq)` throws the error with its `cause` |
| `later_version` | recorded by a later version of the app |
| `no_contract` | the event type has no contract any more |

A contract that changes what it is given (`transform`, a pipe) may not accept its own output. Right payloads of such a type can be
reported.

**What did not succeed, for people.** `readAttempts({ after, before, limit, ascending, result, command })` returns refusals, dry
runs and redeliveries as `{ seq, ts, result, command, payload }`, with the same rules. `result` is `'refused'`, `'dry-run'` or
`'replay'`; `payload` has the shape of an audit record. Its sequences are its own: never mix them with those of the ledger, sort
by `ts`. `after` continues a list. It is not safe for polling, because on Postgres a lower sequence can appear after a higher one.
A screen that shows all attempts reads both ([example](integration-guide.md#3-history-and-polling)).

`pruneAttempts({ before })` deletes the attempts recorded before an ISO-8601 time with its zone and answers their number. It works
only inside `execute` ([example](operations-guide.md#deleting-old-attempts)) and throws elsewhere. It commits or rolls back with
the command, whose audit record tells of it. If the deletion fails, the command fails, also when it caught the error. That is the
way the kernel offers, not a lock: `storageOf().attemptLog.deleteBefore(…)`, or SQL through `db` outside a kernel call, deletes
without a trace, as such code could write to `events`.

### Erasing content

A row stays, and content of it can go. Two functions do it, only inside `execute`, as a part of the command
([guide](domain-development-guide.md#erasing-a-persons-data), [operations](operations-guide.md#erasing-content)):

| | `erasePersonalContent(selection)` | `dropRetiredContent(selection, named?)` |
|---|---|---|
| an event | fields marked `personal` become `null`. One of an older version is recorded in the present shape first | one of an older version is recorded in the present shape. Fields that a strict contract does not declare go, and those that are [named](#naming-the-fields-to-drop) |
| the record of an audit or an attempt | the whole input goes (`input: null`), the subject's name, and the sentence of a refusal (`reason: null`) | of the input stays what would be recorded today, without the named fields. The name and the sentence stay: this is not about a person |
| a stored result | fields the output marks `personal` go | stays what would be stored today, without the named fields: what a strict object of the output refuses goes, and what the output marks secret |
| of a command that no longer exists | the stored result goes | the input and the stored result go |

Sequence, time, type, target, command, outcome and the subject's id always stay. Of a refusal so do `stage`, `stageName`, `code`, `recovery` and
`incident`, so a record without its sentence still says what kind of refusal it was. The key of a stored result stays too: a resend is
still answered, with what is missing in `omitted`. An event that is recorded in the present shape has the present version afterwards, in its
`version` and in the `eventVersion` of its envelope; `fromVersion` of the note says which one it had. The rest of the envelope stays.

**What a blank is.** `null` in the place of the value, whether or not the contract allows it. Two exceptions: an entry of a record goes with its key
(`labels.*`), because the key may be a value, and a payload that is marked as a whole becomes `{}`. What is absent stays absent.

**In a union** the marks of the option count that the value belongs to: the one its discriminator names, or else the one that accepts it. The label of
a company stays when only the label of a person is marked. Some values go although that is not certain, because what was left could not be found again,
and the answer counts each kind: where no option or several accept the value, the marks of every option in question count (`wideOptionUnknown`); a
whole object goes where a function (`preprocess`, a pipe) stands between it and the marks inside (`wideBehindFunction`), and a whole value where it is
of another kind than the contract with the marks declares (`wideOtherKind`). When something is only hidden, in a record of an attempt or a preview, a mark in one
option always counts for all.

#### Naming the fields to drop

A contract that lets fields through it does not declare (`z.looseObject`, `.passthrough()`, `.catchall(…)`, `z.any()`) cannot say whether such a field
is retired or meant to be there. Nor can a translation be trusted with it: `(p) => ({ ...p, plan })` carries every old field along. So
`dropRetiredContent` refuses events of such a type until the app names what is to go:

```ts
await dropRetiredContent(selection, {
  fields: { 'contact.registered': ['passwordHash', 'devices[].token'] }, // by event type
  resultFields: { 'contact.register': ['digest'] }, // by command, where a stored result has it under another name
})
```

- A path is spelled like those of the marks: `device.token`, `lines[].code` for every element of a list, `*.token` for any key. An element of a list
  has none of its own.
- A path that the present contract declares is refused, because that content is in use, and so are an empty list and a name that nothing is registered
  under. For a strict contract paths may be given too.
- The paths of an event type also go from the input and the stored result of the operation that wrote the event. What was selected by its own number
  or key and by no event loses all paths of the call. Where the command's own contract declares such a field it stays, and `declaredLeft` counts it.
- Before anything is written the function looks again whether what was to go is gone, and afterwards whether the engine has written it. If not, the
  command fails and nothing is changed.

**The selection** has one or more of these lists, with at most 1000 entries each. An empty one is refused, and so is a member that does not exist.

| Member | Selects |
|---|---|
| `aggregates` | `{ aggregateType, aggregateId }`: every event of the target, however many. A target without an event is refused, as a mistyped id would be |
| `events` | domain events by ledger sequence. One that is not there is refused |
| `audits` | audit records by ledger sequence. One that is not there is refused |
| `attempts` | attempts by their own sequence. One that was pruned is passed over |
| `requests` | stored results by `{ userId, act?, command, requestKey }`. One that is not there is passed over |

With a selected event goes what else is kept of its operation: the audit record of the success, which names the operation since 0.15
(`operationId`), and the stored result. Records written before that are selected by number: the record of an operation is the first audit row after
its events. To find the attempts of an account, page through `readAttempts` and compare `payload.subject.userId`.

**What cannot be meant is refused**, with a sentence that says what to pass, and nothing is changed:

| Code | When |
|---|---|
| `gate.erasure_selection_invalid` | the selection is empty or unreadable, has more than 1000 entries in a list, or names a target without an event or a sequence that is not there |
| `gate.erasure_fields_invalid` | the contract of a selected event lets fields through and no path is named for it; a named path is one the present contract declares, is misspelled, or belongs to no known event type or command; or something of what was to go would be left |

Both are defects of the command, or of what it was given. It may catch them to answer in its own words. One that catches the refusal and goes on fails with it all the same, as with everything the kernel does for a command.

**The answer** counts rows whose content is another one than before: `events`, `audits`, `attempts`, `storedResults`. A record that lost only the
sentence of a refusal is one of them. A second call answers 0. The other
numbers say what to look at:

| Member | |
|---|---|
| `fields` | the fields of events that were blanked (`erasePersonalContent`) |
| `wideOptionUnknown` · `wideBehindFunction` · `wideOtherKind` | places in events and stored results where more went than what is certainly marked, see above (`erasePersonalContent`) |
| `sharedOperations` | operations that wrote events outside of the selection too. An operation has one audit record and one stored result, so what these held about the other targets went as well (`erasePersonalContent`) |
| `declaredLeft` | inputs and stored results that keep a named field, because the command declares it today (`dropRetiredContent`) |
| `undeclaredLeft` | selected events and stored results that still hold a field their contract lets through and does not declare. Nobody but the app knows what it is |
| `auditsNotFound` | selected events of operations without a record that names them |
| `eventsWithoutContract` | events of a type that has no contract any more: nothing says what their fields hold, so they are left alone |

The success audit has the same numbers under `kernelWork` (`content.personal_erased`, `content.retired_dropped`). It does not list the rows, because they
say it themselves:

`contentErased` is a list of `{ operationId, at, paths, fromVersion? }`, one for each time. `operationId` leads to the audit record of the command
that did it. `paths` are the places that were blanked or dropped, `[]` when only a translation took something away. In a record they are `input`,
`subject.name` and `reason`. `fromVersion` is the version the event had before. It is on
the events of all reads, on the context of a projection rule in a replay, on the source events of an undo, and in the record of an
audit row or an attempt. In a rule, `domainEventBefore(type, id, ctx)` answers the event of `eventPayloadBefore` with all of this.

- **An event that does not fit fails the command**: one whose translation throws, or answers something the present contract does not accept. For a
  contract that does not accept its own output (`transform`, a pipe) that means that older events cannot be recorded again.
- Several calls in one `execute` run one after the other. If one of them fails the command fails, also when it caught the error.
- The engine needs [`contentRewrite`](storage-port.md#replacing-content); both shipped engines have it. `storageOf().contentRewrite` refuses to work for an app.
  Like everything in this section that is not a lock: SQL through `db` outside a kernel call can still change `events`.

**SQL.** `db` is the handle to your own tables, in the dialect of the engine. Where it may write depends on who is
running. `storageOf().sql` is the same handle and follows the same table:

| Where | `prepare(…).get` · `.all` | `prepare(…).run` · `exec` |
|---|---|---|
| hooks of commands: `targetOf`, `precondition`, `invariants`, `transition.current` · `target`, `execute` | yes | `gate.direct_write` |
| hooks of queries: `targetOf`, `handler`, `targetOfRow`, `rowsOf` | yes | `gate.direct_write` |
| hooks of undo: `mayRead`, `mayPreview`, `plan`, `current` of a declared field undo | yes | `gate.direct_write` |
| the app policy, when the kernel asks it during a request: `authorize`, `delegationCovers`, `scopesFor` | yes | `gate.direct_write` |
| the refusal observer | yes | `gate.direct_write` |
| projection rules, live and in a replay | yes | yes |
| outside a kernel call: boot, migrations, scripts, routes of your own | yes | yes |
| an [event translation](#translated-events) | the read fails | the read fails |

- `outsideLedger(table)` answers a handle with the same `prepare` and `exec` that writes in every row of this list but the last. Use it
  for a table that no event explains ([example](domain-development-guide.md#4-events-and-projections)). Inside `execute` its
  rows are committed or rolled back with the command. `table` is a name from the projector's `outsideTables`
  ([§6](#6-projections-and-replay)). A name that is not there fails the seal, or throws when it is asked for later.
- The refusal is thrown at once, before anything reaches the engine, also when the hook does not `await`. It takes
  the whole command back, unless the hook catches it: then the write is missing, and only the standard error says so.
- Every refused write leaves one JSON line there (`"code":"gate.direct_write"`), with the command or query that was
  running and the place of the call ([Watching an app](operations-guide.md#7-watching-an-app)).
- Work that a hook starts and does not wait for still counts as the hook's. A request in flight does not affect
  code that runs beside it.
- The kernel does not read SQL. It cannot see that a `get` or `all` writes (`INSERT … RETURNING`), that a statement on an
  `outsideLedger` handle touches another table, or what goes through a port object that the app kept from before
  `registerStorage`. Do none of it; the [table check](#6-projections-and-replay) finds it in your tests.

## 6. Projections and replay

A projection rule turns one event into changes of the app's read tables. It receives the payload as plain JSON, in the present
shape of the event type, and a context `{ seq, ts, eventVersion, recordedVersion?, contentErased? }` ([translated events](#translated-events),
[erased content](#erasing-content)).
The same rule runs when the event is written and when the ledger is
replayed, so it must give the same rows both times:

- use `ctx.ts`, never the current time; no randomness, no network;
- read earlier events with `eventPayloadBefore` or `domainEventBefore` only;
- never open a transaction.

**Three lists.** A table of the app is in one of them, once ([example](domain-development-guide.md#4-events-and-projections)):

| `registerAppProjector` | |
|---|---|
| `initTables: string[]` | backed by the ledger. Emptied before a replay. At least one rule writes each |
| `preservedTables: { table, reason }[]` | written by rules, but not rebuildable. A replay does not empty it and writes to it again |
| `outsideTables?: { table, reason }[]` | outside the ledger. No rule writes it; `outsideLedger(table)` serves these and no others |

Names are `table`, or `schema.table` on an engine with schemas; a bare name then means the kernel's schema. The kernel's own
`events`, `idempotency` and `attempts` tables can never be listed. `delegations` can, in the list that says how the app
fills it, and so can a `users` table; the kernel does not ask for it.

**Rules declare their tables.** `rules: (on) => …` receives `on`:

| Call | |
|---|---|
| `on(event, apply, { writes, reads? })` | the rule of one event type |
| `on.tables({ writes, reads? }, () => { … })` | the same declaration for every rule registered inside |

A rule's own declaration replaces its group's, it is not added to it; an inner group replaces the outer one. `writes` names
every table the rule may change, `[]` for none, from `initTables` or `preservedTables`. That includes tables the database changes along with them, by a foreign key with `ON DELETE CASCADE` or `SET NULL` or by a trigger. `reads` names the other tables the rule
looks at, from any of the three lists.

**Reading a table that no rebuild fills.** A table of `initTables` in `reads` is rebuilt together with what the rule writes, so a replay
finds in it what the live run found. One of `preservedTables` or `outsideTables` is not emptied: the replay begins with the rows it has that day. The rule
is right only as long as the table is, and the boot says so (`assembly.rule_reads_unrebuilt_table`). Where rules write a preserved table, they
run in the same replay, so the reading rule finds what they have made of today's rows up to its event.

- It is acceptable where the row a rule looks up can no longer change: a table that only grows, or one looked up by something immutable,
  such as a product by the number of its fixed edition.
- It is a replay defect where the row changes: a price list, an account's role, a setting. The next rebuild writes today's value into
  yesterday's rows. Let the command read the value and put it into the event.

**Rebuilding.** `rebuildProjections()` empties the tables of `initTables` and replays the whole ledger in one transaction. If
it fails, the old rows are still there. It holds the write lock while it runs. `rebuildProjections({ table })` does it for
one table and those that belong with it: tables that one rule writes or reads together are one **group**.
`projectionTableGroups()` lists them as `{ tables, preservedTables, events }`: the tables of `initTables` that are emptied and filled, the tables of
`preservedTables` that are written to again, and the event types that are replayed. Only the rules that write a table of the group run, and
all other tables keep their rows. A table that is not in `initTables` is refused.

- **After a rebuild of a group, every table its rules touch holds what a rebuild of everything would leave in it**, provided that they declare what they touch. Therefore a preserved table ties a group together like
  the others: if a rule of the group writes or reads one, every rule that writes it runs too, and the tables of `initTables` those rules write or read belong to the group. Without that,
  a rebuild that runs `person.registered` and not `person.roleChanged` would give everybody the first role back.
- A table that many rules touch makes large groups, up to a single one. Then `{ table }` saves nothing.
- A preserved or outside table that **no rule writes** is the same all through a replay. Reading it ties nothing together.
- Rules that write preserved tables only are in no group, unless one of those tables is tied to a table of `initTables`. Only a full rebuild runs them.

A rebuild changes no table it does not fill. If a foreign key with `ON DELETE CASCADE`, `SET NULL` or `SET DEFAULT` points to one of
its tables from a table outside the rebuild, it throws before anything is emptied, and so does `verifyProjectionTables()`
([what to do](operations-guide.md#4-rebuilding-the-read-tables)).

**The table check** compares the declarations with what the code does. The storage engine watches which tables change, so
hidden writes are found as well. It is for tests and staging; without it nothing is watched and nothing costs anything.

| Function | |
|---|---|
| `enableTableCheck()` | call it before the app is assembled. From then on `gate.undeclared_write` refuses a rule that changes a table it does not declare, live and in a replay, a hook that changes any table not in `outsideTables`, and an `outsideLedger` statement that changes another table. Every boot says so in a line `assembly.table_check_on` |
| `verifyProjectionTables()` | replays the whole ledger under observation and answers `{ event, declared, undeclared, times, firstSeq }` for every rule that strays, `[]` when none does. It rolls everything back. It needs no `enableTableCheck()` |
| `verifyTableGroups({ rowsOf })` | finds **undeclared reads**: rebuilds everything, then each group alone, and answers `{ table, group, onlyAlone, onlyTogether }` for every table whose rows are not the same both ways, `[]` when there is none. Compared are the tables of `initTables` and the tables of `preservedTables` that rules of a group write; rows no event tells of are in both rebuilds and make no difference. `rowsOf(table)` is yours, is asked for tables of both lists, and answers all rows: ``(table) => db.prepare(`SELECT * FROM ${table}`).all()``. Leave out columns the database fills by itself. Everything is rolled back; nobody may write meanwhile, so run it in tests or on a copy |

**An entry of the kernel that a hook calls** — the observer executes a command, a query handler asks another query — is judged by itself.
What it writes in its own transaction is not counted as the hook's. What the hook writes beside it still is.

What the table check cannot tell:

- which tables are **read**. For that there is `verifyTableGroups`;
- that a declared table is never written: rules may write conditionally, so this is no error;
- a write from a hook that answers at once (`targetOf` of a command, `transition.target`, `targetOfRow`, `rowsOf`): nobody can
  wait for what it starts. The same goes for a statement that any code starts without `await`;
- what a deferred trigger writes (`DEFERRABLE INITIALLY DEFERRED` on Postgres). It runs at the commit, when the rule has been looked at;
- a cascade that had nothing to do: a table is reported when a row of it changed, so the check needs data in which such rows are there;
- a write through a connection the app opened itself. On SQLite also writes to virtual tables, to tables of an attached database
  (`ATTACH`), and to a table created in the same `exec`;
- it comes too late to take a write back where there is no transaction: in a query handler, a dry run, and the checks before
  a command's transaction. The call is refused, but the row is there.

## 7. Undo

Undo never edits the past. It runs one registered command that reverses the effect, through the same gate, and
links the new events to the old ones. The unit is the **operation**: everything one command run wrote.

```ts
const written = await executeCommand('item.rename', { id, toName: 'B', contract }, me)

const preview = await previewUndo({ sourceSeq: written.operation.seq }, me)
// status: available | warning | blocked | unavailable | already_undone | denied
// changes (before = now, after = what undo sets) · losses · blockers · preserved · planHash

const undone = await executeUndo({ sourceSeq: written.operation.seq, expectedPlanHash: preview.planHash, acceptLosses: true, requestKey }, me)
```

| Call | For |
|---|---|
| `undoStatus({ sourceSeqs }, identity)` | list screens: what can be undone. At most `UNDO_STATUS_MAX_SEQS` (100) per call |
| `previewUndo({ sourceSeq }, identity)` | the confirmation dialog. Reads one consistent snapshot, writes nothing |
| `executeUndo({ … }, identity)` | the write. Plans again under the write lock; if anything moved, `undo.plan_changed` |

- `sourceSeq` is a number. Text is refused with `gate.schema_invalid`, also text that looks like a number:
  turn what a URL carries into a number first. A number that no event has is answered as not found —
  `not_found` in `undoStatus`, `undo.source_not_found` otherwise.
- `changes` shows `[masked]`, before and after, for a field that the compensation command's input marks as secret or that is named like one, for
  every field inside of it, and for every group around it: with a mark on `device.key`, a change of `device` is hidden as a whole, because its
  values hold the key. A change is matched by its `field`. A path (`device.key`, `rows[0].code`) is followed through the contract. A name alone means
  every field of that name, at any depth, and one with a secret in it is enough: that leans towards hiding. To show the harmless part of a
  group, plan a change for each field of it (`device.label`).
- `denied` is a permission answer and carries no facts about the operation: no state, no handler, no values.
- Losses need `acceptLosses: true`. Conflicts are never forceable.
- **One operation is undone at most once.** To go back again, undo the undo, and so on: a chain, of which only the last one can be undone.
  With `already_undone`, a status row and a preview say where it stands. A caller who may not read the operation gets `denied`
  without any of it.

  | Member | |
  |---|---|
  | `undoneBy: { id, seq }` | the undo of this operation. It stays the same, also when that undo was undone since |
  | `undoNext: { id, seq }` | the end of the chain. **Pass its `seq` as `sourceSeq`** to go one step back |
  | `restored` | `false`: the change is undone, and undoing `undoNext` brings it back. `true`: it was brought back and is in effect, and undoing `undoNext` undoes it again |

  A restored operation keeps the status `already_undone`, because it cannot be undone itself.
- **Whose rights, and when.** `executeUndo` reads the account, the delegation and the policy's `scopesFor` again inside its
  transaction, and every hook (`mayRead`, `mayPreview`, `plan`, `current`, the compensation command) gets that identity,
  not the one the request arrived with. `previewUndo` and `undoStatus` are reads: like a query they go by the identity
  the surface built for this request. A delegation that is no longer valid is refused as in any command, with
  `gate.delegation_denied`.
- `available` means the compensation would pass stages 1–7 right now, for this caller.

### Deciding per event type

`registerUndoPolicies` needs an answer for every event type: `{ kind: 'supported', handlerId }`, or
`{ kind: 'unavailable', code, reason, category? }` with `security` · `external` · `record` · `irreversible`.
`mayRead(source, identity)` decides who may learn about an operation; `registerUndoReadGate` sets it for all
policies that have none. `roles` limits who sees the policy in the catalog. How to choose:
[undo scope guide](undo-scope-guide.md).

### Declared field undo

For ordinary changes, say where the previous value is and which existing command restores it. The kernel
writes the planner.

```ts
registerFieldUndo({
  id: 'item-rename-undo', version: '1.0.0', command: 'item.rename',
  events: { 'item.renamed': { fields: { name: (p) => p.fromName }, input: (e) => ({ id: e.aggregateId, toName: e.payload.fromName }) } },
  current: async (id) => { const item = await readItem(id); return item ? { name: item.name } : null },
})
registerFieldUndo({ // a creation: every field ('*'), undone by the existing delete command
  id: 'item-create-undo', version: '1.0.0', command: 'item.delete',
  events: { 'item.created': { fields: '*', input: (e) => ({ id: e.aggregateId }) } },
  current: readItem, label: (item) => String(item.name),
})
registerUndoTouches({ 'item.deleted': '*', 'item.restored': '*', 'item.noted': [] }) // what all other events touch
```

- A later event that touched the same field blocks (`undo.later_change`), even if the value is back to what it
  was — unless its operation was undone ([what counts](#what-counts-as-a-later-change)).
- An event type you declared nowhere counts as touching everything: forgetting it makes undo stricter, never
  wrong.
- A vanished target is `undo.target_missing`. Records added to a created item later are reported as losses.
- All events of the operation must belong to one declaration and one target. If one field was changed twice,
  the earliest previous value wins.
- Changing what blocks changes the contract: raise the declaration's `version`.

### What counts as a later change

What counts is the net effect, decided by the links between operations and never by comparing values:

- A later operation that was undone does not count, and neither does the undo itself. After A → B → C, undo C, and
  A → B can be undone.
- An operation that was restored, because its undo was undone, counts again, and so on. The blocker then names the
  operation that restored it, since that is the one to undo now.
- An undo of something *earlier* is a change like any other.
- Only undos made through `executeUndo` are linked. A change put back by hand is a change.

Declared field undo follows this rule. A handler you write gets it only with `readDomainEventsAfter(…, { inEffect: true })`, and its compensation command then has to be told
[which record it undoes](undo-scope-guide.md#the-record-it-undoes-by-its-sequence).

The rule goes by the links between operations, not by values. It takes for granted that an undo touches the same fields of the same
targets as the operation it undid: only then have the two changed nothing together.

### Handlers you write

For deletes, merges and changes of several rows.
`registerUndoHandler({ id, version, compensationCommand, plan, mayPreview? })`:

- `plan(source, identity)` only reads, and returns
  `{ command, input, changes, losses?, blockers?, preserved?, dependsOn? }`.
- `command` must be the declared `compensationCommand`. The caller's right to run it is checked **before**
  `plan`.
- `before` and `after` are values a person can read: text, number, boolean, null or lists of them. Objects are
  refused (`undo.plan_invalid`).
- `dependsOn` holds tokens of state the plan relies on but does not show.
- The compensation must write at least one event; otherwise nothing could prove that it happened.
- Removing a compensation command from the app makes stored undo results unprovable, so their resends are
  refused.

## 8. Catalog, versions and revisions

| Name | Says | Set by |
|---|---|---|
| `version` of a command or query | the compatibility you promise (semver) | you |
| `revision` of a command or query | a fingerprint of the contract: schemas, descriptions, roles, error codes, the transition rules it runs by | computed |
| `behaviorRevision` | a change of meaning no fingerprint can see. Folded into the revision | you |
| `catalogVersion` | the compatibility of the whole catalog | you, `registerCatalogRelease` |
| `catalogRevision` | a fingerprint of the whole catalog, with the shape and version of every event type | computed |
| `viewRevision` | a fingerprint of what this caller may see. Moves with their rights, too | computed |
| `protocolVersion` | the kernel's own request and response format (`PROTOCOL_VERSION`) | the kernel |
| `eventVersion` | the payload format of an event type | you, `registerEventVersions` |

The same content gives the same revision on every boot, in any order of registration. A changed revision means
changed content; whether it is compatible is what the semver says. A revision begins with the scheme it was computed by: `r2:`
since 0.15, `r1:` before. Revisions of two schemes are never equal and say nothing about each other.

### What a revision contains

What the declaration says, read without running any of your code.

- **Lists without an order** are hashed as sets: roles, session assurances, error codes, the rules of a transition table. The
  values of an enum and the options of a union keep their order, because the catalog shows them in it.
- **Transitions**: the rules of the machine that `transition.command` names, which are the ones stage 7 applies. A command without
  a `transition` has none, also when a table mentions it.
- **Built-in formats** (`z.email()`, `z.uuid()`, `z.iso.datetime()` …) stand by name and options, so upgrading zod moves nothing. A
  pattern of your own, in `regex(…)` or passed to a format, stands as it is written.
- **Defaults** stand with their value. The kernel reads each one twice while it seals, and for the second read `Date` and, where
  the runtime has it, `Temporal.Now` are replaced for a moment by clocks that are 502 days and some hours ahead, so that no part of a date is the same. When the answers differ, or when reading throws, the
  contract says only that the default is dynamic. So it does when they are equal and hold the present time, within five seconds: then the app reads a
  clock that it took before (`const now = Date.now`). That is recognized in milliseconds, in whole seconds, and as date and time to the second, in
  UTC, with an offset or in local time. A function that always answers the same (`.default(() => [])`) is that value. A
  function given to `.catch` is always dynamic.

  **A default function answers the same value on every call, or one that comes from the clock or from chance.** What the kernel
  cannot see makes servers disagree about the revision, and belongs in the handler (`execute`), not in a default:
  - a value that differs by server or process: a host name, a setting from the environment, a time taken once when the process
    started, if that is more than a few seconds before the seal;
  - a clock that is not read through the global `Date` or `Temporal` at the moment of the call (`const D = Date` or `const { Now } = Temporal`
    taken before the seal, `Intl.DateTimeFormat().format()` without a date), in a form that is not one of the above: today's date, the hour, "in one
    day", base 36;
  - an answer that is coarser than a date and happens to be the same at both times, such as "weekend or not";
  - a clock taken before (`const now = Date.now`), when a Worker seals while its module starts. The Workers runtime has its clock at 0 there, so the default is recorded as the
    constant 0, without a warning. An isolate that seals inside a request recognizes the same default as dynamic and has another revision.

  Where a runtime does not let one of the two be replaced (a frozen `globalThis` or `Temporal`), that clock tells the same time at both reads, and
  the boot says so with `assembly.clock_not_replaceable`. A runtime without `Temporal` lacks nothing. The function must have no side effects and build no state from the clock; zod calls it whenever a value is
  missing. A cache in it whose end is computed during the second read would last for more than a year.
- **Functions** (`refine`, `transform`, `overwrite`, the sides of a codec, `stringFormat`, `z.custom`) show that they are there and where. When
  such a function, or the one behind a dynamic default, begins to mean something else, raise `behaviorRevision`.
- **Error texts** and metadata other than the description are not part of it.
- **Events** are in the `catalogRevision` only. No client sends or receives one, so no write is refused because of them.

**A contract the kernel cannot read does not boot.** Otherwise it could change without its revision moving. The message names the contract,
the place and the kind:

```
Contracts hold shapes the kernel cannot read, so their revision could not tell a change: [command item.create input at rows[].when: symbol] — …
```

| Refused | Instead |
|---|---|
| `z.symbol()`, a field named by a symbol | text or an enum |
| `z.promise(…)`, `z.function(…)` | the value itself; a contract describes data |
| `z.success(…)` | a boolean the handler computes |
| `.check(z.property(…))`, `.check(z.properties(…))`, and check kinds this kernel does not know | the field in a `z.object`, or a `refine` |
| a zod 3 schema inside a zod 4 one | the schema written with zod 4 |
| `normalize(…)` with a form that does not exist | `NFC`, `NFD`, `NFKC` or `NFKD` |
| a `z.lazy` whose function throws, or answers a new schema each time without end | a constant the function refers to. A contract that contains itself is fine |
| `z.stringbool()` from a zod before 4.5 beside the kernel's own | one copy of zod |

| Function | Use |
|---|---|
| `buildCatalogDocument(identity)` | the one document every surface serves: commands, queries, transitions, error codes, undo policies and usage rules, for this caller |
| `commandContractShape(def)` · `queryContractShape(def)` | the exact contract the revision is computed from — types, required fields, checks, defaults |
| `eventContractShape(type)` | the same for an event type: `{ kind, type, version, shape }` |
| `catalogStatus(identity)` | the revisions only — a cheap comparison on reconnect |
| `catalogChanges({ since }, identity)` | `upToDate`, the changes you recorded for this release, or `fullRefreshRequired` — always the last for a `since` of an earlier scheme |
| `buildCatalogInventory()` | everything, unfiltered, for development tools: the version of each event type with its translation steps, the table lists, the rules' tables and the groups too (`projections`). Never serve it |
| `validateReleaseManifest(previous, current)` | problems of a release: an undocumented change, a break without a major bump, an event shape changed under the same version ([manifests](operations-guide.md#8-releases-and-their-manifests)) |
| `releaseManifestNotes(previous, current)` | what that check could not compare, for people |

A catalog field without a `.describe()` is listed with `null`. Commands and queries a caller may not use are absent, and
calling them anyway is refused. `restriction` marks one that is decided per target: `target-policy` by the app policy,
`delegation-targets` by the listed targets of the delegation as well.

**MCP.** The server that turns the registry into tools is [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md). It is built from the functions above
and the [surface tools](surface-development-guide.md#routes-you-write-by-hand).

## 9. Common error codes

Codes the kernel raises itself, beside the ones your app registers. None of them is forceable. An undo preview
reports its `undo.*` codes as blockers; the stage below is the one an execution refuses with.

| Code | Stage | Recovery | Raised when |
|---|---|---|---|
| `gate.unknown_command` | 0 | stop | no such command, or not on this surface |
| `surface.writes_disabled` | 0 | stop | the app paused writes on this surface |
| `auth.token_invalid` | 1 | reauthenticate | nobody was identified: the token is missing, expired or revoked, or the account is inactive or has an unregistered role |
| `auth.login_failed` | 1 | fix_input | the surface's answer to a wrong email or password |
| `gate.delegation_denied` | 2 | stop | outside what the delegation covers, or the delegation is no longer valid when a command or an undo runs |
| `gate.role_denied` | 3 | stop | the role may not run this command |
| `gate.assurance_required` | 3 | reauthenticate | the session signed in too weakly — step up, then retry |
| `policy.denied` | 3 | stop | the app policy refused the target |
| `policy.unregistered` | 3 | stop | a scope decision without a policy (assembly defect) |
| `auth.relogin_required` | 3 | reauthenticate | the account changed between the request and the execution |
| `gate.schema_invalid` | 4 | fix_input | the input breaks the schema, or an option is unreadable |
| `gate.option_not_supported` | 4 | fix_input | an option where it has no meaning: in a batch item, `dryRun` on a batch or an undo |
| `gate.contract_required` | 4 | fix_input | the write carries no contract |
| `gate.contract_changed` | 4 | refresh | the contract is outdated — read it again before resending |
| `gate.precondition_error` | 5 | stop | a precondition threw something other than a coded refusal |
| `gate.invariant_error` | 6 | stop | the same for an invariant |
| `gate.idempotency_key_conflict` | 6 | fix_input | the `requestKey` was used for a different request |
| `gate.transition_denied` | 7 | refresh | not a legal step from the current status |
| `gate.transition_mismatch` | 8 | stop | the command ended in a status its transition table does not lead to (defect in the command or the table) |
| `gate.transition_unregistered` | 7 | stop | an unknown transition table (assembly defect) |
| `gate.event_contract_violation` | 8 | stop | an event breaks its contract, for example with an undeclared field (defect in the command) |
| `gate.direct_write` | 8 | stop | a hook tried to write through `db`; hooks only read ([§5](#5-reads)). A hook with a stage of its own answers with that one: the policy 2 or 3, undo's `mayRead` and `mayPreview` 3, `precondition` 5, `invariants` 6, `transition` 7. Queries and undo refuse with it too (defect in the hook) |
| `gate.undeclared_write` | 8 | stop | app code changed a table it does not declare. Only with the table check on ([§6](#6-projections-and-replay)), so never in production. A hook with a stage of its own answers with that one |
| `gate.output_contract_violation` | 8 | stop | the result breaks `output` (defect in the command) |
| `gate.busy` | 8 | retry | the turn of this write did not come within the engine's `writeWaitMs`. Nothing was run; send the same request again |
| `gate.idle_limit` | 8 | stop | the command had its turn and waited for something other than the database for longer than the engine's `idleLimitMs` (30 seconds). Everything it wrote was rolled back; what it sent elsewhere was not. The same request would wait again: move the waiting out of the command ([operations](operations-guide.md#a-command-that-waits-too-long-is-ended)) |
| `gate.storage_not_prepared` | 8 | stop | the database lacks the kernel's tables, or has them as an older version left them. Nothing was run, and no request will be until the operator applies the schema step; the standard error says which ([operations](operations-guide.md#3-boot-and-schema-changes)). Commands, undo and queries refuse with it, and so does `loadIdentity`, as a thrown `GateError` |
| `gate.erasure_selection_invalid` | 8 | fix_input | the command selected rows for an erasure in a way that cannot be meant ([§5](#erasing-content)). Nothing was changed |
| `gate.erasure_fields_invalid` | 8 | stop | the command named the fields to drop wrongly, or not where it has to (defect in the command, [§5](#erasing-content)). Nothing was changed |
| `gate.execution_failed` | 8 | stop | an unexpected error. Nothing was written |
| `query.unknown` | 0 | stop | no such query |
| `query.delegation_denied` | 2 | stop | no entry of the delegation covers this query or this target, or the call has to name a target |
| `query.role_denied` | 3 | stop | the role may not run this query |
| `query.assurance_required` | 3 | reauthenticate | the session signed in too weakly |
| `query.params_invalid` | 4 | fix_input | a parameter breaks its schema |
| `query.execution_failed` | 8 | retry | the handler threw something other than a coded refusal |
| `query.scope_violation` | 8 | stop | the handler answered rows outside the caller's range; none were handed out (defect in the handler) |
| `undo.source_not_found` | 0 | stop | no domain event at that sequence |
| `undo.unavailable` | 8 | stop | the event type is not undoable |
| `undo.storage_capability_missing` | 0 | stop | the engine has no operation ledger |
| `undo.already_undone` | 8 | stop | the operation was undone once already, and may be restored since. The sentence and `undoNext` name the one to undo instead |
| `undo.plan_changed` | 8 | refresh | something moved since the preview — preview again |
| `undo.confirmation_required` | 8 | fix_input | losses were not confirmed with `acceptLosses` |
| `undo.legacy_operation_unknown` | 8 | stop | written before operations were recorded |
| `undo.snapshot_missing` | 8 | stop | the ledger does not hold the earlier state |
| `undo.content_erased` | 8 | stop | a value the undo needs was [erased](#erasing-content) from the ledger |
| `undo.operation_mixed_policies` | 8 | stop | the operation's events are undone in different ways |
| `undo.plan_invalid` | 8 | stop | the handler returned an unusable plan (defect) |
| `undo.target_missing` | 8 | stop | the target no longer exists |
| `undo.later_change` | 8 | stop | a later change to the same field — undo that one first |
