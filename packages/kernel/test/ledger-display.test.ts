/**
 * The display lane of the ledger — readLedger and the secret-field rule behind it.
 *
 * Two gaps an app had to work around are pinned shut here: a history screen that wants only domain events
 * (audit rows are half the ledger) or the page BEFORE the oldest row it shows, and secrets whose field
 * names do not look like a password — which the audit trail used to keep in plain text for good.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  commandRevisionOf,
  executeCommand,
  executeUndo,
  maskSecrets,
  previewUndo,
  PROTOCOL_VERSION,
  readDomainEvent,
  readLedger,
  registerAppProjector,
  registerCommand,
  registerEventContracts,
  registerFieldUndo,
  registerKernelOptions,
  registerRoles,
  registerStorage,
  registerUndoReadGate,
  resetKernelForTests,
  sealRegistries,
  type Identity,
  type UndoPreview,
} from '../src/index.js'
import { memoryStorage } from './memory-storage.js'
import { sqliteOperationStorage } from './sqlite-operation-storage.js'
import { ensureUser, registerAccounts } from './accounts.js'

/** One key-holding record: key.set writes apiKey (a secret whose name says nothing about passwords) */
async function assemble(opts: { secretFields?: readonly string[]; storage?: ReturnType<typeof sqliteOperationStorage> } = {}) {
  resetKernelForTests()
  const storage = opts.storage ?? sqliteOperationStorage()
  registerStorage(storage)
  registerAccounts()
  if (opts.secretFields) registerKernelOptions({ secretFields: opts.secretFields })
  registerRoles(['clerk'])
  registerEventContracts({ 'key.set': z.strictObject({ apiKey: z.string(), from: z.string(), label: z.string(), nested: z.strictObject({ APIKEY: z.string(), apiKeyId: z.string() }) }) })
  registerAppProjector({ initTables: [], preservedTables: [], rules: (on) => on('key.set', async () => {}, { writes: [] }) })
  let current = 'none'
  registerCommand({
    name: 'key.set', description: 'd', example: 'e', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
    input: z.object({ apiKey: z.string(), label: z.string() }).strict(), output: z.object({ label: z.string() }),
    execute: async (i: { apiKey: string; label: string }) => {
      const from = current
      current = i.apiKey
      return { events: [{ type: 'key.set', aggregate_type: 'key', aggregate_id: 'k1', payload: { apiKey: i.apiKey, from, label: i.label, nested: { APIKEY: i.apiKey, apiKeyId: 'id-1' } } }], result: { label: i.label } }
    },
  })
  registerUndoReadGate(async () => {})
  registerFieldUndo({
    id: 'key-undo', version: '1.0.0', command: 'key.set',
    events: { 'key.set': { fields: { apiKey: (p: { from: string }) => p.from }, input: (e) => ({ apiKey: (e.payload as { from: string }).from, label: 'undone' }) } },
    current: async () => ({ apiKey: current }),
  })
  sealRegistries()
  const me: Identity = { userId: await ensureUser('c@t.dev', 'C', 'clerk'), name: 'C', role: 'clerk', scopes: [] }
  const set = (apiKey: string, extra: Record<string, unknown> = {}) =>
    executeCommand('key.set', { apiKey, label: 'L', ...extra, contract: { commandVersion: '1.0.0', commandRevision: commandRevisionOf('key.set')!, protocolVersion: PROTOCOL_VERSION } }, me) as Promise<{ ok: boolean; operation?: { seq: number } }>
  return { storage, me, set }
}

test('kind filters before the limit is counted, and the cursor keeps its meaning in both directions', async () => {
  const f = await assemble()
  for (let i = 0; i < 6; i++) assert.equal((await f.set(`s${i}`)).ok, true) // six writes: six domain rows, six audit rows, interleaved
  const all = await readLedger({ limit: 100 })
  assert.equal(all.length, 12)
  for (const kind of ['domain', 'audit'] as const) {
    const expected = all.filter((r) => r.kind === kind).map((r) => r.seq)
    assert.deepEqual((await readLedger({ kind, limit: 100 })).map((r) => r.seq), expected)
    assert.deepEqual((await readLedger({ kind, limit: 4 })).map((r) => r.seq), expected.slice(0, 4), 'a full page, not a filtered remainder')
    assert.deepEqual((await readLedger({ kind, limit: 2, ascending: false })).map((r) => r.seq), expected.slice(-2).reverse())
    assert.deepEqual((await readLedger({ kind, after: expected[2], limit: 2 })).map((r) => r.seq), expected.slice(3, 5))
  }
  f.storage.close()
})

test('before pages a history screen backwards — newest first, every row once', async () => {
  const f = await assemble()
  for (let i = 0; i < 5; i++) await f.set(`s${i}`)
  const seen: number[] = []
  for (let before: number | undefined, turn = 0; ; turn++) {
    assert.ok(turn < 10, 'the cursor does not move')
    const page = await readLedger({ kind: 'domain', ascending: false, limit: 2, ...(before !== undefined ? { before } : {}) })
    seen.push(...page.map((r) => r.seq))
    if (page.length < 2) break
    before = page[page.length - 1].seq
  }
  assert.deepEqual(seen, (await readLedger({ kind: 'domain', limit: 100 })).map((r) => r.seq).reverse())
  assert.deepEqual((await readLedger({ after: 2, before: 5 })).map((r) => r.seq), [3, 4], 'both ends are exclusive')
  f.storage.close()
})

test('a bound that is null counts as not given — a missing URL parameter never looks like an empty history', async () => {
  const { storage } = await assemble()
  for (let i = 0; i < 3; i++) await storage.appendAuditRow('{}')
  const missing = new URLSearchParams('').get('after') as never // null
  assert.equal((await readLedger({ after: missing, before: missing, limit: missing, ascending: missing, kind: missing })).length, 3)
  storage.close()
})

test('a bound the engines could not run alike is refused — never the whole ledger on one and an error on the other', async () => {
  const { storage } = await assemble()
  for (let i = 0; i < 3; i++) await storage.appendAuditRow('{}')
  for (const opts of [{ limit: -1 }, { limit: 1.5 }, { limit: '2' }, { after: 1.5 }, { after: Number.NaN }, { after: '1' }, { before: Infinity }, { kind: 'x' }, { ascending: 'false' }])
    await assert.rejects(() => readLedger(opts as never), (err: { code?: string }) => err.code === 'gate.schema_invalid', JSON.stringify(opts))
  assert.equal((await readLedger({ limit: 0 })).length, 0)
  assert.equal((await readLedger({ after: 1, limit: 1 })).length, 1)
  storage.close()
})

test('an engine that ignores the filter is refused — a page of the wrong rows never looks like an answer', async () => {
  resetKernelForTests()
  const storage = memoryStorage()
  await storage.appendAuditRow('{}')
  const { ledgerRows } = storage
  storage.ledgerRows = (after, limit, ascending) => ledgerRows(after, limit, ascending) // an engine written before the filter existed
  registerStorage(storage)
  registerAccounts()
  await assert.rejects(() => readLedger({ kind: 'domain' }), /ledgerRows/)
  assert.equal((await readLedger()).length, 1, 'without a filter it keeps working')
})

test('secretFields — a declared name leaves neither through the audit trail nor through the ledger read', async () => {
  const f = await assemble({ secretFields: ['apiKey', 'from'] })
  assert.equal((await f.set('sk-live-1')).ok, true)
  assert.equal((await f.set('sk-live-2', { label: 7 })).ok, false, 'a refused attempt is recorded too')
  const audits = (f.storage.raw.prepare("SELECT payload FROM events WHERE kind = 'audit' UNION ALL SELECT payload FROM attempts").all() as { payload: string }[]).map((r) => r.payload)
  assert.deepEqual(audits.map((a) => JSON.parse(a).result), ['ok', 'refused'])
  for (const a of audits) assert.ok(!a.includes('sk-live'), `the stored record must not carry the secret: ${a}`)
  const shown = await readLedger({ kind: 'domain' })
  assert.deepEqual(shown[0].payload, { label: 'L', nested: { apiKeyId: 'id-1' } }, 'every depth, any letter case — and only the exact name')
  // the domain lane is for handlers and stays raw; what the app puts in an event is still the app's decision
  assert.equal(((await readDomainEvent(shown[0].seq))!.payload as { apiKey: string }).apiKey, 'sk-live-1')
  f.storage.close()
})

test('secretFields also masks an undo preview — the plan still executes with the real value', async () => {
  const f = await assemble({ secretFields: ['apiKey', 'from'] })
  await f.set('sk-old')
  const seq = (await f.set('sk-new')).operation!.seq
  const preview = (await previewUndo({ sourceSeq: seq }, f.me)) as UndoPreview
  assert.equal(preview.status, 'available', JSON.stringify(preview))
  assert.ok(!JSON.stringify(preview).includes('sk-'), JSON.stringify(preview.changes))
  assert.equal(((await executeUndo({ sourceSeq: seq, expectedPlanHash: preview.planHash! }, f.me)) as { ok: boolean }).ok, true)
  assert.equal(((await readDomainEvent((await readLedger({ kind: 'domain', ascending: false, limit: 1 }))[0].seq))!.payload as { apiKey: string }).apiKey, 'sk-old')
  f.storage.close()
})

test('the built-in rule is unchanged, and a malformed declaration fails the boot', () => {
  resetKernelForTests()
  assert.deepEqual(maskSecrets({ password: 1, passwordHash: 2, newPassword: 3, token: 4 }), { token: 4 })
  for (const secretFields of [[], [''], ['a', 3], 'apiKey'] as unknown as readonly string[][]) {
    resetKernelForTests()
    assert.throws(() => registerKernelOptions({ secretFields }), /secretFields/, JSON.stringify(secretFields))
  }
  resetKernelForTests()
  registerKernelOptions({ secretFields: ['Token'] })
  assert.deepEqual(maskSecrets({ token: 1, tokenId: 2, password: 3, list: [{ TOKEN: 4, x: 5 }] }), { tokenId: 2, list: [{ x: 5 }] })
})
