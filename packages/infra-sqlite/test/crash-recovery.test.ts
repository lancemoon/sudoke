/**
 * I1 atomicity under a real process kill — the write either fully lands or leaves no trace, even when
 * the process dies holding the write lock. A child process (crash-child.ts) runs one write on the same
 * SQLite file, hangs at a chosen point INSIDE the transaction (or right after commit), and is killed
 * with SIGKILL — no exception handler, no rollback code, no `finally` runs. The test then "restarts":
 * it assembles a fresh kernel on the same data directory and checks the file.
 *
 * Five cases, each proving a different promise:
 *  1. killed in execute (lock held, nothing appended)   → no trace; the same requestKey later executes once
 *  2. killed in the projection (event row appended)      → no event, no read-model row, no idempotency row,
 *                                                          no audit row; the same requestKey later executes once
 *  3. killed after commit, before the client got a reply → the write stays; the same requestKey REPLAYS
 *                                                          (same id, no second event) — the client's retry is safe
 *  4. killed mid-rebuild (replaying the ledger)           → the previous read model survives intact; the
 *                                                          ledger is untouched; a later rebuild completes
 *  5. killed mid-undo (compensation's projection)         → no compensation, the source is NOT marked undone,
 *                                                          a later undo succeeds once
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { db, executeCommand, executeUndo, previewUndo, rebuildProjections, undoStatus } from '@sudoke/kernel'
import type { UndoPreview, UndoStatusRow } from '@sudoke/kernel'
import { assembleCrashDomain, withContract } from './crash-domain.js'

const PKG = fileURLToPath(new URL('..', import.meta.url))
const CHILD = fileURLToPath(new URL('./crash-child.ts', import.meta.url))

/** Runs crash-child with args, waits until it prints a line matching `until`, then SIGKILLs it */
async function killChildAt(dataDir: string, args: string[], until = /^(HANG|COMMITTED) /m): Promise<string> {
  const child = spawn(process.execPath, ['--conditions=@sudoke/source', '--import', 'tsx', CHILD, dataDir, ...args], {
    cwd: PKG,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err += d))
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  )
  await new Promise<void>((resolve, reject) => {
    const poll = setInterval(() => {
      if (!until.test(out)) return
      clearInterval(poll)
      clearTimeout(timer)
      resolve()
    }, 10)
    const timer = setTimeout(() => {
      clearInterval(poll)
      child.kill('SIGKILL')
      reject(new Error(`child never reached the kill point\nstdout: ${out}\nstderr: ${err}`))
    }, 30_000)
    void exited.then(({ code }) => {
      if (until.test(out)) return
      clearInterval(poll)
      clearTimeout(timer)
      reject(new Error(`child exited (${code}) before the kill point\nstdout: ${out}\nstderr: ${err}`))
    })
  })
  child.kill('SIGKILL')
  const { signal } = await exited
  assert.equal(signal, 'SIGKILL', 'the child died by SIGKILL — no cleanup code ran')
  assert.doesNotMatch(out, /UNEXPECTED-RETURN/)
  return out
}

/** Fresh kernel on the same file — the "restart" */
const restart = (dataDir: string) => assembleCrashDomain(dataDir)

const rows = async (sql: string, ...args: unknown[]) => (await db.prepare(sql).all(...args)) as Array<Record<string, unknown>>
const count = async (sql: string, ...args: unknown[]) => Number(((await db.prepare(sql).get(...args)) as { n: number }).n)
const ledgerSize = () => count('SELECT COUNT(*) AS n FROM events')
const domainEventsNamed = (name: string) =>
  count("SELECT COUNT(*) AS n FROM events WHERE kind = 'domain' AND type = 'item.created' AND payload LIKE ?", `%"name":"${name}"%`)
const itemNames = async () => (await rows('SELECT name FROM items ORDER BY name')).map((r) => r.name)
const idempotencyRows = (key: string) => count('SELECT COUNT(*) AS n FROM idempotency WHERE request_key = ?', key)

async function withDataDir(fn: (dataDir: string) => Promise<void>) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sudoke-crash-'))
  try {
    await fn(dataDir)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
}

/** Before the child: one committed write the crash must never disturb. Returns the ledger size. */
async function seedKeep(dataDir: string): Promise<number> {
  const { port, identity } = await restart(dataDir)
  assert.ok((await executeCommand('item.create', withContract('item.create', { name: 'keep' }), identity)).ok)
  const size = await ledgerSize()
  port.close?.()
  return size
}

for (const point of ['execute', 'project'] as const) {
  test(`kill in ${point} (write lock held) — no trace of the write; the same requestKey later executes exactly once`, async () => {
    await withDataDir(async (dataDir) => {
      const before = await seedKeep(dataDir)
      const name = `CRASH-${point}`
      await killChildAt(dataDir, [point, name])

      const { port, identity } = await restart(dataDir)
      assert.equal(await ledgerSize(), before, 'no event row and no audit row of the killed attempt')
      assert.equal(await domainEventsNamed(name), 0)
      assert.deepEqual(await itemNames(), ['keep'], 'no read-model row; the earlier write is intact')
      assert.equal(await idempotencyRows(`k-${name}`), 0, 'no idempotency record — a retry is a fresh execution')

      const retry = await executeCommand('item.create', withContract('item.create', { name, requestKey: `k-${name}` }), identity)
      assert.ok(retry.ok, JSON.stringify(retry))
      assert.equal(await domainEventsNamed(name), 1)
      assert.deepEqual(await itemNames(), [name, 'keep'].sort())
      port.close?.()
    })
  })
}

test('kill after commit, before the reply — the write stays and the client\'s retry REPLAYS it (no second event)', async () => {
  await withDataDir(async (dataDir) => {
    await seedKeep(dataDir)
    const out = await killChildAt(dataDir, ['committed', 'DONE'])
    const committedId = /^COMMITTED (\S+)$/m.exec(out)![1]

    const { port, identity } = await restart(dataDir)
    assert.equal(await domainEventsNamed('DONE'), 1, 'the committed write survived the kill')
    assert.equal(await idempotencyRows('k-DONE'), 1)
    const resend = await executeCommand('item.create', withContract('item.create', { name: 'DONE', requestKey: 'k-DONE' }), identity)
    assert.ok(resend.ok)
    assert.equal((resend.result as { id: string }).id, committedId, 'the retry answers the stored result')
    assert.equal(await domainEventsNamed('DONE'), 1, 'no second execution')
    port.close?.()
  })
})

test('kill mid-rebuild — the previous read model survives intact, the ledger is untouched, a later rebuild completes', async () => {
  await withDataDir(async (dataDir) => {
    {
      const { port, identity } = await restart(dataDir)
      for (const name of ['alpha', 'REPLAY-HANG', 'omega'])
        assert.ok((await executeCommand('item.create', withContract('item.create', { name }), identity)).ok)
      port.close?.()
    }
    const { port: p0 } = await restart(dataDir)
    const ledgerBefore = await ledgerSize()
    const itemsBefore = await rows('SELECT id, name FROM items ORDER BY id')
    p0.close?.()

    await killChildAt(dataDir, ['rebuild', 'REPLAY-HANG'])

    const { port } = await restart(dataDir)
    assert.equal(await ledgerSize(), ledgerBefore, 'replay never writes the ledger')
    assert.deepEqual(await rows('SELECT id, name FROM items ORDER BY id'), itemsBefore, 'the killed rebuild left the previous projection whole')
    await rebuildProjections()
    assert.deepEqual(await rows('SELECT id, name FROM items ORDER BY id'), itemsBefore, 'a completed rebuild reproduces the same rows')
    port.close?.()
  })
})

test('kill mid-undo — no compensation lands, the source is not marked undone, a later undo succeeds once', async () => {
  await withDataDir(async (dataDir) => {
    let renameSeq: number
    let id: string
    {
      const { port, identity } = await restart(dataDir)
      const created = await executeCommand('item.create', withContract('item.create', { name: 'U0' }), identity)
      id = (created as { result: { id: string } }).result.id
      const renamed = await executeCommand('item.rename', withContract('item.rename', { id, toName: 'U1' }), identity)
      assert.ok(renamed.ok && renamed.operation)
      renameSeq = renamed.operation!.seq
      port.close?.()
    }
    const { port: p0 } = await restart(dataDir)
    const before = await ledgerSize()
    p0.close?.()

    await killChildAt(dataDir, ['undo', String(renameSeq), 'U0'])

    const { port, identity } = await restart(dataDir)
    assert.equal(await ledgerSize(), before, 'no compensation event, no audit row')
    assert.deepEqual(await itemNames(), ['U1'])
    const status = await undoStatus({ sourceSeqs: [renameSeq] }, identity)
    assert.equal((status as { results: UndoStatusRow[] }).results[0].status, 'supported', 'the source is not marked undone')

    const p = (await previewUndo({ sourceSeq: renameSeq }, identity)) as UndoPreview
    assert.equal(p.status, 'available')
    assert.ok((await executeUndo({ sourceSeq: renameSeq, expectedPlanHash: p.planHash! }, identity)).ok)
    assert.deepEqual(await itemNames(), ['U0'])
    port.close?.()
  })
})
