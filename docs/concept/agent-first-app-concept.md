# Concept: an app that agents work in

**English** · [한국어](agent-first-app-concept.ko.md)

What the kernel, the domain and the surfaces each do, and why they are separate. Why such a structure is needed at all is in
[Why this architecture](why-this-architecture.md).

1. [In three sentences](#1-in-three-sentences)
2. [Why these layers](#2-why-these-layers)
3. [What each layer does](#3-what-each-layer-does)
4. [The nine stages of every write](#4-the-nine-stages-of-every-write)
5. [Refusals, warnings, dry runs](#5-refusals-warnings-dry-runs)
6. [Design rules](#6-design-rules)
7. [Appendix: borrowed ideas](#appendix-borrowed-ideas)

## 1. In three sentences

1. **The kernel has the procedure and does not know the business.** It holds the nine-stage gate, the ledger, the replay, and three open
   questions an app answers: who is calling, may they do this, and how a fact changes the read tables.
2. **The domain defines the business** with commands, transition tables, policies and projection rules, and so answers the last two. The first
   is answered by the app's accounts. A new app is a new domain.
3. **Surfaces are free, outside.** Screen or tool, made by a person or by a coding agent. AI agents work at the same counter as people; there
   is no special way in, and that is what makes them safe.

Think of a bank. The kernel is the bank's system: counter procedure, ledger and passbooks are the same whatever it sells. The domain is this
bank's regulations. Branches, apps and AI assistants are customers at the same counter.

## 2. Why these layers

- In a traditional app, screens and business logic are one body, and **the business ages with the screen**. Automation has to click through
  it, and breaks easily.
- For AI to do the work itself, the capabilities have to exist **apart from any screen**.
- The core does not know its surfaces, so adding one changes **no line of the core**. A surface knows the catalog and the queries only.
- The core has two halves: the kernel, which knows no business, and the domain, which does. **Making another app means writing another domain.**

## 3. What each layer does

### 3.1 Kernel

The npm package `@sudoke/kernel`. It leaves three questions open:

- **"Who is this id now?"** The app's accounts answer: the package `@sudoke/identity`, or the app's own code.
- **"May this request go ahead?"** The app's policy answers.
- **"How does this fact change the read tables?"** The projection rules answer.

The kernel asks and carries out the answer. It does not know the storage engine either: it states what it needs, and a storage package
(`@sudoke/infra-sqlite`, `@sudoke/infra-postgres`) provides it.

| Part | What it does | Main rule |
|---|---|---|
| **Gate** (the counter) | the only way in for a write | a refusal is a result too, with the reason and what to do next |
| **Ledger** (events) | records what happened, in order | no row is removed or reordered. Personal content can be emptied by a command made for it, and the ledger says so. Only registered formats get in |
| **Projection** (the passbook) | carries events into the read tables | can be rebuilt from the ledger at any time. A table that also holds other things is declared as an exception, with the reason |
| **Policy** | asks the domain whether this person may do this to this target | no answer means no |
| **Registry** | holds commands, queries, transition tables, event formats, error codes | the catalog, REST and MCP come from it. A surface keeps no list of its own |

### 3.2 Domain

It lives in the app's repository, and is the only layer a new app writes anew.

| Part | What it does | Main rule |
|---|---|---|
| **Command** | one thing that can be written: input, output, description, roles, examples, possible errors | one per file. An event about something that disappears carries a snapshot, so that it can be brought back |
| **Query** | one thing that can be read | reading is free but has a contract. An agent gets only the rows of its delegation; before login, only what is allowed there |
| **App policy** | decides whose scope a target is in | answers "may this request go ahead?" |
| **Projection rule** | says how an event changes the read tables | answers "how does this fact change the read tables?" |
| **Transition table** | lists the ways a state can go | published, so that an agent knows what can come next |

**The catalog is a living specification.** What can be done, which values it needs, which refusals it can give, where a state can go: all of it
is generated for the rights of whoever asks. An agent that cannot see the source reads this and starts working. No API document is written by hand.

### 3.3 Assembly

The kernel and the domain do not know each other. One function of the app puts them together.

```
assembly      →  knows both the kernel and the domain (the only one)
domain        →  knows the kernel only
kernel        →  does not know the domain
REST and MCP  →  part of the app; they know the kernel's public API only
surface       →  imports no code that runs; it talks over HTTP and MCP
```

It registers the storage first, then the business, then seals. Sealing checks the whole for contradictions, so an app whose guidance
differs from what it does never starts.

### 3.4 Surfaces

- An admin screen, a clerk's app, a command-line tool and a report made by an agent are **consumers of equal standing**.
- They know the catalog and the queries. The core does not know they exist.
- One **start page** helps: the address, a button that copies the first message for an agent, and a panel to issue delegations.

### 3.5 Agents

- **A working agent** works as a person does: says who it is, reads the catalog, writes through the gate. It asks with `dryRun` before it acts,
  and adds a `requestKey` so that it can resend.
- **A daemon** watches the clock or the ledger and does a set task. What to do and when is domain data; the kernel knows neither clocks nor
  notifications.
- **A delegation** is a letter of authority, not a stamp. An agent never gets a person's token. It gets one for these commands, these
  queries, these customers, until this day. Its rights are where the delegation and the rights of the person overlap. Revoking it works at once, and
  the record says who asked and who acted.
- **A coding agent** builds the screens and tools that are needed as surfaces. It does not change the core.

## 4. The nine stages of every write

| Stage | Name | `stageName` | It asks |
|---|---|---|---|
| 0 | Registry | `registry` | Is there such a command? |
| 1 | Identify | `identify` | Who is this? |
| 2 | Delegation | `delegation` | If an agent: was it given this task? |
| 3 | Policy | `policy` | Do the role and the scope allow it? |
| 4 | Schema | `schema` | Does the input have the right shape? |
| 5 | Precondition | `precondition` | Can this be done in the present situation? |
| 6 | Invariant | `invariant` | Does it keep the rules that must never break? |
| 7 | Transition | `transition` | Can the present state go there? |
| 8 | Execute | `execute` | Records the events and updates the read tables |
| 9 | Audit | — | Records who did what and how it ended: a success in the ledger, anything else in the attempts beside it |

Cheap checks come first. Execution and its record are one unit, so nothing is ever half done. Delegation and policy are asked **once more
right before execution**, because rights may have changed in between.

## 5. Refusals, warnings, dry runs

An agent works alone, and the refusal is its only textbook. **How refusals are designed decides how well agents work.**

At a bank counter people hand in what they have, hear "not with this paper", and learn. Agents work exactly like that. This counter differs in
four ways:

1. **It never just says no.** It says what is needed instead.
2. **A wrong try costs nothing.** Nothing changes, and there is a record. One can also ask for a check only.
3. **There is a signboard.** The catalog says in advance what can be done.
4. **Refusals are recorded.** Where many get stuck, the signboard is improved.

People prepare because being turned away is embarrassing. Agents are not embarrassed, so learning from refusals is their best strategy, and as
long as the gate holds the line, trying does no harm.

| | Shape | Meaning |
|---|---|---|
| **Refusal** | stage, reason, code, next action | not now; this is why, and this is what to do |
| **Warning** | a refusal with `canForce` | this is risky; to do it anyway, send it again with `force` |
| **Dry run** | the same request with `dryRun` | only asks whether it would work |

- **Decide by the code, show the sentence to people.** The sentence may be improved; the code stays.
- **The reason is the next action.** Not "an error occurred" but "restore the parent item first". This is where the rules of a request form become code.
- What people read and what agents read is the same.

With `requestKey`, which makes a resend safe, this becomes a conversation that survives failures and retries.

## 6. Design rules

1. **Every business write passes the gate.** Seed data too. Outside it are only the first account, tables declared as outside the ledger (a
   password vault, a mail queue), and the operator's cleaning of old stored results.
2. **Every refusal has a next action and a registered code.**
3. **What is hard to undo is refused once, and runs when confirmed.**
4. **Surfaces come from the catalog.** A new command appears in REST and MCP by itself.
5. **Reading is free but has a contract.**
6. **Undo is a new write, not a rewind.** It runs a compensating command that passes the same gate; the past stays.
7. **Every attempt to write by a known caller is recorded**, refused ones too, and people and agents are told apart.
8. **The catalog has a version.** Additions are minor, removals and changes major.
9. **A feature starts from a request form.** Actions become commands, results events, steps transition tables, rules checks
   ([domain guide](../../packages/kernel/docs/domain-development-guide.md)).
10. **The app chooses storage and deployment.** Moving from one SQLite file to Postgres changes neither the kernel nor a command.
11. **Watching the time and the ledger is the job of a daemon on the surface.** That nothing is missed follows from the ledger
    ([design](roadmap.md#3-design-scheduled-jobs-and-webhooks)).
12. **Agents get a delegation.**
13. **Tests are isolated**: temporary databases, free ports, and always a replay check.
14. **What we decided not to do is written down with the condition for looking again.**
15. **Files stay outside the gate.** The ledger holds facts about them, such as the name and the checksum.

## Appendix: borrowed ideas

Most parts are old and proven. What is new here is the combination and the defaults, chosen for agents.

| Idea | What it is | Here |
|---|---|---|
| Pipes and filters, chain of responsibility | steps in a row, each lets pass or stops | the nine-stage gate |
| [CQRS](https://martinfowler.com/bliki/CQRS.html) | separate ways for writing and reading | commands and queries |
| [Event sourcing](https://martinfowler.com/eaaDev/EventSourcing.html) | store what happened instead of the present state, as accounting does | ledger, projection, replay |
| Command pattern | a request as data is easy to record and undo | the command catalog |
| [HATEOAS](https://roy.gbiv.com/pubs/dissertation/rest_arch_style.htm) | the answer says what can come next | catalog and transition tables |
| [OAuth scopes](https://datatracker.ietf.org/doc/html/rfc6749) | lend part of your rights, for a time | delegation tokens |
| [MCP](https://modelcontextprotocol.io) | a standard way to describe an app's capabilities to agents | tools that come from the catalog |
| Policy as code ([OPA](https://www.openpolicyagent.org), [Cedar](https://www.cedarpolicy.com)) | rights are declared, a machine decides | command declarations and the app policy. When to move it outside is in the [roadmap](roadmap.md#2-what-it-does-not-do) |
| [Saga, compensating transaction](https://microservices.io/patterns/data/saga.html) | nothing is erased; "cancelled" is recorded | undo |
| [Idempotency key](https://docs.stripe.com/api/idempotent_requests) | a number on the request, so that it is not processed twice | `requestKey` |
| Optimistic locking | no lock; when saving, check that what was read is still current | commands that check a version, contract fingerprints |

**Heading the same way:** [Agent-Native Applications](https://ieeexplore.ieee.org/iel8/6287639/11323511/11641460.pdf) (IEEE, 2026) ·
[ToolMaze](https://arxiv.org/html/2606.05806v1), a benchmark for recovery when tools fail ·
[API Design Principles for the Agentic Era](https://www.apideck.com/blog/api-design-principles-agentic-era) ·
[Commerce MCP](https://commercetools.com/blog/introducing-commerce-mcp-agentic-ready-infrastructure)
