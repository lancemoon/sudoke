# @sudoke/infra-postgres

Postgres behind the storage port of [`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel). It needs a
connection string and nothing else from the platform: Supabase, Neon, RDS or your own server.

```bash
npm install @sudoke/kernel @sudoke/infra-postgres zod
```

```ts
import { registerStorage } from '@sudoke/kernel'
import { postgresStorage } from '@sudoke/infra-postgres'

registerStorage(postgresStorage({ url: process.env.APP_DATABASE_URL!, schema: 'sudoke', jwtSecret: process.env.APP_JWT_SECRET }))
```

| Option | Default | |
|---|---|---|
| `url` | — | connection string |
| `jwtSecret` | — | the server's secret: it keys the stored hashes of requests and undo plans. Required |
| `schema` | `public` | where the kernel's tables live |
| `ensureSchema` | `true` | create and upgrade them at boot. `false`: your migrations do |
| `lockKey` | one fixed key | the advisory lock all writers share. Change it only to run separate apps in one database |
| `writeWaitMs` | `5000` | how long a write waits for its turn. Then the caller gets `gate.busy` ("retry") and nothing was run. Keep it below your platform's limit for a request |
| `auditWaitMs` | `1000` | how long the record of a refusal, a dry run or a resend waits for a free connection. Then it is given up with a line on the standard error |
| `idleLimitMs` | `30000` | how long a command may have its turn without asking anything of the database, such as a hook that waits for another service. Then it is rolled back and the caller gets `gate.idle_limit` ("stop"). Counted from one statement to the next. 1000 at least. `0`: the adapter sets none. [A shorter limit of the server](#what-to-know) holds in either case |
| `options` | — | [postgres.js](https://github.com/porsager/postgres) options, merged over `prepare: false`, `max: 10`, `idle_timeout: 20`, `connect_timeout: 10` |

Accounts and login are not part of the engine: see [`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity).

## A schema of its own

Give the kernel its own schema. This matters most where the app's schema is served by a data API, as Supabase does with
`public`: the ledger, the delegations and the stored results must not be reachable around the gate.

If the kernel's tables do live in an exposed schema, lock each of them down: `events`, `delegations`, `idempotency`,
`attempts` (new in 0.12), and `users` and `user_credentials` of `@sudoke/identity` if you use it. The script sets no
grants or policies, and Supabase opens every new table of `public` to the API by default. Revoke the API roles' rights
and enable row-level security in the migration that creates the table.

Your own tables stay where they are. Spell them with their schema in SQL and in the projector:
`initTables: ['public.items']`, and the same in the rules' `writes`. A bare name in the projector means the kernel's
schema.

## Migrations

With `ensureSchema: false` the adapter runs no DDL. Apply the shipped script in a migration, and again with each upgrade
of this package, **before** the new code is deployed. It is safe to repeat, and the version before runs on the result:

```
node_modules/@sudoke/infra-postgres/sql/kernel-schema.sql     -- for the schema "sudoke"
```

For another name, `kernelSchemaSql('<schema>')` returns the script.

It makes the kernel's tables and no other. Accounts are those of `@sudoke/identity`, with a script of its own
(`identitySchemaSql('<schema>')`), or of an identity provider. A table `users` that a version up to 0.11 created is
kept, untouched.

**When tables are missing or of an older generation**, the process starts all the same and refuses every request with
`gate.storage_not_prepared`. The standard error says what was found and what to apply. It works as soon as the script
has run, without a restart.

To stop at the start instead, or to check before a deployment, ask the adapter. It reads the catalog and changes
nothing:

```ts
const storage = postgresStorage({ url, schema: 'sudoke', jwtSecret, ensureSchema: false })
const { problem } = await storage.schemaStatus() // beside it: database, schema, generation, needed, missing
if (problem) throw new Error(problem)
```

[`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) of `@sudoke/dev-checks` asks the same from the
command line and prints the script for your schema (`storage.schemaSql()`). It creates nothing, whatever `ensureSchema`
says, and runs every statement in a read-only transaction.

## A connection per request

On Cloudflare Workers a connection must not outlive the request that opened it, while the kernel has one registered
storage. `requestPostgresStorage` is a storage without a connection: register it once, and let each request bring its
own.

<!-- runnable: worker.ts -->
```ts
import { registerStorage, sealRegistries } from '@sudoke/kernel'
import { requestPostgresStorage } from '@sudoke/infra-postgres'
import { registerIdentity } from '@sudoke/identity'
import { registerApp } from './assembly.ts' // roles, event contracts, projector, commands, undo policies
import { handle } from './routes.ts' // your surface: login, identityFromToken, executeCommand, …

interface Env {
  HYPERDRIVE: { connectionString: string }
  APP_JWT_SECRET: string
}
let secret = '' // it comes with a request

const storage = requestPostgresStorage({ schema: 'sudoke', ensureSchema: false })
registerStorage(storage)
registerIdentity({ secret: () => secret })
registerApp()
sealRegistries()

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    secret = env.APP_JWT_SECRET
    return storage.withRequestConnection(
      { url: env.HYPERDRIVE.connectionString, jwtSecret: secret, waitUntil: (closing) => ctx.waitUntil(closing) },
      () => handle(request),
    )
  },
}
```

**Assembly**

- **Assemble and seal everything at the start of the module.** The storage needs no connection then, and the accounts no
  secret: [`registerIdentity`](https://unpkg.com/@sudoke/identity/README.md#a-secret-that-comes-later) asks the function
  when the first token is signed or checked, and keeps the answer.
- The tables come from your migrations: the kernel's script, and that of `@sudoke/identity`.
- The Worker needs the compatibility flag `nodejs_compat`: which request is running is known through `node:async_hooks`.
- `import { env } from 'cloudflare:workers'` reads a secret outside of the handler. With it
  `registerIdentity({ secret: env.APP_JWT_SECRET })` does without a function. This repository does not test that form.

**Requests**

- **Every entry of the runtime opens a scope**: `fetch`, `scheduled` and `queue`. Outside one each call of the storage
  is refused (`NO_REQUEST_CONNECTION` on the standard error).
- **Requests in one isolate never share a connection.** A scope inside a scope is the same request and shares its
  connections.
- **Await every command.** One that nobody awaits is finished if it has reached the storage before the handler ends. If
  it gets there later, its answer is `gate.execution_failed`, and the standard error says
  `"errorCode":"NO_REQUEST_CONNECTION"`.
- **Give work that goes on after the answer a scope of its own**, which the platform keeps alive:
  `ctx.waitUntil(storage.withRequestConnection({ url, jwtSecret }, () => executeCommand(…)))`.
- A response body that reads the database while it streams is not covered: read first.

**Connections**

- **They open when a statement needs them** and close when the function has settled, also when it threw. What it left
  running is waited for, up to `closeWaitMs` (5000); then the connections are cut. With `waitUntil` the answer does not
  wait for any of it.
- **If closing them fails**, the caller still gets the answer of the function, or its error. The standard error has one
  line, `"code":"storage.close_failed"`, with the class of the error and not its text.
- **A request opens at most 3 connections**: one for a command, one for the record of a refusal beside it, one for
  reads. Change it with `options: { max }`. With 1, a refusal inside a running command is not recorded. Workers allows a
  request six open connections in all.
- The kernel's tables are looked at once per isolate and database, not in each request. Tables that were missing are
  looked for again.

**Options and tools**

- All other options are those of `postgresStorage`. `url` and `jwtSecret` may also be given to `requestPostgresStorage`,
  where the platform has them at the start.
- **Use `options: { fetch_types: false }` only in an app without arrays**, its projection rules included. It saves one
  query per new connection, the one for the array types. Without them a statement with an array parameter fails
  (`22P02`, `malformed array literal`), and array columns arrive as text (`{a,b}`). If only a projection rule writes an
  array, commands may work until `rebuildProjections()` fails at that rule.
- **Scripts** wrap their work in `withRequestConnection`. `db:status` and `check:ledger` open a scope by themselves
  (`storage.withConnection`); a storage without a `url` needs one setting for it, `"databaseUrlEnv"`
  ([README](https://unpkg.com/@sudoke/dev-checks/README.md#an-app-with-a-connection-per-request)).

This is tested here on Node with a real Postgres, and an app has run it in the local Workers runtime. It is not tested
behind the real Hyperdrive.

## Rights of a role that owns nothing

An app with `ensureSchema: false` may connect with a role that owns no tables. It needs `USAGE` on the schema, and on
its tables:

| Table | Always | For |
|---|---|---|
| `events` | `SELECT`, `INSERT` | `UPDATE` to [erase content](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content) |
| `idempotency` | `SELECT`, `INSERT` | `UPDATE` to erase content · `DELETE` to [remove old results](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#5-deleting-old-stored-results) |
| `attempts` | `SELECT`, `INSERT` | `DELETE` for `pruneAttempts` · `UPDATE` to erase content |
| `delegations` | `SELECT` | `INSERT` and `UPDATE` for the rules that fill it |
| every table of `initTables`, `delegations` included | what its rules do | `DELETE` for a rebuild |

Those of `@sudoke/identity`: [its README](https://unpkg.com/@sudoke/identity/README.md#tables-without-ddl-at-run-time).
A right that is missing shows as `gate.execution_failed` with the `errorCode` `42501` on the standard error.

## What to know

**Writing and waiting**

- **One writer at a time, across all processes.** Every command and replay passes one advisory lock, so a reader
  following the sequence never misses a row. A writer waits for its turn up to `writeWaitMs`. Reads never wait.
- **A writer reads what was committed before its turn.** Every write transaction is opened as `read committed`, whatever
  `default_transaction_isolation` says for the server, the database or the role. Read snapshots stay `repeatable read`.
- **A command may not idle in its turn.** The adapter sets `idle_in_transaction_session_timeout` to `idleLimitMs` inside
  each write transaction except a rebuild. Past it the server ends the transaction with its session
  ([what it means for a command](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#a-command-that-waits-too-long-is-ended)).
  A pooled connection does not carry the setting further.
- **A stricter setting of yours holds.** If that timeout is set for the server, the database, the role or the connection
  (`options.connection`), the smaller of the two ends a command, with `gate.idle_limit` either way. (A `laneMs` far
  below `idleLimitMs` in the attempt shows that it was yours.) It alone applies with `idleLimitMs: 0`, to rebuilds and
  to read snapshots. Those two fail with `STORAGE_SESSION_IDLE_LIMIT`, and the message says where to raise it.
- **A refusal does not wait for writes.** Refusals, dry runs and redeliveries are recorded on a connection of their own.
  **With `max: 1` this does not hold**: a running command of the same process has the only connection, and the record is
  given up after `auditWaitMs`, with a line on the standard error. Give the pool two connections where such records
  matter.

**Connections and poolers**

- **Keep `prepare: false`** in the `options`, above all behind a transaction pooler (Supavisor, PgBouncer). On
  serverless platforms set `options: { max: 1 }`.
- **Give a postgres.js client that your app opens beside the adapter the same setting.** With named prepared statements
  behind a transaction pooler, statements can hang or be answered with **the rows of a different statement** (measured
  with postgres.js 3.4.9 through Supavisor 2.10.6 in transaction mode). With `prepare: false`, in session mode, or
  straight to Postgres this did not happen. The adapter itself sends every statement unprepared.
- **If statements of the adapter hang** behind a connection service between the app and the pooler, put a queue in front
  of the storage that lets no more statements be in flight than the pool has connections. One app reported this and
  avoids it that way; it could not be reproduced here.
- **A connection that is lost** (a restart, a failover) fails the statement or the transaction that was running on it,
  with the driver's code, and nothing else. The process stays up, and the next request gets a connection that works.
- **The database may start later than the app.** Requests fail until it answers. Processes that start at once take
  turns, also on an empty database.
- Call `await storage.close()` when a script or test ends.

**SQL**

- `db.prepare(…).get()` answers `null` when there is no row. Placeholders are `?`, as on SQLite. The `jsonb` operators
  with a question mark are written as functions: `jsonb_exists(doc, ?)`.
- Statements outside a command use the connection's search path. Qualify names.
- **Gaps in the ledger's sequence are normal.** A command that was refused after it had appended events has used up
  their numbers.
- The kernel's [table check](https://unpkg.com/@sudoke/kernel/docs/reference.md#6-projections-and-replay) works on this
  engine. It compares Postgres' row counts of the running transaction, so it needs `track_counts`, which is on by
  default. An observed statement outside a transaction gets one of its own. It cannot tell which tables were read.
- Before a [rebuild](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#4-rebuilding-the-read-tables) the kernel
  asks the catalog for foreign keys that would delete or blank rows of other tables, and refuses it if there are any.
  Keys to partitions and to inheriting tables count.
- [Erasing content](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content) from recorded rows is
  supported. Postgres keeps the old rows until a vacuum, and longer in log archives and replicas.

Backup, index builds on large ledgers and cleaning up: the kernel's
[operations guide](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md).

**Upgrading:** all `@sudoke` packages move in one step. [Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md)
lists what each version asks of an app. The kernel is a peer dependency, and an app has exactly one. npm refuses a new
installation whose versions do not match. In an app that is installed already it may only warn
(`ERESOLVE overriding peer dependency`) and go on; the app then stops when it starts, and says which package to raise.

## Tests

```bash
PG_TEST_URL=postgres://postgres@127.0.0.1:<port>/sudoke_kernel_test npm test -w @sudoke/infra-postgres
```

The suites create and drop schemas. They refuse a database whose name does not contain `test`, unless
`PG_TEST_ALLOW_DATABASE` names it. Without `PG_TEST_URL` they are skipped; under CI they fail.

## License

[Apache-2.0](https://unpkg.com/@sudoke/infra-postgres/LICENSE)
