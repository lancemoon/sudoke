# Surface development guide

Rules for the screens of an app: management pages, lists, dialogs. They know nothing about the business, so
every new app starts from the same bar. How a surface talks to the kernel — REST, MCP, sign-in, sending
contracts — is in the [integration guide](integration-guide.md); the MCP server itself is
[`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md).

- [0. Contract](#0-contract)
- [Controls and styles](#controls-and-styles)
- [Rules R1–R18](#rules)
- [Undo screens](#undo-screens)
- [Addresses](#addresses)
- [Routes you write by hand](#routes-you-write-by-hand)
- [Before you commit](#before-you-commit)

## 0. Contract

Four rules without exceptions:

1. **Controls come from `@/components/ui/*`.** No raw `<button>`, `<select>` or `<table>`, no modal built from
   `<div>`s.
2. **A missing component is added, not built**: `npx shadcn@latest add <name>`. A custom widget that is not a
   control, such as a matrix cell, may be built by hand with semantic tokens. Where a raw element is really
   needed, mark the line: `/* check:ui-allow: reason */`.
3. **Sizes, spacing and looks follow the official shadcn documentation.** This guide sets no numbers.
4. **A screen the planner described starts from its one-page spec.** Screens without a spec are yours to
   design.

`npm run check:ui` checks the mechanical part ([setup](domain-development-guide.md#11-checking-your-work)).

## Controls and styles

| Don't | Do |
|---|---|
| `<button className="h-6 px-2 text-xs">Save</button>` | `<Button size="sm">Save</Button>` |
| `<button className="p-1"><ChevronRight /></button>` | `<Button variant="ghost" size="icon"><ChevronRight /></Button>` |
| `<select className="border px-2">…</select>` | `<Select><SelectTrigger><SelectValue /></SelectTrigger>…</Select>` |
| `<table className="w-full">…</table>` | `<Table><TableHeader>…</TableHeader>…</Table>` |
| `<div className="fixed inset-0 bg-black/50">…` | `<Dialog open={open} onOpenChange={setOpen}>…</Dialog>` |
| a toast, popover or tabs assembled from `<div>`s | `npx shadcn@latest add popover` |
| `<Button size="sm" className="h-6 w-14">` | `<Button size="sm">` — sizes come from the variants |
| `text-red-600` · `bg-[#ff4d5e]` | `text-destructive` — colors are semantic tokens |
| `text-13` (a font token of your own) | `text-sm` — standard tokens |
| `style="margin-top: 8px"` | `className="mt-2"` |

## Rules

### R1. Creating happens in a dialog
A form that is always visible competes with the list. Put `[+ Add]` in the toolbar and open a dialog. Fields
follow the order of the table's columns, and the first one has the focus.

### R2. Editing a row happens in a dialog
Inputs inside table cells change row heights and break down with a second field. Only one-click changes — a
toggle, a choice — act at once.

### R3. At most two actions per row
The rest goes into the `⋯` menu at the end of the row. Deleting sits in the menu, in the destructive style.

### R4. Rare features go to a second screen
Restoring or splitting a merge belongs on the history page or in an accordion, not in permanent view.

### R5. Dialogs are accessible
Esc closes, a close button is visible, the focus stays inside and returns to the trigger, and no dialog opens
another. The shadcn `Dialog` does all of this as long as you do not build your own.

### R6. Destructive work asks first
The gate's warning is this rule: it refuses once (`canForce`), the dialog says what disappears, what stays and
how to get it back, and the confirmed request carries `force: true`.

### R7. Tables are the standard ones
Sizes and fonts as shipped. A page that still has a raw `<table>` moves to `ui/Table` when you touch it;
`check:ui` counts the rest as debt.

### R8. Say it without a column
What the indentation already shows needs no "level" column. An inactive name is muted, with a tooltip, instead
of having a status column. Long raw data becomes one sentence, with the original in the tooltip.

### R9. Inactive things are behind a switch
A `[Hide inactive]` toggle in the toolbar. Hiding a parent hides everything below it.

### R10. Every page has the same skeleton
Title row → toolbar → table → pagination. The title row holds the title and one sentence. In the toolbar the
filters are on the left and the main action is on the right. Hints are muted text under the toolbar. Dates
include the year.

### R11. Spacing comes from the structure
Use component defaults and the Tailwind rhythm. Change spacing on the wrapper, not with margins on single
elements.

### R12. Sizes and fonts come from the scale
Control sizes are the `size` variants, without `h-*`. Controls on one line share one variant, or the line is
crooked. Fonts are the standard tokens: `twMerge` takes a custom `text-*` token for a color and drops it.

### R13. Colors are semantic tokens
Never the palette, never a hex value.

### R14. Repeated values are quiet
When 24 of 25 rows say "domestic", that is muted text. Badges are for the few things that must stand out: the
one overseas client, not a column of badges.

### R15. The component base is shadcn/ui
Looks, variants and accessibility follow the official site. The theme is the token set from its create page. A
size the variants lack becomes a new `size` variant, not a `className`.

### R16. Page shells start from the official Blocks
Sidebar, dashboard and login keep the structure and spacing of the official examples. Build by hand only what
no Block has.

### R17. One table assigns fonts and spacing to roles
Decide once, for the whole app, which standard token a page title, a section title and body text use, and how
pages are spaced. Screens that decide for themselves drift apart.

### R18. Text is written for the person using the screen
In their language, about what the feature does for them. Not on a screen: request codes, how the system works
inside (ledger, gate, command, event, projection, delegation token), how the project is run. Design documents
are not screen text; rewrite their sentences.

## Undo screens

What undo does and which events have it: [undo scope guide](undo-scope-guide.md). On the screen:

- **Never guess whether something can be undone.** Ask `undoStatus` for the list, `previewUndo` for the
  dialog.
- **One dialog for every kind of change.** It shows the preview's `changes` as text: lists joined, an empty
  value as "—". No raw JSON.
- **"Undo" in a toast** right after a write uses the answer's `operation.seq`.
- **Show the reason as it is** for `unavailable` and `blocked`: the domain wrote it for people. Have a screen
  for `denied` and `already_undone` too.
- **Offer the way back.** With `already_undone`, `undoneBy.seq` is the undo that did it: link the two rows in the history. The button
  undoes `undoNext.seq`: "Restore" on a change that is undone, "Undo" on one that is `restored`, since that one is in effect
  again. Ask `undoStatus` for `undoNext.seq` first.
- **Losses are confirmed by the person**, then sent as `acceptLosses: true`. After `undo.plan_changed`, load
  the preview again and ask again.
- **Offer one way to the same result.** If a restore command has its own button, the undo flow does not show
  beside it, and not every row has an undo button.

## Addresses

A page about one thing is singular (`/client`), a list is plural (`/clients`).

## Routes you write by hand

Most routes only pass on what the kernel answers ([a REST surface](integration-guide.md#1-a-rest-surface)). A route
that answers something of its own should refuse in the same words, so that a client needs one way to read a
refusal. The kernel hands out four functions for that; [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md) uses the same ones. This route gives one command's
contract to a client that is about to call it:

<!-- runnable: contract-route.ts -->
```ts
import {
  batchMaxItems, commandAccessRefusalOf, commandContractShape, commandRevisionOf, GateError,
  lookupCommand, PROTOCOL_VERSION, refusalShapeOf, toGateError, unauthenticated, type ExecutionRefusal,
} from '@sudoke/kernel'
import { identityFromToken } from '@sudoke/identity'

const refuse = (refusal: ExecutionRefusal, status: number) => Response.json(refusal, { status })

/** GET /api/contracts/item.create */
export async function contractRoute(request: Request): Promise<Response> {
  try {
    const me = await identityFromToken(request.headers.get('authorization') ?? undefined)
    if (!me) return refuse(unauthenticated('Sign in first'), 401)

    const name = new URL(request.url).pathname.split('/').at(-1) ?? ''
    const command = lookupCommand(name)
    if (!command) return refuse(refusalShapeOf(new GateError(0, 'registry', `Unknown command: ${name}`, { code: 'gate.unknown_command' })), 404)
    // the refusal a call would get: sign in again more strongly, or stop
    const denied = commandAccessRefusalOf(command, me)
    if (denied) return refuse(refusalShapeOf(denied), 403)

    return Response.json({
      ok: true,
      shape: commandContractShape(command), // input and output, as the revision reads them
      contract: { commandVersion: command.version, commandRevision: commandRevisionOf(name), protocolVersion: PROTOCOL_VERSION },
      batchMaxItems: batchMaxItems(),
    })
  } catch (err) {
    // the error's text stays inside; the answer carries an incident number, and so does the line on the standard error
    return refuse(refusalShapeOf(toGateError(err, 8, 'execute', 'rest.contract')), 500)
  }
}
```

- **Give every refusal a code** that is registered. `refusalShapeOf` adds the recovery that belongs to it.
- **Call `toGateError` once per error.** Each call with an unexpected error writes a line with a new number.
- **Never decide a write here.** `commandAccessRefusalOf` knows the role, the session and the delegation, not the
  target; only the gate judges a call. A refusal of your own route leaves no record.

What each function takes: [reference](reference.md#surface-tools).

## Before you commit

`npm run check:ui` finds the first five:

- [ ] no raw `<button>` or `<select>` outside `components/ui`
- [ ] no raw `<table>` in new code
- [ ] no `style="…"`
- [ ] no color as a hex value
- [ ] no font tokens of your own
- [ ] missing components were added, not built — exceptions carry `check:ui-allow: reason`
- [ ] pages follow the skeleton (R10), sizes come from variants (R12)
- [ ] every text reads well to someone who has never seen the code (R18)

## Where the rules come from

- R1 · R2: [Modal and nonmodal dialogs](https://www.nngroup.com/articles/modal-nonmodal-dialog),
  [Atlassian modal dialog](https://atlassian.design/components/modal-dialog),
  [Modals versus inline actions](https://rakibulism.medium.com/choosing-modals-over-inline-actions-a-ux-case-study-on-table-complexity-2552ee168b5c)
- R3: [Carbon data table](https://www.carbondesignsystem.com/building-blocks/core/components/data-table),
  [Carbon menu buttons](https://www.carbondesignsystem.com/building-blocks/core/components/menu-buttons),
  [Contextual menus](https://www.nngroup.com/articles/contextual-menus-guidelines)
- R4 · R9: [Progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure)
- R5: [WAI-ARIA dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal)
- R7: [Carbon data table](https://www.carbondesignsystem.com/building-blocks/core/components/data-table),
  [Ant Design table](https://ant.design/components/table)
- R8: [How users read on the web](https://www.nngroup.com/articles/how-users-read-on-the-web/)
