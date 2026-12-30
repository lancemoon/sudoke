/**
 * Viewer page tests — catalog-viewer.html's own script, run under a DOM stand-in (viewer-dom-stub.mjs)
 * with a real dump of the fixture app plus a second app and an unreadable one:
 *  - app list with counts; the unreadable app shows its reason, the others still work
 *  - overview groups by the name's first segment, with undo counts; a card opens that domain
 *  - every tab renders; opening a row shows typed input fields, roles, errors; an event shows its undo
 *    policy with a link to the compensation command
 *  - what the app declares about its tables, how old events are read, the scope of a query, and the kernel's findings
 *  - search runs across apps; a hit opens the item
 *  - descriptions with markup stay text (never parsed as HTML)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { renderViewer } from '../catalog-view.mjs'
import { runViewer } from './viewer-dom-stub.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))

/** A real dump of the fixture app — through the CLI with the workspace-source condition, like the
 * other catalog tests (the test runner itself has no condition, and the kernel's dist is not built
 * before tests in CI) */
function dumpFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-viewer-test-'))
  try {
    const out = join(dir, 'catalog.json')
    const r = spawnSync(process.execPath, ['--conditions=@sudoke/source', '--import', 'tsx', join(HERE, '..', 'catalog-dump.mjs'), '--out', out], {
      cwd: join(HERE, 'fixtures', 'catalog-app'),
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    return JSON.parse(readFileSync(out, 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const fixture = dumpFixture()

const second = {
  app: { name: 'second-app', version: '2.0.0', kernel: '0.11.1' },
  inventory: {
    format: 1,
    protocolVersion: '1.3.0',
    catalogVersion: '3.1.0',
    catalogRevision: 'r1:y',
    roles: ['admin'],
    commands: [
      { name: 'item.rename', description: 'Renames an item', example: 'item.rename', allowedRoles: ['admin'], scope: 'tenant', hasTransition: true, deprecated: 'use item.retitle', fields: { id: null, toName: null }, input: { fields: { id: 'string', toName: { optional: true, shape: { nullable: true, shape: 'string' } }, tags: { arrayOf: { enum: ['a', 'b'] } } } }, output: { fields: { ok: 'boolean' } }, errors: [{ code: 'item.gone', description: 'Gone', recovery: 'stop', canForce: true }], version: '2.1.0', revision: 'r1:c', transitions: [{ machine: 'item', from: 'draft', to: 'live', roles: ['admin'] }] },
    ],
    queries: [{ name: 'items', description: 'Lists items', clientScoped: true, scope: 'team', public: false, allowedRoles: ['admin'], params: { limit: { optional: true, shape: 'number' } }, output: { arrayOf: { fields: { id: 'string' } } }, version: '1.0.0', revision: 'r1:q' }],
    events: [
      { type: 'item.renamed', version: 3, translations: [1, 2], shape: { fields: { id: 'string', fromName: { shape: { optional: true, shape: 'string' }, desc: 'Before', marks: ['personal'] }, phones: { arrayOf: { marks: ['personal'], shape: 'string' } } } }, undo: { kind: 'supported', handlerId: 'rename-undo', handlerVersion: '1.0.0', compensationCommand: 'item.rename' }, touches: ['name'] },
      { type: 'item.deleted', version: 1, shape: { fields: {} }, undo: { kind: 'unavailable', code: 'item.gone', reason: 'cannot bring it back', category: 'irreversible' }, touches: '*' },
      { type: 'note.added', version: 1, shape: { fields: {} }, undo: null },
    ],
    errorCodes: { 'item.gone': { description: 'Gone', recovery: 'stop', canForce: true } },
    transitions: { item: [{ from: 'draft', to: 'live', command: 'item.rename', roles: ['admin'] }] },
    projections: {
      initTables: ['items', 'tags'],
      preservedTables: [{ table: 'users', reason: 'the first account is made by hand' }],
      outsideTables: [{ table: 'jobs', reason: 'a queue' }],
      rules: [{ event: 'item.deleted', writes: ['items', 'tags'], reads: [] }, { event: 'item.renamed', writes: ['items'], reads: ['users'] }, { event: 'note.added', writes: [], reads: [] }],
      groups: [{ tables: ['items', 'tags'], preservedTables: ['users'], events: ['item.deleted', 'item.renamed'] }],
    },
  },
  diagnostics: [{ code: 'assembly.secret_name_in_event', severity: 'warning', hint: 'Fields are named like secrets', detail: { contracts: { 'item.renamed': ['password', 'token'] } } }],
}
const page = () =>
  runViewer(renderViewer([{ source: 'fixture.json', ...fixture }, { source: 'second.json', ...second }, { source: 'old.json', app: { name: 'old-app' }, inventory: { format: 99 } }, { source: 'gone.json', error: 'no such file: gone.json' }]))
const text = (el) => el.textContent
const clickable = (root, label) => root.all((e) => e.tag === 'button' && text(e).includes(label))[0]

test('viewer — app list with counts; unreadable apps show their reason and do not break the rest', () => {
  const p = page()
  const apps = text(p.apps)
  assert.match(apps, /catalog-fixture-app.*v1\.2\.3.*commands: 2 · queries: 1 · events: 2/)
  assert.match(apps, /second-app.*catalog 3\.1\.0.*commands: 1 · queries: 1 · events: 3/)
  assert.match(apps, /old-app⚠ unreadable/)
  clickable(p.apps, 'old-app').click()
  assert.match(text(p.main), /not the format this viewer reads \(1\) — the file has: 99/)
  clickable(p.apps, 'gone.json').click()
  assert.match(text(p.main), /no such file: gone\.json/)
  clickable(p.apps, 'second-app').click()
  assert.match(text(p.main), /second-app/)
})

test('viewer — overview groups by first name segment with undo counts; a card opens the list', () => {
  const p = page()
  const main = text(p.main)
  assert.match(main, /domains: 2 · roles: librarian, member · events that can be undone: 0\/2/)
  const cards = p.main.all((e) => e.className === 'card').map(text)
  assert.deepEqual(cards, ['bookcommands: 1events: 1 (can be undone: 0)', 'loancommands: 1events: 1 (can be undone: 0)'])
  p.main.all((e) => e.className === 'card')[1].click()
  assert.equal(p.hash(), '#catalog-fixture-app/commands')
  assert.match(text(p.main), /loan\.start/)
})

test('viewer — every tab renders for every readable app', () => {
  const p = page()
  for (const app of ['catalog-fixture-app', 'second-app'])
    for (const tab of ['overview', 'commands', 'queries', 'events', 'errors', 'transitions', 'tables', 'findings']) {
      p.go(`#${app}/${tab}`)
      assert.match(text(p.main), new RegExp(app), `${app}/${tab}`)
    }
  p.go('#second-app/transitions/item')
  assert.match(text(p.main), /draftliveitem\.renameadmin/)
})

test('viewer — an opened command shows typed input, roles, errors, transitions; optional and nullable read correctly', () => {
  const p = page()
  p.go('#second-app/commands/item.rename')
  const t = text(p.main)
  assert.match(t, /idstringrequired/)
  assert.match(t, /toNamestring \| nulloptional/)
  assert.match(t, /tags\("a" \| "b"\)\[\]required/)
  assert.match(t, /Allowed rolesadmin/)
  assert.match(t, /Scopetenant/)
  assert.match(t, /Deprecateduse item\.retitle/)
  assert.match(t, /item\.goneGonerecovery: stop \(can be forced\)/)
  assert.match(t, /item: draft → live \(admin\)/)
  assert.match(t, /\{ ok: boolean \}/)
  // the fixture's documented field shows its description
  p.go('#catalog-fixture-app/commands/book.add')
  assert.match(text(p.main), /titlestringrequiredThe title/)
  assert.match(text(p.main), /isbnstringoptional/)
  // clicking the open row closes it
  clickable(p.main, 'book.add').click()
  assert.equal(p.hash(), '#catalog-fixture-app/commands')
})

test('viewer — an event shows its undo policy; a supported one links to the compensation command', () => {
  const p = page()
  p.go('#second-app/events/item.renamed')
  assert.match(text(p.main), /Can be undoneyesCompensation commanditem\.renameHandlerrename-undo \(v1\.0\.0\)/)
  assert.match(text(p.main), /Fields it touchesname/)
  assert.match(text(p.main), /fromNamepersonal stringoptionalBefore/)
  assert.match(text(p.main), /phones\(personal string\)\[\]required/)
  const link = p.main.all((e) => e.tag === 'a' && text(e) === 'item.rename')[0]
  assert.equal(link.getAttribute('href'), '#second-app/commands/item.rename')
  p.go('#second-app/events/item.deleted')
  assert.match(text(p.main), /Can be undonenoReasoncannot bring it backCategoryirreversible/)
  assert.match(text(p.main), /Fields it touchesevery field/)
  p.go('#second-app/events/note.added')
  assert.match(text(p.main), /Can be undoneno policy/)
  assert.match(text(p.main), /not declared/)
  // an error code lists the commands that raise it
  p.go('#second-app/errors/item.gone')
  assert.match(text(p.main), /Commands that raise ititem\.rename/)
})

test('viewer — tables with their kind, reason, rules and group; an event with its rule and its translations; the scope of a query', () => {
  const p = page()
  p.go('#second-app/tables/items')
  assert.match(text(p.main), /Tables4/)
  assert.match(text(p.main), /itemsrebuilt from the ledgerrebuiltKindrebuilt from the ledgerRulesWritten byitem\.deleted, item\.renamedRead by—Rebuilt together withtagsThe rebuild also writes tousersFrom the eventsitem\.deleted, item\.renamed/)
  assert.match(text(p.main), /usersthe first account is made by handnot rebuilt/)
  p.go('#second-app/tables/users')
  assert.match(text(p.main), /Kindwritten by rules, and not rebuiltReasonthe first account is made by handRulesWritten by—Read byitem\.renamed/)
  p.go('#second-app/events/item.renamed')
  assert.match(text(p.main), /Projection ruleWritesitemsReadsusersOlder events are translatedversion 1 → 2, version 2 → 3Contract \(schema version 3\)/)
  assert.equal(p.main.all((e) => e.tag === 'a' && text(e) === 'items')[0].getAttribute('href'), '#second-app/tables/items')
  p.go('#second-app/queries/items')
  assert.match(text(p.main), /Scopeteam/)
  p.go('#catalog-fixture-app/queries/books')
  assert.match(text(p.main), /Scopenone \(a delegation/)
  p.go('#catalog-fixture-app/tables/books')
  assert.match(text(p.main), /Written bybook\.added/)
})

test('viewer — what the kernel says about the assembly, on the overview and in a tab; a dump without it says so', () => {
  const p = page()
  p.go('#second-app/overview')
  assert.match(text(p.main), /has something to say about this assembly: assembly\.secret_name_in_event/)
  p.go('#second-app/findings/assembly.secret_name_in_event')
  assert.match(text(p.main), /What the kernel foundFields are named like secretsWhereitem\.renamedpassword, token/)
  p.go('#catalog-fixture-app/findings')
  assert.match(text(p.main), /nothing to say about this assembly/)
  const { diagnostics, ...old } = second
  assert.ok(diagnostics)
  delete (old.inventory = { ...old.inventory }).projections
  const q = runViewer(renderViewer([{ source: 'old.json', ...old }]))
  q.go('#second-app/findings')
  assert.match(text(q.main), /written with a kernel older than 0\.15/)
  q.go('#second-app/tables')
  assert.match(text(q.main), /No tables registered/)
  q.go('#second-app/events/item.renamed')
  assert.match(text(q.main), /Can be undoneyes/)
})

test('viewer — search runs across apps and a hit opens the item', () => {
  const p = page()
  p.search('ITEM.RE') // case-insensitive, names and descriptions
  assert.match(text(p.main), /Search: ITEM\.RE/)
  const hits = p.main.all((e) => e.className === 'hit')
  assert.ok(hits.some((h) => /second-appcommanditem\.rename/.test(text(h))))
  assert.ok(hits.every((h) => !/catalog-fixture-app/.test(text(h))))
  p.search('lend') // matches a description in the other app, case-insensitively
  const hit = p.main.all((e) => e.className === 'hit')
  assert.equal(hit.length, 1)
  hit[0].click()
  assert.equal(p.hash(), '#catalog-fixture-app/commands/loan.start')
  p.search('zzz-nothing')
  assert.match(text(p.main), /Nothing matches/)
})

test('viewer — markup in a description stays text', () => {
  const p = page()
  p.go('#catalog-fixture-app/commands/book.add')
  assert.match(text(p.main), /<\/script><b>markup in descriptions stays text<\/b>/)
  assert.equal(p.main.all((e) => e.tag === 'b' && /markup/.test(text(e))).length, 0)
})
