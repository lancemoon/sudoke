# Contributing

Issues and pull requests are welcome, in English or Korean. For anything larger than a fix, open an issue first.

## Set up

Node 22.13 or newer.

```bash
npm install
npm run typecheck
npm run test:kernel   # the tests of every package, on temporary databases
npm run check-pack    # builds, and checks what each package would publish
npm run check-dist    # installs the built packages in a temporary app and runs it (needs the network)
```

The Postgres tests run when `PG_TEST_URL` names a throwaway database with `test` in its name, and are skipped otherwise:

```bash
PG_TEST_URL=postgres://postgres@127.0.0.1:5432/sudoke_kernel_test npm run test:kernel
```

There is no CI. Run the checks yourself and say in the pull request which ones you ran.

## What a change has to keep

- **The invariants.** A change that breaks one of the ten in the [kernel principles](docs/concept/kernel-principles.md) is not accepted.
- **A test that fails on the old code** comes with every fix.
- **The kernel stays neutral**: no business terms, no storage engine, no HTTP or MCP in it.
- **Contract fingerprints do not move.** When they do, every write of every app is refused once.
- **English comes first.** What npm publishes is English only. Pages under `docs/` have a Korean version beside them (`X.ko.md`). If you do not write Korean, say so in the
  pull request and we will add it.
- **Documentation describes the present state.** Examples marked `<!-- runnable: … -->` are compiled and run by the tests.

The working rules for coding agents, and how a release is made, are in [AGENTS.md](AGENTS.md).

Contributions are under the [Apache License 2.0](LICENSE), like the project.
