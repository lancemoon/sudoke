/** Opens a data folder the moment every other worker is ready to — one SQLite connection each, like processes of a
 * cluster starting on one file. Answers the signing secret it got, or the error. Driven by engine.test.ts. */
import { parentPort, workerData } from 'node:worker_threads'
import { sqliteStorage } from '../src/index.js'

const { gate, workers } = workerData as { gate: SharedArrayBuffer; workers: number }
const ready = new Int32Array(gate)
parentPort!.on('message', (dataDir: string) => {
  Atomics.add(ready, 0, 1)
  while (Atomics.load(ready, 0) < workers); // released together
  try {
    const storage = sqliteStorage({ dataDir })
    parentPort!.postMessage(`secret ${Buffer.from(storage.jwtSecret()).toString()}`)
    void storage.close?.()
  } catch (err) {
    parentPort!.postMessage(`failed: ${(err as Error).message}`)
  }
})
