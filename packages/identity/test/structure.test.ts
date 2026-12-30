/**
 * What this package may reach: the public entry of the kernel, and nothing beside or below it. The kernel's own structure and an app's
 * assembly both rest on that: whatever is possible here is possible for an app that writes its own.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { names } from '../src/kernel.js'

const src = new URL('../src/', import.meta.url)
const files = readdirSync(src)
const importsOf = (file: string): string[] => {
  const found: string[] = []
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) found.push(n.moduleSpecifier.text)
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) found.push(n.arguments[0].getText())
    if (ts.isImportTypeNode(n)) found.push(n.argument.getText())
    ts.forEachChild(n, visit)
  }
  visit(ts.createSourceFile(file, readFileSync(new URL(file, src), 'utf8'), ts.ScriptTarget.Latest, true))
  return found
}
const local = (file: string) => importsOf(file).filter((i) => i.startsWith('.')).map((i) => i.replace(/^\.\//, '').replace(/\.js$/, '.ts'))

test('the package imports the kernel by its public name, jose, node:crypto, and its own files', () => {
  assert.ok(files.length > 5, 'the sources were read')
  const allowed = new Set(['@sudoke/kernel', 'jose', 'node:crypto'])
  const others = files.flatMap((f) => importsOf(f).filter((i) => !allowed.has(i) && !files.includes(i.replace(/^\.\//, '').replace(/\.js$/, '.ts'))).map((i) => `${f}: ${i}`))
  assert.deepEqual(others, [])
})

test('no import cycle', () => {
  const walk = (file: string, path: string[]): void => {
    assert.ok(!path.includes(file), [...path, file].join(' → '))
    for (const next of local(file)) walk(next, [...path, file])
  }
  for (const f of files) walk(f, [])
})

test('one file takes the kernel in, and lists what is used of it: the check at the first use goes by that list', () => {
  const texts = files.map((f) => [f, readFileSync(new URL(f, src), 'utf8')] as const)
  assert.deepEqual(texts.filter(([, text]) => /^import (?!type ).*'@sudoke\/kernel'/m.test(text)).map(([f]) => f), ['kernel.ts'])
  const code = texts.filter(([f]) => f !== 'kernel.ts').map(([, text]) => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')).join('\n')
  assert.deepEqual(names.filter((name) => (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length < 2), [], 'nothing is on it that nobody uses')
})
