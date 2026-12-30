# SUDOKE kernel repository: working rules

This is the **kernel repository** of SUDOKE, a three-layer structure for apps that agents work in. It publishes six npm packages: the kernel, two storage engines, login, the
MCP surface and the checking tools. Apps (domains and surfaces) live in their own repositories and use these packages. Agents and people working here follow the rules below.

## Rules

1. **Every write passes the gate.** No direct UPDATE on a database.
2. **English comes first.** Everything npm publishes is English only: READMEs, docs, source comments, refusals, messages of the tools, screens (the kernel's `source-language` test checks
   it). Pages outside the packages are written in English as `X.md`, with a Korean version beside them as `X.ko.md` that says the same; change both together
   (`docs-languages` test). `AGENTS.md`, `CONTRIBUTING.md` and `SECURITY.md` are English only. Apps have their own language policy.
3. **The storage port knows no engine.** An engine that keeps the port's contract needs a new storage package and no change in the kernel. How to deploy is up to each app.
4. **Checks are self-contained**: temporary databases and free ports, never a running server or shared data. No `pkill`, no `rm -rf`.
5. **Contract fingerprints do not move.** If the revision of an unchanged contract changes, every write of every app is refused once. After editing `contract-shape.ts`,
   `contract-tree.ts`, `catalog.ts`, `canonical.ts` or `protocol.ts`, make sure that the fingerprints are the same.
6. **This repository is public.** No names of particular apps or customers, private repositories, personal paths or secrets in documents, comments, examples, commits and pull
   requests. Examples are fictional.
7. **Documents describe the present state**, and only what matters. History is git's job.

## Structure

```
packages/kernel            the kernel: gate, ledger, rights, contracts, undo, catalog
  src/                     flat. test/structure.test.ts keeps layers and boundaries (map: docs/concept/kernel-principles.md, section 7)
  docs/                    for people who build apps; published to npm
  test/storage-conformance.ts   the test suite of the storage port; every engine runs it
packages/infra-sqlite      storage: node:sqlite. The kernel's tests run on it too
packages/infra-postgres    storage: any Postgres (sql/kernel-schema.sql is generated: npm run gen:sql -w @sudoke/infra-postgres)
packages/identity          login, tokens, first account, password vault. Uses the kernel's public API only; the kernel does not know it
packages/mcp               the MCP surface: makes tools from the registry. Uses the public API only; the MCP SDK is here and nowhere else
packages/dev-checks        tools an app runs: check-app, check-ledger, db-status, catalog-dump, catalog-view look at the assembled app, collect-lines gathers standard error of
                           tests, check-domain and check-ui read the source (no dependencies)
scripts/packages.json      the list of packages, in this one place. Its order is the order of dependency and publishing (package-list test)
scripts/                   each-package (runs in that order), check-pack (files of a package), check-dist (runs the packages as a consumer), try-in-app (tries them in an app)
docs/concept/              why, what, and by which principles. kernel-principles.md judges changes to the kernel; roadmap.md lists what it does not do and when to look again
docs/agents/               forms for planners (dev/), guide for using an app through AI (external/)
```

**Where a document goes**: into the package if npm has to carry it, otherwise into the folder of its readers. Do not write the same thing twice; link.

## Develop and check

```bash
npm install               # at the root (workspaces)
npm run typecheck         # sources and tests of the TypeScript packages
npm run test:kernel       # tests of every package, in the order of the list
npm run check-pack        # builds, and checks that every file is in the package
npm run check-dist        # installs the packages in a temporary app, runs them with plain node, type-checks against the .d.ts (needs the network)
```

- Tests and type checks read the **sources** (the workspace-only condition `@sudoke/source`), so they need no build. Only `check-dist` proves that the built `dist` works.
- **Postgres tests** run only with `PG_TEST_URL` (skipped without it, failing when `CI` is set). Use a throwaway database: a name without `test` is refused before anything starts. For a shared
  development database name it in `PG_TEST_ALLOW_DATABASE=<name>`; `PG_TEST_DATA_DIR_MARKER` can pin the server too.

```bash
PG_TEST_URL=postgres://postgres@127.0.0.1:<free port>/sudoke_kernel_test npm run test:kernel
```

- **A fix comes with a test that fails on the old code.** A test that passed from the beginning proves nothing.
- **Documents are tested too.** Examples in the kernel's README and `docs/` marked `<!-- runnable: file -->` are compiled and run as they are; links, error codes and versions are checked. Mark new
  examples where possible.

## Release

1. Raise the version. In 0.x a breaking change is a minor, anything else a patch. With a new kernel minor, raise the peer range and the version of the four packages that ask for the
   kernel (both engines, identity, mcp). Versions are also written in two places besides `package.json`: the kernel's in `packages/kernel/src/version.ts`, and the range each of the four needs in
   its `KERNEL_NEEDS` (`src/kernel-needs.ts` in the engines, `src/kernel.ts` in identity and mcp). `kernel-version.test.ts` checks that they agree. Update the lock file with
   `npm install --package-lock-only`.
2. Describe the result in a few lines in `packages/kernel/docs/kernel-upgrade-guide.md`. If apps have something to do, add it to section 2 of `upgrading.md`. A test fails when the versions
   differ.
3. **Try it in an app first.** The app's `package.json` and lock file stay as they are, and `npm ci` in the app takes it back.

```bash
npm run try-in-app -- --app ../<app repository>
```

4. **There are no GitHub Actions**, for checks or for publishing. Pass all four steps of "Develop and check" locally on the commit to be published, the Postgres tests with `PG_TEST_URL`
   included.
5. Publish locally in the order of `scripts/packages.json`, skipping versions the registry has. A person logs in with `npm login` in a real terminal (it fails without one), runs
   `npm publish --access public` in the package's folder, and approves each 2FA link. A link stays valid after you stop waiting for it, so never hand one out for a build that may still change.

```bash
cd packages/kernel && npm view @sudoke/kernel@"$(node -p "require('./package.json').version")" version || npm publish --access public
```

One process has one kernel. The engines, identity and mcp ask for it as a peer, so a fresh installation with versions that do not fit fails.
