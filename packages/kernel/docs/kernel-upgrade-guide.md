# Changes by version

Newest first, from 0.15 on. What an app has to do is in [Upgrading](upgrading.md). Earlier versions, and the reasons behind 0.15 in full, are on the
[page of 0.15.1](https://unpkg.com/@sudoke/kernel@0.15.1/docs/kernel-upgrade-guide.md).

## 0.16.0 · infra 0.13.0 · identity 0.2.0 · mcp 0.2.0 · dev-checks 0.6.0

No behavior, revision or error code moves, and the database stays as it is. No caller is refused because of the upgrade.

- **`clientScoped` of a query is called `callerScoped`**, with the same meaning, in definitions and in the catalog document. The kernel knows no business, and "client" was a word of
  one. A definition with the old name does not compile, and does not boot. Whoever reads the field from the catalog reads the new name. Release manifests keep the old key in their
  shapes, so they compare as before.
- **`check:domain` no longer looks into the surface.** With `layoutChecks` it asked for a `case` per event type in `surface/main/src`. The [guide](domain-development-guide.md#4-events-and-projections) now
  has the sentences in a record that the compiler checks.
- **`check:ui` is gone from `@sudoke/dev-checks`**, and with it the rules on components, styles and layout in the [surface guide](surface-development-guide.md): those are for
  the app to choose. To go on with them, copy [`check-ui.mjs`](https://unpkg.com/@sudoke/dev-checks@0.5.0/check-ui.mjs), one file without dependencies, and the
  [guide of 0.15.1](https://unpkg.com/@sudoke/kernel@0.15.1/docs/surface-development-guide.md) into the app. Otherwise remove the script.
- **Mark the token of `delegation.issue` as secret**: `token: secret(z.string())` in its output, as the [guide](domain-development-guide.md#8-accounts-and-delegations) now
  shows. The earlier example left it unmarked, so a request with a `requestKey` keeps the token in the stored result, in plain text.
- Every package is under the [Apache License 2.0](https://unpkg.com/@sudoke/kernel/LICENSE), and its page on npm links the repository.
- The documentation describes the present state. Steps for apps on 0.14 or older are kept at the address of 0.15.1.
- **`@sudoke/infra-postgres` 0.13.1 opens every write transaction as `read committed`.** Where the server, the database or the role defaults to `repeatable read`, a
  writer read the state from before its turn, and two could both take the last seat. With the default of Postgres nothing changes. Nothing to do but update.

## 0.15.1 · infra 0.12.1 · identity 0.1.1 · mcp 0.1.1

Nothing to change in an app. A package that meets a kernel it does not fit says so with the address of [Upgrading](upgrading.md).

## 0.15.0 · infra 0.12.0 · identity 0.1.0 · mcp 0.1.0 · dev-checks 0.5.0

- **Login and MCP are packages of their own**, `@sudoke/identity` and `@sudoke/mcp`. The kernel asks an identity source who an account is now.
- **An agent reads what its delegation says**, in `read:` entries, and an account with an unregistered role is nobody.
- **Hooks read, they do not write.** Projection rules declare the tables they write, and the seal compares.
- **What did not succeed is recorded beside the ledger**, in the table `attempts`, and can be deleted by age.
- **Secrets and personal data are marked in the contract.** Marked secrets are never recorded; personal content can be erased from recorded rows.
- **Events have versions and translations**: rules know the present shape only.
- **A command that idles in the write lane is ended** (`idleLimitMs`), and a runtime without lasting connections can open one per request.
- **Contract revisions are computed anew** (`r2:`), once. Every client reads the catalog again.
