/**
 * What this package may reach: the public entry of the kernel, the MCP SDK and zod, and nothing beside or below them. Whatever is possible here is
 * possible for a surface an app writes itself. And what it asks an installation for: one kernel and one zod, the ones the app has.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { names } from '../src/kernel.js'

const src = new URL('../src/', import.meta.url)
const files = readdirSync(src)
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

/** Every module a source file names. `running`: those it needs while it runs, so without the imports of types */
function importsOf(file: string, { running = false } = {}): string[] {
  const modules: string[] = []
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      if (!running || !(ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly)) modules.push(n.moduleSpecifier.text)
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) modules.push(n.arguments[0].getText())
    if (ts.isImportTypeNode(n)) modules.push(n.argument.getText())
    ts.forEachChild(n, visit)
  }
  visit(ts.createSourceFile(file, readFileSync(new URL(file, src), 'utf8'), ts.ScriptTarget.Latest, true))
  return modules
}

test('the package imports the kernel by its public name, the MCP SDK, zod, and its own files', () => {
  assert.ok(files.includes('server.ts'), 'the sources were read')
  const allowed = new Set(['@sudoke/kernel', '@modelcontextprotocol/sdk/server/mcp.js', '@modelcontextprotocol/sdk/types.js', 'zod'])
  const others = files.flatMap((f) => importsOf(f).filter((i) => !allowed.has(i) && !files.includes(i.replace(/^\.\//, '').replace(/\.js$/, '.ts'))).map((i) => `${f}: ${i}`))
  assert.deepEqual(others, [])
})

test('the MCP surface uses nothing of the kernel an app could not import, and one file lists what that is', () => {
  // every other file takes what it uses from that list, by type: the check at the first use goes by it
  assert.deepEqual(files.filter((f) => importsOf(f, { running: true }).includes('@sudoke/kernel')), ['kernel.ts'])
  assert.ok(names.length > 10, 'the list was read')
  const entry = ts.createSourceFile('index.ts', read('../../kernel/src/index.ts'), ts.ScriptTarget.Latest, true)
  const handedOut = new Set(entry.statements.flatMap((n) => (ts.isExportDeclaration(n) && n.exportClause && ts.isNamedExports(n.exportClause) ? n.exportClause.elements.map((e) => e.name.text) : [])))
  assert.deepEqual(names.filter((name) => !handedOut.has(name)), [])
  const code = files.filter((f) => f !== 'kernel.ts').map((f) => readFileSync(new URL(f, src), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')).join('\n')
  assert.deepEqual(names.filter((name) => (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length < 2), [], 'and nothing is on it that nobody uses')
})

test('the kernel and zod are the ones of the app: asked for as peers, by a range that refuses another minor of the kernel', () => {
  const { peerDependencies, dependencies } = JSON.parse(read('../package.json')) as Record<string, Record<string, string>>
  const kernel = JSON.parse(read('../../kernel/package.json')) as { version: string; dependencies: Record<string, string> }
  assert.deepEqual(Object.keys(dependencies), ['@modelcontextprotocol/sdk'], 'neither is installed a second time as a dependency')
  // a caret on 0.x stays inside the minor
  assert.match(peerDependencies['@sudoke/kernel'], /^\^0\.\d+\.\d+$/)
  assert.equal(peerDependencies['@sudoke/kernel'], `^${kernel.version.split('.').slice(0, 2).join('.')}.0`)
  assert.equal(peerDependencies.zod, kernel.dependencies.zod, 'the zod the kernel reads contracts with')
})

test('the workspace has one kernel', () => {
  const listed = execFileSync('npm', ['ls', '@sudoke/kernel', '--all', '--parseable'], { cwd: fileURLToPath(new URL('../../..', import.meta.url)), encoding: 'utf8', shell: process.platform === 'win32' })
  const copies = new Set(listed.split(/\r?\n/).filter(Boolean).map((path) => realpathSync(path)))
  assert.deepEqual([...copies], [realpathSync(fileURLToPath(new URL('../../kernel', import.meta.url)))])
})
