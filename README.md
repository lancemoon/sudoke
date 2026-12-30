# SUDOKE — Surface · Domain · Kernel

**English** · [한국어](README.ko.md)

> Instead of working the way the software decided, I arrange my screens, run my processes and hand work to agents the way I want. Together with AI.

SUDOKE is an execution base for business apps that people and AI agents use side by side. Every write, whoever makes it, is one named command that passes the
same nine-stage gate, is recorded in an append-only ledger, and answers with a result the caller can act on. A refusal is such a result too.

## Three layers

| Layer | Owns | Think of a bank |
|---|---|---|
| **Surface** | screens, command-line tools, agents, scheduled jobs. All have the same standing | the customers at the counter |
| **Domain** | the commands, rules and rights of one business | the bank's regulations |
| **Kernel** | the gate, the ledger, delegation, undo. It knows nothing about the business | the bank's system |

A new app is a new domain; checks, rights, records and recovery come with the kernel. Surfaces can be free because the control is in the kernel already.

## What every write gets

- **Nine stages**: identify → delegation → policy → schema → precondition → invariant → transition → execute → audit.
- **Refusals that teach**: where it stopped and why, a code that stays the same, and what to do next.
- **Safe to try, safe to resend**: `dryRun` asks without doing, `requestKey` makes a resend run once.
- **A ledger**: undo is a new entry, and the read tables can be rebuilt from the ledger alone.
- **A catalog that explains itself**: an agent that cannot see the source starts from it.
- **Delegations for agents**: these commands, these reads, these targets, until this day.

## Start

```bash
npm install @sudoke/kernel @sudoke/infra-sqlite @sudoke/identity zod
```

The [quick start](packages/kernel/README.md#quick-start) is one file that runs. It needs Node 22.13 or newer.

| Package | What it does |
|---|---|
| [`@sudoke/kernel`](packages/kernel/README.md) | the gate, the ledger, undo, the catalog |
| [`@sudoke/infra-sqlite`](packages/infra-sqlite/README.md) | storage in one SQLite file |
| [`@sudoke/infra-postgres`](packages/infra-postgres/README.md) | storage in any Postgres |
| [`@sudoke/identity`](packages/identity/README.md) | login, tokens for people and agents, a password vault. Not needed with an identity provider |
| [`@sudoke/mcp`](packages/mcp/README.md) | an MCP server whose tools are the registered commands and queries |
| [`@sudoke/dev-checks`](packages/dev-checks/README.md) | checks for an app, and a page that shows everything it registered |

**Status:** 0.x. A minor version may break, a patch never does.

## Documentation

| You want to | Read |
|---|---|
| understand the idea | [Why this architecture](docs/concept/why-this-architecture.md) · [Concept](docs/concept/agent-first-app-concept.md) |
| ask for a feature or a screen (planners) | [Feature request](docs/agents/dev/feature-request-guide.md) · [Screen request](docs/agents/dev/ui-request-guide.md) |
| build an app | [Domain](packages/kernel/docs/domain-development-guide.md) · [REST and identity](packages/kernel/docs/integration-guide.md) · [Screens](packages/kernel/docs/surface-development-guide.md) · [Undo](packages/kernel/docs/undo-scope-guide.md) · [Reference](packages/kernel/docs/reference.md) |
| run an app | [Operations](packages/kernel/docs/operations-guide.md) · [Upgrading](packages/kernel/docs/upgrading.md) |
| use an app through AI | [Working with an app through AI](docs/agents/external/surface-agent-guide.md) |
| work on the kernel | [CONTRIBUTING](CONTRIBUTING.md) · [Kernel principles](docs/concept/kernel-principles.md) · [Storage port](packages/kernel/docs/storage-port.md) · [Scope and roadmap](docs/concept/roadmap.md) |

## License

[Apache-2.0](LICENSE)
