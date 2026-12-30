/**
 * Shared environment of the Postgres suites — the connection target and the guard in front of it.
 *
 * - PG_TEST_URL selects the server. Without it the suites skip (an engine-specific suite must not
 *   fail offline) — EXCEPT under CI, where a missing URL is a failure: a suite that silently skips
 *   in CI proves nothing (the double-encoded envelope shipped exactly that way).
 * - The suites create and DROP schemas, so before anything is touched the target must look like a
 *   throwaway database: its name has to contain "test", or be named explicitly through
 *   PG_TEST_ALLOW_DATABASE (the opt-in for a shared dev project whose database is e.g. "postgres").
 *   PG_TEST_DATA_DIR_MARKER additionally pins the server itself: when set, the server's
 *   data_directory must contain that text (a local temp cluster started for this run).
 */
import test from 'node:test'
import postgres from 'postgres'

export const PG_URL = process.env.PG_TEST_URL
export const BASE_SCHEMA = process.env.PG_TEST_SCHEMA ?? 'kernel_test'

if (!PG_URL && process.env.CI)
  throw new Error('PG_TEST_URL is required under CI — the Postgres suites must run, never skip (start a Postgres service and pass its URL)')
if (PG_URL && BASE_SCHEMA === 'public')
  throw new Error('PG_TEST_SCHEMA=public refused — the suite creates and drops its schema; pick a throwaway name')

/** `test` when a server is configured, `test.skip` otherwise */
export const maybe = (PG_URL ? test : test.skip) as unknown as (name: string, fn: () => Promise<void> | void) => void

/** Refuses any target that does not look like a throwaway database — called once per suite, before
 * the first schema is created (and therefore before anything can be dropped). */
export async function assertThrowawayTarget(admin: postgres.Sql): Promise<void> {
  const name = String(((await admin.unsafe('SELECT current_database() AS name')) as Array<{ name: string }>)[0].name)
  const allowed = process.env.PG_TEST_ALLOW_DATABASE
  if (!/test/i.test(name) && name !== allowed)
    throw new Error(
      `Refusing to run the Postgres suite against database "${name}" — it creates and drops schemas. ` +
        'Point PG_TEST_URL at a throwaway database whose name contains "test", or name this one explicitly with PG_TEST_ALLOW_DATABASE.',
    )
  const marker = process.env.PG_TEST_DATA_DIR_MARKER
  if (marker) {
    const dir = String(((await admin.unsafe('SHOW data_directory')) as Array<{ data_directory: string }>)[0].data_directory)
    if (!dir.includes(marker))
      throw new Error(`Refusing to run the Postgres suite — the server's data_directory (${dir}) does not contain PG_TEST_DATA_DIR_MARKER (${marker})`)
  }
}
