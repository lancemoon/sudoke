/**
 * The kernel tables' DDL — ONE source for both ways of creating them:
 *  - the adapter's boot (`postgresStorage({ ensureSchema: true })`, the default) executes these
 *    statements when the database is at an older generation or an object is missing;
 *  - `sql/kernel-schema.sql` (shipped in the package, generated from this module for the schema
 *    name `sudoke`) is the same text for apps that own their DDL through migrations and run the
 *    adapter with `ensureSchema: false`.
 * Every statement is idempotent (IF NOT EXISTS / a change tested for first / a self-limiting UPDATE), so applying the file to a
 * database the adapter already booted on — or the reverse — changes nothing.
 *
 * Only what the kernel itself needs lives here (events · delegations · idempotency · attempts). A `users` table, which these
 * statements created up to 0.11, belongs to @sudoke/identity since: a database that has one keeps it untouched, and an app whose accounts are
 * elsewhere gets none. Projection tables are the app's — they may live in any schema (see `rebuild`).
 */
import { createHash } from 'node:crypto'
import type { StorageSchemaStatus } from '@sudoke/kernel'

/** Quote an identifier — schema and index names are configuration, never caller text with parameters */
export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`
const quoteText = (text: string): string => `'${text.replace(/'/g, "''")}'`

/** The kernel tables an adapter instance owns inside its schema */
export const KERNEL_TABLES = ['events', 'delegations', 'idempotency', 'attempts'] as const

/** Postgres cuts identifiers at 63 bytes. Under a long schema name the four index names would be cut to ONE name
 * (three indexes never created), so such a schema gets a digest of its name instead; every shorter name keeps the
 * index names it always had. */
const indexName = (schema: string, suffix: string): string => {
  const plain = `idx_${schema}_${suffix}`
  return Buffer.byteLength(plain) <= 63 ? plain : `idx_${createHash('sha256').update(schema).digest('hex').slice(0, 16)}_${suffix}`
}

const INDEX_SUFFIXES = ['events_kind', 'events_op', 'events_undo', 'events_aggregate'] as const

/** Every object the statements below create */
export const kernelObjects = (schema: string): string[] => [...KERNEL_TABLES, ...INDEX_SUFFIXES.map((suffix) => indexName(schema, suffix))]

/** The generation of the statements below. The last of them writes it on the ledger table, so a boot can tell that
 * they have ALL run — the presence of an object cannot: an index somebody built ahead of an upgrade says nothing
 * about the repairs beside it. Raise the number with every change to the statements. */
export const KERNEL_SCHEMA_GENERATION = 3
const GENERATION_MARK = 'sudoke kernel schema, generation '

/** The generation a database is at, read back from the comment of its events table — 0 for tables that an adapter
 * up to 0.8 created */
export const generationOf = (eventsComment: string | null | undefined): number =>
  eventsComment?.startsWith(GENERATION_MARK) ? Number.parseInt(eventsComment.slice(GENERATION_MARK.length), 10) || 0 : 0

/** Whether a database is ready for this version of the package — PostgresStorage.schemaStatus() answers it */
export interface KernelSchemaStatus extends StorageSchemaStatus {
  readonly schema: string
  readonly generation: number
  readonly needed: number
}

/** The verdict on what a look into the catalog found: the relations that are there, with their comments */
export function schemaStatusOf(database: string, schema: string, present: ReadonlyMap<string, string | null>): KernelSchemaStatus {
  const generation = generationOf(present.get('events'))
  const missing = KERNEL_TABLES.filter((t) => !present.has(t))
  const status = { engine: 'Postgres', database, schema, generation, needed: KERNEL_SCHEMA_GENERATION, missing }
  if (present.has('events') && present.has('delegations') && generation < KERNEL_SCHEMA_GENERATION)
    return {
      ...status,
      problem:
        `the kernel tables in schema "${schema}" are of generation ${generation}, and this version needs generation ${KERNEL_SCHEMA_GENERATION}` +
        `${missing.length > 0 ? ` (missing: ${missing.join(', ')})` : ''}. Apply the kernel DDL again in a migration ` +
        `(kernelSchemaSql('${schema}') from @sudoke/infra-postgres prints it, sql/kernel-schema.sql is the same for the schema "sudoke") — it is safe to repeat, and the version before runs on it.`,
    }
  if (missing.length > 0)
    return {
      ...status,
      problem:
        `kernel tables are missing in schema "${schema}" — [${missing.join(', ')}]. ` +
        `Apply the kernel DDL in a migration (sql/kernel-schema.sql in @sudoke/infra-postgres, or kernelSchemaSql('${schema}')), or drop ensureSchema: false to let the adapter create them.`,
    }
  return status
}

/** The idempotent statements that create (or upgrade in place) the kernel tables in `schema` */
export function kernelSchemaStatements(schema: string): string[] {
  const S = quoteIdent(schema)
  // the dollar quote around the DO body — one the schema name cannot end early
  let tag = '$$'
  while (schema.includes(tag)) tag = `$k${tag.slice(1)}`
  const index = (suffix: (typeof INDEX_SUFFIXES)[number]) => quoteIdent(indexName(schema, suffix))
  return [
    `CREATE SCHEMA IF NOT EXISTS ${S}`,
    `CREATE TABLE IF NOT EXISTS ${S}.events (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  version INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  aggregate_type TEXT,
  aggregate_id TEXT,
  payload TEXT NOT NULL,
  meta JSONB
)`,
    // sequence migration (generation 2): the ledger grows with every write and is never emptied — a 4-byte
    // sequence ends at 2,147,483,647, and with it every write. The identity's own sequence is widened by the same
    // statement. This one rewrites the table and locks readers out meanwhile, so it runs only where it is needed,
    // and before the index builds below.
    `DO ${tag} BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = ${quoteText(`${S}.events`)}::regclass AND attname = 'seq' AND atttypid = 'pg_catalog.int4'::regtype) THEN
    ALTER TABLE ${S}.events ALTER COLUMN seq TYPE BIGINT;
  END IF;
END ${tag}`,
    `CREATE INDEX IF NOT EXISTS ${index('events_kind')} ON ${S}.events (kind, seq)`,
    // operation-ledger migration: legacy databases gain the envelope column in place (old rows stay NULL).
    // Tested by hand, because ADD COLUMN IF NOT EXISTS locks readers out of the table even when the column is
    // there — and in one transaction that lock would last through the index builds below.
    `DO ${tag} BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = ${quoteText(`${S}.events`)}::regclass AND attname = 'meta' AND NOT attisdropped) THEN
    ALTER TABLE ${S}.events ADD COLUMN meta JSONB;
  END IF;
END ${tag}`,
    // envelope repair: adapters up to 0.6.3 double-encoded the envelope into a JSONB string scalar,
    // which every meta->>'…' lookup misses. Unwrap those rows in place — once every envelope is an
    // object the statement matches nothing.
    `UPDATE ${S}.events SET meta = (meta #>> '{}')::jsonb WHERE jsonb_typeof(meta) = 'string'`,
    `CREATE INDEX IF NOT EXISTS ${index('events_op')} ON ${S}.events ((meta->>'operationId')) WHERE meta IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${index('events_undo')} ON ${S}.events ((meta->>'undoOfOperationId')) WHERE meta IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS ${S}.delegations (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
)`,
    `CREATE TABLE IF NOT EXISTS ${S}.idempotency (
  subject_id TEXT NOT NULL,
  act TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL,
  request_key TEXT NOT NULL,
  input_hash TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, act, command, request_key)
)`,
    // attempts that did not succeed (generation 3): a table beside the ledger, so that recording one waits for nobody. The
    // name is an ordinary one, and IF NOT EXISTS would take a table of the app for this one: that is asked first.
    `DO ${tag} BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = to_regclass(${quoteText(`${S}.attempts`)}) AND
      (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = c.oid AND attname IN ('seq', 'ts', 'result', 'command', 'payload') AND NOT attisdropped) < 5) THEN
    RAISE EXCEPTION USING MESSAGE = ${quoteText(`The schema ${S} holds a table named attempts that is not the kernel's. Since generation 3 the kernel records refusals, dry runs and redeliveries under that name — rename the app's table, then apply these statements again`)};
  END IF;
END ${tag}`,
    `CREATE TABLE IF NOT EXISTS ${S}.attempts (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts TEXT NOT NULL,
  result TEXT NOT NULL,
  command TEXT NOT NULL,
  payload TEXT NOT NULL
)`,
    // what happened to one aggregate: the latest event of a type, everything after a sequence — undo
    // previews and domain reads ask this, and without the index each one walks the ledger
    `CREATE INDEX IF NOT EXISTS ${index('events_aggregate')} ON ${S}.events (aggregate_id, seq) WHERE kind = 'domain'`,
    // always the last statement: everything above has run
    // never downwards: beside a newer adapter (a rolling deployment) this one must not undo its mark
    `DO ${tag} BEGIN
  IF COALESCE(NULLIF(substring(COALESCE(pg_catalog.obj_description(${quoteText(`${S}.events`)}::regclass, 'pg_class'), '') from ${quoteText(`^${GENERATION_MARK}([0-9]+)`)}), '')::int, 0) < ${KERNEL_SCHEMA_GENERATION} THEN
    COMMENT ON TABLE ${S}.events IS '${GENERATION_MARK}${KERNEL_SCHEMA_GENERATION}';
  END IF;
END ${tag}`,
  ]
}

/** The same statements as one SQL script (for a migration file) — `sql/kernel-schema.sql` is this
 * text for the schema `sudoke`; call it with your own schema name to generate another. */
export function kernelSchemaSql(schema: string): string {
  return [
    `-- @sudoke/infra-postgres — kernel tables for schema ${quoteIdent(schema)}`,
    '-- Generated from src/schema-sql.ts (the same statements the adapter runs at boot when ensureSchema is on).',
    '-- Idempotent: safe to apply to a new database and to one the adapter already booted on.',
    '--',
    `-- Another schema name: replace ${quoteIdent(schema)} and the idx_${schema}_ index prefix, or generate the`,
    "-- script with kernelSchemaSql('<schema>') (exported by this package).",
    '--',
    '-- These tables are kernel-owned infrastructure reached only through the kernel gate. Keep the schema',
    '-- out of any auto-generated data API (e.g. do not add it to the exposed schemas of a hosted REST layer)',
    '-- and grant it only to the role the app connects with. Where the schema is exposed all the same, lock every one of',
    `-- these tables down there, and again after each upgrade: ${KERNEL_TABLES.join(', ')}. A new table`,
    '-- (attempts since generation 3) comes without grants and policies of its own, and may get the default ones of the platform.',
    '',
    ...kernelSchemaStatements(schema).map((statement) => `${statement};\n`),
  ].join('\n')
}
