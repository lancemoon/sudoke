# @sudoke/infra-sqlite

SQLite behind the storage port of [`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel): one file,
no server. The right start for most apps, and the engine the kernel's own tests run on.

```bash
npm install @sudoke/kernel @sudoke/infra-sqlite zod
```

```ts
import { registerStorage } from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'

registerStorage(sqliteStorage({ dataDir: process.env.APP_DATA_DIR, jwtSecret: process.env.APP_JWT_SECRET }))
```

| Option | Default | |
|---|---|---|
| `dataDir` | `./data` | the folder for the database, created when missing |
| `fileName` | `sudoke.sqlite` | the database file |
| `jwtSecret` | — | the server's secret: it keys the stored hashes of requests and undo plans. Without it, one is generated once and kept in `secret.key`, readable by its owner only |
| `writeWaitMs` | `5000` | how long a write waits for its turn. Then the caller gets `gate.busy` ("retry") and nothing was run |
| `auditWaitMs` | `1000` | how long the record of a refusal, a dry run or a resend waits. Then it is given up with a line on the standard error |
| `idleLimitMs` | `30000` | how long a command may have its turn without asking anything of the database, such as a hook that waits for another service. Then it is rolled back and the caller gets `gate.idle_limit` ("stop"). Counted from one statement to the next. 1000 at least; `0`: no limit |

Accounts and login are not part of the engine: see [`@sudoke/identity`](https://www.npmjs.com/package/@sudoke/identity), which signs its tokens with a
secret the app hands over. Pass the same environment variable to both. Up to 0.11 the engine created a table `users`; it is left as it is.

Needs Node 22.13 or newer (`node:sqlite`). There is no native module to build.

## What to know

- **A folder from before 0.10 keeps its file.** The default name was `pm.sqlite` then. Such a file is opened as
  before; nothing is renamed. When a folder holds both names, the boot asks for `fileName`.
- **One writer at a time.** Commands take the write lock at the start. Requests of one process wait in a
  queue, other processes for the file — up to `writeWaitMs`, both together.
- **A command that idles in its turn for longer than `idleLimitMs` is not kept, but the line is not free any sooner.** Its hook runs in this process, and nobody can stop it: the command is rolled back when the hook
  has come back, and statements it issues before that are refused. Rebuilds are exempt.
  [What it means for a command](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#a-command-that-waits-too-long-is-ended).
- **So the answer to a refused request may wait behind a long write**, up to `auditWaitMs`: the refusal is recorded in the same file.
- **Reads wait for a running command** of the same process. If that hurts — long commands, many readers — use
  [`@sudoke/infra-postgres`](https://www.npmjs.com/package/@sudoke/infra-postgres). Your commands stay as they
  are; the SQL of projections and queries may need a look.
- **No schemas.** Table names in the projector are bare names; `public.items` is refused at boot.
- `db.prepare(…).get()` answers `undefined` when there is no row.
- `storage.close()` when a script or test ends.
- The kernel's [table check](https://unpkg.com/@sudoke/kernel/docs/reference.md#6-projections-and-replay) works on this
  engine: while it observes, every table has temporary triggers, which are never part of the file. It does not see virtual
  tables (FTS5), tables of an attached database, a table created and written in one `exec`, and writes of another connection. Without the check there are no triggers.
- [Erasing content](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content) from recorded rows is supported. SQLite keeps the old
  bytes in free pages and in the write-ahead log until `VACUUM` and `PRAGMA wal_checkpoint(TRUNCATE)`.
- Foreign keys are enforced, unless the app switches `PRAGMA foreign_keys` off. So before a
  [rebuild](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#4-rebuilding-the-read-tables) the kernel asks for keys that
  would delete or blank rows of other tables, and refuses it if there are any.
- Keep the data folder on a local disk. SQLite's write-ahead log does not work on network drives.
- Tables and indexes are created, and older files upgraded, when the file is opened. Existing rows are kept.
  Processes that open the same folder at once take turns, also the first time. The one thing it does not repair is a table of yours
  called `attempts`: `sqliteStorage()` then throws (`code: 'STORAGE_NOT_PREPARED'`) and changes nothing.
  `storage.schemaStatus()` tells which file it is; [`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) of `@sudoke/dev-checks` asks what an
  older file lacks, without opening it for writing.

Backup, restore and cleaning up: the kernel's
[operations guide](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md).

The kernel is a peer dependency: an app has exactly one. npm refuses a new installation whose versions do not match; in an app that is installed already it may only warn (`ERESOLVE overriding peer dependency`)
and go on. The app then stops when it starts, and says which package to raise.

**Upgrading:** all `@sudoke` packages move in one step. [Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md) lists what each version asks of an app.

## License

[Apache-2.0](https://unpkg.com/@sudoke/infra-sqlite/LICENSE)
