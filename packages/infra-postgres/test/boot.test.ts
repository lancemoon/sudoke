/**
 * How the Postgres engine boots, recovers and answers its lookups — the parts the shared conformance suite
 * cannot see from outside. Each case is a deployment that used to break: a process started before its
 * database, several instances meeting an empty one at once, a role without DDL rights, a cold start that
 * repeated the whole DDL, a stdio server whose protocol channel received the driver's notices.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, createServer, type Server, type Socket } from 'node:net'
import postgres from 'postgres'
import { kernelSchemaSql, postgresStorage, type PostgresStorageOptions } from '../src/index.js'
import { assertThrowawayTarget, BASE_SCHEMA, maybe, PG_URL } from './pg-env.js'

const LOCK_KEY = 0x5355424f // 'SUBO' — this file's own write lane
const admin = PG_URL ? postgres(PG_URL, { prepare: false, max: 2, onnotice: () => {} }) : null
const schemas: string[] = []
const roles: string[] = []

test.before(async () => {
  if (admin) await assertThrowawayTarget(admin)
})
test.after(async () => {
  if (!admin) return
  for (const s of schemas) await admin.unsafe(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
  for (const r of roles) await admin.unsafe(`DROP OWNED BY ${r}; DROP ROLE ${r}`)
  await admin.end({ timeout: 5 })
})

const freshSchema = () => {
  const s = `${BASE_SCHEMA}_boot_${schemas.length + 1}_${Date.now() % 100000}`
  schemas.push(s)
  return s
}
const open = (schema: string, extra: Partial<PostgresStorageOptions> = {}) => {
  const statements: string[] = []
  const port = postgresStorage({
    url: PG_URL!, schema, jwtSecret: 'pg-boot-secret', lockKey: LOCK_KEY, ...extra,
    options: { debug: (_c, q) => void statements.push(String(q)), ...extra.options },
  })
  return { port, statements }
}
const isDdl = (q: string) => /^\s*(CREATE|ALTER|DROP)\b/i.test(q)
const booted = async (schema: string) => {
  const { port } = open(schema)
  await port.delegationById('x')
  await port.close()
}

maybe('an adapter started before its database recovers by itself — the failure is reported, not remembered', async () => {
  const schema = freshSchema()
  const target = new URL(PG_URL!)
  // a port nobody listens on yet
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
  const { port: free } = probe.address() as { port: number }
  await new Promise((r) => probe.close(r))
  const url = new URL(PG_URL!)
  url.hostname = '127.0.0.1'
  url.port = String(free)
  const { port } = open(schema, { url: url.href, options: { connect_timeout: 2 } })
  let proxy: Server | undefined
  const sockets = new Set<Socket>()
  try {
    await assert.rejects(() => port.delegationById('x'), /ECONNREFUSED/)
    await assert.rejects(() => port.sql.prepare('SELECT 1').get(), /ECONNREFUSED/, 'still down — still reported')
    proxy = createServer((client) => {
      const server = connect({ host: target.hostname, port: Number(target.port || 5432) })
      for (const s of [client, server]) sockets.add(s.on('error', () => { client.destroy(); server.destroy() }))
      client.pipe(server).pipe(client)
    })
    await new Promise<void>((r) => proxy!.listen(free, '127.0.0.1', r))
    assert.equal(await port.delegationById('x'), undefined, 'the database is up: the same instance works, tables included')
    await port.appendAuditRow('{}')
    assert.equal((await port.ledgerRows(0, 5, true)).length, 1)
  } finally {
    await port.close()
    for (const s of sockets) s.destroy()
    proxy?.close()
  }
})

maybe('many instances meeting one empty database take turns — every first boot succeeds', async () => {
  const schema = freshSchema()
  const instances = Array.from({ length: 8 }, () => open(schema, { options: { max: 1 } }))
  const results = await Promise.allSettled(instances.map(({ port }) => port.delegationById('x')))
  await Promise.all(instances.map(({ port }) => port.close()))
  assert.deepEqual(results.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), [])
})

maybe('a boot on an up-to-date schema is one catalog read — no DDL, and no rights to do any', async () => {
  const schema = freshSchema()
  await booted(schema)
  const again = open(schema)
  await again.port.delegationById('x')
  await again.port.close()
  assert.deepEqual(again.statements.filter(isDdl), [])
  assert.equal(again.statements.filter((q) => /pg_catalog\.pg_class/.test(q)).length, 1)
  assert.ok(!again.statements.some((q) => /pg_advisory/.test(q)), 'a cold start does not queue behind a long writer')

  // a role that may read and write the tables, nothing more — the default options work for it now
  const role = `${schema}_rw`
  roles.push(role)
  await admin!.unsafe(`CREATE ROLE ${role} NOLOGIN; GRANT USAGE ON SCHEMA ${schema} TO ${role}; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`)
  const limited = open(schema, { options: { connection: { role } as never } })
  try {
    assert.equal(((await limited.port.sql.prepare('SELECT current_user AS u').get()) as { u: string }).u, role, 'the case really runs as the limited role')
    await limited.port.immediate(() => limited.port.appendAuditRow('{}'))
    assert.equal((await limited.port.ledgerRows(0, 5, true)).length, 1)
  } finally {
    await limited.port.close()
  }
})

/** Takes a schema back to what adapters up to 0.8 left: no generation recorded, the newest index unknown */
const asOlderVersionLeftIt = (schema: string) => admin!.unsafe(`COMMENT ON TABLE ${schema}.events IS NULL; DROP INDEX IF EXISTS ${schema}."idx_${schema}_events_aggregate"`)

maybe('a schema of the previous generation is upgraded once, in place', async () => {
  const schema = freshSchema()
  await booted(schema)
  await asOlderVersionLeftIt(schema)
  const first = open(schema)
  await first.port.delegationById('x')
  await first.port.close()
  assert.ok(first.statements.some((q) => /CREATE INDEX IF NOT EXISTS .*_events_aggregate"/.test(q)))
  const second = open(schema)
  await second.port.delegationById('x')
  await second.port.close()
  assert.deepEqual(second.statements.filter(isDdl), [])
})

maybe('an index built ahead of the upgrade hides nothing — the repairs beside it still run', async () => {
  const schema = freshSchema()
  await booted(schema)
  await asOlderVersionLeftIt(schema)
  // an operation of two events whose envelopes infra ≤ 0.6.3 stored as JSON strings …
  await admin!.unsafe(`INSERT INTO ${schema}.events (ts, kind, type, aggregate_type, aggregate_id, payload, meta)
    SELECT '2026-01-01T00:00:00.000Z', 'domain', 'item.changed', 'item', i::text, '{}', to_jsonb('{"operationId":"op-old","commandName":"x"}'::text) FROM generate_series(1, 2) i`)
  // … and the step the operations guide offers for large ledgers
  await admin!.unsafe(`CREATE INDEX CONCURRENTLY "idx_${schema}_events_aggregate" ON ${schema}.events (aggregate_id, seq) WHERE kind = 'domain'`)
  const { port } = open(schema)
  try {
    assert.equal((await port.operationLedger!.eventsOfOperation('op-old')).length, 2, 'an undo that sees half an operation restores half of it')
  } finally {
    await port.close()
  }
})

/** The type of the ledger's sequence, and how far the identity behind it counts */
const sequenceOf = async (schema: string) => {
  const [column] = await admin!.unsafe(`SELECT data_type FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = 'events' AND column_name = 'seq'`)
  const [identity] = await admin!.unsafe(`SELECT data_type, max_value::text AS max, last_value::text AS last FROM pg_sequences WHERE schemaname = '${schema}' AND sequencename = 'events_seq_seq'`)
  return { column: column.data_type, identity: identity.data_type, max: identity.max, last: identity.last }
}
/** What the application role of a long-lived ledger meets at the 2,147,483,648th row: reads and lookups by number */
const crossTheOldLimit = async (schema: string) => {
  await admin!.unsafe(`SELECT setval('${schema}.events_seq_seq', ${2 ** 31 - 1})`) // the last number a 4-byte integer holds
  const { port } = open(schema)
  try {
    const meta = { operationId: 'op-far', commandName: 'item.change' }
    const e = (id: string) => ({ type: 'item.changed', aggregate_type: 'item', aggregate_id: id, payload: { id } })
    const seqs = await port.immediate(async () => [
      await port.operationLedger!.appendDomainRowWithMeta(e('far'), new Date().toISOString(), meta),
      await port.appendDomainRow(e('far'), new Date().toISOString()),
    ])
    assert.deepEqual(seqs, [2 ** 31, 2 ** 31 + 1], 'numbers, not the text the driver makes of a BIGINT')
    await port.appendAuditRow('{}')
    assert.deepEqual((await port.ledgerRows(2 ** 31 - 1, 10, true)).map((r) => r.seq), [2 ** 31, 2 ** 31 + 1, 2 ** 31 + 2])
    assert.equal((await port.domainEventRowBySeq(2 ** 31))?.seq, 2 ** 31)
    assert.deepEqual((await port.domainEventRowsAfter(2 ** 31, {})).map((r) => r.seq), [2 ** 31 + 1])
    assert.deepEqual((await port.operationLedger!.eventsOfOperation('op-far')).map((r) => r.seq), [2 ** 31])
    assert.equal((await port.latestDomainEventRow('item.changed', 'far', 2 ** 31 + 1))?.seq, 2 ** 31)
  } finally {
    await port.close()
  }
}

maybe('the ledger\'s sequence is a BIGINT — a new database counts past the 2,147,483,647th row', async () => {
  const schema = freshSchema()
  await booted(schema)
  assert.deepEqual(await sequenceOf(schema), { column: 'bigint', identity: 'bigint', max: '9223372036854775807', last: null })
  await crossTheOldLimit(schema)
})

/** The ledger table as infra 0.9 and 0.10 created it (generation 1) */
const asGenerationOneLeftIt = (schema: string) =>
  admin!.unsafe(`CREATE SCHEMA ${schema};
    CREATE TABLE ${schema}.events (
      seq INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ts TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      version INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, type TEXT NOT NULL,
      aggregate_type TEXT, aggregate_id TEXT, payload TEXT NOT NULL, meta JSONB);
    CREATE INDEX "idx_${schema}_events_kind" ON ${schema}.events (kind, seq);
    COMMENT ON TABLE ${schema}.events IS 'sudoke kernel schema, generation 1';
    INSERT INTO ${schema}.events (ts, kind, type, aggregate_type, aggregate_id, payload)
      SELECT '2026-01-01T00:00:00.000Z', 'domain', 'item.changed', 'item', i::text, '{}' FROM generate_series(1, 3) i`)

for (const [how, upgrade] of [
  ['by the boot', booted],
  ['by the migration script', async (schema: string) => void (await admin!.unsafe(kernelSchemaSql(schema)))],
] as const)
  maybe(`an INTEGER sequence is widened in place ${how} — rows, numbers and the next number stay`, async () => {
    const schema = freshSchema()
    await asGenerationOneLeftIt(schema)
    assert.equal((await sequenceOf(schema)).column, 'integer')
    await upgrade(schema)
    assert.deepEqual(await sequenceOf(schema), { column: 'bigint', identity: 'bigint', max: '9223372036854775807', last: '3' })
    const { port, statements } = open(schema)
    try {
      assert.deepEqual((await port.ledgerRows(0, 10, true)).map((r) => [r.seq, r.aggregate_id]), [[1, '1'], [2, '2'], [3, '3']])
      assert.equal(await port.appendDomainRow({ type: 'item.changed', aggregate_type: 'item', aggregate_id: '4', payload: {} }, new Date().toISOString()), 4)
      assert.deepEqual(statements.filter(isDdl), [], 'once: the next boot finds nothing to do')
    } finally {
      await port.close()
    }
    // applied again — by an app that keeps the script in its migrations — it does not rewrite the table
    const fileOf = async () => (await admin!.unsafe(`SELECT pg_relation_filenode('${schema}.events') AS file`))[0].file
    const before = await fileOf()
    await admin!.unsafe(kernelSchemaSql(schema))
    assert.equal(await fileOf(), before)
    await crossTheOldLimit(schema)
  })

// The one step that does lock readers out, widening the sequence, is not needed here: these tables have the wide one
maybe('readers go on while an older schema is upgraded', async () => {
  const schema = freshSchema()
  await booted(schema)
  await asOlderVersionLeftIt(schema)
  const reader = postgres(PG_URL!, { prepare: false, max: 1, onnotice: () => {} })
  const { port } = open(schema, { options: { connection: { lock_timeout: '3s' } as never } })
  try {
    // a transaction that has read the ledger and is still open: a step that locks readers out would wait for it
    await reader.begin(async (tx) => {
      await tx.unsafe(`SELECT count(*) FROM ${schema}.events`)
      assert.equal(await port.delegationById('x'), undefined, 'the upgrade finished beside the open reader')
    })
  } finally {
    await port.close()
    await reader.end({ timeout: 5 })
  }
})

/** Takes a schema back to what infra 0.11 left (generation 2), with a history in it */
const asGenerationTwoLeftIt = async (schema: string) => {
  await booted(schema)
  await admin!.unsafe(`DROP TABLE ${schema}.attempts; COMMENT ON TABLE ${schema}.events IS 'sudoke kernel schema, generation 2';
    CREATE TABLE ${schema}.users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, password TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
    INSERT INTO ${schema}.users (id, email, name, role, password) VALUES ('u1', 'a@t.dev', 'A', 'clerk', 'x');
    INSERT INTO ${schema}.events (ts, kind, type, aggregate_type, aggregate_id, payload) VALUES
      ('2026-01-01T00:00:00.000Z', 'domain', 'item.changed', 'item', 'a', '{}'), ('2026-01-01T00:00:01.000Z', 'audit', 'audit.command', 'system', '-', '{"result":"refused"}')`)
}
const generationIn = async (schema: string) => (await admin!.unsafe(`SELECT obj_description('${schema}.events'::regclass, 'pg_class') AS mark`))[0].mark

for (const [how, upgrade] of [
  ['by the boot', booted],
  ['by the migration script', async (schema: string) => void (await admin!.unsafe(kernelSchemaSql(schema)))],
] as const)
  maybe(`generation 3 adds the attempts table ${how} — what was recorded before stays in the ledger`, async () => {
    const schema = freshSchema()
    await asGenerationTwoLeftIt(schema)
    const ledger = async () => [...(await admin!.unsafe(`SELECT * FROM ${schema}.events ORDER BY seq`))]
    const accounts = async () => [...(await admin!.unsafe(`SELECT u.*, c.is_nullable FROM ${schema}.users u, information_schema.columns c WHERE c.table_schema = '${schema}' AND c.table_name = 'users' AND c.column_name = 'password'`))]
    const before = await ledger()
    const people = await accounts()
    await upgrade(schema)
    assert.equal(await generationIn(schema), 'sudoke kernel schema, generation 3')
    assert.deepEqual(await ledger(), before)
    const { port, statements } = open(schema, { ensureSchema: false })
    try {
      assert.deepEqual([people.length, await accounts()], [1, people], 'the accounts are not the kernel\'s any more, and nothing touches them')
      assert.deepEqual(await port.attemptLog.rows(0, 10, true), [])
      await port.attemptLog.append({ ts: new Date().toISOString(), result: 'refused', command: 'c', payload: '{}' })
      assert.equal((await port.attemptLog.rows(0, 10, true)).length, 1)
      assert.equal(port.attemptLog.outsideWriteLane, true)
      assert.ok(!statements.some((q) => /pg_advisory/.test(q)), 'the lane is not even asked for')
    } finally {
      await port.close()
    }
  })

maybe('ensureSchema: false does not run on an older generation — it says which one it found, and runs once the script was applied', async () => {
  for (const [older, left] of [['generation 2', asGenerationTwoLeftIt], ['generation 0', async (s: string) => (await booted(s), void (await asOlderVersionLeftIt(s)))]] as const) {
    const schema = freshSchema()
    await left(schema)
    const { port } = open(schema, { ensureSchema: false })
    try {
      await assert.rejects(() => port.delegationById('x'), (err: Error) => {
        assert.match(err.message, new RegExp(`schema "${schema}" .*${older}.* needs generation 3`))
        assert.ok(err.message.includes(`kernelSchemaSql('${schema}')`) && err.message.includes('sql/kernel-schema.sql'), err.message)
        return true
      })
      await admin!.unsafe(kernelSchemaSql(schema))
      assert.equal(await port.delegationById('x'), undefined, 'the same instance goes on')
    } finally {
      await port.close()
    }
  }
})

maybe('a newer generation is no reason to stop — the database is upgraded first, the code later', async () => {
  const schema = freshSchema()
  await booted(schema)
  await admin!.unsafe(`COMMENT ON TABLE ${schema}.events IS 'sudoke kernel schema, generation 9'`)
  for (const ensureSchema of [true, false]) {
    const { port, statements } = open(schema, { ensureSchema })
    assert.equal(await port.delegationById('x'), undefined)
    await port.close()
    assert.deepEqual(statements.filter(isDdl), [])
  }
  await admin!.unsafe(kernelSchemaSql(schema))
  assert.equal(await generationIn(schema), 'sudoke kernel schema, generation 9')
})

maybe('a table of the app that is called attempts stops the upgrade — by name, and nothing is changed', async () => {
  const schema = freshSchema()
  await asGenerationTwoLeftIt(schema)
  await admin!.unsafe(`CREATE TABLE ${schema}.attempts (id TEXT PRIMARY KEY, score INTEGER)`)
  const { port } = open(schema)
  try {
    await assert.rejects(() => port.delegationById('x'), /table named attempts that is not the kernel's.*[Rr]ename/)
    assert.equal(await generationIn(schema), 'sudoke kernel schema, generation 2')
    await admin!.unsafe(`ALTER TABLE ${schema}.attempts RENAME TO quiz_attempts`)
    assert.equal(await port.delegationById('x'), undefined, 'renamed: the same instance goes on')
  } finally {
    await port.close()
  }
})

maybe('the once-per-process check tells databases apart, however they were named', async () => {
  const schema = freshSchema()
  await admin!.unsafe(kernelSchemaSql(schema))
  const known = open(schema, { ensureSchema: false })
  await known.port.delegationById('x')
  await known.port.close()
  // the same URL, another database through the driver options: its missing tables are reported by name
  const other = open(schema, { ensureSchema: false, options: { database: 'postgres' } })
  try {
    await assert.rejects(() => other.port.delegationById('x'), /kernel tables are missing in schema/)
  } finally {
    await other.port.close()
  }
})

maybe('ensureSchema: false verifies a database once per process, and needs no array types', async () => {
  const schema = freshSchema()
  await admin!.unsafe(kernelSchemaSql(schema))
  const reads: number[] = []
  for (let i = 0; i < 3; i++) {
    // what an app on Cloudflare Workers does: a storage per request
    const { port, statements } = open(schema, { ensureSchema: false, options: { fetch_types: false } })
    assert.equal(await port.delegationById('x'), undefined)
    await port.close()
    reads.push(statements.filter((q) => /pg_catalog/.test(q)).length)
  }
  assert.deepEqual(reads, [1, 0, 0])
})

maybe('audit rows of older adapters leave the port with a zone — the stored row is not touched', async () => {
  const schema = freshSchema()
  const { port } = open(schema)
  try {
    await port.appendAuditRow('{}')
    const insert = (ts: string) => admin!.unsafe(`INSERT INTO ${schema}.events (ts, kind, type, payload) VALUES ($1, 'audit', 'audit.command', '{}')`, [ts])
    await insert('2026-12-17 14:36:51.333052')
    await insert('2026-12-17 14:36:51')
    await insert('2026-12-17 14:36:51.3')
    const rows = await port.ledgerRows(0, 10, true)
    assert.deepEqual(rows.slice(1).map((r) => r.ts), ['2026-12-17T14:36:51.333Z', '2026-12-17T14:36:51.000Z', '2026-12-17T14:36:51.300Z'])
    const stored = (await admin!.unsafe(`SELECT ts FROM ${schema}.events ORDER BY seq`)) as unknown as Array<{ ts: string }>
    assert.equal(stored[1].ts, '2026-12-17 14:36:51.333052', 'the ledger is never rewritten')
    assert.match(stored[0].ts, /T.*Z$/, 'new rows are stored in the one format')
  } finally {
    await port.close()
  }
})

maybe('server notices never reach stdout — that channel can belong to an MCP stdio server', async () => {
  const schema = freshSchema()
  await admin!.unsafe(`CREATE SCHEMA ${schema}`) // "schema already exists, skipping" is a notice of the boot DDL
  const { log } = console
  const printed: unknown[][] = []
  console.log = (...args: unknown[]) => void printed.push(args)
  const heard: string[] = []
  try {
    const quiet = open(schema)
    await quiet.port.sql.exec("DO $$ BEGIN RAISE NOTICE 'hello'; END $$")
    await quiet.port.close()
    const listening = open(schema, { options: { onnotice: (n) => void heard.push(String(n.message)) } })
    await listening.port.sql.exec("DO $$ BEGIN RAISE NOTICE 'hello'; END $$")
    await listening.port.close()
  } finally {
    console.log = log
  }
  assert.deepEqual(printed, [])
  assert.deepEqual(heard, ['hello'], 'an app that wants them asks for them')
})

maybe('every ledger lookup can be answered by an index made for it — the statements the adapter really sends, explained', async () => {
  const schema = freshSchema()
  const { port, statements } = open(schema)
  const op = port.operationLedger!
  try {
    const sent = async (call: () => Promise<unknown>) => {
      await call()
      return statements[statements.length - 1]
    }
    const cases: Array<[string, string, string]> = [
      ['the events of one operation', 'events_op', await sent(() => op.eventsOfOperation('op-1'))],
      ['the compensation of an operation', 'events_undo', await sent(() => op.compensationsOf('op-1'))],
      ['the latest event of an aggregate', 'events_aggregate', await sent(() => port.latestDomainEventRow('a', 'b'))],
      ['the latest event before a sequence', 'events_aggregate', await sent(() => port.latestDomainEventRow('a', 'b', 9))],
      ['later events of an aggregate', 'events_aggregate', await sent(() => port.domainEventRowsAfter(1, { aggregateIds: ['b'] }))],
      ['one kind of row, newest first', 'events_kind', await sent(() => port.ledgerRows(0, 50, false, { kind: 'domain' }))],
    ]
    // a history long enough for the planner to care, spread over many aggregates and operations
    await admin!.unsafe(`INSERT INTO ${schema}.events (ts, kind, type, aggregate_type, aggregate_id, payload, meta)
      SELECT '2026-01-01T00:00:00.000Z', CASE WHEN i % 2 = 0 THEN 'domain' ELSE 'audit' END, 'a', 'item', 'agg' || (i % 2000), '{}', jsonb_build_object('operationId', 'op-' || i, 'undoOfOperationId', 'op-' || (i + 1)) FROM generate_series(1, 20000) i`)
    await admin!.unsafe(`ANALYZE ${schema}.events`)
    for (const [label, index, sql] of cases) {
      const args = { 'events_op': ['op-1'], 'events_undo': ['op-1'], 'events_kind': [0, 50, 'domain'], 'events_aggregate': /seq < \$3/.test(sql) ? ['a', 'agg4', 9000] : /type=\$1/.test(sql) ? ['a', 'agg4'] : [1, 'agg4'] }[index]!
      const plan = ((await admin!.unsafe(`EXPLAIN ${sql}`, args as never[])) as unknown as Array<Record<string, string>>).map((r) => r['QUERY PLAN']).join('\n')
      // (newest rows of a common kind: walking the primary key backwards is just as good, and the planner may say so)
      assert.match(plan, index === 'events_kind' ? /Index Scan/ : new RegExp(`idx_${schema}_${index}`), `${label}:\n${plan}`)
      assert.doesNotMatch(plan, /Seq Scan/, `${label} must not read the whole ledger:\n${plan}`)
    }
  } finally {
    await port.close()
  }
})

if (!PG_URL) console.log('ℹ️ PG boot suite SKIPPED — set PG_TEST_URL to run it against a real Postgres')

maybe('an app whose accounts are elsewhere gets no table for them — a new database holds what the kernel needs and no more', async () => {
  const schema = freshSchema()
  await booted(schema)
  const tables = (await admin!.unsafe(`SELECT table_name FROM information_schema.tables WHERE table_schema = '${schema}' ORDER BY 1`)).map((r) => r.table_name)
  assert.deepEqual(tables, ['attempts', 'delegations', 'events', 'idempotency'])
})
