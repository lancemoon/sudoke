/** Kernel source structure — the dependency rules the module headers state, checked instead of trusted.
 *
 * What is enforced, and why it is worth a test:
 *  - no import cycle. Registrations, the assembly check and the published catalog once imported each
 *    other in a ring; such a ring works until the entry path changes and a `const` is read before it is
 *    initialized. Type-only imports are free to point anywhere — they vanish at run time.
 *  - state.ts sits at the bottom, zod internals are read in one file, the MCP SDK in none (that is @sudoke/mcp's).
 *  - the kernel stays business- and engine-agnostic: no storage engine, no filesystem, no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'))
const textOf = (f: string) => readFileSync(join(srcDir, f), 'utf8')

/** Every module one file needs at RUN time — static and dynamic imports, re-exports; type-only ones excluded */
function runtimeImportsOf(file: string): string[] {
  const out: string[] = []
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const named = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause
      const typeOnly =
        (ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly) === true ||
        (!!named && (ts.isNamedImports(named) || ts.isNamedExports(named)) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly) && !(ts.isImportDeclaration(n) && n.importClause?.name))
      if (!typeOnly) out.push(n.moduleSpecifier.text)
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) out.push(n.arguments[0].text)
    ts.forEachChild(n, visit)
  }
  visit(ts.createSourceFile(file, textOf(file), ts.ScriptTarget.Latest, true))
  return out
}
const imports = new Map(files.map((f) => [f, runtimeImportsOf(f)]))
const local = (f: string) => (imports.get(f) ?? []).filter((i) => i.startsWith('./')).map((i) => i.slice(2).replace(/\.js$/, '.ts'))

test('the source folder was read, and every local import points at a file that exists', () => {
  assert.ok(files.length > 20, `src listing unexpectedly short (${files.length})`)
  for (const f of files) for (const to of local(f)) assert.ok(files.includes(to), `${f} imports ${to}, which does not exist`)
})

test('no import cycle between kernel modules (type-only imports excepted)', () => {
  const done = new Set<string>()
  const path: string[] = []
  const walk = (f: string): void => {
    if (done.has(f)) return
    const at = path.indexOf(f)
    assert.equal(at, -1, `import cycle: ${[...path.slice(at), f].join(' → ')}`)
    path.push(f)
    for (const to of local(f)) walk(to)
    path.pop()
    done.add(f)
  }
  for (const f of files) walk(f)
})

test('layer rules — the state at the bottom, the public entry at the top, the checks below the entry points', () => {
  assert.deepEqual(local('state.ts'), [], 'state.ts depends on nothing at run time')
  assert.deepEqual(local('types.ts'), [], 'types.ts depends on nothing at run time')
  for (const f of files) if (f !== 'index.ts') assert.ok(!local(f).includes('index.ts'), `${f} imports the public entry — kernel files import each other directly`)
  // a registry records declarations; judging the whole assembly is assembly.ts's job, publishing is catalog.ts's
  for (const above of ['assembly.ts', 'catalog.ts', 'visibility.ts', 'queries.ts', 'gate.ts']) assert.ok(!local('registry.ts').includes(above), `registry.ts must not import ${above}`)
  // the undo path shares the gate's checks — it never goes through, or reaches into, the entry module
  for (const f of ['undo.ts', 'undo-plan.ts', 'gate-checks.ts', 'redelivery.ts', 'execution-core.ts']) assert.ok(!local(f).includes('gate.ts'), `${f} must not import the gate's entry module`)
})

test('zod internals are read in contract-shape.ts only', () => {
  for (const f of files) {
    if (f !== 'contract-shape.ts') assert.ok(!/\b_zod\b/.test(textOf(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')), `${f} reads zod internals — that belongs to contract-shape.ts`)
  }
})

test('the kernel knows no MCP SDK — no source and no test names it, and it does not come with the package', () => {
  const testDir = dirname(fileURLToPath(import.meta.url))
  const naming = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.ts') && /['"]@modelcontextprotocol\//.test(readFileSync(join(dir, f), 'utf8')))
  assert.deepEqual([...naming(srcDir), ...naming(testDir).filter((f) => f !== 'structure.test.ts')], [])
  const manifest = JSON.parse(readFileSync(join(srcDir, '../package.json'), 'utf8')) as { dependencies: Record<string, string> }
  assert.deepEqual(Object.keys(manifest.dependencies), ['zod'])
})

test('the kernel imports no storage engine, filesystem or network module', () => {
  // node:async_hooks reaches nothing outside the process: hook-mark.ts tells by it which calls come from a hook
  const allowed = new Set(['node:async_hooks', 'node:crypto', 'zod'])
  for (const f of files)
    for (const i of imports.get(f) ?? []) if (!i.startsWith('./')) assert.ok(allowed.has(i), `${f} imports '${i}' — storage, files and transport belong to the physical layer and the surfaces`)
  // nor by another way: apps run it where there is no inspector and not every module of Node's
  assert.deepEqual(files.filter((f) => /node:inspector|getBuiltinModule|\brequire\(/.test(textOf(f))), [])
})
