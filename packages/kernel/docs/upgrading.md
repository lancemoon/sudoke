# Upgrading — start here

For an app on an older `@sudoke/kernel`, and for the agent that upgrades it: find your version, do what
[section 2](#2-what-your-version-has-to-do) says, verify. To hand the whole job to a coding agent, give it
[the brief in section 5](#5-handing-it-to-an-agent). What each version changed is in the
[list of changes](kernel-upgrade-guide.md).

**Is this the newest copy?** This page ends at the version it ships with, so the copy in `node_modules` knows nothing of
a later release. The newest one is always at <https://unpkg.com/@sudoke/kernel/docs/upgrading.md>.

## 1. Where are you, and where to

```bash
npm ls @sudoke/kernel @sudoke/infra-sqlite @sudoke/infra-postgres @sudoke/identity @sudoke/mcp @sudoke/dev-checks zod
npm outdated   # the column Latest shows what is out
```

Nothing else tells an app that a version is out. If `Latest` is outside the range in the table, you are reading an old
copy of this page.

| Package | Go to | |
|---|---|---|
| `@sudoke/kernel` | `^0.16.0` | |
| `@sudoke/infra-sqlite` · `@sudoke/infra-postgres` | `^0.13.0` | in the same step as the kernel |
| `@sudoke/identity` | `^0.2.0` | for apps that keep their own accounts. It moves with the kernel |
| `@sudoke/mcp` | `^0.2.0` | for apps with an MCP server. It moves with the kernel |
| `@sudoke/dev-checks` | `^0.6.0` | a development dependency. Most of its tools need kernel 0.15 |
| `zod` | `^4.6.7` | what the kernel asks for, and `@sudoke/mcp` as a peer |

- **Run the newest patch.** A caret installs it: `^0.16.0` gives the latest 0.16.x. While the version is 0.x, a caret
  never crosses a minor, so an upgrade is always an edit of `package.json`.
- **Raise all packages together.** Each of the others is made for one minor version of the kernel. npm refuses a new
  installation that mixes them (`ERESOLVE`). **In an app that is installed already npm may only warn**
  (`ERESOLVE overriding peer dependency`), install the pair and end with exit code 0. pnpm by its settings, yarn and
  `--legacy-peer-deps` let it pass as well. The app then stops when it starts, and says which package to raise.
- **Check with `npm ls @sudoke/kernel`** after `npm install`. A pair that does not fit is `invalid` there, and the
  command fails. It must show **one** copy: with two, commands are registered in one kernel and storage in the other.

## 2. What your version has to do

| The app is on | To do |
|---|---|
| 0.15.x | Raise the packages, and rename `clientScoped` to `callerScoped` in every query. An app with a script `check:ui` removes it, or [keeps the file](kernel-upgrade-guide.md#0160--infra-0130--identity-020--mcp-020--dev-checks-060) in its own repository. An app whose `delegation.issue` answers an unmarked token marks it `secret(…)`. The database stays as it is, and no command revision moves |
| 0.14 or older | Raise the packages to section 1, and do every row of the [checklist up to 0.15](https://unpkg.com/@sudoke/kernel@0.15.1/docs/upgrading.md#2-checklist) from your version upward. Then the row above. **M** must be done, **O** is optional |

That checklist is the page of 0.15.1, kept at that address. It also covers
[going back to 0.14](https://unpkg.com/@sudoke/kernel@0.15.1/docs/upgrading.md#going-back-to-014). What matters most in
it:

- **The database first, the code later.** Without schema generation 3 every request is refused with
  `gate.storage_not_prepared`.
- **Every client is refused once per command** with `gate.contract_changed` and has to read the catalog again.
- **Login and MCP come from `@sudoke/identity` and `@sudoke/mcp`**, and an agent reads only what its delegation lists as
  `read:` entries.

## 3. Procedure

1. Work on a branch, and run the app's checks first. What fails before the upgrade is not its fault.
2. Raise the packages of section 1 together. One copy of the kernel.
3. Do what section 2 says until it compiles and boots.
4. Run every check on a **temporary database and a free port**, never on production data. The tools are those of
   [`@sudoke/dev-checks`](https://unpkg.com/@sudoke/dev-checks/README.md).
5. Rehearse on a restored **copy** of production, in this order: ask `db:status` with the new code, apply what it
   prints, then run `check:ledger`, which needs the new tables. On Postgres that is also the boot against real data.
6. Compare the catalog. Run `catalog:dump` before and after ([how](domain-development-guide.md#11-checking-your-work));
   every command, query and event type should still be there. From 0.14 or older all revisions change once, so compare
   names, versions and counts.
7. Prepare the real database: ask `db:status` with the new code and the environment of the deployment, and apply what it
   prints. Then deploy the code, and watch the first writes.
8. Take the **O** rows as separate changes with their own tests.

**Trying a version before it is published:** in the kernel repository, `npm run try-in-app -- --app <your app>` installs
it without touching your `package.json` or the lock file, in an npm workspace for the root and all members at once.
`npm ci` in the app, at the root of the workspace, takes it back. Tools that decide by the lock file whether something
has changed do not notice it: run Turborepo with `--force`.

## 4. When something goes wrong

| Symptom | Cause | Do |
|---|---|---|
| `ERESOLVE … peer @sudoke/kernel`, or "… is made for @sudoke/kernel …" | the packages are not of one release | raise all of them to section 1 |
| "… does not provide an export named `login`" (or `identityFromToken`, `ensureUser`, `hashPassword`, `buildMcpServer` …); in TypeScript "has no exported member" | what the app imports left the kernel with 0.15 | import it from [`@sudoke/identity`](https://unpkg.com/@sudoke/identity/README.md) or [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md) |
| every request answers `gate.storage_not_prepared` | the schema step is missing | the line on the standard error, or `db:status`, says what to apply |
| a command answers `gate.idle_limit` | it waited in its turn for something else, usually an HTTP call in a hook, for longer than `idleLimitMs` or than a shorter limit of the Postgres server, database or role | [move the call in front of the command](operations-guide.md#a-command-that-waits-too-long-is-ended). A `laneMs` in its attempt that is far below `idleLimitMs` means that the limit was the server's |
| `NO_REQUEST_CONNECTION` as `errorCode` on the standard error, or "The storage was used outside a request" | code used `requestPostgresStorage` outside `withRequestConnection`: an entry of the runtime without a scope, or a command nobody awaited that came to the storage after its handler had finished | open a scope in that entry, await the command, or [keep the request open for it](https://unpkg.com/@sudoke/infra-postgres/README.md#a-connection-per-request) |
| `db:status` or `check:ledger` say that there is no connection, or that no request is running | the app has a connection only inside a request | [one line in `package.json`](https://unpkg.com/@sudoke/dev-checks/README.md#an-app-with-a-connection-per-request) |
| every write answers `gate.contract_changed`, again and again | a client keeps its old catalog, or a default differs from server to server | read the catalog again; [defaults](domain-development-guide.md#schemas) |
| an agent gets `query.delegation_denied` for everything it reads | its delegation has no `read:` entries | [add them](domain-development-guide.md#8-accounts-and-delegations) |
| an agent reads single records and gets `query.delegation_denied` for lists | its delegation is limited to targets, and the list query has `callerScoped: false` | [filter in the handler, then say `true`](domain-development-guide.md#5-queries) |
| an undo answers `ok`, and the value is not the one the preview showed | the compensation command looks for the latest record by itself | [give it the sequence](undo-scope-guide.md#the-record-it-undoes-by-its-sequence) |
| `check:ledger` stands still at "comparing the declared tables" | the app's storage port puts `tableActivity.observe` in a queue | [hand it on as it is](storage-port.md#a-wrapper-that-passes-every-call-through-something) |
| every write on the copy is `gate.busy` after `check:ledger` was broken off | only its parent process was ended, and the child holds the write lane | end the child as well ([how](https://unpkg.com/@sudoke/dev-checks/README.md#checkledger)) |
| "Rebuild refused — …" | a foreign key would delete or blank rows the rebuild does not fill | [change the key](operations-guide.md#4-rebuilding-the-read-tables) |
| "not registered" at boot although it is | two copies of the kernel | `npm ls @sudoke/kernel`, raise the packages that bring the second one |
| a check fails on `protocolVersion` | the test pins a value | read `PROTOCOL_VERSION` |
| "… must be true or false (received a string)" | a client sends `dryRun` as text | send a boolean |
| "requestKey must be a string" | a client sends a number | send a string, ideally a UUID |
| "sourceSeq must be a ledger sequence" | a route passes the sequence as text | `Number(…)` before the call |
| everybody is signed out while the database is down | a surface answers 401 to an exception of `identityFromToken` | answer 5xx |
| "Command input declares a reserved request option" | a field named like an option | rename it |
| "… is called twice" | two modules register the same thing | register it once, in the assembly |
| "every registered event type needs a projection rule" | an event without a rule | add the rule; empty if no table changes |

## 5. Handing it to an agent

Give this brief to a coding agent in the app's repository, as it is. The agent finds the versions and reads this page
itself.

```text
Upgrade this app to the newest @sudoke packages.

Read https://unpkg.com/@sudoke/kernel/docs/upgrading.md first, and follow it. The copy in
node_modules/@sudoke/kernel/docs/ ends at the version that is installed: use it only after raising the packages.

1. Work on a new branch. Run the app's own checks before changing anything (typecheck, tests, and check:domain,
   smoke where the app has them) and note what already fails. After raising the packages, add check:app
   and collect:lines of @sudoke/dev-checks and use them as you go.
2. Find the current versions with `npm ls @sudoke/kernel @sudoke/infra-sqlite @sudoke/infra-postgres
   @sudoke/identity @sudoke/mcp @sudoke/dev-checks`. Raise every @sudoke package the app uses in one step to
   the versions in section 1, and add the new ones the rows call for. `npm ls @sudoke/kernel` must show one copy.
3. Before the upgrade, dump the catalog (catalog:dump of @sudoke/dev-checks, or the app's own revision
   snapshot) to compare with afterwards.
4. Do what section 2 says for the current version. From 0.14 or older that is every M row of the checklist it links,
   from that version upward, in order. Search the code for each row
   instead of assuming it does not apply, and keep a note of where each one applied.
5. Compare the catalog: every command, query and event type must still be there, and command and query
   revisions must not move unless a row says so (from 0.14 or older all of them do, once: compare names and
   versions, and look at each contract you changed yourself). Refresh a stored revision baseline only after the
   differences are explained. Stop and report if a revision moved without a reason.
6. Verify on a temporary database and a free port only — never production data, never a shared or running
   server. On Postgres, if a copy of the real database is available: db:status, apply what it prints, then
   check:ledger --on-a-copy, in this order.
7. Take the O rows afterwards, one commit each, each with a test where behaviour changes.

Do not push, deploy or publish. Report: versions before and after; each M row as done (where) or not
applicable (why); the catalog and revision differences; the results of every check; and what a person still
has to do outside the code (SQL to apply before the deployment, delegation rows to change, file permissions,
the order in which to stop and start instances), and what going back would cost.
```

In the report, check two things: that no command or query revision moved without a row explaining it, and the steps left
for a person. Those are usually the ones that matter in production.
