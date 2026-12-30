# @sudoke/infra-postgres

Postgres behind the storage port of [`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel). It needs
a connection string and nothing else from the platform: Supabase, Neon, RDS or your own server.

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

## A schema of its own

Give the kernel its own schema. This matters most where the app's schema is served by a data API, as Supabase
does with `public`: the ledger, the delegations and the stored results must not be reachable around the gate.

If the kernel's tables do live in an exposed schema, lock each of them down there: `events`, `delegations`, `idempotency` and
`attempts`, and those of `@sudoke/identity` if you use it (`users`, `user_credentials`). `attempts` came with 0.12. It is created without grants or policies of its own, so the platform's defaults apply to it, and on
Supabase those open a new table of `public` to the API. Revoke them and enable row-level security in the migration that creates it.

Your own tables stay where they are. Spell them with their schema in SQL and in the projector:
`initTables: ['public.items']`, and the same in the rules' `writes`. A bare name in the projector means the kernel's schema.

## Migrations

With `ensureSchema: false` the adapter runs no DDL. Apply the shipped script in a migration, and again with each upgrade of this
package, **before** the new code is deployed. It is safe to repeat, and the version before runs on the result:

```
node_modules/@sudoke/infra-postgres/sql/kernel-schema.sql     -- for the schema "sudoke"
```

For another name, `kernelSchemaSql('<schema>')` returns the script.

It makes the kernel's tables and no other. Accounts are those of [`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity), with a script of its
own (`identitySchemaSql('<schema>')`), or of an identity provider. Up to 0.11 a table `users` was part of this one; a database that has it keeps it, untouched.

**When tables are missing or of an older generation**, the process starts all the same and refuses every request with
`gate.storage_not_prepared`; the standard error says what was found and what to apply. It works as soon as the script has run, without a
restart. To stop at the start instead, or to check before a deployment, ask the adapter. It reads the catalog and changes nothing:

```ts
const storage = postgresStorage({ url, schema: 'sudoke', jwtSecret, ensureSchema: false })
const { problem } = await storage.schemaStatus() // beside it: database, schema, generation, needed, missing
if (problem) throw new Error(problem)
```

[`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) of `@sudoke/dev-checks` asks the same from the command line and prints the script for your schema (`storage.schemaSql()`). It opens this
adapter to look only: whatever `ensureSchema` says, nothing is created, and every statement runs in a read-only transaction.

## A connection per request

On Cloudflare Workers a connection must not outlive the request that opened it, while the kernel has one registered storage. `requestPostgresStorage` is a storage without a connection:
it is registered once, and each request brings its own.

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

- **All of it can be assembled and sealed at the start of the module**, because neither the storage needs its connection then nor the accounts their secret: [`registerIdentity`](https://unpkg.com/@sudoke/identity/README.md#a-secret-that-comes-later)
  asks the function when the first token is signed or checked, and keeps what it answered. The tables come from your migrations: the kernel's script, and that of `@sudoke/identity`.
- `import { env } from 'cloudflare:workers'` is the way to read a secret outside of the handler. With it `registerIdentity({ secret: env.APP_JWT_SECRET })` does without a function. An app has used this with the local runtime; this repository does not test it.
- **Every entry of the runtime opens a scope**: `fetch`, and just as well `scheduled` and `queue`. Outside one each call of the storage is refused (`NO_REQUEST_CONNECTION` on the
  standard error). There is no hidden connection to fall back to.
- **Requests in one isolate never meet on a connection.** A scope inside a scope is the same request and shares its connections.
- **The connections open when a statement needs them** and close when the function has settled, also when it threw. What it left running is waited for, up to `closeWaitMs` (5000); then the
  connections are cut. With `waitUntil` the answer does not wait for any of it. A response body that reads the database while it streams is not covered: read first.
- **If closing them fails**, the caller still gets the answer of the function, or its error. The standard error has one line, `"code":"storage.close_failed"`, with the class of the error and not its text.
- **Await every command.** One that nobody awaits is finished if it has reached the storage before the handler ends. If it gets there later, it is refused: its answer is `gate.execution_failed`, and the standard error says `"errorCode":"NO_REQUEST_CONNECTION"`. Work that is to go on
  after the answer gets a scope of its own, which the platform keeps alive: `ctx.waitUntil(storage.withRequestConnection({ url, jwtSecret }, () => executeCommand(…)))`.
- **A request opens at most 3 connections**, `options: { max }` to change it. One is for a command, one for the record of a refusal beside it, one for reads. With 1, a refusal inside a running
  command is not recorded. Workers allows a request six open connections in all.
- The kernel's tables are looked at once per isolate and database, not in each request. Tables that were missing are looked for again.
- **`options: { fetch_types: false }` is for apps without arrays only.** It saves the query with which the driver asks each new connection for the array types. Without them every statement that takes an array as a parameter
  fails (`22P02`, `malformed array literal`), and array columns arrive as text (`{a,b}`). It has to hold for your projection rules too: otherwise ordinary commands may work, and `rebuildProjections()` fails at the first rule that writes an array.
- All other options are those of `postgresStorage`. `url` and `jwtSecret` may also be given to `requestPostgresStorage`, where the platform has them at the start.
- The Worker needs the compatibility flag `nodejs_compat`: which request is running is known through `node:async_hooks`.
- **Tools and scripts work outside a request.** `db:status` and `check:ledger` open a scope by themselves (`storage.withConnection`): nothing to set where the storage was given its `url`, else one line,
  `"databaseUrlEnv"` ([README](https://unpkg.com/@sudoke/dev-checks/README.md#an-app-with-a-connection-per-request)). A script of yours wraps its work in `withRequestConnection`.

This repository tests it on Node with a real Postgres. An app has run it in the local Workers runtime as well: eight requests at once, each on a connection of its own, and the refusals `gate.direct_write` and `gate.idle_limit`. Neither was
behind the real Hyperdrive.

## Rights of a role that owns nothing

An app with `ensureSchema: false` may connect with a role that owns no tables. It needs `USAGE` on the schema, and on its tables:

| Table | Always | For |
|---|---|---|
| `events` | `SELECT`, `INSERT` | `UPDATE` to [erase content](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content) |
| `idempotency` | `SELECT`, `INSERT` | `UPDATE` to erase content · `DELETE` to [remove old results](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#5-deleting-old-stored-results) |
| `attempts` | `SELECT`, `INSERT` | `DELETE` for `pruneAttempts` · `UPDATE` to erase content |
| `delegations` | `SELECT` | `INSERT` and `UPDATE` for the rules that fill it |
| every table of `initTables`, `delegations` included | what its rules do | `DELETE` for a rebuild |

Those of `@sudoke/identity`: [its README](https://unpkg.com/@sudoke/identity/README.md#tables-without-ddl-at-run-time). A right that is missing shows as `gate.execution_failed` with the `errorCode` `42501` on the standard error.

## What to know

- **One writer at a time, across all processes.** Every command and replay passes one advisory
  lock, so a reader following the sequence never misses a row. Reads never wait.
  A writer waits for its turn up to `writeWaitMs`.
- **A command may not idle in its turn.** The adapter sets `idle_in_transaction_session_timeout` to `idleLimitMs` inside each write transaction, and for that alone: a pooled
  connection does not carry it further. Past it the server ends the transaction with its session, the next writer has the turn at once, and the pool opens a new connection. The hook that waited runs on, but
  what it still asks of the database is refused. For rebuilds the adapter sets no limit.
  [What it means for a command](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#a-command-that-waits-too-long-is-ended).
- **It never loosens a stricter setting.** If `idle_in_transaction_session_timeout` is set for the server, the database, the role or the connection (`options.connection`), the smaller of the two ends a command, and the caller gets `gate.idle_limit` either way. (A command that
  was ended by the server's has a `laneMs` far below `idleLimitMs` in its attempt.) With `idleLimitMs: 0` the server's applies as it is. So it does to rebuilds and read snapshots: they fail with `STORAGE_SESSION_IDLE_LIMIT`, and the message says where to raise it. What the option means therefore depends on the server.
- **A connection that is lost** (a restart, a failover) fails the statement or the transaction that was running on it, with the driver's code, and nothing else: the process stays up, and the next request gets a connection that works.
- **A refusal does not wait for writes.** Refusals, dry runs and redeliveries are recorded in the table `attempts`, on a connection
  of their own. **With `max: 1` this does not hold**: a running command of the same process has the only connection, and the record is given up after
  `auditWaitMs`, with a line on the standard error. Give the pool two connections where such records matter.
- **Poolers**: keep `prepare: false` behind a transaction pooler (Supavisor, PgBouncer). On serverless
  platforms set `options: { max: 1 }`.
  - **Named prepared statements behind a transaction pooler hang, and answer wrongly.** Measured with postgres.js 3.4.9 through Supavisor 2.10.6 in transaction mode, with `prepare: true` and statements written as
    tagged templates (``sql`…` ``): of 20 statements sent at once on 5 connections, 1 or 4 never finished, in every one of 20 runs, and other statements were answered with **the rows of a different statement**. On 2 connections, 8 statements
    were enough. The same statements with `prepare: false`, in session mode, or straight to Postgres all finished with the right answers.
  - The adapter is not concerned: it has sent every statement unprepared (`unsafe()`, `prepare: false`) since its first version. Do not turn `prepare` on in the `options` you pass to it, and **give a postgres.js client that your app opens beside it the same
    setting**: that client is where this happens.
  - What we could not reproduce: one app, with a connection service of its platform between itself and the pooler, saw statements hang through the adapter as well. A statement without parameters was followed on the same connection by one with
    parameters, and neither finished. Against Supavisor 2.10.6 without that layer every statement of the adapter finished. That app avoids it by letting no more statements be in flight than the pool has connections, with a queue in front of the storage, so
    that the driver never sends a statement on a connection that is busy.
- **The database may start later than the app.** Requests fail until it answers; then the same process works.
  Processes that start at once take turns, also on an empty database.
- `db.prepare(…).get()` answers `null` when there is no row. Placeholders are `?`, as on SQLite. The `jsonb`
  operators with a question mark are written as functions: `jsonb_exists(doc, ?)`.
- **Gaps in the ledger's sequence are normal.** A command that was refused after it had appended events has used up their numbers.
- Statements outside a command use the connection's search path. Qualify names.
- `await storage.close()` when a script or test ends.
- The kernel's [table check](https://unpkg.com/@sudoke/kernel/docs/reference.md#6-projections-and-replay) works on this
  engine: it reads Postgres' row counts of the running transaction before and after your code. It needs `track_counts`,
  which is on by default. An observed statement outside a transaction gets one of its own. Which tables were read it cannot
  tell. Without the check, none of these statements run.
- [Erasing content](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content) from recorded rows is supported. Postgres keeps the old rows until a vacuum, and longer in
  log archives and replicas.
- Before a [rebuild](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#4-rebuilding-the-read-tables) the kernel asks the
  catalog for foreign keys that would delete or blank rows of other tables, and refuses it if there are any. Keys to
  partitions and to inheriting tables count.

Backup, index builds on large ledgers and cleaning up: the kernel's
[operations guide](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md).

The kernel is a peer dependency: an app has exactly one. npm refuses a new installation whose versions do not match; in an app that is installed already it may only warn (`ERESOLVE overriding peer dependency`)
and go on. The app then stops when it starts, and says which package to raise.

**Upgrading:** all `@sudoke` packages move in one step. [Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md) lists what each version asks of an app.

## Tests

```bash
PG_TEST_URL=postgres://postgres@127.0.0.1:<port>/sudoke_kernel_test npm test -w @sudoke/infra-postgres
```

The suites create and drop schemas. They refuse a database whose name does not contain `test`, unless
`PG_TEST_ALLOW_DATABASE` names it. Without `PG_TEST_URL` they are skipped; under CI they fail.

## License

[Apache-2.0](https://unpkg.com/@sudoke/infra-postgres/LICENSE)
