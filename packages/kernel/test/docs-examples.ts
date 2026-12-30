/**
 * The runnable blocks of the shipped documents — every code block marked `<!-- runnable: path.ts -->` in the kernel
 * README and docs/, written to a temp folder exactly as printed. Two suites use them: docs-examples (they compile;
 * the README quick start and the integration guide run) and docs-guide-app (the domain guide's app runs). They show a whole
 * app, so @sudoke/identity is in them, and these suites are where the kernel is tested together with it. The READMEs of that package and of @sudoke/mcp go
 * through here too.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')
export const REPO = join(PKG, '../..')

export const kernelPages = () => ['README.md', ...readdirSync(join(PKG, 'docs')).map((f) => `docs/${f}`)].map((page) => join(PKG, page))

/** Every runnable block of the kernel's pages, or of the given ones, by the path it is printed under */
export function runnableExamples(pages: readonly string[] = kernelPages()): Map<string, string> {
  const examples = new Map<string, string>()
  for (const page of pages)
    for (const [, name, code] of readFileSync(page, 'utf8').matchAll(/<!-- runnable: ([\w./-]+) -->\n```ts\n([\s\S]*?)\n```/g)) {
      if (examples.has(name)) throw new Error(`Two runnable blocks are named ${name}`)
      examples.set(name, code)
    }
  return examples
}

/** The blocks of the kernel's pages, and of the given ones, as one app: the README's quick start with what the guides add to it. These register a
 * query or a command: like any registration it belongs before the seal of the quick start. A second role is for somebody who may do less */
export function guideExamples(more: readonly string[] = []): Map<string, string> {
  const examples = runnableExamples([...kernelPages(), ...more])
  examples.set('app.ts', examples.get('app.ts')!.replace(/^sealRegistries\(\)/m, "for (const more of ['history', 'attempts', 'prune']) await import(`./${more}.ts`)\n$&").replace("registerRoles(['clerk'])", "registerRoles(['clerk', 'visitor'])"))
  return examples
}

/** Writes the blocks into a fresh app folder that resolves the repository's packages */
export function writeExamples(examples: Map<string, string>): { dir: string; load: (name: string) => Promise<any> } {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-docs-'))
  symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'), 'junction')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'guide-app', version: '1.0.0', type: 'module', sudoke: { dataDirEnv: 'APP_DATA_DIR' } }))
  for (const [name, code] of examples) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), code)
  }
  return { dir, load: (name) => import(pathToFileURL(join(dir, name)).href) }
}

/** What the compiler has to say about the files of such a folder, under the strict settings a new app starts with */
export function compileProblems(dir: string, names: readonly string[]): string[] {
  const program = ts.createProgram(names.map((name) => join(dir, name)), {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    customConditions: ['@sudoke/source'],
    typeRoots: [join(REPO, 'node_modules/@types')],
    types: ['node'],
  })
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const at = d.file && d.start !== undefined ? `${d.file.fileName.slice(dir.length + 1)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} ` : ''
    return at + ts.flattenDiagnosticMessageText(d.messageText, '\n')
  })
}
