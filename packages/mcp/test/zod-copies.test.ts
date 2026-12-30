/** More than one zod in the process: it is said to the operator, by the version a schema carries, instead of a list of tools that silently lacks something. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import * as kernel from '@sudoke/kernel'
import { buildMcpServer } from '../src/index.js'
import { foreignContracts, zodVersionOf } from '../src/zod-copies.js'

/** The schema as another copy of zod would have made it */
const madeBy = <T extends z.ZodType>(schema: T, version: { major: number; minor: number; patch: number }): T => {
  Object.defineProperty(schema._zod, 'version', { value: version })
  return schema
}
const command = (name: string, input: z.ZodType) => kernel.registerCommand({ name, description: 'd', example: 'e', version: '1.0.0', allowedRoles: ['clerk'], scope: 'none', input, output: z.null(), execute: async () => ({ events: [], result: null }) })
const building = async (): Promise<Array<Record<string, any>>> => {
  const lines: Array<Record<string, any>> = []
  const { error } = console
  console.error = (line: string) => void lines.push(JSON.parse(line))
  try {
    await buildMcpServer({ name: 'x', version: '1', catalogVersion: '1' }, { resolveIdentity: async () => null })
  } finally {
    console.error = error
  }
  return lines
}

test('the version is read off a schema, and one of zod 3 has none', () => {
  assert.match(zodVersionOf(z.string())!, /^4\.\d+\.\d+$/)
  assert.equal(zodVersionOf({ _def: { typeName: 'ZodString' } }), undefined)
  const own = zodVersionOf(z.string())!
  const contracts = [['command a', { x: z.string(), y: z.number() }], ['command b', { x: madeBy(z.string(), { major: 4, minor: 0, patch: 0 }) }], ['query c', { x: {} }], ['query d', {}]] as const
  assert.deepEqual([...foreignContracts(contracts, own)], [['4.0.0', ['command b']], ['before 4', ['query c']]])
})

test('building a server says it once for each version, and one zod says nothing', async () => {
  kernel.resetKernelForTests()
  kernel.registerRoles(['clerk'])
  command('a.one', z.strictObject({ x: z.string() }))
  assert.deepEqual(await building(), [])
  command('a.two', z.strictObject({ x: madeBy(z.string().describe('what'), { major: 4, minor: 1, patch: 0 }) }))
  const [line, ...more] = await building()
  assert.deepEqual(more, [])
  assert.deepEqual([line.code, line.contracts], ['mcp.zod_copies', ['command a.two']])
  assert.match(line.hint, /made with zod 4\.1\.0.*Keep one zod/)
  assert.deepEqual(await building(), [], 'a surface may build a server for every request')
})
