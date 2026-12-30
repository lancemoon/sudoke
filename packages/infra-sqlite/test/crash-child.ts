/**
 * The process the crash tests kill. Usage: crash-child.ts <dataDir> <scenario> [arg]
 *
 *   execute <name>     item.create {name, requestKey: 'k-<name>'} — hangs in execute (before any append)
 *   project <name>     item.create {name, requestKey: 'k-<name>'} — hangs in the projection (after append)
 *   committed <name>   item.create {name, requestKey: 'k-<name>'} completes, prints COMMITTED <id>, then
 *                      hangs — the client never received the response
 *   rebuild <name>     rebuildProjections() — hangs while replaying the item.created of <name>
 *   undo <seq> <name>  executeUndo of the rename at <seq> — hangs in the compensation's projection
 *                      (the compensation renames back to <name>)
 *
 * Every hang prints `HANG …` first; the parent waits for that line and sends SIGKILL.
 */
import { executeCommand, executeUndo, previewUndo, rebuildProjections } from '@sudoke/kernel'
import type { UndoPreview } from '@sudoke/kernel'
import { assembleCrashDomain, crashPoint, withContract } from './crash-domain.js'

// A never-resolving promise does not keep node alive (it would exit with "unsettled top-level await"
// before the kill lands) — a pending timer does. The parent's SIGKILL is the only way this process ends.
setInterval(() => {}, 1 << 30)

const [dataDir, scenario, arg, arg2] = process.argv.slice(2)
const { identity } = await assembleCrashDomain(dataDir)

if (scenario === 'execute' || scenario === 'project') {
  crashPoint.value = `${scenario}:${arg}`
  await executeCommand('item.create', withContract('item.create', { name: arg, requestKey: `k-${arg}` }), identity)
  process.stdout.write('UNEXPECTED-RETURN\n')
} else if (scenario === 'committed') {
  const res = await executeCommand('item.create', withContract('item.create', { name: arg, requestKey: `k-${arg}` }), identity)
  if (!res.ok) throw new Error(JSON.stringify(res))
  process.stdout.write(`COMMITTED ${(res.result as { id: string }).id}\n`)
  await new Promise(() => {})
} else if (scenario === 'rebuild') {
  crashPoint.value = `project:${arg}`
  await rebuildProjections()
  process.stdout.write('UNEXPECTED-RETURN\n')
} else if (scenario === 'undo') {
  const seq = Number(arg)
  const p = (await previewUndo({ sourceSeq: seq }, identity)) as UndoPreview
  crashPoint.value = `project:${arg2}`
  await executeUndo({ sourceSeq: seq, expectedPlanHash: p.planHash! }, identity)
  process.stdout.write('UNEXPECTED-RETURN\n')
} else {
  throw new Error(`unknown scenario ${scenario}`)
}
