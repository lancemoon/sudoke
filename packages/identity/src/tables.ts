/**
 * The two tables of this package: their names, their DDL for both engines, and what a missing one is called.
 *
 *  - `users` — the accounts. Up to kernel 0.14 the engines created it; it stays where it is, as it is. Whose rows they are is up to the app: written by
 *    its projection rules, by `ensureUser`, or both.
 *  - `user_credentials` — the vault, the one place for password hashes. It is outside the ledger: no event and no audit record holds a
 *    hash, and a replay neither empties nor fills it. It has no foreign key to `users` on purpose, because a replay empties that table
 *    where it is backed by the ledger, and must not take the passwords along. A row says two things: the hash, or `''` for "this account has no
 *    password", and when it was written. Where there is a row, it alone counts (vault.ts).
 *
 * Both are in the kernel's schema on an engine that has schemas. The package uses the kernel's public handles alone, so it works on every engine
 * whose dialect has the few statements here.
 *
 * Internal module, except the DDL functions, the names for the projector and ensureIdentityTables.
 */
import type { SqlDialect } from '@sudoke/kernel'
import { api, checkKernel } from './kernel.js'

const { db, storageOf } = api

export const VAULT = 'user_credentials'
const USERS_COLUMNS = ['id', 'email', 'name', 'role', 'status']
/** By these the vault is told from a table of the app. One that has more of its own is left as it is */
const VAULT_COLUMNS = ['user_id', 'password_hash', 'updated_at']

/** What the app adds to the `outsideTables` of its projector, so that a command may set a password (setPassword):
 * `outsideTables: [...identityOutsideTables]` */
export const identityOutsideTables: ReadonlyArray<{ table: string; reason: string }> = Object.freeze([
  Object.freeze({ table: VAULT, reason: 'password hashes of @sudoke/identity — a secret stays out of the ledger, so no event explains them' }),
])

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`
const quoteText = (text: string): string => `'${text.replace(/'/g, "''")}'`
const nameIn = (schema: string | undefined, table: string): string => (schema === undefined ? table : `${quoteIdent(schema)}.${table}`)
/** The table as a statement on the registered storage has to spell it */
export const located = (table: 'users' | typeof VAULT): string => nameIn(storageOf().kernelSchema, table)

const foreignTable = (table: string, where: string) =>
  `${where} holds a table named ${table} that is not the one of @sudoke/identity — rename the app's table, or keep the accounts with an identity source of your own (registerIdentitySource of @sudoke/kernel)`

/** The statements that create the tables, or bring those of kernel 0.14 to what this version needs. Safe to repeat, and the version
 * before runs on what they leave. (On SQLite they add no column to a table that is there; ensureIdentityTables does.)
 *
 * With a schema they are for Postgres and that schema, which has to exist (the kernel's own DDL creates it). Without one they are for SQLite. There
 * `users.password` stays NOT NULL in a file that has the table already, because SQLite cannot take that back from a column:
 * a projection rule that inserts accounts writes `''` for it, which no password ever verifies against. */
export function identitySchemaStatements(schema?: string): string[] {
  const users = nameIn(schema, 'users')
  const tables = [
    `CREATE TABLE IF NOT EXISTS ${users} (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, role TEXT NOT NULL, password TEXT,
  status TEXT NOT NULL DEFAULT 'active'
)`,
    `CREATE TABLE IF NOT EXISTS ${nameIn(schema, VAULT)} (
  user_id TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`,
  ]
  if (schema === undefined) return tables
  let tag = '$$'
  while (schema.includes(tag)) tag = `$i${tag.slice(1)}`
  const block = (body: string) => `DO ${tag} BEGIN\n${body}\nEND ${tag}`
  // both names are ordinary ones, and IF NOT EXISTS would take a table of the app for ours: that is asked first
  const guard = (table: string, columns: readonly string[]) =>
    block(`  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = to_regclass(${quoteText(nameIn(schema, table))}) AND
      (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = c.oid AND attname IN (${columns.map(quoteText).join(', ')}) AND NOT attisdropped) < ${columns.length}) THEN
    RAISE EXCEPTION USING MESSAGE = ${quoteText(foreignTable(table, `The schema ${quoteIdent(schema)}`))};
  END IF;`)
  return [
    guard('users', USERS_COLUMNS),
    guard(VAULT, VAULT_COLUMNS),
    ...tables,
    // passwords are in the vault from now on: an account is added without one. Asked first, because ALTER TABLE locks readers out
    block(`  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = ${quoteText(users)}::regclass AND attname = 'password' AND attnotnull AND NOT attisdropped) THEN
    ALTER TABLE ${users} ALTER COLUMN password DROP NOT NULL;
  END IF;`),
  ]
}

/** The same statements as one script, for a migration file: `identitySchemaSql('sudoke')` for Postgres, `identitySchemaSql()` for SQLite */
export function identitySchemaSql(schema?: string): string {
  return [
    `-- @sudoke/identity — accounts and the password vault${schema === undefined ? ' (SQLite)' : ` for schema ${quoteIdent(schema)}. Apply it after the kernel tables`}.`,
    '-- Safe to repeat, also on the users table that a kernel up to 0.14 created.',
    ...(schema === undefined ? [] : [`-- ${VAULT} holds password hashes: grant it only to the role the app connects with, and keep the schema out of`, '-- any auto-generated data API. A new table comes without grants and policies of its own, and may get the default ones of the platform.']),
    '',
    ...identitySchemaStatements(schema).map((statement) => `${statement};\n`),
  ].join('\n')
}

/** The columns of a table by name, and whether each of them refuses NULL. Empty for a table that is not there */
export async function columnsOf(table: 'users' | typeof VAULT): Promise<Map<string, { required: boolean }>> {
  const { kernelSchema } = storageOf()
  const rows = (await (kernelSchema === undefined
    ? db.prepare(`SELECT name, "notnull" AS required FROM pragma_table_info('${table}')`).all()
    : db.prepare('SELECT attname AS name, attnotnull AS required FROM pg_catalog.pg_attribute WHERE attrelid = to_regclass(?) AND attnum > 0 AND NOT attisdropped').all(located(table)))) as Array<{ name: string; required: unknown }>
  return new Map(rows.map((r) => [r.name, { required: Boolean(r.required) }]))
}

/** Whether the two tables are there as this version needs them. It only looks: for a check before a deployment, where the app applies
 * `identitySchemaSql` by hand. `missing` names tables, and columns as `users.status`; `problem` says what to do, and is absent when all is well */
export async function identityTablesStatus(): Promise<{ missing: string[]; problem?: string }> {
  const { kernelSchema } = storageOf()
  const missing: string[] = []
  let outdated = false
  for (const [table, needed] of [['users', USERS_COLUMNS], [VAULT, VAULT_COLUMNS]] as const) {
    const columns = await columnsOf(table)
    if (columns.size === 0) missing.push(table)
    else missing.push(...needed.filter((c) => !columns.has(c)).map((c) => `${table}.${c}`))
    // SQLite cannot take it back from a column, and the package works with it there
    if (kernelSchema !== undefined && columns.get('password')?.required) outdated = true
  }
  if (missing.length === 0 && !outdated) return { missing }
  const found = missing.length > 0 ? `missing: ${missing.join(', ')}` : 'users.password still has to be filled, as up to kernel 0.14'
  const todo = kernelSchema === undefined ? "call ensureIdentityTables() in the app's schema step" : `apply identitySchemaSql('${kernelSchema}') in a migration, or call ensureIdentityTables() in the app's schema step`
  return { missing, problem: `the tables of @sudoke/identity are not as this version needs them (${found}) — ${todo}` }
}

/** Creates the two tables on the registered storage, or brings those of kernel 0.14 up to date. For the app's schema step, after
 * registerStorage. It only looks when all is well, so call it at every boot. Where the app runs no DDL itself, apply
 * `identitySchemaSql(schema)` in a migration and leave the call out. */
export async function ensureIdentityTables(): Promise<void> {
  checkKernel()
  const { kernelSchema } = storageOf()
  const missingIn = (columns: ReadonlyMap<string, unknown>, needed: readonly string[]) => needed.filter((c) => !columns.has(c))
  const [users, vault] = [await columnsOf('users'), await columnsOf(VAULT)]
  const done = missingIn(users, USERS_COLUMNS).length === 0 && missingIn(vault, VAULT_COLUMNS).length === 0
  if (done && (kernelSchema === undefined || !users.get('password')?.required)) return
  await storageOf().immediate(async () => {
    // the write lane also keeps two processes that boot at once from creating the same table
    const older = await columnsOf('users')
    // files of the first versions have no status
    if (kernelSchema === undefined && older.has('password') && !older.has('status')) await db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'")
    for (const statement of identitySchemaStatements(kernelSchema)) await db.exec(statement)
    for (const [table, needed] of [['users', USERS_COLUMNS], [VAULT, VAULT_COLUMNS]] as const)
      if (missingIn(await columnsOf(table), needed).length > 0) throw new Error(foreignTable(table, 'The database'))
  })
}

/** The words of the kernel's port for a store that is not ready: the caller is not told to sign in again or to retry, and the operator is told what
 * to do */
export function notPrepared(cause?: unknown): Error {
  const { kernelSchema } = storageOf()
  const step = kernelSchema === undefined ? "call ensureIdentityTables() in the app's schema step" : `call ensureIdentityTables() in the app's schema step, or apply identitySchemaSql('${kernelSchema}') in a migration`
  return Object.assign(new Error(`a table of @sudoke/identity is missing${kernelSchema === undefined ? '' : ` in schema "${kernelSchema}"`} (users, ${VAULT}) — ${step}`, { cause }), { code: 'STORAGE_NOT_PREPARED' })
}

/** A read or write of these tables. One that is missing is named as that */
export async function onTables<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown }
    throw code === '42P01' || /^no such table: (users|user_credentials)$/.test(String(message)) ? notPrepared(err) : err
  }
}

/** Puts a hash in place of the one the account had, or '' for none, through the handle the caller may write with */
export async function writeHash(handle: SqlDialect, userId: string, hash: string): Promise<void> {
  await onTables(() =>
    handle
      .prepare(
        `INSERT INTO ${located(VAULT)} (user_id, password_hash, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
      )
      .run(userId, hash, new Date().toISOString()),
  )
}
