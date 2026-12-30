# Operations guide

For whoever runs an app on the kernel: what to back up, what happens at boot, which tables grow, and what you
may delete.

1. [What the kernel keeps](#1-what-the-kernel-keeps)
2. [Backup and restore](#2-backup-and-restore)
3. [Boot and schema changes](#3-boot-and-schema-changes)
4. [Rebuilding the read tables](#4-rebuilding-the-read-tables)
5. [Deleting old stored results](#5-deleting-old-stored-results)
6. [Secrets](#6-secrets)
7. [Watching an app](#7-watching-an-app)
8. [Releases and their manifests](#8-releases-and-their-manifests)

## 1. What the kernel keeps

| Table | One row per | May you delete rows? |
|---|---|---|
| `events` — the ledger | event, and one per successful write (the audit record) | **No.** History, undo, projections and audits read it. Content can be [erased from them](#erasing-content), through a command |
| `idempotency` — stored results | successful write that carried a `requestKey`; one per batch | **Old rows, yes** — with [the rules below](#5-deleting-old-stored-results) |
| `attempts` — what did not succeed | refusal, dry run and redelivery | **Old rows, yes** — [through a command](#deleting-old-attempts) |
| `delegations` | delegation | no; revoke through a command |
| `users` · `user_credentials` — of `@sudoke/identity` | account · password hash | no; deactivate through a command |

On Postgres they live in the schema you passed as `schema` (`public` by default). Qualify the names in the
statements below.

Refusals recorded before 0.15 are audit rows of the ledger and stay there. Their content can be erased like that of any audit row, the sentence of the refusal included.

Sequence numbers (`seq`) only grow, and **gaps are normal**. On Postgres a command that is refused after it appended its events, by a
projection rule say, has used up their numbers although the rows were rolled back. SQLite gives them out again. The record of a refusal takes
no number of the ledger; it has a sequence of its own. Never treat a gap as lost data.

## 2. Backup and restore

The ledger is the truth; the app's read tables can be rebuilt from it. Back up everything anyway — restoring
is faster, and the ledger knows neither the accounts created by `ensureUser` nor any password: `user_credentials` exists in the backup only.

**SQLite.** The data folder holds `sudoke.sqlite`, its `-wal` and `-shm` files, and `secret.key` unless you
pass a `jwtSecret`. In a folder created before `@sudoke/infra-sqlite` 0.10 the file is `pm.sqlite`; use that name
below. While the app runs, recent writes are only in the `-wal` file, so do not copy the database file alone. Let
SQLite write a complete copy:

```bash
sqlite3 data/sudoke.sqlite "VACUUM INTO 'backup-2026-12-18.sqlite'"
```

To restore, stop the app, put the copy in place of the database file, and remove the old `-wal` and `-shm` files.
Back up `secret.key` separately and protect it like a password. Without it no earlier request can be sent again under its `requestKey`. If the
app signs its tokens with it, every token stops working too, and whoever has it can sign in as anyone.

**Postgres.** Your usual database backup. Include the kernel's schema.

## 3. Boot and schema changes

The physical layer creates what is missing and adds what is new. Existing rows are kept, and nothing has to be
done by hand.

- **Processes starting at once take turns**, on both engines, also on an empty database or data folder.
- **On Postgres the database may come up after the app.** Until it answers, requests fail with the connection
  error — a 5xx on your surface, `gate.execution_failed` with "retry" on MCP, never "sign in again". Then the
  same process works.
- **A new version may bring an index**, built at its first boot. That takes about a second per
  million events. Writes wait meanwhile; reads go on. From infra 0.10 or older the first boot also rewrites the `events` table, and reads wait as well:
  [plan for it](https://unpkg.com/@sudoke/kernel@0.15.1/docs/operations-guide.md#3-boot-and-schema-changes).
- **Postgres notes which version prepared the tables**, as a comment on `events`
  (`sudoke kernel schema, generation 3`). A boot that finds the current generation reads the catalog once and
  changes nothing. Without the comment the next boot applies everything again, which is harmless.
- **If migrations own your schema** (`ensureSchema: false`), apply
  `node_modules/@sudoke/infra-postgres/sql/kernel-schema.sql` again after every upgrade of the physical layer.
  It is safe to repeat. **Do it before you deploy the new version.** The version before keeps running on the
  upgraded tables. The script is written for the schema `sudoke`; `kernelSchemaSql('<name>')` generates it for another.
- **If the step was forgotten, the process starts and refuses every request**, because the adapter looks at the tables when it first
  needs them. The caller gets `gate.storage_not_prepared` ("stop"). The standard error gets one line with that code, at the
  first request and once a minute while it lasts; its `hint` names the schema, the generation found and needed, and how to get the script. Refusals cannot be
  recorded meanwhile (`audit.write_failed` with `"errorCode":"STORAGE_NOT_PREPARED"`). Apply the script; the running process goes on by itself. The
  same code comes when the adapter does the step (`ensureSchema: true`) and Postgres refuses it, for a missing right for example.
- **To learn it before the deployment**, run [`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) of `@sudoke/dev-checks` with the new code and the
  environment of the deployment. It names the database, the generation found and needed, and prints the statements for your schema, those of
  `@sudoke/identity` included. It writes nothing, so it may ask the live database. Exit code 1 stops a pipeline.
- **To learn it before the first request**, ask in your server's start: `const { problem } = await storage.schemaStatus()`, and stop when there is
  one. It reads the catalog once and changes nothing, so it also serves as a check before a deployment.
- **Generation 3 adds the table `attempts`** (`@sudoke/infra-postgres` 0.12) and changes nothing else. If the app connects with
  a role that owns no tables, grant it what the app does with the new one ([all rights](https://unpkg.com/@sudoke/infra-postgres/README.md#rights-of-a-role-that-owns-nothing)). If the kernel's schema already holds a
  table `attempts` of your own, the script and the boot stop before they change anything: rename yours first. The same goes
  for a SQLite file.
- **Is the kernel's schema exposed by a data API?** It should not be. If it is, as `public` on Supabase, lock `attempts` down in the same
  migration, like the other kernel tables: revoke the API roles' rights and enable row-level security. It is a new table, so
  nothing you did for the others covers it. It holds who tried what, with the input.

## 4. Rebuilding the read tables

After a bug in a projection rule, fix the rule and call `rebuildProjections()` from a script of your app. It
empties the tables listed in `initTables` and replays the whole ledger in one transaction; if it fails, the
old tables are still there.

It reads the ledger page by page, so memory does not grow with its length — 300,000 events took about 0.6
seconds on a laptop, plus the time your rules need. Every other write waits until it is done, so choose a
quiet hour. Take a backup first. A command that waits longer than the engine's `writeWaitMs` (5 seconds unless
you set it) is refused with `gate.busy` and can be sent again.

**Only the tables that are wrong.** `rebuildProjections({ table: 'items' })` rebuilds one table together with the tables it
belongs with, and reads only their events. The other tables keep their rows, so it is shorter, and an unrelated rule
cannot make it fail. `projectionTableGroups()` tells beforehand which tables and event types that will be.

- A rule that also writes a table of `preservedTables` writes to it again, as in a full rebuild. Then every rule that writes that table runs, so that it ends
  at its newest value and not at an older one ([what makes a group](reference.md#6-projections-and-replay)). `preservedTables` of the group names these tables: read their reasons
  before you start.

**A rebuild changes no table it does not fill.** Emptying a table is a `DELETE`, and a foreign key with `ON DELETE CASCADE`,
`SET NULL` or `SET DEFAULT` carries it over to the table that holds the key. If the rebuild does not empty and fill that
table too, its rows would be gone or blanked for good. So the kernel asks the engine for such keys first, and
`rebuildProjections()`, with or without `table`, and `verifyProjectionTables()` stop with `Rebuild refused — …` before anything is
emptied. The message names the tables and the action. It counts the key, not the rows that use it today.

| The table that holds the key | What to do |
|---|---|
| is in `initTables`, in another group | rebuild everything, or join the groups: name the table the key points to in the `reads` of the rules that write the other one |
| is in `preservedTables`, in `outsideTables` or in no list | no rebuild fills it. Change the key, or move the table to `initTables` if the ledger explains all of its rows |

- To change a key, drop it, or declare it `DEFERRABLE INITIALLY DEFERRED` without a deleting action. It is then checked at the
  end of the transaction, when the rows it points to are back. SQLite cannot alter a key: create the table again and copy the rows.
- Keys between tables of the same rebuild are fine, with any action. The tables are emptied in the order of `initTables`.
- A key without a deleting action is the database's to judge. If it is checked at once and a row still points to the table being
  emptied, the rebuild fails and changes nothing. List the table that holds the key first in `initTables`.
- Triggers are not looked at. One that writes to other tables on `DELETE` does so in a rebuild as well.
- Both shipped engines can tell. On an engine of your own without `changedByEmptying`, the rebuild runs unchecked.

**Is a rebuild safe at all?** Find out on a copy, not in production. Restore a backup, and run
[`check:ledger`](https://unpkg.com/@sudoke/dev-checks/README.md#checkledger) of `@sudoke/dev-checks` on it with `--on-a-copy`. It runs the three checks of the kernel over the whole ledger and names what they find.
**If you break it off, end its child process too**, or that goes on holding the write lane ([how](https://unpkg.com/@sudoke/dev-checks/README.md#checkledger)).
In a script of your own: assemble the app on the copy and call `verifyProjectionTables()`. It replays the whole ledger, lists rules that write tables they do not declare, and rolls
back. `verifyTableGroups({ rowsOf })` finds what that cannot, a rule that **reads** a table it does not declare: rebuilt alone, its table then
gets other rows than in a full rebuild. It compares the preserved tables that rules write as well. Do this before you rely on `rebuildProjections({ table })`. Then rebuild on the copy and compare the tables with the original. On the live database the verification would
hold up every write for as long as it runs, and use up sequence numbers of your tables although it rolls back. `enableTableCheck()` belongs in tests and on a staging system: on Postgres it adds
two or more statements around every rule and hook.

### When the shape of an event changes

A release that raises the version of an event type brings a translation for the older events
([guide](domain-development-guide.md#changing-the-shape-of-an-event)). The ledger is not migrated: old rows stay as they are, until a
command of the app [removes what they no longer need](#erasing-content).

- **Before you deploy**, run [`check:ledger`](https://unpkg.com/@sudoke/dev-checks/README.md#checkledger) with the new version of the app on a restored backup, or call `verifyEventTranslations()` there. It reads the whole ledger,
  writes nothing and answers `[]` when every older event fits the present contract. Otherwise it names event type, version, sequences and
  the places in the payload, never a value ([reference](reference.md#translated-events)). Then rebuild on the copy and compare.
- **Going back is limited.** Once the new version has written an event, the version before cannot read it: replays, undo and history that
  meet such an event fail, with `"errorCode":"EVENT_FROM_LATER_VERSION"` in the incident lines. The same goes for instances of the old
  version that still run during the deployment, so replace them quickly. Go forward again rather than change the ledger. A release
  on kernel 0.14 does not notice: it hands the payload in its new shape to rules that know the old one ([going back](https://unpkg.com/@sudoke/kernel@0.15.1/docs/upgrading.md#going-back-to-014)).
- **`"errorCode":"EVENT_TRANSLATION_FAILED"`** in an incident line means that a step could not deal with an old event. The first frame in `at` is the
  place in the step. `verifyEventTranslations()` finds all events concerned.

## 5. Deleting old stored results

A client that lost the answer resends the same request with the same `requestKey` and gets the stored result;
nothing runs twice. **Once the row is deleted, the same resend is a new request and runs again** — a second
order, a second payment record — unless a rule of the command refuses it. So the age at which a row may go is
not a question of disk space, but of *how late a resend can still arrive*.

**Choosing the period.** List everything that resends: screens (seconds), jobs and queues (their longest retry
window, dead-letter replays included), devices that work offline, approvals that keep one key from request to
decision, and people who run an import again. Take the longest and add a generous margin. 90 days suits most
apps. If something may resend without a limit, keep the rows of the commands it calls. Undo does not need
these rows.

**Deleting.** `created_at` is UTC text (`2026-12-17T01:23:45.678Z`). Count first.

```sql
-- SQLite
SELECT command, count(*) FROM idempotency WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days') GROUP BY command;
DELETE FROM idempotency WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days');
```

```sql
-- Postgres
SELECT command, count(*) FROM idempotency
 WHERE created_at < to_char((now() AT TIME ZONE 'UTC') - interval '90 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') GROUP BY command;
DELETE FROM idempotency
 WHERE created_at < to_char((now() AT TIME ZONE 'UTC') - interval '90 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
```

- This is maintenance by an operator or a database job, never by a command, a query or a screen. It is the one
  exception to "every write passes the gate", so nothing records it: note yourself when it ran and with which
  period.
- Back up before the first run, and choose a quiet hour. SQLite blocks other writers for the whole delete;
  make a very large first run in several steps.
- Delete by age only. To take a person's data out of these rows, [erase their content](#erasing-content): the key goes on answering. Never delete one person's or one key's rows "to let a request through" — that is the
  double execution this table prevents. Send a new `requestKey` instead.

### Deleting old attempts

Refusals, dry runs and redeliveries are kept until you delete them. How long they are worth keeping is for the app to say, and
so is who may delete them: register a command. `pruneAttempts` works only inside `execute`.

<!-- runnable: prune.ts -->
```ts
import { z } from 'zod'
import { pruneAttempts, registerCommand } from '@sudoke/kernel'

const DAY = 24 * 60 * 60 * 1000

registerCommand({
  name: 'attempts.prune', version: '1.0.0', allowedRoles: ['clerk'], scope: 'none',
  description: 'Delete the records of refused and dry-run requests that are older than a number of days (30 at least)',
  example: 'attempts.prune {"days":90}',
  input: z.object({ days: z.number().int().min(30) }).strict(),
  output: z.object({ deleted: z.number() }),
  execute: async ({ days }) => {
    const deleted = await pruneAttempts({ before: new Date(Date.now() - days * DAY).toISOString() })
    return { events: [], result: { deleted } }
  },
})
```

- Run it from the job that runs your other nightly work, under an account of its own.
- The success audit of the command says what was done: `kernelWork: [{ kind: 'attempts.pruned', before, count }]`. A command that
  is refused after it has deleted nothing.
- Nothing else in the kernel deletes them. It cannot keep you from it, though: a job with SQL of its own, `db` outside a request, or the
  port's `attemptLog.deleteBefore` leave no trace of what they took away. Use the command.
- The command holds the write lock while it deletes. If years have piled up, begin with an old bound and move it forward.
- **SQL of your own that deletes a person's records** looks for the account's id in the text of the record,
  `DELETE FROM attempts WHERE strpos(payload, '<id>') > 0` (SQLite: `instr`), and does not take the JSON apart: on Postgres a single record with a NUL or half a
  surrogate pair fails the whole statement when it is parsed. It does not find a record that names the person in another way, by a name or a mail address. A command that
  [erases content](#erasing-content) needs no SQL and records what it did.

### Erasing content

Two things can go out of recorded rows, each through a command the app registers: a person's data
([guide](domain-development-guide.md#erasing-a-persons-data)) and fields that the contracts of today no longer have
([guide](domain-development-guide.md#removing-a-retired-field-for-good)). **Neither can be undone.** Before the first run on real data:

1. **Try it on a restored backup.** Assemble the app there and run the command. Compare its counts with what you expect. Then run
   `verifyProjectionTables()`, rebuild the read tables, and compare them with those the command left behind.
2. **Look for what is left**, on that copy: search the kernel's tables for a value that has to be gone.

   ```sql
   SELECT 'events' AS found, seq FROM events WHERE payload LIKE '%ada@example.com%'
   UNION ALL SELECT 'attempts', seq FROM attempts WHERE payload LIKE '%ada@example.com%'
   UNION ALL SELECT 'idempotency', 0 FROM idempotency WHERE result_json LIKE '%ada@example.com%';
   ```

   What it finds was not selected: an audit record from before 0.15, an attempt, an event of another target, a field without its mark. Search for the
   name as well: refusals had it in their sentence, which goes with the record. A refusal observer may have copied it into a table of the app.
3. **Back up the live database**, and note when that backup has to be deleted: it holds what you are about to erase.
4. **Run the command**, and compare the counts in its answer with those of the copy. If they are not the same, find out why before you go on.
   `undeclaredLeft` and `declaredLeft` count rows that still hold something, `sharedOperations` and the `wide…` numbers say where more went than what was
   selected or marked ([all counts](reference.md#erasing-content)).
5. **Look at the attempts again later.** A client that resends an old request is answered, and the resend is recorded with its input (`replay`): the data is
   in `attempts` again. Tell clients not to resend requests about that person, and erase or [prune](#deleting-old-attempts) those rows afterwards.

For **a field that was dropped from an event**, a password hash for example, the values are in up to five places:

| Where | How it goes |
|---|---|
| events of the older version, and later ones that still carry it | selected by `events` or `aggregates`. Under an open contract (`z.looseObject`) name the field: [`fields`](reference.md#naming-the-fields-to-drop) |
| the input in audit records | those of a selected event's operation go with it. Records from before 0.15 do not say to which operation they belong (`auditsNotFound` counts them): select them by number, `audits` |
| stored results | those of a selected event's operation go with it, if the output is strict or the field is named (`fields`, `resultFields`). For results without an event, and those stored before 0.13: `requests`, or [delete them by age](#5-deleting-old-stored-results) |
| attempts | `attempts`, or [prune them](#deleting-old-attempts). `dropRetiredContent` leaves the sentence of a refusal as it is: if the app wrote the value into one, prune |
| the read tables | rebuild them, or write them again with an event, once no rule fills the column any more |

The table `users` is one of those read tables, if your projection fills it. Then search again. For password hashes there is
[a procedure of its own](https://unpkg.com/@sudoke/identity/README.md#moving-the-passwords-out-of-the-ledger): somebody has to be able to log in after each step.

- **A database keeps what it no longer shows.** SQLite leaves the old bytes in free pages and in the write-ahead log until `VACUUM` and a
  checkpoint (`PRAGMA wal_checkpoint(TRUNCATE)`); Postgres leaves dead rows until a vacuum, and its log in every archive and replica. Backups, exports and what
  the app sent elsewhere are yours to deal with.
- The command holds the write lock while it works, and looks through `idempotency` once for every 500 events. Do a large history in several calls.
- **On Postgres the app's role needs `UPDATE`** on `events`, `attempts` and `idempotency` for this, if it does not own the tables.
- An erasure in a batch does not reach the stored result of that same batch, which is written after it. Run it as a command of its own.

## 6. Secrets

**The server's secret** (`jwtSecret`, or `secret.key` in the data folder) keys the hashes of stored requests and of undo plans. The kernel signs
nothing with it. `@sudoke/identity` signs tokens with the secret the app hands to `registerIdentity`, which usually is the same value.
The file is created readable by its owner only. Files written by older versions keep their permissions;
tighten them once:

```bash
chmod 600 data/secret.key
```

Changing the engine's secret makes a
resend of an older request a `gate.idempotency_key_conflict` instead of an answer. Nothing
runs twice, but change it when no retries are pending. Changing the one of `registerIdentity` ends every session and makes every agent's token
useless at once. The two may differ, and either can be changed alone. An empty or unreadable file stops the boot on purpose;
a silent replacement would sign everyone out.

**What is stored in plain text.** Of an input the audit and `attempts` hold only what the command's contract declares, without the fields
it [marks](domain-development-guide.md#marking-secrets-and-personal-data) as secret and those whose name gives them away, and both
display reads hide the names. Fields the contract does not know are named without their values
([what is recorded](reference.md#what-is-recorded)). Two places hold what the app gives them:

- `events.payload` holds what your commands put into an event. A contract with a field marked secret does not boot; one with a field
  that is only named like a secret does, and a line at every boot says so (`assembly.secret_name_in_event`).
- `idempotency.result_json` holds results without the fields their output marks as secret. An unmarked token or temporary
  password is in there (`assembly.secret_name_in_output` finds those whose name gives them away).

**A mark does not reach back.** Rows written before it stay as they are: results in `idempotency` until you
[delete them by age](#5-deleting-old-stored-results), attempts until you [prune them](#deleting-old-attempts), and the ledger until a command
[erases what the contracts no longer keep](#erasing-content). If a token was stored that way, replace the token.

Keep both tables away from reporting tools and data APIs.

## 7. Watching an app

```sql
SELECT kind, count(*) FROM events GROUP BY kind;
SELECT count(*), min(created_at) FROM idempotency;
SELECT result, command, count(*) FROM attempts GROUP BY result, command ORDER BY count(*) DESC;
```

- If `attempts` grows fast, look for a client that repeats a refused call before you think about storage.
- The kernel writes one line to the standard error when a refusal, a dry run or a redelivery could not be recorded
  (`"code":"audit.write_failed"`, with `"errorCode":"STORAGE_BUSY"` when it found no turn or no free connection within
  `auditWaitMs`, `"STORAGE_NOT_PREPARED"` when the [schema step](#3-boot-and-schema-changes) is missing). The caller got the right answer; the record is missing. Watch for it: it
  usually means the storage is in trouble.
- **On SQLite the answer to a refused request may wait up to `auditWaitMs`** (1 second) behind a long write, because the file has
  one writer. On Postgres it does not wait for writes, unless the pool has a single connection (`max: 1`): while a command of the same
  process holds it, the record waits up to `auditWaitMs` and is then given up.
- **`"code":"gate.storage_not_prepared"` is an outage.** Every request is refused until the [schema step](#3-boot-and-schema-changes) is applied; the
  `hint` says how. Let an alarm hang on it.
- It writes one line when the app's [refusal observer](reference.md#the-refusal-observer) threw
  (`"code":"refusal_observer.failed"`, with the error's class) or took longer than its limit
  (`"code":"refusal_observer.timed_out"`). The caller got the right answer; what the observer was to do may be missing.
- It writes one line for every unexpected error (`"code":"error.unclassified"`), with an `incident` number. The
  response and the record of the attempt carry the same number, so a report from a user leads to the line, and the line to the place in
  the code. The error's text is left out on purpose, here too; an app that needs it logs `result.cause`
  ([reference](reference.md#refusal)).
- It writes one line when a query answered rows outside what its caller may read (`"code":"query.scope_violation"`), with the
  name of the `query` and nothing of its rows. The caller got none of them. Reads leave no audit, so this line is the
  only trace of a handler that forgot to filter: repair the handler.
- It writes one line for each query, once in a process, whose answer had rows of which none named a target (`"code":"row_check.no_target"`). The answer went
  out: the query declares `targetOfRow`, and the check had nothing to go by. Add `rowsOf`, or correct `targetOfRow`. Where rows without a target are right, it can be a false alarm ([reference](reference.md#5-reads)).
- It writes one line for every write it refused because a hook tried it (`"code":"gate.direct_write"`): the `command` or
  `query` that was running, the `stage`, and in `at` the place of the call, the first frame being the code that called `run`
  or `exec`. In a batch, `command` is the item's; undo is named by its entry
  (`"command":"undo.preview"`, `"undo.status"` or `"undo"`). The SQL is left out. A hook that catches the refusal carries
  on without its write, so for such a hook this line is the only trace: repair the hook at that place ([reference](reference.md#5-reads)).
- At boot it writes one line for each thing it accepts but finds worth saying about the app, with a `code` that starts
  with `assembly.`. The `hint` says what to do, and the line comes back at every boot
  until it is done. A script or a check reads the same findings from `assemblyDiagnostics()` instead of the log
  ([reference](reference.md#1-assembly)).
- **Do not wait for `gate.direct_write` to turn up in production.** [`collect:lines`](https://unpkg.com/@sudoke/dev-checks/README.md#collectlines) runs your smoke test and fails when it caused such a
  line, or one of the others that tell of a defect.
- `gate.execution_failed`, `gate.event_contract_violation` and `gate.direct_write` in `attempts` are defects of a command, not
  mistakes of a user.
- **`"code":"storage.close_failed"`** comes from `requestPostgresStorage`: the connections of a request could not be closed in order. The caller has the answer or the error of the request all the same. Often: look at the database or the network.
- `"errorCode":"NO_REQUEST_CONNECTION"` in an incident line: something used the storage outside its request, usually a command nobody awaited
  ([a connection per request](https://unpkg.com/@sudoke/infra-postgres/README.md#a-connection-per-request)).
- Give the process a supervisor. After a hard stop nothing is half-written: a transaction that did not commit
  is gone, and a client that resends with the same `requestKey` gets the right answer either way.

### Who holds the write lane

One command writes at a time, and every other one waits. A command that waits for something else while it has its turn, such as an HTTP call in a hook, holds up all of them until
they give up with `gate.busy`, and is [ended itself](#a-command-that-waits-too-long-is-ended) when it goes on for too long. The records say how long each held the lane: `laneMs`, in whole milliseconds, on the audit of a success and on the attempt of a
refusal that came after its turn.

```sql
-- Postgres. On SQLite: json_extract(payload, '$.laneMs')
SELECT payload::json->>'command' AS command, count(*), max((payload::json->>'laneMs')::int) AS max_ms
  FROM events WHERE kind = 'audit' AND payload::json->>'laneMs' IS NOT NULL
 GROUP BY 1 ORDER BY 3 DESC LIMIT 10;
SELECT command, count(*), max((payload::json->>'laneMs')::int) AS max_ms
  FROM attempts WHERE payload::json->>'laneMs' IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 10;
```

[`check:ledger`](https://unpkg.com/@sudoke/dev-checks/README.md#checkledger) prints the same list with a 95th percentile. In code: `readLedger({ kind: 'audit' })` and `readAttempts()` hand the figure out in the `payload`.

- It counts from the turn to the moment the record is written. Waiting for the turn is not in it, and on a success neither is the commit.
- **A batch is one transaction**, so one figure stands for all of it: on the audit of its last item, with `batchItems`, the number of items. The others have none.
- Do not run a statement over the whole `events` table of a large live database at a busy hour; narrow it by `seq`.
- A long time is nearly always a hook that asks somebody else. Ask before the command (a dry run says whether it would pass), then send the command with the answer in its input.

#### A command that waits too long is ended

When a command has its turn and asks nothing of the database for 30 seconds, the engine rolls it back. The caller gets `gate.idle_limit` with the
advice "stop", nothing is in the ledger, and `attempts` has one record with the code and its `laneMs`.

- **It is the wait between two statements that counts**, not the whole command: an import that keeps writing for minutes is not ended. For a
  [rebuild](#4-rebuilding-the-read-tables) the engine sets no limit.
- **What the hook sent elsewhere is not taken back.** The mail went out, the payment was made, and the command that was to record it is gone. That is why the
  advice is not "retry", and why a hook calls nobody outside: ask with a dry run whether the command would pass, call the outside, then send the command with the
  answer in its input and a `requestKey`.
- **On Postgres** the server ends the transaction at the limit, together with its connection. The next writer has the turn at once, the pool opens another connection,
  and what the hook still asks of the database runs nowhere. The hook itself runs on until it is done: nobody can stop it.
- **A limit of your Postgres counts as well**: `idle_in_transaction_session_timeout`, set for the server, the database or the role. The adapter never loosens it. The shorter of the two ends a command, and it alone holds for rebuilds
  and undo previews, which then fail with `STORAGE_SESSION_IDLE_LIMIT` and a sentence that says where to change it: `ALTER ROLE … SET idle_in_transaction_session_timeout = '10min'`. So what `idleLimitMs` means depends on the server.
- **On SQLite** the hook runs in the same process as everybody else, so the line is free only when the hook has come back. There the limit turns a long hold into a refusal. It
  does not make the hold shorter.

**Find them before the limit does**: `max_ms` above 30000 in the list above names the candidates (the figure is the whole turn, the limit is about one wait in it), and
one that is near it on a good day will pass it on a bad one. Commands that were ended:
`SELECT command, count(*) FROM attempts WHERE payload::json->>'code' = 'gate.idle_limit' GROUP BY 1`.

The limit is an option of the engine: `idleLimitMs`, in milliseconds, 1000 at least. Raise it for a command that cannot be changed yet. With `0` the engine sets none; on Postgres that of the server still holds. On a platform that ends
requests earlier, a lower one frees the line sooner.

## 8. Releases and their manifests

A manifest is a file beside the source that says what the contracts were at one release. Comparing two of them finds the
change nobody wrote down. The kernel has the check, and the app writes the file:

<!-- runnable: manifest.ts -->
```ts
import {
  allCommands, allEventContractTypes, allQueries, commandContractShape, commandRevisionOf, eventContractShape, queryContractShape, queryRevisionOf,
  releaseManifestNotes, validateReleaseManifest, type CatalogReleaseManifest,
} from '@sudoke/kernel'

/** Call it after the seal, and commit what it answers as JSON. `changes` is the list you give registerCatalogRelease */
export const releaseManifest = (catalogVersion: string, changes: CatalogReleaseManifest['changes'] = []): CatalogReleaseManifest => ({
  catalogVersion,
  changes,
  commands: allCommands().map((c) => ({ name: c.name, version: c.version, revision: commandRevisionOf(c.name), shape: commandContractShape(c) })),
  queries: allQueries().map((q) => ({ name: q.name, version: q.version, revision: queryRevisionOf(q.name), shape: queryContractShape(q) })),
  events: allEventContractTypes().sort().map(eventContractShape),
})

/** The problems of a release; an empty list lets it out */
export function checkRelease(previous: CatalogReleaseManifest | null, current: CatalogReleaseManifest): string[] {
  for (const note of releaseManifestNotes(previous, current)) console.error(note)
  return validateReleaseManifest(previous, current)
}
```

- **Commands and queries**: a change without a record or without a new version, and a break without a major one, are problems.
- **Events**: another shape under the same version is a problem, because the ledger keeps payloads of both and nothing tells them apart.
  The one exception is an [optional field that was added](domain-development-guide.md#changing-the-shape-of-an-event). For anything else raise the version with `registerEventVersions`; the app then does not boot until the events recorded before have a
  [translation](domain-development-guide.md#changing-the-shape-of-an-event). Descriptions and marks do not count; they change nothing in the ledger.
- **A manifest of kernel 0.14 or older** (revisions with `r1:`, no `events`) wrote the same contracts down in another way. Its shapes and
  revisions are not compared with new ones, since every difference would be a false alarm; versions, records and removals still are.
  `releaseManifestNotes` says how many contracts went uncompared. To lose nothing, record the last release again with the new
  kernel before you change a contract.
