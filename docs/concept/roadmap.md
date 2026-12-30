# Scope and roadmap

**English** · [한국어](roadmap.ko.md)

What the kernel does not do today. Work for later is listed with **when to start**, and what we decided against with **when to look again**.

1. [Later](#1-later)
2. [What it does not do](#2-what-it-does-not-do)
3. [Design: scheduled jobs and webhooks](#3-design-scheduled-jobs-and-webhooks)
4. [Still to be shown](#4-still-to-be-shown)

## 1. Later

| What | Today | When to start |
|---|---|---|
| Replay snapshots | a replay always reads the ledger from the beginning. 300,000 events take less than a second | when replays become noticeably slow |
| Notifications from the server (SSE) | surfaces poll | when polling is visibly wasteful and one shared daemon is not enough |
| A package for scheduled jobs and webhooks | there is a [design](#3-design-scheduled-jobs-and-webhooks) only | when someone needs it |
| A package for the REST surface | an app copies the code of the [integration guide](../../packages/kernel/docs/integration-guide.md#1-a-rest-surface). Login and addresses differ per app | when several apps copy the same code |
| Folders in the kernel source | `src/` is flat; `structure.test.ts` keeps the layers | when newcomers get lost |

## 2. What it does not do

| What | Why | When to look again |
|---|---|---|
| An approval step for writes of agents | an agent can only do what both its delegation and the person behind it may do | when agents get dangerous writes such as bulk deletion. The design would be allow, allow after approval, refuse |
| Multi-tenancy in the kernel | a tenant is a business concept of the app; scopes in the app policy cover it | — |
| An external policy engine (Cedar, OPA) | roles and scopes are enough, and the catalog publishes the rights itself | when policies change with data at run time, or belong to people outside the development team |
| Viewing or restoring a point in time | it would overwrite what others did since. Undoing operations one by one covers the real need | when recoveries it cannot handle keep coming up. Start with a single record |
| Remembering "the last thing I did" | a screen keeps the `operation` of the write's answer; later, one undoes from the history | when people ask for it after switching devices |
| Holding or managing screens | surfaces are entirely outside, and delegation tokens carry the trust | — |
| Locks per target | writes in one line keep rules that span targets, such as unique names, and sequence numbers follow the commit order | when writes come close to the limit of the line |
| Several kernels in one process | there is one app, assembled once | when one process has to run two apps |

**The limit of one write line.** On Postgres the distance to the database decides it: about 100 writes a second at a round trip of 1 ms. That is
plenty for business apps used by people and agents. Data that pours in, such as sensor values, goes many at a time into one command, or into
storage outside the kernel.

## 3. Design: scheduled jobs and webhooks

The principle is **no line in the kernel**. The condition is domain data; a daemon on the surface watches and acts. Both kinds are the same loop:
wake up, look at the condition, act when it holds.

| | Condition | Action |
|---|---|---|
| Scheduler | the time of a scheduled job | calls a command with a delegation token |
| Watcher | events after the last sequence number it saw | sends a POST to the outside |

- **Commands define them** (`job.register`, `webhook.register`), which brings the record and the management screen along.
- **Running them passes the gate.** The ledger says which daemon acted, and on whose delegation. A webhook records each delivery as an event;
  a delivery that is not recorded is one to retry.
- **Nothing runs twice.** The `requestKey` is the job's name and its scheduled time.
- **"Expires after 30 days" does not belong here.** That is a business rule in which time changes a state, so the domain owns it.

## 4. Still to be shown

**Can an app of a completely different shape be built without changing the kernel?** One with many tables and rules, such as inventory or a small ERP, would be
a good test. There is reason to expect it: the questions are fixed, and only the answers grow.

| What gets more complex | Where it grows | How |
|---|---|---|
| more tables | projection rules | one rule per event |
| more rules | command files | "when is this refused?" is answered in one file |
| more procedures | transition tables | one table per procedure |
| more kinds of writes | the catalog | one file per command; surfaces follow by themselves |
