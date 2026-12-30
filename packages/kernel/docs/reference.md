# Kernel reference

The public API of `@sudoke/kernel` and the contracts behind it, for looking things up. To learn how to build
something, start with the [domain guide](domain-development-guide.md) or the [integration
guide](integration-guide.md).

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

There is one kernel per process. An app registers its parts once and then seals the kernel.

| Function | Registers | Required |
|---|---|---|
| `registerStorage(port)` | the physical layer. **Call it first**, before anything uses `db` | yes |
| `registerIdentitySource({ accountById })` | where accounts come from ([§3](#3-identity)) | yes, unless there are only public queries |
| `registerKernelOptions({…})` | the limits in [§2](#2-kernel-options) | no |
| `registerRoles([…])` | the app's role names | before any definition that names a role |
| `registerErrorCodes({…})` | the app's refusal codes: description, recovery, optional `canForce` | for every code a definition declares |
| `registerEventContracts({…})` | the payload schema of each event type | for every event type that is written |
| `registerEventVersions({…})` | a payload format version other than 1 | no |
| `registerEventTranslations({…})` | how a payload of one version becomes the next: `{ type: { 1: (payload) => …, 2: … } }`. Each step stands under the version it reads ([§5](#translated-events)) | for every event type above version 1: all steps from 1 on |
| `registerAppProjector({…})` | how events change the read tables ([§6](#6-projections-and-replay)) | as soon as a command writes events |
| `registerTransitionMachine(name, rules)` | the `{from, to, command, roles}` rules of a state machine | for commands with `transition` |
| `registerAppPolicy({…})` | what a scope means: `scopesFor` · `authorize` · `delegationCovers` | for commands and queries whose `scope` is not `'none'` |
| `registerCommand(def)` · `registerQuery(def)` | one capability each | — |
| `registerRefusalObserver(fn)` | what is told of every refusal ([§4](#the-refusal-observer)) | no |
| `registerUndoPolicies({…})` | one answer per event type: `supported` or `unavailable` | for every event type |
| `registerFieldUndo({…})` · `registerUndoTouches({…})` · `registerUndoHandler({…})` | how supported events are undone ([§7](#7-undo)) | for `supported` policies |
| `registerUndoReadGate(fn)` | who may learn about an operation, app-wide | unless every policy has its own `mayRead` |
| `registerAppProtocol([…])` | the app's lines of the published usage rules | no |
| `registerCatalogRelease({…})` | the catalog version and what this release changed | no |
| `registerAssemblyDiagnostic({…})` | a finding of a package or of the app about this assembly ([diagnostics](#diagnostics)): `{ code, severity: 'warning', hint, detail? }` | no |
| `sealRegistries()` | nothing: it checks the assembly and freezes it | no, the first execution does it too |

These exist **once**: storage, identity source, options, policy, projector, refusal observer, protocol, read gate and
release. A second call fails and does not replace the first. Names may be registered in any order unless the table
says otherwise. References between them are resolved at the seal.

### The seal

The seal fails with the full list of problems, so a partly working app never starts. It fails when:

**Commands, queries, transitions**

- a transition rule names an unknown command or grants a role the command does not allow, or a command's transition
  has no rule;
- a command or query has no semver `version`, or a command has an empty description or no `example`;
- a command declares an unregistered error code;
- a command or query has a scope but no `targetOf`, or needs a policy that is not registered;
- a query has `targetOfRow` but no scope, or `rowsOf` but no `targetOfRow`;
- there is a command, or a query that is not `public`, but no identity source;
- a contract holds a shape [the kernel cannot read](#what-a-revision-contains).

**Events**

- an event type has no undo policy, no read decision or no projection rule, or event types are registered without a
  projector;
- an event contract holds an object that silently drops undeclared fields, at any depth. Make it strict (`.strict()`,
  `z.strictObject`) or open on purpose (`z.looseObject`, `.catchall`). The message names the contracts and the paths;
- an event contract has a field marked [secret](#marks), at any depth;
- the [translations](#translated-events) of an event type do not lead from version 1 to its present one: a step is
  missing, one reads the present version or a later one, no version is registered, or the event type has no contract;
- an undo policy, handler or version refers to something that does not exist, or no policy uses a handler.

**Tables and storage**

- the table lists and the rules contradict each other: a table is in two lists, a rule writes a table that is in no
  list or outside the ledger, a table in `reads` is in no list, no rule writes a table of `initTables`, or a name
  given to `outsideLedger` is not in `outsideTables`;
- the storage engine lacks the operation ledger or the attempt log, a projection table cannot exist on it, or the
  table check is on and the engine cannot observe tables.

After the seal every `register*` throws. Definitions, rules, tables, codes and options are kept as frozen copies:
changing your own object later has no effect, and changing one the kernel hands out throws a `TypeError`. The app
policy, the identity source, the storage port, and the schemas and functions inside definitions are used as you passed
them, so never replace a member of those after the boot.

| | |
|---|---|
| `catalogConsistencyErrors()` | the problems found so far, without sealing. A missing projector or identity source is reported by the seal only |
| `registriesSealed()` | whether the seal has happened |
| `resetKernelForTests()` | starts over. For tests only |
| `KERNEL_VERSION` | the version of the running kernel. The shipped engines, `@sudoke/identity` and `@sudoke/mcp` check it on first use and refuse a kernel they are not made for |

### Diagnostics

A **diagnostic** is something the seal accepts but reports. The seal prints each one once, as one JSON line on the
standard error. `assemblyDiagnostics()` answers the same list as data:

```ts
{ code: 'assembly.…', severity: 'warning', hint: '…', detail: { … } }
```

- `code` is stable, `hint` is for people. The printed line has both, the members of `detail` and a time, `ts`.
- Called before the seal, the function answers what the seal would print, and prints and seals nothing.
- The same assembly always gives the same list, `[]` when there is nothing to report.

| `code` | Found | `detail` |
|---|---|---|
| `assembly.secret_name_in_event` | fields of event contracts that are named like secrets. Display reads hide them, the ledger keeps them | `contracts`: event type → paths |
| `assembly.secret_name_in_output` | fields of command outputs that are named like secrets and not marked. They are in stored results | `commands`: name → paths |
| `assembly.dynamic_default` | defaults whose value differs between calls or over time. The value is not part of the revision | `contracts`: contract → paths |
| `assembly.clock_not_replaceable` | defaults taken for constants although one may come from the clock, because this runtime does not let the global `Date` or `Temporal.Now` be replaced ([why](#what-a-revision-contains)) | `contracts`: contract → paths; `clocks`: `'Date'`, `'Temporal.Now'` or both |
| `assembly.rule_reads_unrebuilt_table` | projection rules that read a table no rebuild fills ([§6](#rules)) | `rules`: event type → tables |
| `assembly.table_check_on` | the [table check](#the-table-check) is on | — |
| `identity.short_secret` | `@sudoke/identity`: the secret that signs the tokens has fewer than 32 bytes | — |

The two `secret_name` lists leave out fields that can hold no secret: those that can only be true or false, null, or a
text their contract lists (`z.literal`, `z.enum`).

**Your own findings.** A package or the app adds one with `registerAssemblyDiagnostic`, before the seal. The code is
`namespace.name` in lower case, one finding for each code; the namespace `assembly.` is the kernel's. `detail` has no
member named `code`, `hint` or `ts`. Put nothing secret in it. Such findings follow the kernel's own, ordered by code.

## 2. Kernel options

```ts
registerKernelOptions({ batchMaxItems: 50, refusalObserverTimeoutMs: 500, secretFields: ['pin', 'apiKey'] })
```

| Option | Default | Allowed | Meaning |
|---|---|---|---|
| `batchMaxItems` | 20 | 1 – 100 | commands per batch. A batch holds the write lock until it ends |
| `refusalObserverTimeoutMs` | 1000 | 1 – 10,000 ms | how long the answer to a refusal waits for the [refusal observer](#the-refusal-observer) |
| `secretFields` | none | field names | hidden in addition to the built-in rule, see [the name rule](#the-name-rule) |

### Marks

`secret(schema)` and `personal(schema)` answer the same schema with a mark on it. The schema you pass in stays
unmarked. What each mark covers is in the [domain
guide](domain-development-guide.md#marking-secrets-and-personal-data).

**Where a mark shows.**

- The catalog entry of a command lists its marked inputs by path:
  `inputMarks: { personal: ['email'], secret: ['invitation'] }`.
- `describeShape`, and with it the catalog's outputs and query parameters, shows `marks: ['secret']` beside `shape` on
  a field, and `{ marks, shape }` where there is no field.
- `commandContractShape` has the marks at their places, so adding or removing one moves the revision.
  `validateReleaseManifest` does not count that as a break.
- A contract without marks has none of these members.

**Paths** are written `device.key`, `rows[].code`, `pair[0]`, `labels.*` (any key of a record), and `(root)` for the
whole contract.

**Mark the fields, not the object around them.** A mark on a single value (`secret(z.string())`) survives checks,
`.optional()`, `.default()`, `.transform()`, and `.extend()`, `.pick()` or `.partial()` of the object it is in. A mark
on something larger is lost, without a warning, by the methods that make another schema of it:

| The mark is on | Lost by |
|---|---|
| an object | `strict` `strip` `loose` `passthrough` `catchall` `extend` `safeExtend` `merge` `pick` `omit` `partial` `required` |
| an enum | `exclude` `extract` |
| a list | `element` |
| something optional, nullable or with a default | `unwrap` `removeDefault` |

If the whole object has to be marked, put the mark last, and look for it in `inputMarks`.

### The name rule

A field is hidden when its name contains "pass" or is listed in `secretFields`. The listed names match the whole name,
in any letter case, at any depth. Such fields are left out of the audit, of recorded attempts, of `readLedger` and
`readAttempts`, and of undo previews.

- Declare `secretFields` before the first write. A secret recorded earlier is hidden by `readLedger` and
  `readAttempts`, but stays in the stored row until [`dropRetiredContent`](#erasing-content) removes it.
- The rule does not find a secret inside a sentence.

## 3. Identity

Every entry point takes an `Identity`. The surface builds it.

```ts
interface Identity {
  userId: string; name: string; role: string
  scopes: string[]                  // the assigned business scope, from your policy's scopesFor. A write computes it again
  act?: string                      // the agent's name, under a delegation
  delegation?: { id; name; scopes } // what the delegation covers
  session?: { assurance?: string }  // how strongly this session signed in — set by the surface
}
```

**The kernel does not authenticate.** It knows who an id is *now* and what it may do. The surface verifies the
password, token or session, for example with [`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity)
(login, user and agent tokens, a password vault).

| Function | |
|---|---|
| `registerIdentitySource({ accountById })` | the identity port. `accountById(userId)` answers `{ id, name, role, active }`, or nothing for nobody |
| `loadIdentity(userId)` | the identity of an account, with `scopes` from your policy. `null` for nobody |
| `loadIdentity(ownerId, { delegationId })` | the identity of the agent that acts under this delegation. `null` when it is not this owner's, revoked, expired or damaged. **Without the option the answer is the owner, with every right** |
| `currentIdentityOf(identity)` | the same identity read again, as the gate does inside the transaction. `scopes` and `session` stay as they are |
| `unauthenticated(reason)` | the refusal for somebody who is not identified |

**`null` means that the id identifies nobody.** When the accounts **cannot be read**, `loadIdentity` throws a
`GateError` with `gate.execution_failed`, `recovery: retry` and the source's error as its `cause`. Answer that with a
5xx, never with "sign in again". A source whose tables are missing throws an error with the `code`
`'STORAGE_NOT_PREPARED'`. It becomes `gate.storage_not_prepared`, and its text goes to the standard error.

**The identity source** is asked at every request, and once more in the transaction of every write.

- It only reads: `db` refuses to write in it, as in any hook.
- If it caches an answer for a minute, a demoted account can act for that minute.
- It fails closed: `active` has to be `true`, and `role` a registered one. An unregistered role is reported when it is
  met, in one line on the standard error for each such role: `{"code":"identity.role_not_registered","role":"…"}`.

**`session`** is the surface's: add it to what `loadIdentity` answers. For an identity provider of your own see
[Authenticating callers yourself](integration-guide.md#5-authenticating-callers-yourself).

**What a command's hooks receive.** `invariants` and `execute` get the identity of the moment they run: account, role
and delegation are read again, and `scopes` is what your policy's `scopesFor` answers inside the transaction (`[]`
without a policy). In a batch this is done for every item. `session` stays the request's. A query's handler gets the
identity of its request.

**Delegations** are the kernel's. Revocation, expiry and the entries are read from the row on every request, whatever
a token says, and the audit records the agent as the actor.

| Entry | Grants |
|---|---|
| `'*'` · `'*:target'` | every command and every query · for this target only |
| `'command.name'` · `'command.name:target'` | this command. **No query** |
| `'read:*'` · `'read:*:target'` | every query. No command |
| `'read:query'` · `'read:query:target'` | this query |

- Your policy's `delegationCovers` decides what a target means.
- An entry with a target never covers a command or query without a `scope`.
- `read` is refused as the name of a command, and a query's name may hold no `:`. Both are checked at registration.

**`delegationGrantOf(entry)`** reads one entry the way the gate does, and answers
`{ commands, queries, name, target? }`. Use it instead of cutting an entry at the first colon: `'read:*'` is not
limited to the target `*`.

| Entry | `commands` | `queries` | `name` | `target` |
|---|---|---|---|---|
| `'*:T1'` | `true` | `true` | `'*'` | `'T1'` |
| `'client.close'` | `true` | `false` | `'client.close'` | — |
| `'read:*'` | `false` | `true` | `'*'` | — |
| `'read:clients:region:north'` | `false` | `true` | `'clients'` | `'region:north'` |

`name` is `'*'` for all of them. `target` is only there when the entry has one: compare it with `undefined`, because
an entry that ends in a colon is limited to an empty target. The function does not check whether the command or query
exists.

## 4. Writes

```ts
executeCommand(name, input, identity)                        // one command
executeBatch([{ name, input }, …], identity, requestKey?)    // several, all or nothing
```

Both resolve to an `ExecutionResult`, a success or a refusal. They throw only when the assembly itself is broken.

### Request options

Three names travel beside the business input and never reach the command. A command whose input declares one of them
is refused at registration.

| Option | Meaning | Malformed |
|---|---|---|
| `contract` | `{ commandVersion, commandRevision, protocolVersion }`: the contract the call was built against. **Required on every write** | `gate.contract_required` |
| `requestKey` | identifies the request across resends. At most 100 characters (`REQUEST_KEY_MAX_LENGTH`); a UUID is ideal | `gate.schema_invalid` |
| `dryRun` | `true` runs stages 1–7 and writes nothing but the record of the attempt | `gate.schema_invalid` |

An option is "not sent" when it is `undefined` or `null` (for `requestKey` also `''`). Any other value of the wrong
type is **refused, never ignored**, such as `dryRun: "true"` or a numeric `requestKey`. Surfaces pass options on
exactly as they received them.

`force: true` is not a request option. It is an ordinary input field that a command declares when one of its refusals
may be overridden (`canForce`).

### Success

| Member | |
|---|---|
| `result` | what the command returned, checked against its `output` |
| `events` | the event types written |
| `operation` | `{ id, seq }`. Pass `seq` to undo. Only when events were written |
| `meta` | the contract revisions that are current **now** |
| `replayed` · `producedBy` | this is a stored result, and the contract that produced it |
| `dryRun` | the checks passed; nothing was written |
| `results` | per item, for a batch |
| `omitted` | on a stored result: the paths of the fields that are missing from it, because the output marks them secret or because they were [erased](#erasing-content). In a batch, on the item |

### Refusal

```ts
{ ok: false, stage: 6, stageName: 'invariant', reason: '…', code: 'item.name_taken', recovery: { action: 'fix_input' } }
```

| Member | |
|---|---|
| `stage` · `stageName` | which check refused |
| `code` | stable: programs read this |
| `reason` | for people; it may be reworded |
| `recovery` | what to do. `recovery.query` may name the query to re-read |
| `canForce` | `true` marks a warning: resend with `force: true` to go ahead |
| `index` | in a batch, the refused item |
| `incident` | the number of an unexpected error, see below |

What a hook throws is a refusal too. A `GateError` with a code keeps its stage, code and sentence. Anything else,
including a `GateError` without a code, is an **unexpected error**. It becomes a refusal of the stage it was thrown
in, with a common code, a fixed sentence and an `incident` number (`inc_…`). The caller never gets the error's own
text, because drivers write connection strings and row values into theirs.

- The record of the attempt carries the same `incident`. So does one JSON line on the standard error
  (`"code":"error.unclassified"`), with the command or query, the stage, the error's class and short machine code, and
  where it was thrown.
- The original error is the refusal's `cause`. It is not enumerable, so `JSON.stringify` and a spread leave it out.
  Write `result.cause` to your own log if you want the text; never answer with it.

### What is recorded

Every attempt leaves one record: who (for an agent, on whose behalf), the command, the input, the outcome.

| Outcome | Where | When |
|---|---|---|
| success | the ledger, an audit row | in the command's transaction. If it cannot be written, nothing is |
| refusal · dry run · redelivery | the table `attempts` | after the fact. If it cannot be written, the answer stays the same and one line on the standard error says so |

A batch and an undo that did not succeed are one attempt each, under the names `batch` and `undo`. When `execute` asks
for another command and that one is refused, the refusal is recorded even if the outer command fails and is rolled
back.

**The input is recorded as far as the command's contract declares it**, because anything else could be a secret.

- Left out is what the contract marks as [secret](#marks) and what [the name rule](#the-name-rule) finds.
- Where something inside is marked, a value of another shape than the declared one is left out whole. So is a value in
  front of a `preprocess`, a codec or a pipe that only makes the marked shape out of it.
- Fields the contract does not know are named in `undeclaredFields`, without their values:
  `['devcie', 'rows[].colour']`. The list ends after 20 names. Below a record, and in an object with a marked field,
  the name is `*`, because a key there may be a value.
- A command that does not exist, or no longer, has no contract. Its record has `inputNotKept: 'no_contract'` and no
  `input`.
- `requestKey`, `dryRun` and `contract` are recorded as they were sent.
- In a batch `input` is the list of the items, `{ name, input }`, each by the contract of its own command.
  `undeclaredFields` (from the item on: `input.devcie`) and `inputNotKept` stand on the item.

**`laneMs`** says how long the attempt held the [write lane](operations-guide.md#who-holds-the-write-lane), in whole
milliseconds: from its turn until the record is written, or, for a refusal, until its transaction was over. A refusal
before the turn, a dry run and a redelivery have none. A batch has one figure, on the audit of its last item, beside
`batchItems`. No answer, stored result or revision contains it.

**Not recorded.** An attempt is what reaches the gate with an identity. These leave no record:

- stage 1, `auth.token_invalid`: no token, or one that identifies nobody. The same goes for a failed login, and for a
  token whose account could not be read;
- what a surface refuses before it calls the gate: on MCP a write while writes are paused (`surface.writes_disabled`),
  and a command this surface does not publish;
- reads: queries, `previewUndo` and `undoStatus`.

Count wrong passwords and bad tokens in the surface.

### The refusal observer

`registerRefusalObserver(fn)` is the place to react to refusals: count wrong codes, lock a door, raise an alarm.

```ts
registerRefusalObserver(async ({ command, refusal, input, identity }) => {
  if (command === 'device.pair' && refusal.code === 'device.wrong_code')
    await outsideLedger('pairing_misses').prepare('INSERT INTO pairing_misses (user_id, at) VALUES (?, ?)').run(identity.userId, new Date().toISOString())
})
```

- **When.** Once for every refusal of a command, a batch or an undo, after the attempt was recorded or could not be
  recorded. Not for dry runs that passed, redeliveries and refused queries.
- **What.** `refusal` is what the caller gets. `input` is what the record holds, with `undeclaredFields` and
  `inputNotKept` beside it ([what is recorded](#what-is-recorded)). For a batch, `command` is `'batch'`, `input` is
  the whole list, and `refusal.index` and the beginning of `reason` name the item.
- **It cannot change the answer.** The kernel waits for it, because some platforms stop a process that has answered,
  but no longer than `refusalObserverTimeoutMs`. If it throws or takes longer, the answer goes out and one line is
  left on the standard error ([Watching an app](operations-guide.md#7-watching-an-app)). This wait comes on top of
  `writeWaitMs` and `auditWaitMs`. A loop that blocks the process blocks the answer too.
- **It is a hook.** `db` only reads in it, `outsideLedger(table)` writes. It may execute a command, whose writes count
  as the command's, also for the [table check](#the-table-check). A refusal it causes that way is recorded, but it is
  not told.
- **What it stores is yours.** [An erasure](#erasing-content) does not reach the sentence or the input it wrote to a
  table of the app.

### Order of judgment

1. Read the options. Look up the command.
2. With a `requestKey`: if this caller already succeeded with it, answer the stored result ([Resends](#resends)).
3. Delegation, role and session. Who may not run the command is told only that, and not which contract is current.
4. Compare the contract (`gate.contract_required` · `gate.contract_changed`), then the scope and the input schema. The
   target of a delegation is judged here if the input did not show it in step 3, because the client knew an older
   field name.
5. Inside one transaction that holds the write lock: rights again, precondition, invariants, transition, `execute`,
   event contracts, projections, output contract, the status the transition promised, audit, stored result.

Nothing before step 5 changes any data. A failure inside step 5 undoes all of it.

### Resends

One result is stored per (account, agent, command, `requestKey`). A resend:

- with the same input and contract answers the stored result, even if today's schema would refuse that input;
- with anything different is `gate.idempotency_key_conflict`. The `contract` counts: send the request again as it was
  built, even if the command has a new revision since;
- is judged against **today's** rights, using the role, scope and target recorded with the result. A result whose
  rights can no longer be proven is refused, not re-run;
- still answers after the command was removed, as long as the recorded rights hold.

Two identical requests arriving together run once. The slower one answers the stored result.

**What the output marks as [secret](#marks) is in the first answer only.** The stored result is without it, and the
resend says so: `{ ok: true, replayed: true, result: { id: '…' }, omitted: ['temporaryCode'], … }`. Such a result does
not fulfil its own `output` contract and is not checked against it. When the whole output is marked there is no
`result`, and `omitted` is `['(root)']`. Fields that were [erased](#erasing-content) from the stored result are named
in the same way.

### Batches

- Every item is judged like a single write and carries its own `contract`. One refusal rolls everything back.
- Items carry no `requestKey` or `dryRun` (`gate.option_not_supported`). The key belongs to the whole batch, and
  commands are dry-run one by one.
- Each item is its own operation, so undo works per item.

### Surface tools

For a surface you write by hand, so that it answers like the kernel's own. An
[example](surface-development-guide.md#routes-you-write-by-hand) uses all four.

| Function | Answers |
|---|---|
| `refusalShapeOf(gateError, index?)` | the refusal as shown above, with the recovery its code is registered with. `index` marks an item of a batch |
| `toGateError(error, stage, stageName, name)` | anything thrown, as a `GateError`. One with a code stays as it is; an unexpected error is recorded on the standard error and gets an `incident`. Pass `8, 'execute'` for work of your own; `name` tells the operator what was running |
| `commandAccessRefusalOf(command, identity)` | the refusal of a caller who may not use the command at all (role, session, delegation), or `undefined`. Only the gate judges the target of a call |
| `batchMaxItems()` | how many commands one batch may carry in this app |

## 5. Reads

### Queries

`executeQuery(name, params, identity | null)` answers `{ ok: true, result }` or a refusal. A definition says who may
read what:

| Field | Meaning |
|---|---|
| `public` | `true`: anyone may call it, signed in or not. Excludes `scope`, `allowedRoles` and `allowedAssurances` |
| `allowedRoles` · `allowedAssurances` | as on commands. Left out: every role, every session |
| `scope` | the kind of target your policy judges. `'none'`, the default, judges none |
| `targetOf(params)` | the target of a call, or `undefined` for a call that names none (a list). May be `async` |
| `clientScoped` | what a delegation limited to targets gets for a call without a target. `false`: a refusal. `true`: the handler's answer. With `true` you promise that it holds only what the caller may see |
| `targetOfRow(row)` | the target of one row of the result, so that the kernel can check the rows. Needs a `scope` |
| `rowsOf(result)` | the array of rows inside a result that wraps them: `(page) => page.items` for `{ items, total }`, or several lists in one: `(r) => [...r.mine, ...r.shared]`. Needs `targetOfRow` |
| `handler(params, identity, frame)` | `frame.target`: the target that was judged. `frame.delegationTargets`: the targets the delegation is limited to for this query, `undefined` when it limits none |

**The order of judgment.** As in the gate, the lowest stage answers first: broken parameters are reported only to a
caller who may use the query.

| Stage | Question | Code |
|---|---|---|
| 0 | Is there such a query? | `query.unknown` |
| 1 | Is somebody signed in? | `auth.token_invalid` |
| 2 | Does an entry of the delegation cover this query, and this target? | `query.delegation_denied` |
| 3 | Role and session; then the policy: `authorize(identity, scope, target)` | `query.role_denied` · `query.assurance_required` · the policy's code or `policy.denied` |
| 4 | Do the parameters fit their schemas? | `query.params_invalid` |
| 8 | The handler runs. Are its rows inside the range? | `query.execution_failed` · `query.scope_violation` |

- Public queries skip stages 1 to 3, for an agent too.
- `targetOf` and the handler refuse by throwing a `GateError` with a registered code. Any other exception is an
  unexpected error: `query.execution_failed` with an `incident`.
- The identity is judged as you pass it. Build it anew for every request with `loadIdentity`; one that you keep keeps
  its old rights.

**Calls without a target.**

- The policy is asked with `undefined`. It allows the whole range or refuses the call.
- **For a person, `frame.target` and `frame.delegationTargets` are then both `undefined`.** The handler has to apply
  the caller's own range itself. One that goes by the frame alone answers for all targets, and the kernel cannot tell.
- A delegation limited to targets reads only queries with a `scope`, and needs `clientScoped: true` for a call without
  a target. The handler then filters by the range of the person behind it, and by `frame.delegationTargets`.

**The row check.** With `targetOfRow` the kernel checks the rows the handler answers.

- It is asked for each element of a list, or once for a result that is not a list. `null` is no row. With `rowsOf` it
  is asked for each element of the array that function answers.
- **Declare `rowsOf` for every paged result.** Without it, `{ items, total }` is one row, and its items are not
  checked.
- Every distinct target is judged once per call, by the delegation and the policy. One outside discards the whole
  answer (`query.scope_violation`).
- A row without a target (`undefined`) is a violation for a delegation limited to targets. For others it is not
  judged.
- If `rowsOf` answers something other than an array, the query fails with `query.execution_failed` and an `incident`,
  and `scopeViolations` rejects.

**When no row names a target**, the answer was not checked. Usually `rowsOf` is missing, or `targetOfRow` reads a
field the row does not have. A person still gets the answer, and the standard error has one line for each query and
process: `{"code":"row_check.no_target","query":"…","hint":"…"}`. `scopeViolations` says so in one line, every time.

An empty answer causes neither, **for a person and for a delegation without targets**. Empty is:

- `null`, an empty list, and any result in which `rowsOf` finds no rows;
- without `rowsOf`, an object that holds nothing but empty lists, `null`, `0`, `''` and `false`. A plain value
  directly beside a list does not count either: `{ items: [], total: 57 }` is empty, and
  `{ store: { name: 'B' }, items: [] }` is not.

For a delegation limited to targets, an object without `rowsOf` is one row without a target, even when its list is
empty: `{ items: [], total: 0 }` is refused with `query.scope_violation`. With `rowsOf` it passes.

**Rows that rightly have no target**, such as records of an account in the history of a store:

- Keep `targetOfRow`, because it still checks the other rows.
- An answer in which all rows are of that kind causes the line although nothing is wrong, and `collect:lines` counts
  it as a defect. Give your test data a row with a target in each answer, or run `collect:lines` with
  `--allow row_check.no_target`, which silences it for all queries.
- For a delegation limited to targets the handler has to leave such rows out. One of them discards the answer.

**What the row check cannot see**: a sum, or a row about somebody who belongs to several targets. Leave `targetOfRow`
out there, filter **by the caller's own range first**, then by `frame.target` and `frame.delegationTargets`, and
[write a test for it](domain-development-guide.md#5-queries): as a person, not through a delegation, and without a
target.

| Function | Answers |
|---|---|
| `queryAccessOf(query, identity)` | `{ visible, restriction? }`, like `commandAccessOf`: may this caller use the query, and for which targets |
| `queryAccessRefusalOf(query, identity)` | the refusal behind `visible: false`, or `null`. For a read path that calls a handler without `executeQuery` |
| `contractViolations(name, result)` | how a real result differs from the declared `output`. For tests |
| `scopeViolations(name, result, identity)` | a promise of one line per target in the result that this caller may not see, or one line that says why the rows could not be checked. For tests |

The first two do not know the target of a call. A read path of your own has to judge it, and has to pass a `frame`
when the delegation is limited to targets: a handler called without one assumes that nothing limits it.

### The ledger, for logic

Commands, undo planners and projections read past events through these, never through the `events` table:

| Function | Answers |
|---|---|
| `readDomainEvent(seq, expectedType?)` | the domain event at that sequence, or `undefined`. A different type throws |
| `readLatestDomainEvent(type, aggregateId)` | the newest event of one type on one target |
| `readDomainEventsAfter(seq, { types, aggregateIds, limit, inEffect })` | everything after a sequence, oldest first, **without a default limit** |
| `eventPayloadBefore(type, aggregateId, ctx)` | inside projection rules: the payload before the event being applied |
| `domainEventBefore(type, aggregateId, ctx)` | the same, as the whole event with its versions and [`contentErased`](#erasing-content) |

- Payloads are complete, **secrets included. Never show them.**
- A payload is what the event's contract made of it at the time of writing: declared fields only, defaults and
  transforms applied. It comes in the present shape of the event type ([translated events](#translated-events)).
- The functions see the same moment as their caller: inside a write or an undo preview, that transaction.
- `inEffect: true` leaves out changes that were undone since, together with their undos ([what
  counts](#what-counts-as-a-later-change)). It looks up every operation it finds, so name `types` and `aggregateIds`
  with it. `limit` then counts the changes that are left.

### The ledger, for people

`readLedger({ after, before, limit, ascending, kind })` returns events and the audit records of successes, with secret
fields removed.

- `after` and `before` are exclusive sequences. `kind` is `'domain'` or `'audit'`. `limit` is 50 and `ascending` is
  `true` by default.
- An option that is `null` counts as not given. One of the wrong kind (text, a fraction, a negative `limit`) throws a
  `GateError` with `gate.schema_invalid`.
- Poll with `after`. Page a history backwards with `ascending: false` and `before`.
- The surface decides which rows a caller may see.
- Domain events carry `eventVersion` and, where it differs, `recordedVersion`, and [`contentErased`](#erasing-content)
  where something was erased. `meta` is the envelope as recorded.
- Refusals, dry runs and redeliveries are among the audit records only if a kernel before 0.15 recorded them.

### Attempts

`readAttempts({ after, before, limit, ascending, result, command })` returns what did not succeed, as
`{ seq, ts, result, command, payload }`, by the same rules. A screen that shows all attempts reads both
([example](integration-guide.md#3-history-and-polling)).

- `result` is `'refused'`, `'dry-run'` or `'replay'` (a redelivery). `payload` has the shape of an audit record.
- Its sequences are its own. Never mix them with those of the ledger; sort by `ts`.
- `after` continues a list. It is not safe for polling, because on Postgres a lower sequence can appear after a higher
  one.

`pruneAttempts({ before })` deletes the attempts recorded before an ISO-8601 time with its zone and answers their
number.

- It works only inside `execute` ([example](operations-guide.md#deleting-old-attempts)) and throws elsewhere.
- It commits or rolls back with the command, whose audit record tells of it. If the deletion fails, the command fails,
  even if it caught the error.
- This is no lock: `storageOf().attemptLog.deleteBefore(…)`, or SQL through `db` outside a kernel call, deletes
  without a trace.

### Translated events

An event recorded in an older version is translated wherever the kernel hands out its payload: in a replay, by the
functions above, and in the `source.events` of an undo, which `mayRead`, `mayPreview`, `plan` and the declarations of
`registerFieldUndo` receive. Reading does not change the row in the ledger
([guide](domain-development-guide.md#changing-the-shape-of-an-event)).

| Member | |
|---|---|
| `eventVersion` | the version of the shape the payload **has**: always the present one, 1 where none is registered |
| `recordedVersion` | the version it was recorded in. Only there when it is another one. An event without a version counts as 1 |

- **A step that fails fails the read**, with `EVENT_TRANSLATION_FAILED` as the error's `code`. A step fails when it
  throws, uses a database handle, or answers a promise or nothing. A replay throws and leaves the tables alone; a
  command, a query or an undo answers as after any unexpected error. The error names the event type, the sequence and
  the version, and holds the original as `cause`.
- **An event of a later version than the app knows** fails the read too, with `EVENT_FROM_LATER_VERSION`: a newer
  version of the app wrote to this ledger.
- An event type without a contract has no present shape. Its events are read as recorded, with their own version.
- The methods of `storageOf()` and SQL on the `events` table answer rows as they were recorded.

**`verifyEventTranslations()`** compares the translated payloads of the whole ledger with the present contracts, which
reads do not do. It only reads, and answers `[]` when nothing is wrong. Each entry is
`{ event, recordedVersion, problem, times, examples }`, where `examples` are the first ten, `{ seq, issues?, step? }`:

| `problem` | |
|---|---|
| `contract` | the present contract does not accept the translated payload. `issues` say where, as `{ path, code }`, without a value. `missing_default`: the contract would fill the field in, so the step has to. In an event with [`contentErased`](#erasing-content) a null in a field marked personal is not reported |
| `failed` | the step from version `step` threw or answered no payload. `readDomainEvent(seq)` throws the error with its `cause` |
| `later_version` | recorded by a later version of the app |
| `no_contract` | the event type has no contract any more |

A contract that changes what it is given (`transform`, a pipe) may not accept its own output. Correct payloads of such
a type can be reported.

### Erasing content

A recorded row stays, but its content can be removed. Two functions do it, only inside `execute`, as a part of the
command ([guide](domain-development-guide.md#erasing-a-persons-data),
[operations](operations-guide.md#erasing-content)):

| | `erasePersonalContent(selection)` | `dropRetiredContent(selection, named?)` |
|---|---|---|
| an event | fields marked `personal` become `null`. An event of an older version is first recorded in the present shape | an event of an older version is recorded in the present shape. Fields that a strict contract does not declare go, and those that are [named](#naming-the-fields-to-drop) |
| the record of an audit or an attempt | the whole input goes (`input: null`), the subject's name, and the sentence of a refusal (`reason: null`) | the input keeps what would be recorded today, without the named fields. The name and the sentence stay |
| a stored result | fields the output marks `personal` go | it keeps what would be stored today, without the named fields: what a strict object of the output refuses goes, and what the output marks secret |
| of a command that no longer exists | the stored result goes | the input and the stored result go |

**The selection** has one or more of these lists, with at most 1000 entries each. An empty selection, an unknown
member, a longer list, or an entry that must be there and is not is refused with `gate.erasure_selection_invalid`, and
nothing is changed.

| Member | Selects | Not there |
|---|---|---|
| `aggregates` | `{ aggregateType, aggregateId }`: every event of the target, however many | refused, as a mistyped id would be |
| `events` | domain events by ledger sequence | refused |
| `audits` | audit records by ledger sequence | refused |
| `attempts` | attempts by their own sequence | passed over: it may have been pruned |
| `requests` | stored results by `{ userId, act?, command, requestKey }` | passed over |

With a selected event goes what else is kept of its operation: the audit record of the success, which names the
operation since 0.15 (`operationId`), and the stored result. Select audit records written before that by number: the
record of an operation is the first audit row after its events. To find the attempts of an account, page through
`readAttempts` and compare `payload.subject.userId`.

**What always stays**: sequence, time, type, target, command, outcome and the subject's id; of a refusal also `stage`,
`stageName`, `code`, `recovery` and `incident`. The key of a stored result stays too: a resend is still answered, and
`omitted` names what is missing. An event recorded in the present shape has the present version afterwards, in its
`version` and in the `eventVersion` of its envelope. The rest of the envelope stays.

**A blanked value is `null`**, whether or not the contract allows it. Two exceptions: an entry of a record goes with
its key (`labels.*`), because the key may be a value, and a payload that is marked as a whole becomes `{}`. What is
absent stays absent.

**In a union** the marks of the option count that the value belongs to: the one its discriminator names, or else the
one that accepts it. Where this cannot be decided, more goes than is certainly marked, and the answer counts it:

| Count | Case | What goes |
|---|---|---|
| `wideOptionUnknown` | no option or several accept the value | what any option in question marks |
| `wideBehindFunction` | a function (`preprocess`, a pipe) stands between an object and the marks inside | the whole object |
| `wideOtherKind` | the value is of another kind than the contract with the marks declares | the whole value |

Where something is only hidden, in a record or a preview, a mark in one option always counts for all.

#### Naming the fields to drop

An open contract (`z.looseObject`, `.passthrough()`, `.catchall(…)`, `z.any()`) cannot say whether an undeclared field
is retired or meant to be there, and a translation such as `(p) => ({ ...p, plan })` carries every old field along. So
`dropRetiredContent` refuses events of such a type until the app names what is to go:

```ts
await dropRetiredContent(selection, {
  fields: { 'contact.registered': ['passwordHash', 'devices[].token'] }, // by event type
  resultFields: { 'contact.register': ['digest'] }, // by command, where a stored result has it under another name
})
```

- A path is spelled like those of the marks: `device.token`, `lines[].code` for every element of a list, `*.token` for
  any key. A single element of a list has no path.
- `gate.erasure_fields_invalid` refuses an event with an open contract and no named path, a path that the present
  contract declares or that is misspelled, an empty list, and an unknown event type or command. Paths may also be
  given for a strict contract.
- The paths of an event type also go from the input and the stored result of the operation that wrote the event. What
  was selected by its own number or key, and by no event, loses all paths of the call. Where the command's own
  contract declares such a field it stays, and `declaredLeft` counts it.
- The function checks before it writes that what was to go is gone (or refuses with the same code), and afterwards
  that the engine has written it. If not, the command fails and nothing is changed.

Both `gate.erasure_…` refusals say what to pass instead. A command may catch one to answer in its own words, but if it
then goes on, it fails all the same.

#### What erasing answers

**The answer** counts rows whose content changed: `events`, `audits`, `attempts`, `storedResults`. A record that lost
only the sentence of a refusal is one of them. A second call answers 0. The other numbers say what to look at:

| Member | |
|---|---|
| `fields` | the fields of events that were blanked (`erasePersonalContent`) |
| `wideOptionUnknown` · `wideBehindFunction` · `wideOtherKind` | places in events and stored results, see above (`erasePersonalContent`) |
| `sharedOperations` | operations that also wrote events outside of the selection. What their one audit record and stored result held about other targets went as well (`erasePersonalContent`) |
| `declaredLeft` | inputs and stored results that keep a named field, because the command declares it today (`dropRetiredContent`) |
| `undeclaredLeft` | selected events and stored results that still hold a field their contract lets through and does not declare. Only the app knows what it is |
| `auditsNotFound` | selected events of operations without a record that names them |
| `eventsWithoutContract` | events of a type that has no contract any more. Nothing says what their fields hold, so they are left alone |

The success audit has the same numbers under `kernelWork` (`content.personal_erased`, `content.retired_dropped`). It
does not list the rows.

**Each changed row carries a note, `contentErased`**: a list of `{ operationId, at, paths, fromVersion? }`, one entry
for each time:

- `operationId` leads to the audit record of the command that did it.
- `paths` are the places that were blanked or dropped, `[]` when only a translation took something away. In a record
  they are `input`, `subject.name` and `reason`.
- `fromVersion` is the version the event had before, if it was recorded again.
- The note is on the events of all reads, on the context of a projection rule in a replay, on the source events of an
  undo, and in the record of an audit row or an attempt.

**Limits.**

- **An event that does not fit fails the command**: one whose translation throws, or answers something the present
  contract does not accept. If a contract does not accept its own output (`transform`, a pipe), older events of that
  type cannot be recorded again.
- Several calls in one `execute` run one after the other. If one of them fails the command fails, even if it caught
  the error.
- The engine needs [`contentRewrite`](storage-port.md#replacing-content); both shipped engines have it.
  `storageOf().contentRewrite` refuses to work for an app. This too is no lock: SQL through `db` outside a kernel call
  can still change `events`.

### SQL

`db` is the handle to your own tables, in the dialect of the engine. `storageOf().sql` is the same handle. Where it
may write depends on who is running:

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

- **`outsideLedger(table)`** answers a handle with the same `prepare` and `exec` that writes everywhere in this list
  except in an event translation. Use it for a table that no event explains
  ([example](domain-development-guide.md#4-events-and-projections)). Inside `execute` its rows are committed or rolled
  back with the command. `table` is a name from the projector's `outsideTables` ([table lists](#table-lists)). Any
  other name fails the seal, or throws when it is asked for later.
- The refusal is thrown at once, before anything reaches the engine, even when the hook does not `await`. It takes the
  whole command back, unless the hook catches it: then the write is missing, and only the standard error says so.
- Every refused write leaves one JSON line there (`"code":"gate.direct_write"`), with the command or query that was
  running and the place of the call ([Watching an app](operations-guide.md#7-watching-an-app)).
- Work that a hook starts and does not wait for still counts as the hook's. A request in flight does not affect code
  that runs beside it.
- The kernel does not read SQL. Do none of these, which only the [table check](#the-table-check) finds: a `get` or
  `all` that writes (`INSERT … RETURNING`), a statement on an `outsideLedger` handle that touches another table, a
  write through a port object that the app kept from before `registerStorage`.

## 6. Projections and replay

A projection rule turns one event into changes of the app's read tables. It receives the payload as plain JSON, in the
present shape of the event type, and a context `{ seq, ts, eventVersion, recordedVersion?, contentErased? }`
([translated events](#translated-events), [erased content](#erasing-content)). `recordedVersion` and `contentErased`
appear only in a replay.

The same rule runs when the event is written and when the ledger is replayed, and must give the same rows both times:

- Use `ctx.ts`, never the current time. No randomness, no network.
- Read earlier events with `eventPayloadBefore` or `domainEventBefore` only.
- Never open a transaction.

### Table lists

Every table of the app is in exactly one list ([example](domain-development-guide.md#4-events-and-projections)):

| `registerAppProjector` | |
|---|---|
| `initTables: string[]` | backed by the ledger. Emptied before a replay. At least one rule writes each |
| `preservedTables: { table, reason }[]` | written by rules, but not rebuildable. A replay does not empty it and writes to it again |
| `outsideTables?: { table, reason }[]` | outside the ledger. No rule writes it; `outsideLedger(table)` serves these and no others |

Names are `table`, or `schema.table` on an engine with schemas. A bare name then means the kernel's schema. The
kernel's own `events`, `idempotency` and `attempts` tables can never be listed. `delegations` can, in the list that
says how the app fills it, and so can a `users` table.

### Rules

`rules: (on) => …` receives `on`. Every rule declares its tables:

| Call | |
|---|---|
| `on(event, apply, { writes, reads? })` | the rule of one event type |
| `on.tables({ writes, reads? }, () => { … })` | the same declaration for every rule registered inside |

- `writes` names every table the rule may change, from `initTables` or `preservedTables`, `[]` for none. That includes
  tables the database changes along with them, through a trigger or a foreign key with `ON DELETE CASCADE` or
  `SET NULL`.
- `reads` names the other tables the rule looks at, from any of the three lists.
- A rule's own declaration replaces its group's, it is not added to it. An inner group replaces the outer one.

**Reading a table that no rebuild fills.** A table of `initTables` in `reads` is rebuilt together with what the rule
writes. One of `preservedTables` or `outsideTables` is not: the replay begins with the rows it has that day, which may
not be what the live run found. The boot reports such a rule (`assembly.rule_reads_unrebuilt_table`).

- It is acceptable where the row can no longer change: a table that only grows, or a product looked up by the number
  of its fixed edition.
- It is a defect where the row changes: a price list, an account's role, a setting. The next rebuild writes today's
  value into yesterday's rows. Let the command read the value and put it into the event.
- Where rules write a preserved table, they run in the same replay. The reading rule then finds what they have made of
  today's rows up to its event.

### Rebuilding

`rebuildProjections()` empties the tables of `initTables` and replays the whole ledger in one transaction. If it
fails, the old rows are still there. It holds the write lock while it runs.

`rebuildProjections({ table })` does it for one table and those that belong with it. Tables that one rule writes or
reads together are one **group**. Only the rules that write a table of the group run, and all other tables keep their
rows. A table that is not in `initTables` is refused.

`projectionTableGroups()` lists the groups as `{ tables, preservedTables, events }`: the tables of `initTables` that
are emptied and filled, the tables of `preservedTables` that are written to again, and the event types that are
replayed.

- **After a rebuild of a group, every table its rules touch holds what a rebuild of everything would leave in it**, if
  the rules declare what they touch.
- A preserved table ties a group together too. If a rule of the group writes or reads one, every rule that writes it
  runs, and the tables of `initTables` those rules write or read belong to the group.
- A preserved or outside table that **no rule writes** ties nothing together.
- A table that many rules touch makes large groups, up to a single one. Then `{ table }` saves nothing.
- Rules that write preserved tables only are in no group, unless one of those tables is tied to a table of
  `initTables`. Only a full rebuild runs them.

**Foreign keys.** A rebuild changes no table it does not fill. If a table outside of it points to one of its tables
with `ON DELETE CASCADE`, `SET NULL` or `SET DEFAULT`, it throws before anything is emptied, and so does
`verifyProjectionTables()` ([what to do](operations-guide.md#4-rebuilding-the-read-tables)).

### The table check

The table check compares the declarations with the tables the storage engine sees changing, so it finds hidden writes
too. It is for tests and staging, and costs nothing while it is off.

| Function | |
|---|---|
| `enableTableCheck()` | switches the check on. Call it before the app is assembled. Every boot then says so in a line `assembly.table_check_on` |
| `verifyProjectionTables()` | replays the whole ledger under observation and answers `{ event, declared, undeclared, times, firstSeq }` for every rule that changes an undeclared table, `[]` when none does. Everything is rolled back. It needs no `enableTableCheck()` |
| `verifyTableGroups({ rowsOf })` | finds **undeclared reads**: rebuilds everything, then each group alone, and answers `{ table, group, onlyAlone, onlyTogether }` for every table whose rows differ, `[]` when there is none. Everything is rolled back |

With the check on, `gate.undeclared_write` refuses:

- a rule that changes a table it does not declare, live and in a replay;
- a hook that changes any table not in `outsideTables`;
- an `outsideLedger` statement that changes another table.

For `verifyTableGroups`:

- `rowsOf(table)` is yours and answers all rows of a table: ``(table) => db.prepare(`SELECT * FROM ${table}`).all()``.
  Leave out columns the database fills by itself.
- It is asked for the tables of `initTables`, and for the tables of `preservedTables` that rules of a group write.
  Rows no event tells of are in both rebuilds and make no difference.
- It throws when events are recorded meanwhile, so run it in tests or on a copy.

**When a hook calls the kernel**, for example the observer executes a command or a query handler asks another query,
that call is judged by itself. What it writes in its own transaction is not counted as the hook's.

What the table check cannot tell:

- which tables are **read**. Use `verifyTableGroups` for that;
- that a declared table is never written. Rules may write conditionally, so this is no error;
- a write from a hook that answers at once (`targetOf` of a command, `transition.target`, `targetOfRow`, `rowsOf`), or
  from any statement that is started without `await`: nobody can wait for it;
- what a deferred trigger writes (`DEFERRABLE INITIALLY DEFERRED` on Postgres). It runs at the commit, after the rule
  was checked;
- a cascade that had nothing to do. A table is reported when a row of it changed, so the test data needs such rows;
- a write through a connection the app opened itself. On SQLite also writes to virtual tables, to tables of an
  attached database (`ATTACH`), and to a table created in the same `exec`.

Where there is no transaction, it comes too late to take a write back: in a query handler, a dry run, and the checks
before a command's transaction. The call is refused, but the row is there.

## 7. Undo

Undo never edits the past. It runs one registered command that reverses the effect, through the same gate, and links
the new events to the old ones. The unit is the **operation**: everything one command run wrote.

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

- **`sourceSeq` is a number.** Text is refused with `gate.schema_invalid`, even text that looks like a number: turn
  what a URL carries into a number first. A number that no event has is answered as not found: `not_found` in
  `undoStatus`, `undo.source_not_found` otherwise.
- `available` means that the compensation would pass stages 1–7 right now, for this caller.
- `denied` is a permission answer and carries no facts about the operation: no state, no handler, no values.
- Losses need `acceptLosses: true`. Conflicts are never forceable.

**Masked changes.** `changes` shows `[masked]`, before and after, for a field that the compensation command's input
marks as secret or that is [named like one](#the-name-rule), for every field inside of it, and for every group around
it. With a mark on `device.key`, a change of `device` is hidden as a whole, because its values hold the key. A change
is matched by its `field`:

- a path (`device.key`, `rows[0].code`) is followed through the contract;
- a name alone means every field of that name, at any depth. If one of them is secret or holds a secret, the change is
  hidden.

To show the harmless part of a group, plan a change for each field of it (`device.label`).

**One operation is undone at most once.** To go back again, undo the undo, and so on. This makes a chain, of which
only the last operation can be undone. With `already_undone`, a status row and a preview say where it stands:

| Member | |
|---|---|
| `undoneBy: { id, seq }` | the undo of this operation. It stays the same, even when that undo was undone since |
| `undoNext: { id, seq }` | the end of the chain. **Pass its `seq` as `sourceSeq`** to go one step back |
| `restored` | `false`: the change is undone, and undoing `undoNext` brings it back. `true`: it was brought back and is in effect, and undoing `undoNext` undoes it again |

A restored operation keeps the status `already_undone`, because it cannot be undone itself.

**Whose rights, and when.** `executeUndo` reads the account, the delegation and the policy's `scopesFor` again inside
its transaction, and every hook (`mayRead`, `mayPreview`, `plan`, `current`, the compensation command) gets that
identity. A delegation that is no longer valid is refused with `gate.delegation_denied`. `previewUndo` and
`undoStatus` are reads: like a query they go by the identity the surface built for this request.

### Deciding per event type

`registerUndoPolicies` needs an answer for every event type: `{ kind: 'supported', handlerId }`, or
`{ kind: 'unavailable', code, reason, category? }` with `security` · `external` · `record` · `irreversible`. How to
choose: [undo scope guide](undo-scope-guide.md).

- `mayRead(source, identity)` decides who may learn about an operation. `registerUndoReadGate` sets it for all
  policies that have none.
- `roles` limits who sees the policy in the catalog.

### Declared field undo

For ordinary changes, say where the previous value is and which existing command restores it. The kernel writes the
planner.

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

- A later event that touched the same field blocks (`undo.later_change`), even if the value is back to what it was,
  unless its operation was undone ([what counts](#what-counts-as-a-later-change)).
- An event type you declared nowhere counts as touching everything. Forgetting it makes undo stricter, never wrong.
- A vanished target is `undo.target_missing`. Records added to a created item later are reported as losses.
- All events of the operation must belong to one declaration and one target. If one field was changed twice, the
  earliest previous value wins.
- Changing what blocks changes the contract: raise the declaration's `version`.

### What counts as a later change

What counts is the net effect, decided by the links between operations and never by comparing values:

- A later operation that was undone does not count, and neither does the undo itself. After A → B → C, undo C, and A →
  B can be undone.
- An operation that was restored, because its undo was undone, counts again, and so on. The blocker then names the
  operation that restored it, since that is the one to undo now.
- An undo of something *earlier* is a change like any other.
- Only undos made through `executeUndo` are linked. A change put back by hand is a change.

Declared field undo follows this rule. A handler you write gets it only with
`readDomainEventsAfter(…, { inEffect: true })`, and its compensation command then has to be told [which record it
undoes](undo-scope-guide.md#the-record-it-undoes-by-its-sequence).

The rule assumes that an undo touches the same fields of the same targets as the operation it undid.

### Handlers you write

For deletes, merges and changes of several rows:
`registerUndoHandler({ id, version, compensationCommand, plan, mayPreview? })`.

- `plan(source, identity)` only reads, and returns
  `{ command, input, changes, losses?, blockers?, preserved?, dependsOn? }`.
- `command` must be the declared `compensationCommand`. The caller's right to run it is checked **before** `plan`.
- `before` and `after` are values a person can read: text, number, boolean, null or lists of them. Objects are refused
  (`undo.plan_invalid`).
- `dependsOn` holds tokens of state the plan relies on but does not show.
- The compensation must write at least one event, otherwise nothing could prove that it happened.
- If you remove a compensation command from the app, stored undo results can no longer be proven, so their resends are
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

The same content gives the same revision on every boot, in any order of registration. A changed revision means changed
content; the semver says whether it is compatible. A revision begins with the scheme it was computed by: `r2:` since
0.15, `r1:` before. Revisions of two schemes are never equal and say nothing about each other.

| Function | Use |
|---|---|
| `buildCatalogDocument(identity)` | the one document every surface serves: commands, queries, transitions, error codes, undo policies and usage rules, for this caller |
| `commandContractShape(def)` · `queryContractShape(def)` | the exact contract the revision is computed from: types, required fields, checks, defaults |
| `eventContractShape(type)` | the same for an event type: `{ kind, type, version, shape }` |
| `catalogStatus(identity)` | the revisions only, for a cheap comparison on reconnect |
| `catalogChanges({ since }, identity)` | `upToDate`, the changes you recorded for this release, or `fullRefreshRequired`. Always the last for a `since` of an earlier scheme |
| `buildCatalogInventory()` | everything, unfiltered, for development tools: also the version of each event type with its translation steps, the table lists, the rules' tables and the groups (`projections`). Never serve it |
| `validateReleaseManifest(previous, current)` | problems of a release: an undocumented change, a break without a major bump, an event shape changed under the same version ([manifests](operations-guide.md#8-releases-and-their-manifests)) |
| `releaseManifestNotes(previous, current)` | what that check could not compare, for people |

- A catalog field without a `.describe()` is listed with `null`.
- Commands and queries a caller may not use are absent, and calling them anyway is refused.
- `restriction` marks one that is decided per target: `target-policy` by the app policy, `delegation-targets` by the
  listed targets of the delegation as well.

**MCP.** [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md) is the server that turns the registry into tools. It
is built from the functions above and the [surface tools](surface-development-guide.md#routes-you-write-by-hand).

### What a revision contains

What the declaration says, read without running a command, a query or any other hook.

- **Lists without an order** are hashed as sets: roles, session assurances, error codes, the rules of a transition
  table. The values of an enum and the options of a union keep their order, because the catalog shows them in it.
- **Transitions**: the rules of the machine that `transition.command` names, which are the ones stage 7 applies. A
  command without a `transition` has none, even when a table mentions it.
- **Built-in formats** (`z.email()`, `z.uuid()`, `z.iso.datetime()` …) stand by name and options, so upgrading zod
  moves nothing. A pattern of your own, in `regex(…)` or passed to a format, stands as it is written.
- **Defaults** stand with their value, or as dynamic ([below](#defaults)).
- **Functions** (`refine`, `transform`, `overwrite`, the sides of a codec, `stringFormat`, `z.custom`) show that they
  are there and where. When such a function, or the one behind a dynamic default, begins to mean something else, raise
  `behaviorRevision`.
- **Error texts** and metadata other than the description are not part of it.
- **Events** are in the `catalogRevision` only. No client sends or receives one, so no write is refused because of
  them.

**A contract the kernel cannot read does not boot.** Otherwise it could change without its revision moving. The
message names the contract, the place and the kind:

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

### Defaults

**A default function has to answer the same value on every call, or one that comes from the clock or from chance.** It
must have no side effects and build no state from the clock. zod calls it whenever a value is missing.

The kernel reads each default twice while it seals. For the second read `Date` and, where the runtime has it,
`Temporal.Now` are replaced by clocks that are 502 days and some hours ahead. So a cache built during that read would
last for more than a year.

| The two reads | In the revision |
|---|---|
| are equal, also from a function (`.default(() => [])`) | the value |
| differ, or one throws | only that the default is dynamic |
| are equal and hold the present time, within five seconds: the app reads a clock it took before (`const now = Date.now`) | only that the default is dynamic. Recognized in milliseconds, in whole seconds, and as date and time to the second, in UTC, with an offset or in local time |

A function given to `.catch` is always dynamic.

Some values change without the kernel seeing it, and servers then disagree about the revision. Compute these in the
handler (`execute`), not in a default:

- a value that differs by server or process: a host name, a setting, a time taken once at the start, more than a few
  seconds before the seal;
- a clock that is not read through the global `Date` or `Temporal` at the moment of the call (`const D = Date` or
  `const { Now } = Temporal` taken before the seal, `Intl.DateTimeFormat().format()` without a date), in a form that
  is not one of the above: today's date, the hour, "in one day", base 36;
- an answer that is coarser than a date and happens to be the same at both times, such as "weekend or not";
- on Workers, a clock taken before (`const now = Date.now`). It stands at 0 while a module starts, so a seal there
  records the constant 0, without a warning. An isolate that seals inside a request records the default as dynamic.

Where a runtime does not let one of the two clocks be replaced (a frozen `globalThis` or `Temporal`), that clock tells
the same time at both reads, and the boot says so with `assembly.clock_not_replaceable`. A runtime without `Temporal`
lacks nothing.

## 9. Common error codes

Codes the kernel raises itself, in addition to the ones your app registers. None of them is forceable. Where a row
names a defect, the app has to be repaired.

- The stage is the one an execution refuses with. An undo preview reports its `undo.*` codes as blockers.
- `gate.direct_write` and `gate.undeclared_write` answer with the stage of the hook where it has one: the identity
  source 1, the policy 2 or 3, undo's `mayRead` and `mayPreview` 3, `precondition` 5, `invariants` 6, `transition` 7.
  All others answer with 8.

| Code | Stage | Recovery | Raised when |
|---|---|---|---|
| `gate.unknown_command` | 0 | stop | no such command, or not on this surface |
| `surface.writes_disabled` | 0 | stop | the app paused writes on this surface |
| `auth.token_invalid` | 1 | reauthenticate | nobody was identified: the token is missing, expired or revoked, or the account is inactive or has an unregistered role |
| `auth.login_failed` | 1 | fix_input | the surface's answer to a wrong email or password |
| `gate.delegation_denied` | 2 | stop | outside what the delegation covers, or the delegation is no longer valid when a command or an undo runs |
| `gate.role_denied` | 3 | stop | the role may not run this command |
| `gate.assurance_required` | 3 | reauthenticate | the session signed in too weakly: step up, then retry |
| `policy.denied` | 3 | stop | the app policy refused the target |
| `policy.unregistered` | 3 | stop | a scope decision without a policy (assembly defect) |
| `auth.relogin_required` | 3 | reauthenticate | the account changed between the request and the execution |
| `gate.schema_invalid` | 4 | fix_input | the input breaks the schema, or an option is unreadable |
| `gate.option_not_supported` | 4 | fix_input | an option where it has no meaning: in a batch item, `dryRun` on a batch or an undo |
| `gate.contract_required` | 4 | fix_input | the write carries no contract |
| `gate.contract_changed` | 4 | refresh | the contract is outdated: read it again before resending |
| `gate.precondition_error` | 5 | stop | a precondition threw something other than a coded refusal |
| `gate.invariant_error` | 6 | stop | the same for an invariant |
| `gate.idempotency_key_conflict` | 6 | fix_input | the `requestKey` was used for a different request |
| `gate.transition_denied` | 7 | refresh | not a legal step from the current status |
| `gate.transition_mismatch` | 8 | stop | the command ended in a status its transition table does not lead to (defect in the command or the table) |
| `gate.transition_unregistered` | 7 | stop | an unknown transition table (assembly defect) |
| `gate.event_contract_violation` | 8 | stop | an event breaks its contract, for example with an undeclared field (defect in the command) |
| `gate.direct_write` | 8 | stop | a hook tried to write through `db`; hooks only read ([§5](#sql)). Queries and undo refuse with it too (defect in the hook) |
| `gate.undeclared_write` | 8 | stop | app code changed a table it does not declare. Only with [the table check](#the-table-check) on, so never in production |
| `gate.output_contract_violation` | 8 | stop | the result breaks `output` (defect in the command) |
| `gate.busy` | 8 | retry | the turn of this write did not come within the engine's `writeWaitMs`. Nothing was run; send the same request again |
| `gate.idle_limit` | 8 | stop | the command had its turn and waited for something other than the database for longer than the engine's `idleLimitMs` (30 seconds). Everything it wrote was rolled back; what it sent elsewhere was not. Do not resend: move the waiting out of the command ([operations](operations-guide.md#a-command-that-waits-too-long-is-ended)) |
| `gate.storage_not_prepared` | 8 | stop | the kernel's tables are missing or in an older form. Nothing was run, and no request will be until the operator applies the schema step; the standard error says which ([operations](operations-guide.md#3-boot-and-schema-changes)). Commands, undo and queries refuse with it; `loadIdentity` throws it as a `GateError` |
| `gate.erasure_selection_invalid` | 8 | fix_input | the command selected rows for an erasure that cannot be meant ([erasing content](#erasing-content)). Nothing was changed |
| `gate.erasure_fields_invalid` | 8 | stop | the command named the fields to drop wrongly, or did not name them where it has to ([erasing content](#erasing-content)). Nothing was changed (defect in the command) |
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
| `undo.already_undone` | 8 | stop | the operation was undone already, and may be restored since. The sentence and `undoNext` name the one to undo instead |
| `undo.plan_changed` | 8 | refresh | something moved since the preview: preview again |
| `undo.confirmation_required` | 8 | fix_input | losses were not confirmed with `acceptLosses` |
| `undo.legacy_operation_unknown` | 8 | stop | written before operations were recorded |
| `undo.snapshot_missing` | 8 | stop | the ledger does not hold the earlier state |
| `undo.content_erased` | 8 | stop | a value the undo needs was [erased](#erasing-content) from the ledger |
| `undo.operation_mixed_policies` | 8 | stop | the operation's events are undone in different ways |
| `undo.plan_invalid` | 8 | stop | the handler returned an unusable plan (defect) |
| `undo.target_missing` | 8 | stop | the target no longer exists |
| `undo.later_change` | 8 | stop | a later change to the same field: undo that one first |
