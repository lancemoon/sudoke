#!/usr/bin/env node
/**
 * 발행물 실행 점검 — 테스트는 전부 소스(`--conditions=@sudoke/source` + tsx)로 돈다. 소비 앱이 받는 것은
 * 빌드된 JS + .d.ts(`dist/`)다. check-pack은 "파일이 실렸는가"만 본다. 이 점검은 그 발행물을
 * **실제로 쓴다**:
 *
 *  1. 빌드 → 빌드되는 패키지(packages.json의 `typescript`)를 모두 `npm pack`으로 tarball로 만든다
 *  2. 임시 앱에 tarball + zod + @types/node를 설치한다 (소스 조건·tsx 없음 — 소비자와 같은 해석)
 *  3. 앱에 커널과 zod의 사본이 하나뿐인지 확인한다. 발행된 커널이 zod만 끌고 오는지(MCP SDK 없음)도 본다
 *  4. 순수 node로 같은 앱을 엔진마다 돌린다: 조립·봉인 → 첫 계정과 로그인, 토큰 왕복 → 쓰기 성공 → 스키마 거절과 그 기록 → 카탈로그 →
 *     선언형 되돌리기 왕복 → MCP 서버의 도구 목록과 호출 → 장부로 읽기 테이블 재구성
 *  5. 소비 앱의 TypeScript가 발행된 .d.ts만으로 타입 검사를 통과하는지(skipLibCheck 없이), 그리고
 *     타입이 any로 무너지지 않았는지(@ts-expect-error가 실제로 오류를 잡는지) 확인한다
 *
 *   npm run check-dist        (루트에서 — 네트워크 필요: zod·postgres·@types/node를 레지스트리에서 받는다)
 *
 * Postgres 쪽 실행은 PG_TEST_URL이 있을 때 한다(CI에서는 없으면 실패). 테스트 묶음과 같은 규칙으로 일회용 DB만 쓴다 —
 * 이름에 test가 들어가거나 PG_TEST_ALLOW_DATABASE로 명시한 DB. 만든 스키마는 끝나면 지운다.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { packEntriesOf } from './npm-pack-json.mjs'
import { PACKAGES } from './packages.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const win = process.platform === 'win32'
const npmBin = win ? 'npm.cmd' : 'npm'
const run = (bin, args, cwd, { quiet = false, env = {} } = {}) =>
  execFileSync(bin, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'pipe' : 'inherit'], shell: win, env: { ...process.env, ...env } })

const kernelPkg = JSON.parse(readFileSync(join(repo, 'packages/kernel/package.json'), 'utf8'))

const APP_JS = `
import { z } from 'zod'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  registerStorage, registerRoles, registerEventContracts, registerCommand, registerAppProjector,
  registerUndoReadGate, registerUndoPolicies, registerFieldUndo, registerUndoTouches, sealRegistries,
  executeCommand, commandRevisionOf, PROTOCOL_VERSION, buildCatalogDocument, buildCatalogInventory,
  previewUndo, executeUndo, rebuildProjections, readAttempts, readLedger, db,
} from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { postgresStorage } from '@sudoke/infra-postgres'
import { clearOldPasswords, copyPasswordsToVault, passwordMigrationStatus, ensureIdentityTables, ensureUser, identityFromToken, identityOutsideTables, issueDelegationToken, login, registerIdentity } from '@sudoke/identity'
import { buildMcpServer, mcpToolNameOf } from '@sudoke/mcp'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const fail = (why, detail) => { console.error('FAIL ' + why + (detail ? ' — ' + JSON.stringify(detail) : '')); process.exit(1) }
const contract = (name) => ({ commandVersion: '1.0.0', commandRevision: commandRevisionOf(name) ?? '', protocolVersion: PROTOCOL_VERSION })

// the same app on either engine — only the storage line and the table's schema differ
const { DIST_PG_URL: url, DIST_PG_SCHEMA: schema } = process.env
const storage = url
  ? postgresStorage({ url, schema, jwtSecret: 'dist-check-secret' })
  : sqliteStorage({ dataDir: mkdtempSync(join(tmpdir(), 'sudoke-dist-db-')) })
const items = url ? schema + '.items' : 'items'
registerStorage(storage)
registerIdentity({ secret: 'dist-check-secret' })
await ensureIdentityTables()
registerRoles(['clerk'])
registerEventContracts({
  'item.created': z.strictObject({ id: z.string(), name: z.string() }),
  'item.renamed': z.strictObject({ id: z.string(), fromName: z.string(), toName: z.string() }),
})
await db.exec('CREATE TABLE IF NOT EXISTS ' + items + ' (id TEXT PRIMARY KEY, name TEXT NOT NULL)')
registerAppProjector({
  initTables: [items],
  preservedTables: [],
  outsideTables: [...identityOutsideTables],
  rules: (on) => on.tables({ writes: [items] }, () => {
    on('item.created', async (p) => { await db.prepare('INSERT INTO ' + items + ' (id, name) VALUES (?, ?)').run(p.id, p.name) })
    on('item.renamed', async (p) => { await db.prepare('UPDATE ' + items + ' SET name = ? WHERE id = ?').run(p.toName, p.id) })
  }),
})
const readItem = async (id) => (await db.prepare('SELECT id, name FROM ' + items + ' WHERE id = ?').get(id)) ?? null
registerCommand({
  name: 'item.create', description: 'Create an item', example: 'item.create {"name":"x"}',
  allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
  input: z.object({ name: z.string().min(1).describe('what it is called') }).strict(),
  output: z.object({ id: z.string(), name: z.string() }),
  execute: async (i) => {
    const id = crypto.randomUUID()
    return { events: [{ type: 'item.created', aggregate_type: 'item', aggregate_id: id, payload: { id, name: i.name } }], result: { id, name: i.name } }
  },
})
registerCommand({
  name: 'item.rename', description: 'Rename an item', example: 'item.rename {"id":"…","toName":"y"}',
  allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
  input: z.object({ id: z.string(), toName: z.string().min(1) }).strict(),
  output: z.object({ id: z.string(), name: z.string() }),
  execute: async (i) => {
    const it = await readItem(i.id)
    return { events: [{ type: 'item.renamed', aggregate_type: 'item', aggregate_id: i.id, payload: { id: i.id, fromName: it.name, toName: i.toName } }], result: { id: i.id, name: i.toName } }
  },
})
registerUndoReadGate(async () => {})
registerUndoPolicies({ 'item.created': { kind: 'unavailable', code: 'undo.unavailable', reason: 'dist check', category: 'irreversible' } })
registerFieldUndo({
  id: 'item-rename-undo', version: '1.0.0', command: 'item.rename',
  events: { 'item.renamed': { fields: { name: (p) => p.fromName }, input: (e) => ({ id: e.aggregateId, toName: e.payload.fromName }) } },
  current: async (id) => { const it = await readItem(id); return it ? { name: it.name } : null },
})
registerUndoTouches({ 'item.created': '*' })
sealRegistries()

const userId = await ensureUser('clerk@dist.check', 'Clerk', 'clerk', 'pw')
if (await login('clerk@dist.check', 'wrong')) fail('login with a wrong password')
const session = await login('clerk@dist.check', 'pw')
const me = session && (await identityFromToken('Bearer ' + session.token))
if (me?.userId !== userId || me.role !== 'clerk') fail('login', { session, me })
const delegations = url ? schema + '.delegations' : 'delegations'
const until = new Date(Date.now() + 60_000)
await db.prepare('INSERT INTO ' + delegations + ' (id, subject_id, name, scopes, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run('d1', userId, 'bot', '["item.create"]', new Date().toISOString(), until.toISOString())
const agent = await identityFromToken('Bearer ' + issueDelegationToken({ id: 'd1', subjectId: userId, name: 'bot', scopes: ['*'] }, until))
if (agent?.act !== 'bot' || agent.delegation.scopes.join() !== 'item.create') fail('agent token', agent)
const copied = await copyPasswordsToVault({ fields: {} })
if (copied.accounts !== 1 || copied.inVault !== 1 || copied.written !== 0 || (await clearOldPasswords({ fields: {} })).cleared !== 0) fail('password vault', copied)
const moved = await passwordMigrationStatus({ fields: {} })
if (!moved.steps.every((s) => s.done)) fail('password migration status', moved)
console.log('ok identity — login, a user token and an agent token read back')

const created = await executeCommand('item.create', { name: 'A', contract: contract('item.create') }, me)
if (!created.ok) fail('create', created)
const id = created.result.id
const renamed = await executeCommand('item.rename', { id, toName: 'B', contract: contract('item.rename') }, me)
if (!renamed.ok || !renamed.operation) fail('rename', renamed)
console.log('ok write — create·rename through the gate, operation seq ' + renamed.operation.seq)

const bad = await executeCommand('item.rename', { id, toName: '', contract: contract('item.rename') }, me)
if (bad.ok || bad.stage !== 4 || bad.code !== 'gate.schema_invalid') fail('schema refusal', bad)
console.log('ok refusal — stage 4 gate.schema_invalid (zod 4 schema read from the built kernel)')
const tried = await readAttempts()
const audited = await readLedger({ kind: 'audit' })
if (tried.length !== 1 || tried[0].result !== 'refused' || tried[0].command !== 'item.rename' || audited.some((r) => r.payload.result !== 'ok')) fail('attempts', { tried, audited })
console.log('ok attempts — the refusal is recorded beside the ledger, not in it')

const cat = buildCatalogDocument(me)
if (cat.commands.length !== 2 || cat.protocolVersion !== PROTOCOL_VERSION) fail('catalog', { n: cat.commands.length })
console.log('ok catalog — ' + cat.commands.length + ' commands, protocol ' + cat.protocolVersion)

const inv = buildCatalogInventory()
if (inv.commands.length !== 2 || inv.events.length < 1 || JSON.stringify(inv).length < 100) fail('inventory', { n: inv.commands.length })
console.log('ok inventory — ' + inv.commands.length + ' commands, ' + inv.events.length + ' event types (development listing, built kernel)')

const p = await previewUndo({ sourceSeq: renamed.operation.seq }, me)
if (p.status !== 'available') fail('undo preview', p)
const u = await executeUndo({ sourceSeq: renamed.operation.seq, expectedPlanHash: p.planHash }, me)
if (!u.ok || (await readItem(id)).name !== 'A') fail('undo execute', u)
console.log('ok undo — declared field undo restored the name')

const server = await buildMcpServer({ name: 'dist', version: '1.0.0', catalogVersion: '1.0.0' }, { resolveIdentity: () => identityFromToken('Bearer ' + session.token) })
const client = new Client({ name: 'dist', version: '1.0.0' })
const [here, there] = InMemoryTransport.createLinkedPair()
await Promise.all([client.connect(here), server.connect(there)])
const { tools } = await client.listTools()
const tool = tools.find((t) => t.name === mcpToolNameOf('item.create'))
if (tools.length !== 10 || tool?.inputSchema.properties.name.description !== 'what it is called') fail('mcp tools', tools.map((t) => t.name))
const viaTool = JSON.parse((await client.callTool({ name: tool.name, arguments: { name: 'M', contract: contract('item.create') } })).content[0].text)
if (!viaTool.ok || (await readItem(viaTool.result.id)).name !== 'M') fail('mcp call', viaTool)
const refused = await client.callTool({ name: tool.name, arguments: { name: 'M' } })
if (!refused.isError || JSON.parse(refused.content[0].text).code !== 'gate.contract_required') fail('mcp refusal', refused)
await client.close()
console.log('ok mcp — ' + tools.length + ' tools listed, one write and one refusal through ' + tool.name)

await db.exec('DELETE FROM ' + items)
await rebuildProjections()
if ((await readItem(id))?.name !== 'A') fail('replay', await readItem(id))
console.log('ok replay — the read table rebuilt from the ledger')
await storage.close()
console.log('DIST OK')
`

const CONSUMER_TS = `
import { z } from 'zod'
import { registerCommand, executeCommand, type CommandDefinition, type Identity, type UndoPreview } from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { kernelSchemaSql, postgresStorage, type PostgresStorageOptions } from '@sudoke/infra-postgres'
import { identitySchemaSql, login, registerIdentity, usersSource } from '@sudoke/identity'
import { buildMcpServer, mcpToolNameOf, type McpSurfaceOptions } from '@sudoke/mcp'

const me: Identity = { userId: 'u', name: 'n', role: 'clerk', scopes: ['*'] }
const input = z.object({ a: z.string() }).strict()
const output = z.object({ ok: z.boolean() })
// registerCommand takes CommandDefinition<any, any> — the input type flows when the app types the definition
const setDef: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'x.set', description: 'd', example: 'x.set {"a":"v"}', allowedRoles: ['clerk'], scope: 'none', version: '1.0.0',
  input,
  output,
  execute: async (i) => {
    const s: string = i.a
    // @ts-expect-error — a is a string, never a number (the declarations carry real types, not any)
    const n: number = i.a
    return { events: [], result: { ok: s.length > 0 && n > 0 } }
  },
}
registerCommand(setDef)
const res = await executeCommand('x.set', { a: 'v' }, me)
if (res.ok) {
  const v: unknown = res.result
  void v
} else {
  const stage: number = res.stage
  const code: string | undefined = res.code
  void stage
  void code
}
const status: UndoPreview['status'] = 'available'
// @ts-expect-error — the storage options are typed (dataDir is a string)
sqliteStorage({ dataDir: 42 })
const pg: PostgresStorageOptions = { url: 'postgres://x/y', jwtSecret: 's', schema: 'sudoke', options: { max: 1 } }
// @ts-expect-error — the driver options are typed too (max is a number)
postgresStorage({ ...pg, options: { max: 'one' } })
const ddl: string = kernelSchemaSql('sudoke') + identitySchemaSql('sudoke')
// @ts-expect-error — the lifetime of a token is a number
registerIdentity({ secret: 's', userTokenTtlSeconds: '12h' })
const role: Promise<string | undefined> = login('a', 'b').then((session) => session?.user.role)
const account: Promise<{ active: boolean } | null | undefined> = usersSource.accountById('u')
void role
void account
const options: McpSurfaceOptions = { expose: { commands: ['x.set'], undo: false }, writesDisabled: () => false }
// the SDK's own server type arrives, so an app can register tools of its own on it
void buildMcpServer({ name: 'x', version: '1', catalogVersion: '1' }, { resolveIdentity: async () => me }, options).then((server) => server.registerTool('own', { description: 'd' }, async () => ({ content: [] })))
// @ts-expect-error — the caller is a function, not a header
void buildMcpServer({ name: 'x', version: '1', catalogVersion: '1' }, 'Bearer x')
const toolName: string = mcpToolNameOf('x.set')
void toolName
void ddl
// both engines say that close() is there — an app does not cast to end a script
const closing = async (): Promise<void> => {
  const nothing: void = sqliteStorage({ dataDir: 'x' }).close()
  await postgresStorage(pg).close()
  return nothing
}
void closing
void status
`

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    strict: true,
    noEmit: true,
    skipLibCheck: false, // the published .d.ts must hold on their own
    types: ['node'],
  },
  include: ['consumer.ts'],
}

/** 같은 앱을 발행물 그대로 한 엔진에서 끝까지 돌린다 */
function runApp(app, engine, env = {}) {
  console.log(`\n순수 node로 실행 — ${engine} (tsx·소스 조건 없음)`)
  const out = run(process.execPath, ['app.mjs'], app, { env })
  process.stdout.write(out.replace(/^(?=.)/gm, '  '))
  if (!/^DIST OK$/m.test(out)) throw new Error(`앱 실행이 끝까지 가지 않았다 (${engine})`)
}

async function runAppOnPostgres(app) {
  const url = process.env.PG_TEST_URL
  if (!url) {
    if (process.env.CI) throw new Error('CI에는 PG_TEST_URL이 있어야 한다 — Postgres 발행물을 실행하지 않고 지나가지 않는다')
    console.log('\n- Postgres 실행은 건너뛴다(PG_TEST_URL 없음) — 설치와 타입만 확인한다')
    return
  }
  const admin = postgres(url, { prepare: false, max: 1, onnotice: () => {} })
  const schema = `dist_check_${process.pid}_${Date.now() % 100000}`
  try {
    const [{ name }] = await admin`SELECT current_database() AS name`
    if (!/test/i.test(name) && name !== process.env.PG_TEST_ALLOW_DATABASE)
      throw new Error(`"${name}"은 일회용 DB로 보이지 않는다 — 이름에 test가 들어간 DB를 쓰거나 PG_TEST_ALLOW_DATABASE로 명시한다`)
    runApp(app, 'Postgres', { DIST_PG_URL: url, DIST_PG_SCHEMA: schema })
  } finally {
    await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.end({ timeout: 5 })
  }
}

async function main() {
  console.log('빌드 중 (npm run build)')
  run(npmBin, ['run', 'build'], repo, { quiet: true })

  const app = mkdtempSync(join(tmpdir(), 'sudoke-dist-app-'))
  try {
    const packed = packEntriesOf(
      run(npmBin, ['pack', ...PACKAGES.filter((p) => p.typescript).flatMap((p) => ['-w', p.name]), '--pack-destination', app, '--json', '--ignore-scripts'], repo),
    )
    for (const p of packed) console.log(`  ${p.name}@${p.version}`)
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'sudoke-dist-check', private: true, type: 'module' }, null, 2))
    console.log(`임시 앱에 설치 → ${app}`)
    run(
      npmBin,
      [
        'install', '--no-audit', '--no-fund',
        ...packed.map((p) => join(app, p.filename)),
        `zod@${kernelPkg.dependencies.zod}`,
        `@types/node@${kernelPkg.devDependencies['@types/node']}`,
      ],
      app,
      { quiet: true },
    )

    // npm ls는 같은 사본을 쓰는 곳마다 한 줄씩 적는다 — 폴더로 센다
    for (const name of ['@sudoke/kernel', 'zod']) {
      const copies = new Set(run(npmBin, ['ls', name, '--all', '--parseable'], app, { quiet: true }).split(/\r?\n/).filter(Boolean))
      if (copies.size !== 1) throw new Error(`앱의 ${name} 사본이 ${copies.size}개다: ${[...copies].join(', ')}`)
    }
    const kernelNeeds = Object.keys(JSON.parse(readFileSync(join(app, 'node_modules/@sudoke/kernel/package.json'), 'utf8')).dependencies)
    if (kernelNeeds.join() !== 'zod') throw new Error(`발행된 커널이 zod 말고도 끌고 온다: ${kernelNeeds.join(', ')}`)

    writeFileSync(join(app, 'app.mjs'), APP_JS)
    runApp(app, 'SQLite')
    await runAppOnPostgres(app)

    writeFileSync(join(app, 'consumer.ts'), CONSUMER_TS)
    writeFileSync(join(app, 'tsconfig.json'), JSON.stringify(TSCONFIG, null, 2))
    console.log('\n발행된 .d.ts로 소비 앱 타입 검사 (skipLibCheck 없음)')
    const tsc = join(repo, 'node_modules', 'typescript', 'bin', 'tsc')
    try {
      run(process.execPath, [tsc, '-p', join(app, 'tsconfig.json')], app, { quiet: true })
    } catch (e) {
      throw new Error(`소비 앱 타입 검사 실패:\n${e.stdout ?? ''}${e.stderr ?? ''}`)
    }
    console.log('  ok types — consumer.ts compiles, and every @ts-expect-error line is a real error (types are not any)')
    console.log('\n✔ 발행물 실행 점검 통과')
  } finally {
    rmSync(app, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (e) {
  console.error(`\n✖ ${e.message}`)
  process.exit(1)
}
