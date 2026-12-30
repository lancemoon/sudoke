# @sudoke/infra-sqlite

SQLite behind the storage port of [`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel): one file, no server.
It is the right start for most apps, and the engine the kernel's own tests run on.

```bash
npm install @sudoke/kernel @sudoke/infra-sqlite zod
```

```ts
import { registerStorage } from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'

registerStorage(sqliteStorage({ dataDir: process.env.APP_DATA_DIR, jwtSecret: process.env.APP_JWT_SECRET }))
```

It needs Node 22.13 or newer (`node:sqlite`). There is no native module to build.

| Option | Default | |
|---|---|---|
| `dataDir` | `./data` | the folder for the database, created when missing |
| `fileName` | `sudoke.sqlite` | the database file |
| `jwtSecret` | — | the server's secret: it keys the stored hashes of requests and undo plans. Without it, or with an empty one, a secret is generated once and kept in `secret.key`, readable by its owner only |
| `writeWaitMs` | `5000` | how long a write waits for its turn. Then the caller gets `gate.busy` ("retry") and nothing was run |
| `auditWaitMs` | `1000` | how long the record of a refusal, a dry run or a resend waits. Then it is given up with a line on the standard error |
| `idleLimitMs` | `30000` | how long a command may have its turn without asking anything of the database, such as a hook that waits for another service. Then it is rolled back and the caller gets `gate.idle_limit` ("stop"). Counted from one statement to the next. 1000 at least; `0`: no limit |

Accounts and login are not part of the engine: see [`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity),
which signs its tokens with a secret the app hands over. Pass the same environment variable to both.

## What to know

**Writing and waiting**

- **One writer at a time.** Commands take the write lock at the start. Requests of one process wait in a queue, other
  processes for the file, up to `writeWaitMs` for both together.
- **Reads wait for a running command** of the same process. If that hurts (long commands, many readers), use
  [`@sudoke/infra-postgres`](https://www.npmjs.com/package/@sudoke/infra-postgres). Your commands stay as they are; the
  SQL of projections and queries may need a look.
- **The answer to a refused request may wait behind a long write**, up to `auditWaitMs`: the refusal is recorded in the
  same file.
- **`idleLimitMs` does not free the line any sooner.** The hook of the command runs in this process, and nobody can stop
  it. Statements it issues past the limit are refused, and the command is rolled back when the hook has come back.
  Rebuilds are exempt.
  [What it means for a command](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#a-command-that-waits-too-long-is-ended).

**The file**

- Keep the data folder on a local disk. SQLite's write-ahead log does not work on network drives.
- Tables and indexes are created, and older files upgraded, when the file is opened. Existing rows are kept. Processes
  that open the same folder at once take turns, also the first time.
- A table of yours called `attempts` is not repaired: `sqliteStorage()` throws (`code: 'STORAGE_NOT_PREPARED'`) and
  changes nothing.
- `storage.schemaStatus()` tells which file it is.
  [`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) of `@sudoke/dev-checks` asks what an older file
  lacks, without opening it for writing.
- **A folder from before 0.10 keeps its file**, `pm.sqlite`. When a folder holds both names, the boot asks for
  `fileName`.
- A table `users` that a version up to 0.11 created is left as it is.
- [Erasing content](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content) from recorded rows is
  supported. SQLite keeps the old bytes in free pages and in the write-ahead log until `VACUUM` and
  `PRAGMA wal_checkpoint(TRUNCATE)`.
- Call `storage.close()` when a script or test ends.

**SQL**

- **No schemas.** Table names in the projector are bare names; `public.items` is refused at boot.
- `db.prepare(…).get()` answers `undefined` when there is no row.
- Foreign keys are enforced, unless the app switches `PRAGMA foreign_keys` off. So before a
  [rebuild](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#4-rebuilding-the-read-tables) the kernel asks for
  keys that would delete or blank rows of other tables, and refuses it if there are any.
- The kernel's [table check](https://unpkg.com/@sudoke/kernel/docs/reference.md#6-projections-and-replay) works on this
  engine. While it observes, every table has temporary triggers, which are never part of the file. It does not see
  virtual tables (FTS5), tables of an attached database, a table created and written in one `exec`, and writes of
  another connection.

Backup, restore and cleaning up: the kernel's
[operations guide](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md).

**Upgrading:** all `@sudoke` packages move in one step. [Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md)
lists what each version asks of an app. The kernel is a peer dependency, and an app has exactly one. npm refuses a new
installation whose versions do not match. In an app that is installed already it may only warn
(`ERESOLVE overriding peer dependency`) and go on; the app then stops when it starts, and says which package to raise.

## License

[Apache-2.0](https://unpkg.com/@sudoke/infra-sqlite/LICENSE)
