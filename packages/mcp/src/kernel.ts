/**
 * What this package takes from the kernel while it runs, in one list: the check at its first use goes by it (kernel-fit.ts), and the other files can use
 * nothing that is not in it. Internal module.
 */
import * as kernel from '@sudoke/kernel'
import { assertKernelFits, type KernelNeeds } from './kernel-fit.js'

const needed = <Name extends keyof typeof kernel>(...names: Name[]) => ({ names, api: kernel as Pick<typeof kernel, Name> })
export const { names, api } = needed(
  'allCommands', 'allQueries', 'batchMaxItems', 'buildCatalogDocument', 'catalogChanges', 'catalogStatus', 'commandAccessOf',
  'commandAccessRefusalOf', 'commandContractShape', 'commandRevisionOf', 'executeBatch', 'executeCommand', 'executeQuery', 'executeUndo',
  'GateError', 'inputShapeOf', 'lookupCommand', 'lookupQuery', 'previewUndo', 'refusalShapeOf', 'REQUEST_KEY_MAX_LENGTH',
  'toGateError', 'unauthenticated', 'undoStatus', 'UNDO_STATUS_MAX_SEQS', 'visibleQueriesFor',
)
/** `kernel` is the peer range of package.json (kernel: test/kernel-version.test.ts) */
export const KERNEL_NEEDS: KernelNeeds = { package: '@sudoke/mcp', kernel: '^0.15.0', names }

/** Stops with a sentence that says which package to raise. Asked whenever a server is built */
export const checkKernel = (): void => assertKernelFits(kernel, KERNEL_NEEDS)
