# Storage port — for engine authors

The kernel imports no database. It states what it needs as one interface, `StoragePort`, and a physical package
implements it. `@sudoke/infra-sqlite` and `@sudoke/infra-postgres` cover SQLite and any Postgres, so apps do not need
this page. Read it to support another engine, or to wrap one of these.

The port is asynchronous, so both a synchronous engine (SQLite) and a networked one (Postgres) fit behind it. The
interface in `src/storage.ts` is the text of the contract. This page explains the parts that are easy to get wrong.

## Can the engine do it?

| The kernel needs | Why |
|---|---|
| **Transactions that take the write lock first** | `immediate(fn)` locks before the first read. An engine that upgrades from reading to writing later fails when another process commits in between |
| **One line for every writer** | commands, replays and ledger rows written outside a transaction all wait in the same line. Sequences then become visible in commit order, and a reader following a cursor never misses a row |
| **A limit on waiting in it** | otherwise one long command holds everybody behind it, and their connections, for as long as it runs |
| **Rows in order, inside the caller's transaction** | event, projection, audit and stored result commit or vanish together |
| **A place for attempts beside the ledger** | recording a refused request must not wait behind another write, nor use up the ledger's sequence |
| **One stored result per key** | a second insert of the same (subject, act, command, requestKey) fails **inside** the transaction; the kernel turns that failure into a resend |
| **A name for "not ready"** | code deployed before its schema step fails every request. The operator has to learn why, and the caller that a retry is useless |
| **A context that ends with its transaction** | a statement someone forgot to await must run outside, never inside whichever transaction is open by then |

An engine without transactions (most key-value stores) cannot implement the port.

## The methods

| Group | Methods | Notes |
|---|---|---|
| SQL for the app | `sql.prepare(text).get/all/run` · `sql.exec` | `?` placeholders. `get` answers a nullish value when there is no row. Inside `immediate`, `rebuild` and `readSnapshot` these must run on that transaction's connection |
| Append | `appendDomainRow` · `appendAuditRow` | `ts` is ISO-8601 UTC with the zone (`2026-12-17T01:23:45.678Z`), for audit rows too |
| Ledger reads | `ledgerRows(after, limit, ascending, filter?)` · `domainEventRowBySeq` · `latestDomainEventRow(type, aggregateId, before?)` · `domainEventRowsAfter` · `domainRows` | rows as recorded, with their version and envelope: the kernel masks and translates. See below for the filters |
| Delegations | `delegationById` | `undefined` when there is no row. Accounts are not the port's: they come through [an identity source](reference.md#3-identity) |
| Resends | `findIdempotency` · `insertIdempotency` | |
| Transactions | `immediate(fn)` · `rebuild(tables, fn)` | a nested `immediate` is an error, never a deadlock. After a failure the original error is reported, not the rollback's |
| Other | `jwtSecret()` · `kernelSchema?` · `close?()` | `jwtSecret` answers the server's secret, the same bytes for as long as the data lives. The kernel keys the hashes of stored requests and of undo plans with it, and signs nothing. `close` may return a promise |

- **Filters come before the limit.** The `filter` of `ledgerRows` (`kind`, `before`) is applied before the limit is
  counted. The `before` of `latestDomainEventRow` means rows strictly below that sequence. The kernel checks the rows
  it gets and fails if an engine ignored one of them.
- **A sequence that no event can have** (zero, negative, beyond the column's range) is answered as "no row", never as
  an engine error. Compare it as a wide integer.
- **`rebuild` receives the table names as the app declared them.** An engine **with** schemas declares `kernelSchema`,
  takes `schema.table` as written and reads a bare name as a table of that schema. An engine **without** schemas
  leaves `kernelSchema` undefined, and the kernel refuses qualified names when the app boots. Either way the engine
  itself refuses to clear its own `events`, `idempotency` and `attempts` tables, however they are spelled.

**Waiting for the line.** A writer whose turn does not come within the adapter's limit rejects with an error whose
`code` is `'STORAGE_BUSY'`. The kernel turns it into `gate.busy` with the advice "retry". That promises that nothing
was run, so the closure must not run later either.

- Everything before the turn counts: a queue in the process, a free connection, the lock of the database. The work of
  a transaction that has its turn does not.
- The limits are options of the adapter: `writeWaitMs` for `immediate` and `rebuild`, and a shorter `auditWaitMs` for
  a record outside a transaction (an attempt, an `appendAuditRow`), whose caller only waits for an answer that is
  already decided.

**Idling in the line.** A write that has its turn and asks nothing of the database holds up everybody else, typically
because a hook waits for another service. When an `immediate` was idle for longer than the adapter's `idleLimitMs`,
between two statements or after the last one, roll it back and reject with an error whose `code` is
`'STORAGE_IDLE_LIMIT'`, whatever the closure answers or throws. The kernel turns it into `gate.idle_limit` with the
advice "stop".

- **Count the time between statements**, not the length of the transaction: a long import that keeps writing is not
  idle. The adapter sets no limit for `rebuild`. `0` switches the limit off.
- **Refuse what the closure still asks for**, with the same error. It may run on after its transaction is gone, and a
  statement that went to the pool then would be committed by itself.
- A server can end the transaction at the limit, and the next writer gets the turn at once. An engine inside the
  process cannot stop the closure: it can only roll back when that has come back.
- **A server may have a limit of its own**, set by its operator. Never loosen it. In an `immediate` the smaller of the
  two holds and is reported as `'STORAGE_IDLE_LIMIT'`, whoever set it.
- The server's limit also ends a rebuild or a read snapshot that idles. Say so in the error, and where the limit is
  changed, instead of passing on the driver's message about a closed connection. The Postgres adapter uses the code
  `'STORAGE_SESSION_IDLE_LIMIT'` there, because the kernel's sentence about a command that held up the others would be
  wrong.
- Refuse a limit in the range of a round trip, as the shipped engines do below 1000: it would end writes that do
  nothing wrong.
- An engine without such a limit works. Its suite says `without: ['idleLimit']`.

**A store that is not ready.** The kernel's tables may be missing, or not in the form this version needs. If the
adapter does not or cannot repair that, everything that needs them rejects with an error whose `code` is
`'STORAGE_NOT_PREPARED'`, and nothing runs. The kernel turns it into `gate.storage_not_prepared` for commands, undo
and queries, with the advice "stop". Reads without a refusal shape (`readLedger`, `rebuildProjections`) throw it as it
is.

- **The message is the diagnosis, and the kernel prints it** on the standard error, once a minute at most: what was
  found, what is needed, how to get there. Never put a connection string or a row into it. The caller sees none of it.
- Look again at the next call. The app recovers without a restart when the tables are there.
- An engine that opens its store in the process, like SQLite, prepares its own file. Where it cannot, it throws the
  same error from the factory, and the app does not start.
- A database that does not answer, or a lock that is held, is not this case. Reject with the driver's own error.

## Before a rebuild

`changedByEmptying(tables)` is optional. It answers which foreign keys would carry the emptying over to **other**
tables, as `{ table, references, onDelete }`: the table that holds the key, the one being emptied, and `'CASCADE'`,
`'SET NULL'` or `'SET DEFAULT'`. The kernel calls it before every `rebuild`, outside the transaction, with the same
names, and refuses the rebuild when the answer is not empty.

- Leave out keys between two of the given tables, and keys without such an action: there the database refuses the
  `DELETE` itself.
- Go by what the database will do. SQLite ignores keys while `PRAGMA foreign_keys` is off, so the answer is then
  empty. On Postgres a `DELETE` reaches the partitions of a table and the tables that inherit from it, and so does the
  answer.
- A key counts even when no row uses it. Name tables as `tableActivity` does.

Without this member rebuilds run unchecked, and such a key silently empties or blanks the other table.

## Telling how the store is

`schemaStatus()` and `schemaSql()` are optional. An app asks the first before it takes requests, and
[`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) asks both before a deployment, without knowing
the engine.

| Member | |
|---|---|
| `schemaStatus()` | `{ engine, database, schema?, generation?, needed?, missing, preparesItself?, problem? }`. It looks once, in any state of the store, and changes nothing |
| `schemaSql()` | the statements that make the kernel's tables what this version needs, as one script that is safe to repeat. Leave it out where nothing is to be applied by hand |

- `database` lets a person see whether it is the one they mean: a file, or a name and a host. Never a user or a
  password.
- `generation` and `needed` are for an engine that counts the versions of its tables.
- `preparesItself: true` says that the engine adds what is in `missing` when it opens the store.
- `problem` is what somebody has to do, in words, and absent when there is nothing.

**Opened to look only.** A tool that asks must not change what it asks about, and an adapter may create tables the
moment it is opened. So the tool sets `globalThis[Symbol.for('sudoke.look-only')] = true` before it assembles the app.

- An adapter that is opened while the mark is there creates and upgrades nothing, takes no lock, and lets the
  **database** refuse every write: Postgres through read-only transactions, SQLite through a read-only connection.
- Only code in the same process can set the mark; no setting of a running app can.
- An adapter that does not know the mark prepares its store as always.

## A connection only inside a request

`withConnection(work, url?)` is optional. It is for a port that has no connection by itself, because the platform
allows one only while a request runs. It opens such a scope, runs `work` in it, closes it, and answers what `work`
answers. Tools use it ([`db:status`,
`check:ledger`](https://unpkg.com/@sudoke/dev-checks/README.md#an-app-with-a-connection-per-request)), because they
know neither the engine nor the platform. A port that is connected by itself leaves the member out, and `work` is just
called.

- `url` is the connection string where the port does not know one. It wins over the one it knows. Without either,
  reject with a sentence that says so. Never print a connection string.
- Inside a scope that is running already `work` joins it.
- The scope is for statements. If it takes the server's secret to open one and nobody gave it, let `jwtSecret()` throw
  inside rather than make one up: hashes made with it would be stored.

For a forwarding port of an app it is one member:

```ts
const port: StoragePort = {
  // … every method hands on to the storage of the running request
  withConnection: (work) => inRequest(work), // the app's own function around a request
}
```

## The operation ledger

`operationLedger` is optional in the type and required at boot: undo is built on it.

| Method | |
|---|---|
| `appendDomainRowWithMeta(event, ts, meta)` | stores the kernel's envelope beside the payload, and `meta.eventVersion` (default 1) in the version column |
| `eventsOfOperation(operationId)` | every event of one command run, in order |
| `compensationsOf(operationId)` | the sequences of events that undid it |
| `readSnapshot(fn)` | one point in time for everything `fn` reads. Inside a transaction, that transaction |

- Add the envelope as a nullable column; rows written before it stay empty.
- **Store a JSON object, not a JSON string.** A driver that serializes JSON parameters turns text that is already
  serialized into a string inside JSON. Every lookup by `operationId` then finds nothing, and an undo of several
  events restores only one of them. On Postgres cast explicitly: `$n::text::jsonb`.
- **Index both lookups, and check that the index is used.** Otherwise every undo reads the whole ledger. A partial
  index is only chosen when the query repeats its condition (`WHERE meta IS NOT NULL AND …`).

## The attempt log

`attemptLog` holds the attempts that did not succeed: refusals, dry runs and redeliveries. The audit row of a success
stays in the ledger (`appendAuditRow`, inside its command's transaction). Like `operationLedger` it is optional in the
type and required at boot.

| Member | |
|---|---|
| `append({ ts, result, command, payload })` | one row in a table with a sequence of its own. `ts` comes from the kernel; `payload` is JSON text |
| `rows(after, limit, ascending, filter?)` | like `ledgerRows`. `filter` (`before`, `result`, `command`) is applied **before** the limit is counted |
| `deleteBefore(ts)` | deletes the rows older than that and answers their number. Called inside a command's transaction, and part of it |
| `outsideWriteLane` | `true` or `false`, see below |

**An engine with concurrent writers says `outsideWriteLane: true`.** Its `append` neither waits for the write lane nor
joins a transaction of the caller, so a refusal is recorded while a long write is open. Limit the wait for a
connection all the same: a caller inside a transaction may hold the only one. **With a pool of one connection the
promise does not hold**: while a command of the same process runs there is none left for the record, which is given up
after `auditWaitMs`.

**An engine with a single writer says `false`.** Its `append` waits behind an open write, up to `auditWaitMs`, and
then rejects with `'STORAGE_BUSY'`. The answer goes out and the kernel reports the lost record. Called inside a
transaction of the caller, `append` is part of that transaction. When the kernel rolls back one of its own
transactions, it appends the refusals recorded inside again, with their original time. In a transaction you open
yourself through `immediate`, they are lost with it.

- Never give a deleted sequence out again (`AUTOINCREMENT` on SQLite, an identity column on Postgres).
- `attempts` is an ordinary name. If the app has a table of that name already, stop and say so instead of using it.

## Replacing content

`contentRewrite` is optional. `erasePersonalContent` and `dropRetiredContent` are made of it, and refuse to run on an
engine without it. It is the only way to change a recorded row, so it is narrow: rows are named one by one, and only
the columns below change.

| Member | Replaces |
|---|---|
| `replaceEvents([{ seq, payload, version, meta }])` | payload, format version and envelope of domain rows |
| `replaceAudits([{ seq, payload }])` | the payload of audit rows |
| `replaceAttempts([{ seq, payload }])` | the payload of attempts |
| `replaceStoredResults([{ subjectId, act, command, requestKey, resultJson }])` | the stored result under a key. Not the hash of the input |
| `storedResultsOf(operationIds)` | nothing: it answers the stored results that have one of the ids at `operation.id`, and of rows with the command `batch` those that have one at `operation.id` of an element of `result.results` |

- **Each belongs to the caller's transaction and rejects outside one.** So an erasure is committed with the command
  that asked for it.
- A row that is not there, or a sequence of the other kind of row, rejects the call. Compare the number of changed
  rows. An empty list does nothing.
- `storedResultsOf` reads the whole table, once a call. Results are any JSON: Postgres refuses to parse a text with
  `\u0000` in it, unless the escape is replaced for the search.

## Table observation

`tableActivity` is optional. The kernel uses it only for [the table check](reference.md#the-table-check), in an app's
tests. An engine without it works in every other respect, but an app that switches the check on does not boot on it.

`observe(fn)` runs `fn` and answers `{ result, written }`, the names of the tables that changed meanwhile.

- Count what the **database** did, not what the statement says: `INSERT … RETURNING` through `get`, a cascade, a
  trigger. A statement that matches no row changed nothing. An update to the same value did.
- Spell the names as the engine does: `table`, or `schema.table` where it has schemas. Report a partition as its
  table. Leave temporary tables out.
- Inside a transaction, answer for that transaction. Outside one, for the statements of `fn` alone, never for what
  other callers do at the same time. Observations may be nested; both report.
- `unobserved(fn)` runs `fn` apart from the observations around it. The kernel uses it where a hook calls one of its
  entries: what that commits by itself is not the hook's. Inside a transaction it is just `fn()`.
- **An engine that is not being observed does nothing for this**: no trigger, no extra statement.
- If the engine cannot tell, because a setting is off for example, throw. An empty list means "nothing changed".
- Reads are not asked for, because no engine tells them reliably. Postgres counts scans, but a foreign key and the
  planner scan tables too, and a statement that names a table and does not reach it counts nothing.

How the shipped engines do it: SQLite puts temporary triggers on every table while someone observes. Postgres compares
the row counts of the running transaction before and after, because a transaction can begin with the counts of the one
before.

## Proving it

The contract is executable. In the kernel repository, `packages/kernel/test/storage-conformance.ts` is one suite that
every engine runs, the two shipped ones included. It is not part of the npm package:

```ts
storagePortConformance('MyEngine', test, async () => ({
  port: openMyEngine(…),            // a fresh, empty store
  reopen: (limits) => openMyEngine(…, limits), // a second adapter on the same data — what another process sees
  table: (name) => name,            // how an app table is spelled on this engine
  unprepared: () => openMyEngine(…), // the engine on a store it cannot use: throws, or every call does
  close: async () => { … },
  without: ['idleLimit', 'tableActivity', 'changedByEmptying', 'contentRewrite', 'schemaStatus'], // optional capabilities the engine lacks, if it does
}))
```

It covers everything the kernel or an app relies on, whatever the engine:

- ordering, isolation, rollback, resends, snapshots, forgotten awaits, time format, filters;
- the limit on waiting, and the limit on idling (at 1000 ms, so that an engine may refuse shorter ones);
- a store that is not ready, how the store is, and an adapter opened to look only;
- the attempt log, replacing content, table observation, the foreign keys behind a rebuild.

Keep tests of *how* your engine does it (locks, indexes, migrations, boot) in your own package.

## Wrapping an engine

To change one behavior, spread the port and replace a method, for example to measure how long `immediate` waits. Keep
the other members:

| Without | |
|---|---|
| `operationLedger` · `attemptLog` | the app does not boot |
| `kernelSchema` | the kernel refuses the app's qualified table names |
| `tableActivity` | the app cannot use the table check in its tests |
| `changedByEmptying` | rebuilds go unchecked |
| `contentRewrite` | the app cannot erase content |
| `schemaStatus` · `schemaSql` | `db:status` does not see through the wrapper |
| `withConnection` | the tools do not get in where there is a connection only inside a request |

Two things need no wrapper: accounts from an identity provider ([integration
guide](integration-guide.md#5-authenticating-callers-yourself)), and a reaction to refusals
([`registerRefusalObserver`](reference.md#the-refusal-observer)).

### A wrapper that passes every call through something

A queue, a retry, a clock or a proxy that hands every call on treats all members alike, and these are not. **Name each
member you wrap, and hand the rest over as it is.** A proxy that answers a function for every name also claims what
the engine cannot do, because the kernel looks whether an optional member is there.

| Member | What it is | Wrapped like a statement |
|---|---|---|
| `immediate` · `rebuild` · `operationLedger.readSnapshot` | take a function and are a transaction. What `fn` asks of the port belongs to it | the statements of `fn` would stand in line behind the transaction they are in. Let them pass, or give each transaction a line of its own, by the async context (`AsyncLocalStorage`) and until the transaction has ended |
| `tableActivity.observe` · `tableActivity.unobserved` · `withConnection` | take a function and are **no** transaction: `fn` may open several | everything `fn` asks for waits until `observe` has ended, and `observe` waits for `fn`: `check:ledger` never ends, and says nothing. Give them no turn at all, in no line |
| `sql.prepare` · `jwtSecret` · `schemaSql` | answer at once, not with a promise. `prepare` may be called while a module loads, before there is a connection; what is asynchronous is `get`, `all` and `run` of the statement, and `sql.exec` | a promise in their place is neither a statement nor a text nor a secret: `db:status` has nothing to print, for example |
| `close` | may answer a promise or nothing | either is right: `await` it |
| `kernelSchema` · `attemptLog.outsideWriteLane` | values, no functions | a function in their place is always true: the kernel takes an engine with one writer for one with many, and loses the record of a refusal that a rollback took away |
| `sql` · `operationLedger` · `attemptLog` · `tableActivity` · `contentRewrite` | objects with members of their own | wrap their members, not the object |

**`attemptLog.append` has a connection of its own** where `outsideWriteLane` is `true` (Postgres), even while a
command is open.

- Do not let it wait behind that command, which may be waiting for it: a refusal of a command that `execute` asks for
  is recorded while the outer one is open.
- Do not send it over the connection of the transaction, or a rollback takes the record away.
- Every other member that asks the database uses the connection of the transaction it is called in, except
  `schemaStatus`.

**A queue of your own is rarely needed**, because both engines let one writer in at a time by themselves. If you have
one, it needs limits on waiting too: `writeWaitMs` and `auditWaitMs` begin when the engine is asked, not when the
caller came to your queue.

On platforms where a connection cannot outlive a request (Cloudflare Workers), use `requestPostgresStorage` of
[`@sudoke/infra-postgres`](https://unpkg.com/@sudoke/infra-postgres/README.md#a-connection-per-request). For another
engine an app may register a port whose methods forward to the current request's adapter. The kernel reads
`kernelSchema`, `operationLedger` and `attemptLog` when the app boots, so the forwarding port must state them itself.
For the tools it states [`withConnection`](#a-connection-only-inside-a-request).
