# Undo scope guide

Which event types should be undoable, and what that asks of the domain. The calls themselves are in the
[reference](reference.md#7-undo), the screen rules in the
[surface guide](surface-development-guide.md#undo-screens).

## The principle

**Every ordinary change can be undone. Switch off only what undo must not touch, and say why.**

"They can run the command again with the old value" is not a reason to leave it off: nobody remembers the old
value, and the history shows no link between the two. A declaration costs a few lines. The kernel asks for an
answer for every event type, so nothing is forgotten silently.

## Deciding

Take each event type through these questions and stop at the first yes.

| # | Question | Then |
|---|---|---|
| 1 | Is it about secrets or rights, or has it already left the building (a mail, a webhook)? | off — `category: 'security'` or `'external'` |
| 2 | Is it a record, not a state: a decision, an approval, a note? | off — `'record'`. A withdrawal is a new record |
| 3 | Does the target disappear, or does one command change several rows? | a handler you write — `registerUndoHandler` |
| 4 | Is it any other change: a name, a switch, an order, something created? | a declaration — `registerFieldUndo` |
| 5 | It should be on, but the event does not carry the old value? | add the value to the event first. Until then off — `'irreversible'` |

The reason of an unavailable type is read by people and agents. Write the next step, not a verdict: "Revoke
the delegation instead", not "Not supported".

**Tell the kernel what other events touch.** An undo is blocked when a later event changed the same field.
List the event types outside your declarations once:
`registerUndoTouches({ 'item.deleted': '*', 'item.noted': [] })`. A type you forget counts as touching
everything — undo becomes stricter, never wrong.

## Where to start

Declarations are cheap: open all of them. For handlers you write, take the order of the damage — lost data,
then broken structure, then wrong values — and put commands that agents may run before the ones only people
use.

Before you switch a type on, check that

- the event carries every value the restoration needs;
- the compensation names the exact record, never "the latest one";
- you can say what gets lost, and what makes it impossible;
- every event one run writes is undone by the same handler (`undo.operation_mixed_policies` otherwise).

It is probably the wrong tool when the planner is longer than the restoring code, or when the preview can only
say "create everything again".

## Writing a handler

**The compensation**

- **It gets the sequence of the record it undoes as an input** if it reads that record itself. It never looks for "the latest one"
  ([why](#the-record-it-undoes-by-its-sequence)).
- Use the command that exists. Renaming back is `item.rename`; moving back is `item.move`. Never create a
  command or an event type only for undo. A restore command is right only where the target is gone and no
  ordinary command can bring it back.
- If people can run that restore command directly as well, the handler has to notice that the thing already
  exists again. The kernel only counts compensations that went through undo.
- Never remove a compensation command from the app. Results of earlier undos could no longer be proven and
  would be refused.

**The plan** answers three questions:

| | Says | Not |
|---|---|---|
| `changes` | what will be different: a field name, and the value now and afterwards, as a person would read them | sentences, or whole table rows |
| `losses` | what cannot come back, or comes back differently | — |
| `blockers` | what the *user* can fix first: restore the parent, rename the other record | things nobody can resolve. Plan the nearest possible result and report the difference as a loss |

- A value the plan needs may have been [erased](reference.md#erasing-content) from the event: it is `null`, and `contentErased` of the source event names it.
  Never restore such a null. Answer a blocker with the code `undo.content_erased`. A declared field undo does so by itself.
- A thing that appears as a whole is `before: null, after: 'its name'`.
- Name the `field` by its path in the compensation command's input (`device.label`), or by its name. The preview hides a field that is marked
  secret there, what is inside of it, and **every group around it**: a change of `device` is `[masked]` when only `device.key` is marked. Plan
  the fields of such a group one by one if people should see the harmless ones.
- `preserved` lists only what certainly stays as it is.
- Put state that the plan relies on but does not show into `dependsOn`. The kernel compares it again at the
  execution.

**What happened since** is read from the operation's last event on:

```ts
const last = Math.max(...source.events.map((e) => e.seq))
const since = await readDomainEventsAfter(last, { aggregateIds: [id], types: ['item.renamed'], inEffect: true })
```

`source.sourceSeq` is the row the caller picked. In an operation of several events that can be an earlier one, and the
operation would block itself. `inEffect` leaves out changes that were undone since, and their undos; a `limit` is applied after that and counts the changes that are left. Without it, a later
change that was undone locks the earlier one for good: the advice "undo the later one first" was followed already.
Which types and targets count as related is your decision: write it next to the code.

An operation counts as undone as a whole, and its undo as touching the same fields of the same targets: the two are left out
together. So a compensation must not change anything else of the target. If your handler leaves a part of it in place, say so in `losses`: undos of
earlier changes no longer see that part.

### The record it undoes, by its sequence

Most compensations are ordinary commands that get the old value as their input. Some read the old value from the ledger themselves, because it is too large or too internal for an input. Such
a command has to be told **which** record. A text is changed twice, and both changes are undone, the later one first:

| | Text | Written |
|---|---|---|
| update 1 | `''` → `'long'` | record 1 |
| update 2 | `'long'` → `'short'` | record 2 |
| undo of update 2 | `'short'` → `'long'` | record 3, which has `before: 'short'` |
| undo of update 1 | `'long'` → `''` | |

A command that puts back what "the latest update" replaced finds record 3 in the last row, and writes `'short'`. The undo answers `ok`, and the preview had shown `''`. As long as the planner counts changes that were undone, it blocks
this undo and hides the mistake; `inEffect: true` lets it through. Looking for the latest record *in effect* is no way out: undoing an undo then does not find the record it is about, because an undo is left out by that rule.

<!-- runnable: undo-by-sequence.ts -->
```ts
import { z } from 'zod'
import { db, GateError, readDomainEvent, readDomainEventsAfter, registerCommand, registerErrorCodes, registerUndoHandler } from '@sudoke/kernel'

registerErrorCodes({ 'note.no_such_update': { description: 'The sequence is not that of an update of this note', recovery: 'refresh' } })

registerCommand({
  name: 'note.revert_update', version: '2.0.0', allowedRoles: ['clerk'], scope: 'none',
  description: 'Puts back the text that one update of a note replaced', example: 'note.revert_update {"id":"n1","updateSeq":12}',
  input: z.strictObject({ id: z.string(), updateSeq: z.number().int().describe('Sequence of the update to revert') }),
  output: z.null(),
  execute: async ({ id, updateSeq }) => {
    const update = await readDomainEvent(updateSeq) // this one, and never readLatestDomainEvent('note.updated', id)
    if (update?.type !== 'note.updated' || update.aggregateId !== id) throw new GateError(8, 'execute', 'That is not an update of this note', { code: 'note.no_such_update' })
    const { text } = (await db.prepare('SELECT text FROM notes WHERE id = ?').get(id)) as { text: string }
    const { before } = update.payload as { before: string }
    return { events: [{ type: 'note.updated', aggregate_type: 'note', aggregate_id: id, payload: { id, before: text, after: before } }], result: null }
  },
})

registerUndoHandler({
  id: 'note-update-undo', version: '2.0.0', compensationCommand: 'note.revert_update',
  plan: async (source) => {
    const { seq, aggregateId: id, payload } = source.events.at(-1)!
    const { before, after } = payload as { before: string; after: string }
    const since = await readDomainEventsAfter(seq, { aggregateIds: [id], types: ['note.updated'], inEffect: true })
    return {
      command: 'note.revert_update',
      input: { id, updateSeq: seq },
      changes: [{ target: `note:${id}`, field: 'text', before: after, after: before }],
      blockers: since.map((later) => ({ code: 'undo.later_change', reason: `The note was changed since (seq ${later.seq}) — undo that first` })),
    }
  },
})
```

The input of the command has changed, so it has a new version, and so has the handler. The same trap is in a check: a command that compares its input with the latest record ("only the last change can be put back") refuses the last row of the table with a reason of
its own, and the undo is `blocked`, also one declared with `registerFieldUndo`. Let it compare with the present state, or with the record of the sequence it is given.

**The row may have another id by then.** An entry is made, corrected, and the correction is undone by a command that makes the row anew, with a new id. The record of the first change still has the old one. A plan
that takes the id from there points to a row that is gone: the preview says `available`, and the execution is refused or finds nothing to do. So the sequence says **which record** is undone, and the plan looks up **which row lives now**, by what stays
the same through all of this (the account and the day, a number of your own). Put it into `dependsOn` if the preview does not show it. A compensation that brings a row back under its old id does not have the problem.

### What else a plan says

**Old events without the needed values** are not blocked as a whole. Plan what the ledger still proves and
report the rest as losses. Never point the user to a way that your screens do not offer.

**Who may look** is one rule for the whole app, shared with the history screen: `registerUndoReadGate`.

**Snapshots are contracts.** When an event carries the state of something for later restoration, list its
fields in the event contract and fill exactly those. A whole table row drags internals into a format you can
never change again.
