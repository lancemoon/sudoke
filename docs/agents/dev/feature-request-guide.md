# Feature request form

**English** · [한국어](feature-request-guide.ko.md)

For planners and domain experts. Every feature is built from an **intent**. Fill in this form in plain language; developers and coding agents
translate it into commands, state procedures and queries. No technical terms, data structures or APIs are needed.

1. [What belongs here](#1-what-belongs-here)
2. [The form](#2-the-form)
3. [How to fill it in](#3-how-to-fill-it-in)
4. [Examples](#4-examples)
5. [What becomes of it](#5-what-becomes-of-it)

## 1. What belongs here

Only the **business**: actions, rules, results. Ask yourself: *would this have to stay the same if the screen changed?* If yes, it is one request. If
no, it is about a screen.

| Leave out | Because |
|---|---|
| login, accounts, delegation, audit, history | these are set up once for the whole app, not per feature |
| buttons, layout, input steps, reading files | the business is the same with any screen, or with none. To specify a screen, use the [screen form](ui-request-guide.md) |
| data structures, APIs, storage | developers decide these when they translate the request |

## 2. The form

Copy the table. **1a, 1b and 1c, read in a row, make one sentence.** If they do not, there are two intents, or one that is not clear yet.

| Field | What to write |
|---|---|
| Title · author · date | |
| **1a. Problem** | what does not work, or is inconvenient |
| **1b. Action** | who does what |
| **1c. Result** | how you can tell that it is done: what is in place afterwards |
| **2. Procedure** (choose one) | □ done in one step (most are) □ goes through states: ______ → ______ (who: ______) □ several things that must happen together: ______ |
| **3. Rules** | who may do it, and for what · whether it can be undone, by whom and how far · who may see it · in which state it is not allowed · what must never happen |

## 3. How to fill it in

- **One sentence, one request.** "Registers and assigns and …" means several requests.
- **One action, one request.** Registering, changing and deleting are three. For a change, say what is changed. **Rules decide where to split, not the
  number of fields**: what the same person changes under the same rules belongs together.
- **Reading is a request too** when it is new information or needs its own rights: "who looks at what", with the limits under 3. Showing existing
  information on another screen is about the screen.
- **1c is not 1a turned around.** It describes the state afterwards, and rules follow from it.
  - ✗ 1a "Nobody knows which clerk serves which customer" → 1c "People know who serves them"
  - ✓ the same 1a → 1c "The assignment is recorded, and decides who may act for the customer". From this follows the rule "a clerk proposes for their own customers only".
- **Rules are concrete.** Not "is managed properly" but "what is approved cannot be proposed again". The test: can an attempt to break it be refused? If not,
  it is a wish.
- **Choosing the procedure**
  - *States*: it is natural to stay in between for days, as in proposed → approved.
  - *Together*: stopping halfway would do harm, as in a transfer, where one account is debited and the other credited.
  - If you are not sure, settle it with a developer. It decides the structure.
- **1a is kept.** It answers the later question "why do we have this rule?".

## 4. Examples

A fictional bank. Each row is one request. The last column is **not for you to fill in**: it shows what the request became.

| Example | 1a. Problem | 1b. Action | 1c. Result | 2. Procedure | 3. Rules | Became |
|---|---|---|---|---|---|---|
| **A. Product tree** | every branch calls products by other names | a manager registers the products as a tree | all branches use the same words | one step | managers only / four levels at most / no equal names under one parent | `product.addNode` |
| **B1. Customer** | customer lists are in private notebooks | a manager registers a customer | there is one list | one step | managers only / customer numbers are unique | `customer.register` |
| **B2. Assignment** | nobody knows which clerk serves which customer | a manager assigns a clerk | the assignment decides who may act for the customer | one step | managers only / only employees with the role "clerk" | `customer.assignClerk` |
| **C. Terms** | terms agreed with customers are scattered over mails and calls | a clerk proposes terms | they are kept with their history | none → proposed (clerk) → approved (manager) | a manager takes back one step at a time / own customers only / propose again only after taking back / the record stays | `terms.propose`, `terms.confirm`, `terms.rollback` and a **transition table** |
| **D. Consultation** | notes of consultations are lost when a clerk changes | a clerk records a consultation | it is kept with the customer and the product | one step | clerks for their own customers, managers for all / free text | `consultation.record` |
| **E. Sales figures** | the risk team cannot see sales | the risk team looks at the sales | the team sees them whenever it needs to | one step | the risk team only | a **query** with a rule for who may read. No command |

- C became three commands, because each step has other people who may do it.
- Procedure and rules do not repeat each other: the procedure says the order and who does each step, the rules say what the order does not show.

### Not like this

**Two actions in one request**

> 1b. "A manager registers a customer **and** assigns a clerk"

The two do not wait for each other and have different rules. They become B1 and B2. The same goes for "registers, edits and deletes customers": one
request each, and for "edits", one per kind of change.

**Outside the business**

> 1b. "Pressing Save on the customer screen opens a popup, checks that the user is logged in, and then registers"

The subject of an action is a person, not a button. Login belongs to the common base, the popup to the screen. What remains is "a manager registers a
customer".

## 5. What becomes of it

| Field | Becomes |
|---|---|
| 1a. Problem | the recorded reason for the feature |
| 1b. Action | a command (or a query) that every screen and agent uses in the same way |
| 1c. Result | an event: the record that it is done |
| 2. Procedure | a plain command, a transition table, or a batch |
| 3. Rules | checks of the gate. An attempt to break one is refused and recorded |

**What is not under the rules is not protected.** Write down whatever has to hold. If something has to be undone, say who may do it and how far; deletions
and merges can be made reversible too.
