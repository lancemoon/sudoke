/**
 * The kernel DDL has ONE source (src/schema-sql.ts): the adapter's boot runs its statements, and the
 * shipped migration file sql/kernel-schema.sql is the same text. This suite needs no database — it
 * pins that the committed file has not drifted from the generator and that the script stays
 * idempotent by construction.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { kernelSchemaSql, kernelSchemaStatements, KERNEL_TABLES } from '../src/index.js'

test('sql/kernel-schema.sql is exactly the generator output for the schema "sudoke" — regenerate with npm run gen:sql', () => {
  const committed = readFileSync(fileURLToPath(new URL('../sql/kernel-schema.sql', import.meta.url)), 'utf8')
  assert.equal(committed, kernelSchemaSql('sudoke'))
})

test('a schema name cannot end the dollar-quoted body of a statement', () => {
  for (const schema of ['a$$b', 'a$$b$k$c']) {
    const block = kernelSchemaStatements(schema).find((s) => s.startsWith('DO '))!
    const tag = /^DO (\$\w*\$)/.exec(block)![1]
    assert.equal(block.split(tag).length, 3, `${schema}: the tag ${tag} opens and closes the body and appears nowhere else`)
  }
  assert.match(kernelSchemaStatements('sudoke').find((s) => s.startsWith('DO '))!, /^DO \$\$ /)
})

test('every kernel DDL statement is idempotent by construction, and the envelope repair is part of the script', () => {
  const statements = kernelSchemaStatements('sudoke')
  // the last statement records that all the others have run — the boot trusts it instead of guessing from objects
  // … and only raises the mark: beside a newer adapter this one must not take a later generation back
  const mark = statements[statements.length - 1]
  assert.match(mark, /^DO \$\$ BEGIN\n  IF .*obj_description.* < \d+ THEN\n    COMMENT ON TABLE "sudoke"\.events IS 'sudoke kernel schema, generation \d+';/)
  for (const s of statements.slice(0, -1)) {
    // ADD COLUMN IF NOT EXISTS would lock readers out even when there is nothing to add
    assert.doesNotMatch(s, /ADD COLUMN IF NOT EXISTS/)
    if (/^\s*(CREATE|DO)/.test(s)) assert.match(s, /IF (NOT )?EXISTS/, `not re-runnable: ${s.split('\n')[0]}`)
    else assert.match(s, /^UPDATE "sudoke"\.events SET meta = \(meta #>> '\{\}'\)::jsonb WHERE jsonb_typeof\(meta\) = 'string'$/, s)
  }
  for (const table of KERNEL_TABLES) assert.ok(statements.some((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS "sudoke".${table} (`)), table)
  // the schema name is the only variable — quoted wherever it is an identifier, plain in index names
  const other = kernelSchemaStatements('app_kernel')
  assert.equal(other.length, statements.length)
  assert.ok(other.every((s) => !/"sudoke"|idx_sudoke/.test(s)))
  assert.ok(other.some((s) => s.includes('"idx_app_kernel_events_op"')))
  // under a long schema name the four index names stay four names, each one Postgres keeps whole
  for (const long of ['s'.repeat(60), 'review_' + '한'.repeat(17)]) {
    const names = kernelSchemaStatements(long).flatMap((s) => /^CREATE INDEX IF NOT EXISTS "([^"]+)"/.exec(s)?.[1] ?? [])
    assert.equal(new Set(names).size, 4, long)
    assert.ok(names.every((n) => Buffer.byteLength(n) <= 63), names.join(' '))
  }
  assert.match(kernelSchemaStatements('we"ird')[0], /CREATE SCHEMA IF NOT EXISTS "we""ird"/, 'identifiers are quoted, never spliced raw')
})
