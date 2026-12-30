# @sudoke/dev-checks

Development tools for apps built on [`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel). No
dependencies. Every command runs from the **app root**.

| Command | What it does | Kernel |
|---|---|---|
| `check-app.mjs` | assembles the app and reports what the kernel refuses or remarks on, and whether one kernel and one zod are installed | 0.15 or later |
| `check-ledger.mjs` | runs the kernel's checks over a whole ledger, **on a copy**, and shows which commands held the write lane longest | 0.15 or later |
| `db-status.mjs` | is the database ready for this version, and if not, which statements make it so | 0.15 or later |
| `collect-lines.mjs` | runs a test of yours and fails when the kernel had to refuse a write of a hook meanwhile | any version; the lines come from 0.15 on |
| `check-domain.mjs` | finds SQL on the kernel's tables in the domain code; for apps with the guide's folder layout, checks that too | any version |
| `check-ui.mjs` | checks the screen conventions | any version |
| `catalog-dump.mjs` | writes everything an app registered as one JSON file | 0.11.1 or later |
| `catalog-view.mjs` | bundles the JSON of one or more apps into a one-file HTML viewer | 0.11.1 or later |

```bash
npm install -D @sudoke/dev-checks
```

Add the scripts to the app's `package.json`:

```jsonc
"scripts": {
  "check:app": "node node_modules/@sudoke/dev-checks/check-app.mjs",
  "check:ledger": "node node_modules/@sudoke/dev-checks/check-ledger.mjs",
  "db:status": "node node_modules/@sudoke/dev-checks/db-status.mjs",
  "collect:lines": "node node_modules/@sudoke/dev-checks/collect-lines.mjs -- npm run smoke",
  "check:domain": "node node_modules/@sudoke/dev-checks/check-domain.mjs",
  "check:ui": "node node_modules/@sudoke/dev-checks/check-ui.mjs",
  "catalog:dump": "node node_modules/@sudoke/dev-checks/catalog-dump.mjs --out catalog.json",
  "catalog:view": "node node_modules/@sudoke/dev-checks/catalog-view.mjs catalog.json --out catalog.html"
}
```

**Which one when.** In every change: `check:app`, `check:domain`, `collect:lines`. Before a deployment: `db:status`. Before a
release that changes events or projection rules, and before content is erased for good: `check:ledger` on a restored backup. For an upgrade of the kernel: `db:status` first, then `check:ledger`, both on the copy.

## Settings

The tools that assemble the app read a `"sudoke"` entry in its `package.json`. Only `dataDirEnv` has to be there, and only for the tools that run on throwaway data:

```jsonc
"sudoke": {
  "dataDirEnv": "APP_DATA_DIR",           // the variable your app reads its data folder from, or false: this app keeps no files
  "assemble": "src/assemble.ts",          // the assembly module (this is the default)
  "assembleExport": "assembleApp",        // the assembly function (this is the default)
  "env": { "APP_MODE": "dev" },           // variables the assembly cannot do without, for the runs on throwaway data
  "acceptDiagnostics": { "assembly.secret_name_in_event": ["user.registered"] }, // check:app: findings that are known and right
  "databaseUrlEnv": "APP_DATABASE_URL",   // db:status, check:ledger: for a storage that is given its address by each request
  "scope": "src/request.ts#inRequest",    // db:status, check:ledger: for an app with a request scope of its own
  "ignoreColumns": { "items": ["created_at"] }, // check:ledger: columns the database fills by itself
  "domainFolders": ["src/domain"],        // check:domain: where the domain code is (this is the default)
  "layoutChecks": true                    // check:domain: also check the folder layout (off unless you say so)
}
```

**An app without a data folder**, because its data is in Postgres for example, says `"dataDirEnv": false`. Do not make up a name. The tools ask, because an app that has a folder and is not given another one
would write to the real one during a check. Nothing they can look at beforehand answers the question: an app on Postgres may have SQLite installed for its tests, and one without SQLite may keep uploads. If an app
says `false` and then opens a file of `@sudoke/infra-sqlite`, the tool stops with exit code 2 (`catalog:dump`: 1) and names the file.

**In an npm workspace** the tools run in the folder of the app, the one whose `package.json` has the `"sudoke"` entry, and the package is often installed further up. Then `node_modules/@sudoke/dev-checks` is not there, and Node says `Cannot find module`.
Write the way to it: `"check:app": "node ../../node_modules/@sudoke/dev-checks/check-app.mjs"` for an app two folders below the root. `npm ls @sudoke/dev-checks --parseable`, in the folder of the app, prints where it is.

The assembly function registers the storage and ends by calling `sealRegistries()`. **Importing** the assembly module must not start a server
or insert seed data. Move such code to `server.ts` or `seed.ts`.

| Runs the assembly | Data | Environment |
|---|---|---|
| `check:app`, `catalog:dump` | a temporary folder, deleted afterwards | an allowlist (`PATH`, `HOME`, the temp folder, language, time zone) and `env` above. Database addresses and secrets of your shell are not passed on |
| `check:ledger`, `db:status` | **the app's own**: what the environment you start them in names | all of it. `env` above is left out |

The flags `--app <folder>`, `--assemble <file>`, `--export <name>`, `--data-dir-env <name>`, `--database-url-env <name>`, `--scope <file>#<name>` and `--env KEY=VALUE` (repeatable) win over the entry.

### An app with a connection per request

`db:status` and `check:ledger` read the app's database, and an app for Cloudflare Workers has a connection only while a request runs. So they do their work inside such a scope:

| The app is assembled with | Set |
|---|---|
| a storage with a connection of its own (`postgresStorage`, `sqliteStorage`) | nothing |
| `requestPostgresStorage({ url, … })` | nothing: it opens the scope itself |
| `requestPostgresStorage({ … })`, with the address in each request | `"databaseUrlEnv"`: the **name** of the variable that holds the connection string in the shell you start the tool in. It is handed to the storage and never shown |
| a forwarding port of the app's own | `"scope"`: a module of the app and, after `#`, the function it exports (without a name: its default export) |

```ts
// src/request.ts — the function the app has already, or this one line around it
export const inRequest = (work: () => Promise<unknown>) => withRequestDatabase(process.env.APP_DATABASE_URL!, work)
```

- The function gets the work, calls it where the app has its connection, and waits for it. It is called after the assembly. `scope` wins over everything else.
- Instead of `"scope"` the port may have the member [`withConnection`](https://unpkg.com/@sudoke/kernel/docs/storage-port.md#a-connection-only-inside-a-request). Then nothing has to be set in any app that uses it.
- `check:app` and `catalog:dump` ask nothing of a database, so they need neither. The assembly itself runs outside the scope, as it does on the platform.

## check:app

Whatever the folders and files of an app are called, what counts is what it registers. So this assembles the app, on throwaway data, and asks the kernel.

| Finds | |
|---|---|
| the assembly does not boot | **fails**, with the refusal of the seal in full: event types without a projection rule, tables and rules that do not agree, missing translations, contracts the kernel cannot read, secrets in events |
| more than one installed copy of `@sudoke/kernel` | **fails**. What is registered in one the other does not know |
| a `@sudoke` package beside a kernel or a zod it does not fit | **fails** |
| what the kernel accepts and finds worth saying ([list](https://unpkg.com/@sudoke/kernel/docs/reference.md#1-assembly)) | warns |
| more than one copy of zod around the kernel (that of the app, of its own packages, of a `@sudoke` package) | warns: descriptions of fields get lost on their way to MCP tools. A copy that only a build tool uses does not count |

- `--strict` makes warnings fail. To keep it on, accept what is known and right in `acceptDiagnostics`: by code, with the names the finding is about, so that a new
  one shows up. `true` instead of the list accepts all of a code.
- **It shows the app's own error text.** When the assembly does not boot, the message is printed as the app wrote it, with whatever values the app put into it. The tool passes on no secret of your shell, but one from `"env"` or from a file can be in such a text: think of that where the output of a
  pipeline is public.
- Exit code 0: nothing to fail on. 1: findings. 2: the tool could not do its work, such as a missing setting or a kernel before 0.15.
- The full list of what is registered is in [`catalog:dump`](#catalog-viewer-what-has-been-built-in-this-app).

## check:ledger

Tests hold the cases somebody thought of. A ledger holds the others. This assembles the app on a real one and runs the kernel's own checks over all of it.

```bash
APP_DATABASE_URL=postgres://localhost/restored_backup npm run check:ledger -- --on-a-copy
```

**Never on the live database.** It replays the whole ledger several times and holds the write lane while it does, so every other write waits or is refused. What it
replays is rolled back, but what the app writes when it boots (schema steps, seeds) is not. Therefore it does nothing without `--on-a-copy`, and tells which engine,
database and schema it is on before it begins.

**If it did run on a database that is no copy**, its rows are as they were, but **sequences have moved on**: the serial and identity columns of your read tables gave out numbers for the rows that were rolled back, once per rebuild, and Postgres never takes them back. The kernel's
sequences are not touched. What the boot wrote stays.

**To break it off, end its child process as well.** The app runs in a process of its own. Ctrl-C in a terminal ends both, and so does `timeout 600 npm run check:ledger -- --on-a-copy`. A `kill` of the parent alone leaves the child, which goes on to its end with the
write lane in its hand, so that every write to that database is `gate.busy` meanwhile. A pipeline should end the whole process group (`kill -- -<group id>`).

| Check | Finds |
|---|---|
| event translations (`verifyEventTranslations`) | older events that do not fit the present contract once they are translated |
| declared tables (`verifyProjectionTables`) | rules that write a table they do not declare, and events a rule cannot replay |
| table groups (`verifyTableGroups`) | tables that come out differently when a group is rebuilt alone, because a rule reads or writes a table it does not declare. The preserved tables that rules write are compared as well |
| time in the write lane | nothing to fail on: the commands that held it longest, with `max`, `p95` and `count`, from the records of successes and refusals (`laneMs`). Batches and undos stand under those names. `--top <n>`, 10 by default |

- **All columns are compared** for the table groups. One that the database fills by itself (a serial number, a default time, a random id) is another one after each rebuild and shows up as a
  difference: name it in `ignoreColumns`. That takes tables of `initTables` and `preservedTables`.
- `--json` puts the whole answer on the standard output. What it is doing, and what the app prints, is on the standard error either way.
- Exit code 0: nothing found. 1: findings, or a check that ended with an error. 2: nothing was checked — no `--on-a-copy`, the app did not assemble, no answer from the database, or **a ledger without an event**.
- **An empty ledger is not "all fine".** The report says "nothing to check" and ends with ⚠️ and exit code 2 (`--json`: `"empty": true`, `"ok": false`). In a database that has just been set up that is no defect, and there is no need to run this there. Otherwise it is
  the wrong database, or a backup that was not restored. A foreign key that forbids a rebuild is found without events too, and is exit code 1.
- It compares rebuilds with each other, not with the tables as they are. For that, rebuild on the copy and compare with the original
  ([operations guide](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#4-rebuilding-the-read-tables)).

## db:status

The database comes first, the code after it. This tells whether the first step is done, with the **new** code and the environment of the deployment:

```bash
npm run --silent db:status                  # the report on the standard error, the statements on the standard output
npm run db:status -- --out migrations/0042_kernel.sql
```

It names the engine, the database (never user or password), the schema, the generation found and needed, and what is missing. When something is, it prints the statements
for **your** schema name: the kernel's, and those of `@sudoke/identity` where that is installed. They are safe to repeat, and the version before runs on the result.

- **It writes nothing to the database**, so it may ask the live one. `@sudoke/infra-postgres` and `@sudoke/infra-sqlite` (0.12 or later) are opened to look only: they create nothing, take no lock, and the
  database itself refuses every write that goes through them. The app's assembly usually ends at its first write, which is expected and not shown. What the app does
  over a connection of its own while it assembles, a migration tool for example, is not held back.
- **It looks at little, on purpose**: whether the kernel's four tables are there by name, and at the generation noted on `events`; for `@sudoke/identity` whether its two tables have their columns. It does **not** look at the types of columns, at indexes, at the rights of the
  role the app connects with, at row-level security, or at any table of your own. "Ready" says that the schema step was taken, not that every statement will succeed.
- On SQLite there is nothing to apply: the engine brings the file up to date when the app opens it, and the report says so.
- Exit code 0: ready. 1: not ready. 2: it could not tell — the app registered no storage, the database did not answer, the engine has no
  [`schemaStatus`](https://unpkg.com/@sudoke/kernel/docs/storage-port.md#telling-how-the-store-is). `--json` puts everything on the standard output.

## collect:lines

A hook must not write; the kernel refuses it (`gate.direct_write`). A hook that catches the refusal goes on without its write, the test passes, and one JSON line on the
standard error is the only sign. This runs a command of yours, a smoke or an integration test, and looks for such lines:

```bash
npm run collect:lines        # node node_modules/@sudoke/dev-checks/collect-lines.mjs -- npm run smoke
```

The output of the command goes through untouched. The summary comes at the end, on the standard error: one line per code, with the command or query that was running and the place in the
code.

| Fails the run | Only reported |
|---|---|
| `gate.direct_write` · `query.scope_violation` · `row_check.no_target` · `identity.role_not_registered` · `refusal_observer.failed` | everything else: `error.unclassified`, `audit.write_failed`, `gate.storage_not_prepared`, `refusal_observer.timed_out`, `assembly.*` |
| defects in the app's code that whoever calls it cannot tell from the answer | the request itself came back as failed, or it is the state of the storage, or [`check:app`](#checkapp) judges it |

- `row_check.no_target` can be a false alarm where rows without a target are right, such as a history that mixes records of a store and of an account: [what to do](https://unpkg.com/@sudoke/kernel/docs/reference.md#5-reads).

- `--fail-on <code>` adds a code, `--allow <code>` takes one out; both can be repeated. `--out <file>` writes the findings as JSON.
- A command that fails keeps **its own exit code**. 1: the command succeeded, and defects were found. 2: the command could not be run, or a wrong argument. 3: no line at all, with `--require-lines`.
- **No line is no all-clear.** `0 kernel lines seen` ends with ⚠️ and exit code 0: a run without a defect looks like that, and so does one whose lines never came here. To be sure of the path, run it once with **`--require-lines`** on something that makes a line, such as a hook that writes
  through `db` on purpose. What it misses:
  - a test reporter that prints the standard error of a test as escaped JSON (`"{\"code\":…"`), or leaves it out;
  - a process that writes its standard error to a file, such as a server the test starts in the background;
  - an app that runs somewhere else and is only called from here. Look into its log there.
- It finds what the test runs through. A hook no test reaches stays unseen.
- The command writes into a pipe, so many tools leave out their colors. `FORCE_COLOR=1` brings them back.

---

## check:domain

Reads the domain code as text and never starts the app, so it is fast. It cannot tell what is really registered: that is [`check:app`](#checkapp).

**For every app: the domain does not touch the tables the kernel owns.** `events`, `idempotency` and `attempts` are read through kernel functions (`readDomainEvent`, `readAttempts` …), and only the kernel
writes them. It looks into `src/domain`, or into the `domainFolders` you name.

- If a table is not the kernel's but **your app's own table of the same name in another schema**, write
  `check:domain-allow` and the reason in a comment on that line or the line above.
- Finding no source file at all is a failure.

**For apps that keep the folder layout of the [domain development guide](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md)**, and say so with `"layoutChecks": true` (or `--layout`):

| Check | Why |
|---|---|
| every event type has a history summary, `case 'type':`, in the default surface (`surface/main/src`) | without it the screen shows the bare event type |
| a command lives in `commands/<object>/<verb>.ts`, and the path matches its name | the name is enough to find the file |
| the command file is imported by `commands/index.ts` | without it the command does not exist |
| the command has a line in both the input and the output map of `command-input-map.ts` | the surface takes its types from there |

- **Up to 0.4 these ran in every app.** Now they are off, and the check says so once per run, until the entry says `true` or `false`. The entry is read from the `package.json` of the folder the check runs in. Where there is none, because the code is in a folder below, use `--layout`.
- That every event type has a projection rule is no longer checked in the text. The seal refuses such an app, and `check:app` shows it without a deployment.
- Quote style, indentation and folder depth do not matter. Commented-out code counts as absent.
- **Reading nothing is a failure.** The check does not pass when it found no command or no event contract.
- Several commands in one file are only reported, with `⚠️`. With `--strict` they fail too.

## check:ui

Checks the screens against the
[surface development guide](https://unpkg.com/@sudoke/kernel/docs/surface-development-guide.md). Run from the
app root it reads `surface/main/src`; run inside a surface package it reads `src`. `components/ui` is skipped.

- Fails: raw `<button>` and `<select>`, `style="…"`, hex colors, font tokens of your own.
- Debt, reported only (fails with `--strict`): raw `<table>`.
- Where an exception is really needed, write `check:ui-allow: reason` on that line.

---

## Catalog viewer: what has been built in this app

See an app's commands, queries, events, undo policies, error codes, state transitions and tables **on one page**, or
several apps side by side. The resulting `catalog.html` is a single file: it opens without a server or a
login and sends no requests, so you can share or archive it as it is.

### 1. Set up, once

Add the `"sudoke"` entry with `dataDirEnv` to the app's `package.json` ([settings](#settings)): the name of the variable, or `false` for an app that keeps no files. Without it the tool stops instead of guessing, because an
app that has a data folder would write to the real one.

### 2. Look

```bash
npm run catalog:dump        # → catalog.json   (✅ catalog:dump — my-app (commands: N · queries: N · events: N))
npm run catalog:view        # → catalog.html   (open it in a browser)
```

The same code always gives the same `catalog.json`, byte for byte. Commit it, and a pull request shows in its
diff what was added or changed.

To put several apps on one page, pass the JSON of each, or give the app folders with `--app` (which dumps them
on the spot):

```bash
node node_modules/@sudoke/dev-checks/catalog-view.mjs ../app-a/catalog.json ../app-b/catalog.json --out all-apps.html
```

```bash
node node_modules/@sudoke/dev-checks/catalog-view.mjs --app ../app-a --app ../app-b --out all-apps.html
```

An app that cannot be read is shown as "unreadable" with the reason. The others are shown as usual.

### 3. Reading the page

- **Left**: the apps, with their versions and the number of commands, queries and events.
- **Overview**: one card per domain. A domain is the first segment of a name (`client.setRegion` → `client`).
- **Tabs**: commands, queries, events, error codes, state transitions, tables, findings. Click a row for its details.
  - A command: input fields (type, required, description), roles, scope, output, the errors it can raise, state
    transitions, an example.
  - An event: its fields and schema version, and its undo policy — a link to the compensation command when it
    can be undone, the reason when it cannot. Also the tables its projection rule writes and reads, and from which older versions it is translated.
  - A query: its scope, beside parameters, roles and output.
  - A table: whether it is rebuilt from the ledger, only kept, or outside the ledger, with the reason; the rules that write and read it; the tables it is
    rebuilt together with, and the preserved tables that the same rebuild writes to again.
  - A finding: what the kernel remarks on about the assembly, and where (`assemblyDiagnostics`, kernel 0.15 or later).
- **Search** covers the names and descriptions of all apps.
- `#app/tab/name` in the address bar points at one item. Share the link, and the same item opens.

### 4. It never touches production data

- The assembly runs in a **child process** with a **temporary data folder** and without the environment of your shell ([settings](#settings)). Pass what the assembly really
  needs through `"sudoke".env` or `--env KEY=VALUE`, and never a production address.
- The listing is not filtered by role. It is a development tool: do not serve it from your app.

### 5. Options

| `catalog-dump.mjs` | |
|---|---|
| `--out <file>` | the output file (default `catalog.json`) |
| `--app <folder>` | the app root (default: the current folder) |
| `--data-dir-env` · `--assemble` · `--export` · `--env` | see [settings](#settings) |

`catalog-view.mjs` takes `<catalog.json …>`, `--app <folder>` (repeatable) and `--out <file>` (default
`catalog.html`). When not one app could be read it exits with code 1, and still writes the viewer file with the
reasons.

### 6. Common errors

| Message | Cause | Fix |
|---|---|---|
| `name the environment variable that sets the data folder` | `dataDirEnv` is not set | `"sudoke": { "dataDirEnv": "…" }`, or `false` for an app that keeps no files |
| `Cannot find module …/node_modules/@sudoke/dev-checks/…` | the app is in a workspace, and the package is installed further up | [write the way to it](#settings) |
| `… has no buildCatalogInventory` | the kernel is older than 0.11.1 | [upgrade](https://unpkg.com/@sudoke/kernel/docs/upgrading.md) |
| `no assembly module` / `no assembly function … Exports: …` | the file or function is not named like the default | set `"assemble"` or `"assembleExport"` |
| `the assembly is not sealed` | the named function does not get as far as `sealRegistries()` | name the function that does the whole assembly |
| `the assembly failed … <original error>` | an exception during the assembly, usually a missing environment variable | read the original error, add the variable with `"env"` or `--env` |
| `@sudoke/kernel was not found` | not the app root, or nothing is installed yet | run `npm ci` in the app root, then try again |

## License

[Apache-2.0](https://unpkg.com/@sudoke/dev-checks/LICENSE)
