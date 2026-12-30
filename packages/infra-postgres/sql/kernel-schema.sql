-- @sudoke/infra-postgres — kernel tables for schema "sudoke"
-- Generated from src/schema-sql.ts (the same statements the adapter runs at boot when ensureSchema is on).
-- Idempotent: safe to apply to a new database and to one the adapter already booted on.
--
-- Another schema name: replace "sudoke" and the idx_sudoke_ index prefix, or generate the
-- script with kernelSchemaSql('<schema>') (exported by this package).
--
-- These tables are kernel-owned infrastructure reached only through the kernel gate. Keep the schema
-- out of any auto-generated data API (e.g. do not add it to the exposed schemas of a hosted REST layer)
-- and grant it only to the role the app connects with. Where the schema is exposed all the same, lock every one of
-- these tables down there, and again after each upgrade: events, delegations, idempotency, attempts. A new table
-- (attempts since generation 3) comes without grants and policies of its own, and may get the default ones of the platform.

CREATE SCHEMA IF NOT EXISTS "sudoke";

CREATE TABLE IF NOT EXISTS "sudoke".events (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
  version INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  aggregate_type TEXT,
  aggregate_id TEXT,
  payload TEXT NOT NULL,
  meta JSONB
);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = '"sudoke".events'::regclass AND attname = 'seq' AND atttypid = 'pg_catalog.int4'::regtype) THEN
    ALTER TABLE "sudoke".events ALTER COLUMN seq TYPE BIGINT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_sudoke_events_kind" ON "sudoke".events (kind, seq);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = '"sudoke".events'::regclass AND attname = 'meta' AND NOT attisdropped) THEN
    ALTER TABLE "sudoke".events ADD COLUMN meta JSONB;
  END IF;
END $$;

UPDATE "sudoke".events SET meta = (meta #>> '{}')::jsonb WHERE jsonb_typeof(meta) = 'string';

CREATE INDEX IF NOT EXISTS "idx_sudoke_events_op" ON "sudoke".events ((meta->>'operationId')) WHERE meta IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_sudoke_events_undo" ON "sudoke".events ((meta->>'undoOfOperationId')) WHERE meta IS NOT NULL;

CREATE TABLE IF NOT EXISTS "sudoke".delegations (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS "sudoke".idempotency (
  subject_id TEXT NOT NULL,
  act TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL,
  request_key TEXT NOT NULL,
  input_hash TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (subject_id, act, command, request_key)
);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid = to_regclass('"sudoke".attempts') AND
      (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = c.oid AND attname IN ('seq', 'ts', 'result', 'command', 'payload') AND NOT attisdropped) < 5) THEN
    RAISE EXCEPTION USING MESSAGE = 'The schema "sudoke" holds a table named attempts that is not the kernel''s. Since generation 3 the kernel records refusals, dry runs and redeliveries under that name — rename the app''s table, then apply these statements again';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "sudoke".attempts (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts TEXT NOT NULL,
  result TEXT NOT NULL,
  command TEXT NOT NULL,
  payload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_sudoke_events_aggregate" ON "sudoke".events (aggregate_id, seq) WHERE kind = 'domain';

DO $$ BEGIN
  IF COALESCE(NULLIF(substring(COALESCE(pg_catalog.obj_description('"sudoke".events'::regclass, 'pg_class'), '') from '^sudoke kernel schema, generation ([0-9]+)'), '')::int, 0) < 3 THEN
    COMMENT ON TABLE "sudoke".events IS 'sudoke kernel schema, generation 3';
  END IF;
END $$;
