/** A forwarding port as an app may have written it by itself: one registered object, and each request opens an engine of its own. It knows nothing
 * of the port's `withConnection`, so the tools need the app's own scope — `inRequest`, which "sudoke".scope names. */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { StoragePort } from '@sudoke/kernel'
import { postgresStorage, type PostgresStorage } from '@sudoke/infra-postgres'

const { FIX_DATABASE_URL: url = '', FIX_SCHEMA: schema } = process.env
const requests = new AsyncLocalStorage<PostgresStorage>()
const current = (): PostgresStorage => {
  const engine = requests.getStore()
  if (!engine) throw new Error('no request is running')
  return engine
}
/** Members the kernel reads at the boot are stated; every method goes to the engine of the request */
const forwarding = (from: () => object, stated: object): object =>
  new Proxy(stated, { get: (own, member) => (member in own ? Reflect.get(own, member) : (...args: unknown[]) => (Reflect.get(from(), member) as (...a: unknown[]) => unknown)(...args)) })
const group = (name: 'operationLedger' | 'attemptLog' | 'tableActivity', stated = {}) => forwarding(() => current()[name], stated)

export const requestPort = forwarding(current, {
  kernelSchema: schema,
  withConnection: undefined,
  sql: { exec: (text: string) => current().sql.exec(text), prepare: (text: string) => forwarding(() => current().sql.prepare(text), {}) },
  operationLedger: group('operationLedger'), attemptLog: group('attemptLog', { outsideWriteLane: true }), tableActivity: group('tableActivity'),
}) as StoragePort

export async function inRequest<T>(handle: () => Promise<T>): Promise<T> {
  const engine = postgresStorage({ url, schema, jwtSecret: 's', lockKey: 0x53554454, ensureSchema: false })
  try {
    return await requests.run(engine, handle)
  } finally {
    await engine.close()
  }
}
/** What a scope must not be */
export const callsNothing = async (): Promise<void> => {}
