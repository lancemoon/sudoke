/** A smoke test for the tests of collect:lines — prints what it is told to, the way the kernel and a test runner do */
const line = (code, facts) => JSON.stringify({ code, ...facts, ts: '2026-01-01T00:00:00.000Z' })
const write = (at) => line('gate.direct_write', { command: 'item.create', stage: 8, at: [at, 'at deeper (/app/x.ts:1:1)'] })
const LINES = {
  write: [write('at touch (/app/src/items.ts:12:5)'), write('at touch (/app/src/items.ts:12:5)'), write('at other (/app/src/items.ts:40:5)')],
  scope: [line('query.scope_violation', { query: 'items' })],
  unchecked: [line('row_check.no_target', { query: 'items', hint: 'h' })],
  state: [line('audit.write_failed', { command: 'item.create', errorCode: 'STORAGE_BUSY' }), line('error.unclassified', { incident: 'inc_1', command: 'a.b', at: ['at f (/app/f.ts:1:1)'] }), line('assembly.dynamic_default', { hint: 'h' })],
}
const [what, exit = '0'] = process.argv.slice(2)
console.log('ok 1 - before')
for (const text of LINES[what] ?? []) console.error(text)
// a runner that repeats it on its own standard output
if (what === 'runner') console.log(`# ${write('at touch (/app/src/items.ts:12:5)')}`)
process.stdout.write('{"code":"not a line of the kernel"}\nno newline at the end')
if (exit === 'signal') process.kill(process.pid, 'SIGTERM')
else process.exitCode = Number(exit)
