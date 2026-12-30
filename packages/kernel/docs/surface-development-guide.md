# Surface development guide

What a screen on the kernel has to get right: refusals, warnings, wording and undo. Components, styles and layout are the
app's own choice; the kernel asks nothing of them. How a surface talks to the kernel (REST, MCP, sign-in, sending
contracts) is in the [integration guide](integration-guide.md); the MCP server is
[`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md).

- [Refusals and warnings](#refusals-and-warnings)
- [Words on the screen](#words-on-the-screen)
- [Undo screens](#undo-screens)
- [Routes you write by hand](#routes-you-write-by-hand)

## Refusals and warnings

- **Show `reason` as it is, and decide by `code` and `recovery.action`.** What each recovery asks of a client is in the
  [integration guide](integration-guide.md#2-the-client).
- **Ask before destructive work.** The gate refuses once with a warning (`canForce`). Show what disappears, what stays
  and how to get it back. The confirmed request is the same input with `force: true`.
- **Without `canForce`, offer no way to force it.** `force: true` does not override such a refusal.

## Words on the screen

Write for the person using the screen, in their language, about what the feature does for them. Keep request codes and
inner workings (ledger, gate, command, event, projection, delegation token) off the screen.

## Undo screens

What undo does and which events have it: [undo scope guide](undo-scope-guide.md). On the screen:

- **Never guess whether something can be undone.** Ask `undoStatus` for the list, `previewUndo` for the dialog.
- **One dialog for every kind of change.** It shows the preview's `changes` as text: lists joined, an empty value as
  "—". No raw JSON.
- **"Undo" in a toast** right after a write uses the answer's `operation.seq`.
- **Show the reason as it is** for `unavailable` and `blocked`: the domain wrote it for people. Have a screen for
  `denied` and `already_undone` too.
- **Offer the way back.** With `already_undone`, `undoneBy.seq` is the undo that did it: link the two rows in the
  history. The button undoes `undoNext.seq`; ask `undoStatus` for that sequence first. Label it "Restore" on a change
  that is undone, and "Undo" on one that is `restored`, since that one is in effect again.
- **Losses are confirmed by the person**, then sent as `acceptLosses: true`. After `undo.plan_changed`, load the preview
  again and ask again.
- **Offer one way to the same result.** If a restore command has its own button, do not show the undo flow beside it.
  Not every row has an undo button.

## Routes you write by hand

Most routes only pass on what the kernel answers ([a REST surface](integration-guide.md#1-a-rest-surface)). A route that
answers something of its own should refuse in the same words, so that a client needs one way to read a refusal. The
kernel exports functions for that, and [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md) uses the same ones. This
route gives one command's contract to a client that is about to call it:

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
