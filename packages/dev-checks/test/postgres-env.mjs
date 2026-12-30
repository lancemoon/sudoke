/** The Postgres half of these tests: the same rules as the engine's own suites (infra-postgres/test/pg-env.ts). PG_TEST_URL names a throwaway
 * database; without it the tests skip, and under CI they fail. Every test gets a schema of its own, dropped when the file is done. */
import test from 'node:test'
import postgres from 'postgres'

export const PG_URL = process.env.PG_TEST_URL
if (!PG_URL && process.env.CI) throw new Error('PG_TEST_URL is required under CI — the Postgres tests must run, never skip')
export const maybe = PG_URL ? test : test.skip

const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 1, onnotice: () => {} }) : null
const schemas = []
test.before(async () => {
  if (!admin) return
  const [{ name, dir }] = await admin.unsafe(`SELECT current_database() AS name, current_setting('data_directory', true) AS dir`)
  if (!/test/i.test(name) && name !== process.env.PG_TEST_ALLOW_DATABASE) throw new Error(`Refusing to run against database "${name}" — its name does not say that it is for tests`)
  const marker = process.env.PG_TEST_DATA_DIR_MARKER
  if (marker && !dir?.includes(marker)) throw new Error(`Refusing to run — the server's data_directory does not contain ${marker}`)
})
test.after(async () => {
  if (!admin) return
  for (const s of schemas) await admin.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  await admin.end({ timeout: 5 })
})

export const sql = (text) => admin.unsafe(text)
export const freshSchema = () => {
  const name = `kernel_test_tools_${process.pid}_${schemas.length + 1}`
  schemas.push(name)
  return name
}
