/**
 * MCP surface derivation — builds tools from the kernel registry. The app's mcp.ts injects contracts, then invokes this assembly.
 * It uses what `@sudoke/kernel` exports and nothing else (structure.test.ts): a surface an app writes itself can do the same.
 *
 * A newly registered command becomes a tool with no extra code (cmd_*). Who calls is answered by a resolver the
 * app injects: what it verifies (a token, a session) is its own business, and agents pass the
 * same 9-stage gate as humans. Policy and invariant refusals come back as results (ok:false), not
 * errors, so agents can read and react to them.
 *
 * The app provides only the server identity (name·version·catalog version). Commands and queries
 * come from the kernel registry; protocol guidance comes from the common preamble plus the injected app section.
 * Tool parameter descriptions come from the command schema's .describe(); roles and examples come from the catalog.
 *
 * Visibility: every tool stays registered (a hidden tool called anyway is refused by the gate), but the
 * tool LIST and the catalog tool answer with only what the current identity may use — re-derived from the
 * visibility module at each list/call, so role changes and delegation revocations apply to the next request.
 *
 * Exposure: the app may publish a subset of its registry here (McpSurfaceOptions.expose) and register
 * tools of its own on the returned server — a hand-made tool calls the same gate, so the kernel needs to
 * know nothing about it. Exposure belongs to the surface, not to the command: another surface of the same
 * app may publish a different set.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { Identity } from '@sudoke/kernel'
import { api, checkKernel } from './kernel.js'
import { tellForeignZod } from './zod-copies.js'

const {
  allCommands, allQueries, batchMaxItems, buildCatalogDocument, catalogChanges, catalogStatus, commandAccessOf, commandAccessRefusalOf, commandContractShape,
  commandRevisionOf, executeBatch, executeCommand, executeQuery, executeUndo, GateError, inputShapeOf, lookupCommand, lookupQuery, previewUndo, refusalShapeOf,
  REQUEST_KEY_MAX_LENGTH, toGateError, unauthenticated, undoStatus, UNDO_STATUS_MAX_SEQS, visibleQueriesFor,
} = api

/** The MCP tool name of a command — dots·camelCase become snake_case (function.addNode → cmd_function_add_node).
 * Exported because clients and app code need the same mapping: one rule, never a copied formula. */
export const mcpToolNameOf = (commandName: string): string =>
  'cmd_' + commandName.replace(/\./g, '_').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const queryToolNameOf = (queryName: string): string => `query_${queryName}`

// Tool hints — what a client may use to ask the user before a call; the gate never reads them. Every
// command acts on the app's own ledger (openWorld false); the destructive default is the MCP default.
const READ_HINTS = { readOnlyHint: true, openWorldHint: false } as const
const writeHints = (destructive = true) => ({ readOnlyHint: false, destructiveHint: destructive, openWorldHint: false })

/** Every answer of a derived tool — the kernel's own JSON as text; a refusal (ok:false) is marked as a tool error */
const answer = (body: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(body) }], isError: (body as { ok?: unknown }).ok === false })
const notPublished = (command: string) =>
  answer({ ok: false, stage: 0, stageName: 'registry', reason: `Unknown command on this surface: ${command}`, code: 'gate.unknown_command', recovery: { action: 'stop' } })
const writesPausedRefusal = () =>
  answer({ ok: false, stage: 0, stageName: 'registry', reason: 'Writes are paused on this surface — nothing was executed', code: 'surface.writes_disabled', recovery: { action: 'stop' } })

/** The membership test of one exposure list — no list publishes everything, an unknown name is an assembly defect */
const publishedIn = (kind: 'commands' | 'queries', list: readonly string[] | undefined, registered: readonly string[]) => {
  if (!list) return () => true
  const unknown = list.filter((name) => !registered.includes(name))
  if (unknown.length > 0) throw new Error(`expose.${kind} names something that is not registered: ${unknown.join(', ')}`)
  const published = new Set(list)
  return (name: string) => published.has(name)
}

/** A tool-argument schema that DESCRIBES the domain contract but never judges or normalizes. The
 * SDK parses tool arguments with this schema before the handler runs — at that layer a domain field
 * must not transform (a coerce·transform chain would apply TWICE: SDK once, gate again), must not
 * inject defaults (the gate's idempotency hash must see the request exactly as sent), and must not
 * reject (a stored-success redelivery must reach the gate's replay-first ordering even under
 * today's schema — a missing newly-required field included).
 *
 * zod 4 shape of that idea: the schema IS the domain's object schema (loose, so unknown keys are
 * declared welcome) — JSON-schema derivation for tools/list reads its def and therefore still sees
 * the domain types, checks, defaults, required-ness and descriptions — while its parse entry point
 * is replaced by a pass-through. `_zod.run` is the single function every zod 4 parser calls for a
 * schema (the SDK validates through zod's safeParseAsync, which calls exactly it), so the handler
 * receives the arguments exactly as the client sent them, unknown keys included, and no issue is
 * ever raised here. The gate remains the single judge and the single normalizer.
 *
 * Typed loosely on purpose: the SDK's registerTool infers handler argument types from the schema,
 * and domain-sized shapes make that inference the most expensive thing in a consumer's type check
 * — the handlers below take the raw record anyway. */
type RawToolSchema = z.ZodType<Record<string, unknown>>
const passThrough = (payload: unknown) => payload
const rawArgsOf = (shape: Record<string, z.ZodType>): RawToolSchema => {
  const schema = z.looseObject({ ...shape })
  const internals = schema._zod as unknown as { run: unknown; parse: unknown }
  internals.run = passThrough
  internals.parse = passThrough
  return schema as unknown as RawToolSchema
}

/** Spells an open tool input as `additionalProperties: true`. zod derives the equivalent empty schema
 * `{}` for any loose object (a `catchall(z.unknown())` included), which some MCP clients and validators
 * do not treat as `true`. Only the listed description changes; a declared, non-empty schema and `false`
 * are kept as they are. */
const withExplicitOpenInput = <T extends { inputSchema?: Record<string, unknown> }>(tool: T): T => {
  const extra = tool.inputSchema?.additionalProperties
  if (typeof extra !== 'object' || extra === null || Object.keys(extra).length > 0) return tool
  return { ...tool, inputSchema: { ...tool.inputSchema, additionalProperties: true } }
}

/** App identity mounted onto the MCP server — server name·version and catalog version (app-specific values) */
export interface McpAppInfo {
  name: string
  version: string
  catalogVersion: string
  /** What this server is for and when to reach for it — sent as MCP `instructions` in the initialize
   * response. Clients that defer tool loading can use it to decide when to search this server's tools.
   * Sent to every client that initializes, identified or not: never put secrets or per-user facts here. */
  instructions?: string
}

/** The identity source of one MCP server instance — the app's own authentication, injected.
 * `resolveIdentity` answers WHO the caller is right now (null = not identified): typically it
 * verifies the token of the transport (`identityFromToken` of @sudoke/identity, an identity provider's JWT through its JWKS, …),
 * loads the account through the kernel (`loadIdentity(sub)`) and attaches the
 * session attributes the kernel cannot see (`session.assurance`). It is called for the initial
 * identification AND again at every tool call and list, so an expired token or a revoked account applies to the next request.
 * A resolver that throws counts as "not identified" (fail closed) — verification libraries throw on an expired
 * token. A GateError is the exception: it is answered as the refusal it is, which is how "the accounts cannot be
 * read right now" (loadIdentity) stays distinguishable from "sign in again". */
export interface McpIdentitySource {
  resolveIdentity: () => Promise<Identity | null>
}

/** What this surface publishes, and whether it accepts writes right now — all optional; without options
 * every registered command and query becomes a tool and writes are always accepted. */
export interface McpSurfaceOptions {
  /** A list that is given publishes only the names on it; a list that is left out publishes everything.
   * An unknown name fails the build of the server — a typo must not silently hide a tool. A command that
   * is not published has no tool, and the catalog·command_contract·catalog_changes·batch tools treat it as
   * unknown. This narrows the surface only: the gate still decides every call by role and policy. */
  expose?: {
    commands?: readonly string[]
    queries?: readonly string[]
    /** false leaves out undo_status·undo_preview·undo_execute (default true). The undo tools act on any
     * operation the identity may undo, whether or not its command is published here. */
    undo?: boolean
  }
  /** Asked before every write (commands·batch·undo_execute, dryRun included). true refuses the call with
   * surface.writes_disabled before it reaches the gate; reads keep working. A function that throws counts
   * as disabled (fail closed). */
  writesDisabled?: () => boolean | Promise<boolean>
}

/** Builds an MCP server with command·query·catalog tools registered — transport-agnostic (stdio/HTTP).
 * caller: `{ resolveIdentity }`, who is calling. It is asked again on every call, so delegation revocation/expiry, deactivation and token expiry apply immediately.
 * The app may register its own tools on the returned server before connecting it; they are listed as they are. */
export async function buildMcpServer(
  appInfo: McpAppInfo,
  caller: McpIdentitySource,
  options: McpSurfaceOptions = {},
): Promise<McpServer> {
  checkKernel()
  tellForeignZod()
  const commandPublished = publishedIn('commands', options.expose?.commands, allCommands().map((c) => c.name))
  const queryPublished = publishedIn('queries', options.expose?.queries, allQueries().map((q) => q.name))
  const writesPaused = async (): Promise<boolean> => {
    if (!options.writesDisabled) return false
    try {
      return (await options.writesDisabled()) !== false
    } catch {
      return true // a switch that cannot be read is treated as off
    }
  }
  if (typeof (caller as Partial<McpIdentitySource> | null | undefined)?.resolveIdentity !== 'function')
    throw new Error('buildMcpServer takes { resolveIdentity }, a function that answers who is calling — for a token of @sudoke/identity: { resolveIdentity: () => identityFromToken(authorizationHeader) }')
  const liveIdentity = async (): Promise<Identity | null> => {
    try {
      return (await caller.resolveIdentity()) ?? null
    } catch (err) {
      if (err instanceof GateError) throw err // answered as a refusal below
      return null // a resolver that fails has identified nobody
    }
  }
  const identifiedAtBuild = await liveIdentity().then((live) => live !== null, () => false) // each call asks again
  const server = new McpServer(
    { name: appInfo.name, version: appInfo.version },
    appInfo.instructions ? { instructions: appInfo.instructions } : undefined,
  )

  // Every tool the kernel registers is listed here — the list filter below judges these only, and leaves
  // the tools the app registers on the returned server alone
  const kernelTools = new Set<string>()
  const registerTool: McpServer['registerTool'] = (name, config, handler) => {
    kernelTools.add(name)
    return server.registerTool(name, config, handler)
  }

  type Args = Record<string, unknown>
  type ToolAnswer = ReturnType<typeof answer>
  // Identify rejections use the same contract as gate refusals (code·recovery included) — same source as a REST 401 (`unauthenticated`)
  const unidentified = () =>
    answer(unauthenticated(identifiedAtBuild ? 'Token invalidated (delegation revoked/expired or user deactivated)' : 'No valid token — sign in and pass the issued token'))
  /** A tool that needs a caller — the identity is read at CALL time, so a delegation cancelled or a user
   * deactivated after startup is refused immediately (G-04), and a source that recovered is heard again */
  const identified = (run: (live: Identity, args: Args) => Promise<ToolAnswer>) => async (args: Args): Promise<ToolAnswer> => {
    let live: Identity | null
    try {
      live = await liveIdentity()
    } catch (err) {
      return answer(refusalShapeOf(toGateError(err, 8, 'execute', 'mcp.identify'))) // a GateError as it is; anything else (a broken storage port) as an execution failure
    }
    return live ? run(live, args ?? {}) : unidentified()
  }
  /** A tool that writes — refused before the gate while the surface has writes paused */
  const writing = (run: (live: Identity, args: Args) => Promise<ToolAnswer>) =>
    identified(async (live, args) => ((await writesPaused()) ? writesPausedRefusal() : run(live, args)))

  // Command tools: cmd_<object>_<verb>
  for (const def of allCommands().filter((c) => commandPublished(c.name))) {
    registerTool(
      mcpToolNameOf(def.name),
      {
        annotations: writeHints(def.destructive),
        description: `[${def.allowedRoles.join('/')}] ${def.description}`,
        // Common request options merged into every command tool — never re-declared per command (G-03).
        // A raw-args schema: it DESCRIBES for tools/list but never judges at the SDK layer — the gate
        // owns replay-first ordering, contract comparison and single normalization.
        inputSchema: rawArgsOf({
          ...inputShapeOf(def.input),
          dryRun: z.boolean().optional().describe('true validates stages 1-7 only, without executing (pre-check)'),
          requestKey: z.string().max(REQUEST_KEY_MAX_LENGTH).optional().describe('Idempotency key for retries — resending the same key with the same request returns the stored result'),
          contract: z
            .object({
              commandVersion: z.string(),
              commandRevision: z.string(),
              protocolVersion: z.string(),
            })
            .optional()
            .describe('the command contract this call was built against (commandVersion·commandRevision from the catalog, protocolVersion from catalog status) — required on every write'),
        }),
      },
      writing(async (live, args) => answer(await executeCommand(def.name, args, live))),
    )
  }

  // The atomic multi-command batch — the write lane cmd_* already serves, opened as ONE common tool.
  // The kernel's executeBatch is the single lane (REST apps call the same entry): every item rides the
  // full 9-stage gate judged per item inside one transaction, so this tool adds no judgment of its own.
  // The envelope is a raw-args schema for the same reason as cmd_*: an oversized, empty or malformed
  // envelope must reach the GATE so the refusal is the canonical, audited gate.schema_invalid — never
  // a silent SDK-layer parse failure without an audit row.
  registerTool(
    'batch',
    {
      annotations: writeHints(),
      description:
        `Atomic multi-command execution: 1-${batchMaxItems()} {name, input} items, every item through the full 9-stage gate inside ONE transaction — a single refusal rolls the whole batch back. Each item's input carries the business fields AND its own contract:{commandVersion,commandRevision,protocolVersion}, exactly like a single write; items carry no requestKey·dryRun (refused as gate.option_not_supported). Identify the whole batch with the top-level requestKey — a resend returns the stored result.`,
      inputSchema: rawArgsOf({
        commands: z
          .array(
            z.object({
              name: z.string().describe('the command name from the catalog (dot notation, as in REST)'),
              input: z.record(z.string(), z.unknown()).meta({ additionalProperties: true }).describe('the business input plus this item\'s own contract:{commandVersion,commandRevision,protocolVersion}'),
            }),
          )
          .describe(`1 to ${batchMaxItems()} items — all execute or none do`),
        requestKey: z.string().max(REQUEST_KEY_MAX_LENGTH).optional().describe('identifies the WHOLE batch — a resend with the same key and the same items returns the stored result'),
      }),
    },
    writing(async (live, args) => {
      // An unpublished command must not slip in through the bundle. Anything else about the envelope —
      // malformed items, unregistered names — is still the gate's to refuse and audit.
      const unpublished = (Array.isArray(args.commands) ? args.commands : [])
        .map((item) => (item as { name?: unknown } | null)?.name)
        .find((name) => typeof name === 'string' && lookupCommand(name) && !commandPublished(name))
      if (unpublished !== undefined) return notPublished(String(unpublished))
      // The envelope rides as sent — options in any spelling and unknown keys included — so the refusal of a
      // malformed requestKey or an unsupported dryRun is the gate's canonical, audited one (parity with
      // POST /api/batch), never a silent ignore.
      return answer(
        await executeBatch((args.commands ?? []) as { name: string; input?: unknown }[], live, args.requestKey as string | undefined, args.dryRun as boolean | undefined),
      )
    }),
  )

  // Query tools: query_<name> — parameters and descriptions also come from the query definition (no surface hardcoding).
  // public queries (allowlist — only explicit true) are callable without a token. Params·errors are unified by
  // the kernel entry (executeQuery) — the same contract as the REST surface.
  for (const def of allQueries().filter((q) => queryPublished(q.name))) {
    registerTool(
      queryToolNameOf(def.name),
      { annotations: READ_HINTS, description: `Query: ${def.name} — ${def.description} (read-only, outside the gate)`, inputSchema: rawArgsOf(def.params ?? {}) },
      def.public
        ? async (args: Args) => answer(await executeQuery(def.name, args ?? {}, null))
        : identified(async (live, args) => answer(await executeQuery(def.name, args, live))),
    )
  }

  // Catalog guidance tool — the first gate for agents that arrive without source code
  // (what can be done + how refusals are handled + who am I). The document is personal: it lists
  // only what the current identity may use, derived with the same predicates as the tool list.
  // Body: the single manifest builder (buildCatalogDocument) — REST and MCP dress the same source,
  // only the transport-specific dressing (tool names) is added here.
  registerTool(
    'catalog',
    { annotations: READ_HINTS, description: 'Returns the commands·queries the CURRENT identity may use (name·description·roles·example·fields·output shape·error codes·contract version·revision), the transition tables, the error-code dictionary, the undo policies, protocol guidance, and the current identity' },
    async () => {
      let live: Identity | null
      try {
        live = await liveIdentity()
      } catch (err) {
        return answer(refusalShapeOf(toGateError(err, 8, 'execute', 'mcp.identify')))
      }
      const doc = buildCatalogDocument(live)
      return answer({
        ok: true,
        ...doc,
        catalogVersion: doc.catalogVersion ?? appInfo.catalogVersion,
        commands: doc.commands.filter((c) => commandPublished(c.name)).map((c) => ({ ...c, tool: mcpToolNameOf(c.name) })),
        queries: doc.queries.filter((q) => queryPublished(q.name)).map((q) => ({ ...q, tool: queryToolNameOf(q.name) })),
      })
    },
  )

  // Common contract tools — version discovery, change lookup and the undo surface. None of them assume
  // server push or tools/list_changed: status·response meta·write preconditions alone let a session-less
  // caller detect changes and get stale writes refused.

  // The machine-readable contract of ONE command — the SAME canonical shape the revision fingerprint
  // is computed from, so the published contract and the fingerprint can never drift apart. Catalog-only
  // consumers (REST surfaces without tools/list) rebuild the input contract from here.
  registerTool(
    'command_contract',
    {
      annotations: READ_HINTS,
      description:
        'The machine-readable input·output contract of one command (types, required-ness, checks, defaults) — the same canonical shape the command revision fingerprint is computed from; role-visible commands only',
      inputSchema: { command: z.string().describe('the command name from the catalog') },
    },
    identified(async (live, args) => {
      const name = String(args.command ?? '')
      const def = lookupCommand(name)
      if (!def || !commandPublished(name)) return notPublished(name)
      // the same refusal a call would get — the caller learns whether to step up, or to stop
      const refusal = commandAccessRefusalOf(def, live)
      if (refusal) return answer(refusalShapeOf(refusal))
      return answer({ ok: true, name, version: def.version ?? null, revision: commandRevisionOf(name) ?? null, contract: commandContractShape(def) })
    }),
  )

  registerTool(
    'catalog_status',
    { annotations: READ_HINTS, description: 'Current contract versions and revisions for your view (protocolVersion·catalogVersion·catalogRevision·viewRevision) — compare on reconnect to detect changes cheaply' },
    identified(async (live) => answer({ ok: true, ...catalogStatus(live) })),
  )
  registerTool(
    'catalog_changes',
    {
      annotations: READ_HINTS,
      description: 'What changed in the catalog since a revision you last learned — an optimization; an unknown revision answers fullRefreshRequired (the full catalog is always the source of truth)',
      inputSchema: { since: z.string().describe('the catalogRevision you last learned') },
    },
    identified(async (live, args) => {
      const diff = catalogChanges({ since: String(args.since ?? '') }, live)
      // A change record of something this surface does not publish would only confirm that it exists
      const hidden = (name?: string) =>
        name !== undefined && ((lookupCommand(name) !== undefined && !commandPublished(name)) || (lookupQuery(name) !== undefined && !queryPublished(name)))
      return answer({ ok: true, ...('changes' in diff ? { ...diff, changes: diff.changes.filter((c) => !hidden(c.name)) } : diff) })
    }),
  )

  if (options.expose?.undo !== false) {
    // Raw-args schemas again: the undo entries read and refuse the request themselves, so a malformed call
    // (or a dryRun, which undo does not have) gets the same refusal here as on every other transport
    registerTool(
      'undo_status',
      {
        annotations: READ_HINTS,
        description: 'Per-sequence undo support·processing state (exact ledger sequences — the status is a list view, not an execution guarantee). already_undone: an operation is undone once, so undo undoNext.seq instead — it restores the change, or with restored:true (the change is in effect again) undoes it once more',
        inputSchema: rawArgsOf({ sourceSeqs: z.array(z.number().int()).describe(`exact ledger sequences to check (at most ${UNDO_STATUS_MAX_SEQS} per call — a larger bundle is refused as an input error, never truncated)`) }),
      },
      identified(async (live, args) => answer(await undoStatus(args as Parameters<typeof undoStatus>[0], live))),
    )
    registerTool(
      'undo_preview',
      {
        annotations: READ_HINTS,
        description: 'Preview the undo of the operation behind a ledger sequence — the compensation plan, conflicts, losses and the plan hash, judged for your current identity against current state (status denied = a permission refusal carrying no operation facts)',
        inputSchema: rawArgsOf({ sourceSeq: z.number().int().describe('any event sequence of the operation — the whole atomic operation is resolved') }),
      },
      identified(async (live, args) => answer(await previewUndo(args as Parameters<typeof previewUndo>[0], live))),
    )
    registerTool(
      'undo_execute',
      {
        annotations: writeHints(),
        description: 'Execute an undo — a forward compensation through the full gate. Send the plan hash from undo_preview (and acceptLosses:true when the preview reported losses)',
        inputSchema: rawArgsOf({
          sourceSeq: z.number().int(),
          expectedPlanHash: z.string().describe('the plan hash your preview showed — a moved plan is refused with undo.plan_changed'),
          acceptLosses: z.boolean().optional().describe('confirm the losses the preview reported'),
          requestKey: z.string().optional().describe(`idempotency key for retries (at most ${REQUEST_KEY_MAX_LENGTH} characters)`),
        }),
      },
      writing(async (live, args) => answer(await executeUndo(args as Parameters<typeof executeUndo>[0], live))),
    )
  }

  // Tool-list visibility — wraps the SDK's installed tools/list handler so the answer carries only the
  // tools the *current* identity may use. The identity is re-read at every list request (role change·
  // delegation revocation apply to the next list, in both stdio and HTTP transports). The common tools stay
  // listed for any identity — catalog is the manual that explains a denial, and the others answer clearly
  // (permission is decided per call, like hidden commands). Tools the app registered itself are not the
  // kernel's to judge — they are listed as they are.
  // Implementation note: McpServer installs its tools/list handler on the underlying Server at the first
  // registerTool; the low-level setRequestHandler replaces it (pre-connect). The stored handler comes from
  // the SDK's internal request-handler map — if that private shape ever changes, the wrap is skipped with a
  // loud warning and the list stays unfiltered (the gate still refuses every hidden call at run time).
  const lowLevel = (server as unknown as { server?: any }).server
  const installed = lowLevel?._requestHandlers?.get?.('tools/list')
  if (typeof installed === 'function') {
    lowLevel.setRequestHandler(ListToolsRequestSchema, async (request: unknown, extra: unknown) => {
      const res: any = await installed(request, extra)
      // accounts that cannot be read right now: list as for nobody (every call still answers the retry refusal) —
      // a failed list would look like a broken server
      const live = await liveIdentity().catch(() => null)
      const visible = new Set([
        ...allCommands().filter((def) => commandAccessOf(def, live).visible).map((def) => mcpToolNameOf(def.name)),
        ...visibleQueriesFor(live).map((q) => queryToolNameOf(q.name)),
      ])
      const derived = new Set([...allCommands().map((c) => mcpToolNameOf(c.name)), ...allQueries().map((q) => queryToolNameOf(q.name))])
      const listed = (name: string) => !kernelTools.has(name) || !derived.has(name) || visible.has(name)
      return { ...res, tools: (res?.tools ?? []).filter((t: { name?: string }) => listed(String(t?.name))).map(withExplicitOpenInput) }
    })
  } else {
    console.warn('[sudoke/mcp] tools/list visibility filter unavailable — the SDK handler was not found; listing unfiltered (the gate still enforces every call)')
  }

  return server
}
