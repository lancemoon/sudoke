# Kernel principles: invariants and how to judge a change

**English** · [한국어](kernel-principles.ko.md)

The basis for deciding on any change to `@sudoke/kernel`. **A change that breaks an invariant is not accepted.** If one really has to go, that is a
decision about the invariant itself, and this page, the code and the tests change together.

In the language of a bank: the counter is the gate, the ledger is the event log, a passbook is a projection (read table), and an application form is a
command.

1. [Terms](#1-terms)
2. [Invariants](#2-invariants)
3. [What proves them](#3-what-proves-them)
4. [Light and heavy changes](#4-light-and-heavy-changes)
5. [What may enter the kernel](#5-what-may-enter-the-kernel)
6. [The storage layer](#6-the-storage-layer)
7. [Modules](#7-modules)

## 1. Terms

| Term | Meaning |
|---|---|
| Invariant | a rule that no change may break |
| Projection, replay | carrying events into the read tables; building the read tables again from the ledger alone |
| Contract | the promised shape of data. A write that differs is refused |
| Record | who tried what, when, and how it ended. A success is in the ledger, anything else in the table `attempts` beside it |
| Identity, identity port | who a number is **now** and what they may do; the place that answers this. The app or `@sudoke/identity` registers it. How someone proved who they are (password, token) is unknown to the kernel |
| Sealing | closing registration after assembly, once the whole has been checked for contradictions |

## 2. Invariants

### I1. A write happens completely or not at all

The events, read tables, stored result and record of one command stay together or are gone together, even when the process dies halfway.

- **If broken**: events without their read tables; traces of a request that failed.
- **What keeps it**: one transaction per command, which takes the write lock **before it reads**. Upgrading a read to a write would fail when another
  process commits in between.

### I2. Sent again, done once

The same `requestKey` with the same input gives the stored result. With another input it is refused. When both arrive at once, one runs and the
other gets its result.

- **If broken**: something is registered twice because an answer got lost, or a success sent again is refused as "already exists".
- **What keeps it**: the stored result is looked up **before the business checks**. On a collision the kernel rolls back and reads it again. A key it cannot
  read is refused, not ignored, because the caller would believe in a protection that is not there.

### I3. The ledger can rebuild the read tables

Every table is declared as one of three, and the declaration is true: **guaranteed by the ledger**, **updated from the ledger but not rebuildable**
(with the reason), or **outside the ledger** (with the reason). Tables of the first kind can be rebuilt from the ledger alone, any number of times, with
the same result.

- **If broken**: a rebuild differs from reality, leaves wrong rows, or empties a table nobody refills.
- **What keeps it**:
  - **One way in.** The function that applies events is not public. Only recording a command and replaying call it.
  - **The same input both times.** A rule gets the event in its present format, the recorded time and the version. Events in an old format are
    translated by the app's translator, which sees the content only: inside it even reads of the database are refused, and if it fails, the whole read
    fails.
  - **Declared tables.** A rule names the tables it writes, and sealing compares them with the three lists. Tables that share a rule are one group
    and are rebuilt together. A table that is not rebuilt links groups as well: it is not emptied, but every rule that writes it runs.
  - **No spill.** A replay changes only tables it refills. If emptying one would change another through a foreign key (`CASCADE`, `SET NULL`,
    `SET DEFAULT`), it refuses before it empties anything.
  - **Hooks read, they do not write.** While a request is judged and executed, `db` and `storageOf().sql` are read-only for the app's code. A refused
    write leaves a line on standard error even if the hook swallows the exception. Read tables are written by projection rules, and tables outside
    the ledger through `outsideLedger(table)`.
  - **Check mode** (`enableTableCheck`, `verifyProjectionTables`) compares the declaration with the tables that really changed. It is for tests and staging,
    not for production.
- **The app's part**: after personal content was erased, a replay builds with the erased content, but the present read tables are emptied only if the
  command also sends an event that does so. The kernel does not notice when this is forgotten.
- **Not guaranteed**:
  - Tables a rule **reads** without declaring it show only in the result: `verifyTableGroups` compares a full rebuild with a rebuild per group. A rule that
    declares reading a table that is not rebuilt is accepted with a notice (`assembly.rule_reads_unrebuilt_table`).
  - A write hidden in `get` or `all` (`INSERT … RETURNING`), or made to another table than the handle names, is caught in check mode only.
  - Not seen at all: writes started by hooks that cannot be awaited (`targetOf` and others), writes over the app's own connections, deferred triggers at
    commit; on SQLite also tables of an `ATTACH`ed database, and tables created and written in one `exec`.
  - Not found before a replay: triggers that write to another table on delete; foreign keys, on an engine without `changedByEmptying`.
  - A translator that uses the clock or random numbers is not stopped. Whether translations fit the present contract is checked by
    `verifyEventTranslations`, not on every read.

### I4. The ledger is only appended to

**Sequence numbers and rows are never removed. Content is emptied only by a defined procedure.** Undo, too, is a new entry.

- **If broken**: the past changes, nobody knows what was removed, or a request runs twice because its stored result is gone.
- **What keeps it**: the functions that write the ledger are not public. Reading an old format as the present one happens in memory. A replay cannot empty
  `events`, `idempotency` or `attempts`, however their names are spelled, and `outsideLedger` refuses them. Hooks cannot write to any table
  (`gate.direct_write`).
- **Emptying content**: there are two requests, both only inside the `execute` of a command the app registered.

  | | `erasePersonalContent` | `dropRetiredContent` |
  |---|---|---|
  | Empties | fields the contract marks as personal, and the sentences of chosen refusals | fields the present contract no longer has, by writing old events in the present format |
  | Reason | a request about a person | cleaning up |

  - Sequence, time, type and target stay. A row that was rewritten gets the present version and keeps the old one in `fromVersion`.
  - It leaves two traces: the count in the command's record, and on each changed row who emptied which fields and when (`contentErased`).
  - Erasing cannot be taken back, so too much is as wrong as too little. A union follows the marks of the shape the value has; when that cannot be
    decided, it erases widely and counts these separately. A contract that accepts unknown fields needs the paths from the app, or the request is
    refused. If something is left, or a translation does not fit the present contract, the command fails and nothing changes.
  - The app chooses whose records. Not reached: rows it did not choose, fields without a mark, target ids, what a refusal observer stored, backups. When
    one operation wrote about several people, its single record is emptied for all of them, and the answer counts such operations.
- **Beside the ledger**: attempts that did not succeed use no sequence number and may be deleted by age (`pruneAttempts`, inside an `execute`); the number
  deleted is recorded in the ledger.
- **Gaps are normal.** On Postgres, a command refused after it wrote events has used up their numbers. A gap is no lost record.
- **Not guaranteed**: code outside a kernel call (scripts, migrations) that writes through `db`, the port's own methods that `storageOf()` hands out
  (`appendDomainRow`, `attemptLog.deleteBefore`), and a port object the app kept from before registration. `check:domain` finds direct SQL.

### I5. Rights are decided at the moment of execution

Account state, role, delegation and scope count as they are **when the write runs**, not when the request came in. The same holds for each command of a batch, for undo,
and for handing out a stored result.

- **If broken**: a revoked delegation still runs; the second command passes although the first took the assignment away; someone who lost the
  right gets an old result.
- **What keeps it**:
  - Inside the transaction the kernel asks the identity port again, reads the delegation again and computes the scope again, for every command of a
    batch. Hooks get this same identity.
  - An account whose role is not registered is nobody. Otherwise a query without roles would open to a role nobody thought of.
  - Whether a delegation is alive (owner, revoked, expired, damaged) is decided in one place.
  - A stored result is handed out only if the role, scope and target recorded with it pass under today's rights.
- **Queries** follow the same order (delegation, role and session, app policy) with the identity read for that request. A query that the delegation
  does not list under `read:` (or `'*'`) is refused; a right to write implies no right to read. The target is judged before the handler runs. With `targetOfRow`, the rows are too, and a
  single row out of scope discards the whole answer. Previews and status of an undo are queries.
- **Not guaranteed**: session attributes are those of the request. An identity port that caches answers lets a removed role live as long as its cache.

### I6. A refusal is a result

Every refusal has the same shape and is recorded.

| Field | Meaning |
|---|---|
| `ok: false` | refused |
| `stage`, `stageName` | where it stopped |
| `reason` | a sentence for people that says what to do next |
| `code` | the name for machines. It stays when the sentence changes |
| `recovery` | the next action: `refresh`, `fix_input`, `reauthenticate`, `retry`, `stop`, possibly with queries to read again |
| `canForce` | a warning: the same input runs with `force: true` |
| `incident` | an unexpected error, with a number that the record and the line on standard error share |

- **If broken**: a raw exception reaches the caller, perhaps with a connection string in it, or the reason given is not the real one.
- **What keeps it**:
  - Only sentences the domain threw **with a code** go out. Any other exception becomes a fixed sentence and an incident number; code in the same process
    can read the original as `cause`.
  - A storage failure never poses as a decision about rights. When an account could not be read the answer is "send it again", not "log in again".
  - A database that was not prepared for this version has its own refusal, `gate.storage_not_prepared`; the operator gets the full diagnosis on standard error.
  - An unregistered code still makes a valid refusal, and the record shows it.
  - An app reacts to refusals in one place, `registerRefusalObserver`. It is called after the answer is fixed, waited for only so long, and cannot change it.

### I7. Concurrent writes end as if they came one by one

Whatever overlaps, in one process or several, the result is that of some order. Unfinished writes are not visible outside.

- **If broken**: a write gets lost, uncommitted rows show, a poller misses an earlier number that was committed late, or everything waits behind one
  long command.
- **What keeps it**:
  - **One line.** Commands and replays, everything that touches the ledger and the read tables, wait in one line. The wait is limited; beyond it nothing runs
    and the answer is "send it again".
  - **A limit for whoever holds it.** A command that asks the database nothing for `idleLimitMs` (30 seconds by default, at least 1 second, 0 for none) is
    rolled back with `gate.idle_limit`. It counts the time between statements, not the length of the command. Replays are exempt. A stricter limit set on
    the database server wins, and applies to replays and read snapshots too.
  - On Postgres the server cuts the connection, the line is free at once, and nothing the command still sends runs anywhere. SQLite is in the same process, so the line
    frees when the code returns.
  - **Attempts do not wait in this line.** On Postgres a refusal is recorded and answered while a long write is open, except with a pool of one connection (`max: 1`). On
    SQLite it waits briefly; beyond that the answer stands and a line goes to standard error.
  - **The time is recorded** as `laneMs`: from getting the turn to writing the record, without the wait and the commit. A batch has one, with the number of its items
    (`batchItems`).
- **Not guaranteed**: only the database is rolled back. A request a hook already sent outside cannot be taken back, so hooks do not call the outside: ask
  with a dry run, call, then put the answer in the input. An engine without this limit cannot stop a holder.

### I8. One record per attempt

Every attempt of an **identified caller** at the gate leaves exactly one record: a success in the ledger, within its transaction; a refusal, dry run or resend in
`attempts`. It says who acted, for whom, and with what. **Of the input, only what the command's contract knows is kept, without the secrets.**

- **If broken**: a success without a record, an attempt recorded twice or nowhere, a password in a record or a stored result.
- **What keeps it**:
  - If a success cannot be recorded, the work is cancelled too. If anything else cannot, **the answer stays** and a line goes to standard error.
  - Refusals have a single exit, so none leaves unrecorded. When an outer command fails, the refusal of an inner one is still recorded.
  - **The contract says what is secret** (`secret(…)`). Marked input is left out of records, marked output out of stored results, and a resend says what is missing. A preview of an undo
    hides the whole value that contains a marked field.
  - **When in doubt, more is left out.** A value that does not have the shape of a contract with marks inside is dropped whole. Fields the contract does not know leave
    their name only (`undeclaredFields`), or `*` where a name could be a value. A command without a contract leaves its name.
  - The name rules (`pass`, `secretFields`) are a safety net below this, and only mask. The text of an unexpected error is written nowhere.
- **Not recorded**: refusals at stage 1, because there is nobody to name; what a surface refuses before the gate (`surface.writes_disabled`, a command it does not publish);
  reads.
- **Not guaranteed**: a secret without a mark, inside free text, in a field that takes anything (`z.any()`), or in a sentence the app wrote. Marks do not reach records written
  before them. A mark on a whole object is dropped silently by several zod methods (`.strict()`, `.extend()`), so mark each field. A query that reads the
  ledger with SQL gets no masking.

### I9. Only what passed its contract is written

An event has to pass its registered format and a result its declared `output`, or nothing commits. What is stored is **what came out of the check**: declared fields, with
defaults and transformations applied. A write carries the **fingerprint of the contract** it was made from, and is refused before it runs if that is out of date. Stored results and old events are not held
to today's contract.

- **If broken**: a field the screen does not know is written, a token or a whole row ends up in the ledger and its backups, or a command whose meaning changed runs unnoticed.
- **What keeps it**:
  - The gate checks events and results, and compares fingerprints before the business checks. The kernel judges request options outside the contract itself.
  - Sealing refuses an event format that silently drops unknown fields. It has to reject them (`.strict()`) or accept them on purpose (`z.looseObject`).
  - Sealing refuses an event format with a field marked secret, because the ledger and its backups keep it. One that is already in goes with `dropRetiredContent` after
    the field has left the contract; backups made until then keep it. Personal data (`personal(…)`) may be in events.

### I10. The catalog tells the truth

What is published is what happens. It points to nothing that does not exist, claims no right that is not given, and does not change at run time.

- **If broken**: a call made as described is refused, the transition table says "approved" and the state becomes "rejected", or a registered policy is silently replaced.
- **What keeps it**:
  - One contradiction, and sealing refuses to start the app. What may exist once cannot be registered twice. What is registered is copied and frozen.
  - After a command with a transition, the state is read again in the same transaction. If it is not where the table says, everything is rolled back.
  - The same content gives the same fingerprint whatever the order of registration, the server or the version of zod; other content gives another. The prefix `r2:` is the generation of the calculation, and
    fingerprints of different generations are not compared. Event formats count in the catalog's fingerprint only.
  - A default is read twice, the second time with the clock more than a year ahead. If the answers differ, or match the present time within 5 seconds, it is published as "dynamic" without a
    value.
  - A contract that cannot be read faithfully is refused, not described roughly.
- **Not guaranteed**: a change inside a function (`refine`, `transform`, a dynamic default) does not move the fingerprint; the app says so with `behaviorRevision`. A
  default that depends on the server, on the moment the process started, or on a clock captured before sealing can look constant and differ between servers. Such values belong in `execute`. A
  default must not keep state from the clock.

## 3. What proves them

The tests of this repository (`npm run test:kernel`). Every invariant has a row. Tests of an app confirm it with a real domain, and say nothing about a newer kernel
than the one it uses.

| | Kernel (`packages/kernel/test`) | Engines and other packages |
|---|---|---|
| I1 | contracts, undo-atomicity, attempts | conformance, crash-recovery |
| I2 | contracts, contract-check, protocol-options, request-hash | conformance, storage |
| I3 | replay-parity, event-translations, content-erasure, public-surface, hook-writes, table-declarations, table-check, rebuild-keys, table-groups, table-group-property, nested-entries | conformance, rebuild-keys, event-translations, table-groups, nested-entries, storage, crash-recovery, postgres-storage, table-watch, table-activity |
| I4 | execution-recheck, contracts, public-surface, hook-writes, event-translations, attempts, content-erasure | conformance, content-erasure, boot, engine |
| I5 | execution-recheck, identity, execution-identity, fingerprint-repair, review-replay, undo-race, undo-scenes, query-scope, visibility | undo-scenes; `identity`: sqlite, postgres; `mcp`: identity |
| I6 | refusal-classification, contracts, identity, unexpected-errors, refusal-observer, unprepared-storage | conformance, unprepared, engine; `mcp`: batch, identity, passthrough, structure |
| I7 | async-interleaving, undo-race, write-line, lane-time, idle-limit | conformance, idle-limit, lost-connection, request-storage, engine, boot, postgres-storage, lane-time, undo-scenes |
| I8 | attempts, nested-entries, marks, marks-records, content-erasure, contracts, ledger-display, unexpected-errors, write-line | conformance, nested-entries, storage, postgres-storage, operation-ledger; `identity`: sqlite, postgres |
| I9 | contract-check, fingerprint, fingerprint-repair, query-scope, review-fingerprint, zod4-contract, event-recording, marks | storage, postgres-storage |
| I10 | undo-scenes, docs-undo-example, registry-integrity, contracts, catalog-api, visibility, query-scope, releases, contract-diff, fingerprint-repair, transitions, diagnostics, marks | `mcp`: listing, passthrough |
| Structure | structure, storage-wrapping, package-list, kernel-version, source-language, docs-consistency, docs-examples, docs-guide-app | `dev-checks`: its tests |

"conformance" is the suite every engine runs (`storage-conformance.ts`).

**How to judge a test**

- Passing means **every case** was tried. While I5 tested only revoked delegations, a removed assignment went unnoticed.
- A fix comes with a test that **fails on the old code**.
- A change to how something fails (locks, limits, concurrency) means testing that failure again.
- A reason in a comment ("no need to compute this again here") is a candidate for a test, not a permission to skip one.
- Test the **claim**, not the code: first ask in which situation it would be false.

## 4. Light and heavy changes

| What | Light | Heavy |
|---|---|---|
| Command input and output | an optional field more | a required field more, a removal, a new name |
| Query output | a field more | a removal, another type |
| Event format | an optional field more, without a new version. A field with a default is not optional: old events lack the value | everything else. It takes a new version **and** a translator (`registerEventVersions`, `registerEventTranslations`); check a real ledger with `verifyEventTranslations`. The previous version of the app cannot read events of the new one |
| Shape of refusals, order of the stages | a field more | anything else |
| Error codes | a new one, a better description | a removal, another meaning |
| Storage port | an optional method more | a required method, another meaning. All engines move together |
| Undo policy | the wording of a reason | possible to impossible or back, the version of a handler |
| **Code that makes contract fingerprints** | — | everything. When the fingerprint of an unchanged contract moves, **every write of every app is refused once**. Collect such changes, make them at once, and raise the generation (`REVISION_SCHEME` in `catalog.ts`, now `r2:`) |

While the kernel is 0.x, a heavy change is a minor version and a light one a patch.

## 5. What may enter the kernel

A new capability has to meet all five:

1. **It does not know the business.** It can be put as an open question without business terms.
2. **Its writes pass the gate**, the kernel's own included. The first account is made outside the gate because there is nobody yet to pass it, but that is the work of
   `@sudoke/identity` or the app.
3. **The invariants hold.** If section 3 has no row for it, change this page first.
4. **It explains itself.** What does not show in the catalog or a contract stays out.
5. **It does not lean on the physical world.** No import of a storage engine, a file system or a secret store. Proof of identity (passwords, tokens) and the protocols of surfaces (HTTP, MCP) stay outside
   too.

## 6. The storage layer

The kernel states **what it needs** in the storage port (`StoragePort`), and a package provides it. Assembly registers it first. What an engine must do, what it may offer in addition, and the test suite are
in [Storage port](../../packages/kernel/docs/storage-port.md).

| | |
|---|---|
| Implementations | `@sudoke/infra-sqlite` (one file, a queue in the process) and `@sudoke/infra-postgres` (an advisory lock, any standard connection string; `requestPostgresStorage` opens a connection per request where none can outlive one) |
| Cannot implement it | storage without transactions, such as key-value stores |
| Up to the app | where the data is, how secrets are supplied, how it is deployed |

- **The port is asynchronous.** An asynchronous contract can wrap a synchronous engine, not the other way round.
- **Accounts are not the port's business.** They come through the identity port (`registerIdentitySource`). An engine neither creates nor needs a table of accounts: `users`
  belongs to `@sudoke/identity`, the table of delegations to the kernel.
- **The server secret** of the port (`jwtSecret`) is a hash key for recognizing resends and undo plans. The kernel signs nothing with it.
- **Files** are outside the atomicity of the gate. The ledger holds facts (name, size, checksum), the bytes are in the app's storage. A command confirms an upload by its checksum, and files
  nobody registered are cleaned up from time to time.

## 7. Modules

`packages/kernel/src` is flat. `structure.test.ts` keeps the layers; a layer calls only those below it.

| Layer | Modules |
|---|---|
| Public | `index`: everything an app sees. Surfaces are not here; `@sudoke/mcp` is a package that uses `index` only |
| Entrances | `gate` (the order of a write), `queries`, `undo` |
| Parts of the gate | `gate-checks` (stages 2 to 7), `execution-core` (8 and 9), `redelivery`, `idempotency`, `gate-audit` (records, and the exit of refusals), `gate-results`, `refusal-observer`, `incidents`, `kernel-work`, `content-erasure` (the only place that changes recorded content), `named-fields`, `undo-plan`, `permissions`, `hook-mark`, `table-check` |
| Assembly and what is published | `assembly` (checks the whole, seals), `contract-check`, `diagnostics`, `catalog`, `inventory`, `visibility`, `protocol`, `releases`, `contract-diff` |
| What the app fills in | `registry`, `policy`, `event-translations`, `projections`, `projection-tables`, `field-undo`, `options` |
| Identity | `identity` (the port, checking again at execution, whether a delegation is alive) |
| Ground | `state`, `types`, `version`, `storage`, `table-names`, `write-turn` (waiting in the line, measuring it), `unprepared`, `idle-end`, `ledger`, `attempts`, `operation-meta`, `operation-effect`, `request-options`, `canonical`, `contract-tree`, `contract-shape` (the only file that reads the inside of zod), `other-time`, `contract-marks` |

- There is no circular import at run time.
- The registry stores and finds. Judging the whole is up to `assembly`, publishing to `catalog`.
- Undo shares the parts of the gate but does not pass its entrance again, because it has to end within one transaction.
