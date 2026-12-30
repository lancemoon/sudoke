/** Which kernel this engine is made for: the peer range of package.json (kernel: test/kernel-version.test.ts). The engine asks when it is opened, and the kernel's
 * port has no member for it, so an engine an app writes owes nothing new. Internal module. */
import type { KernelNeeds } from './kernel-fit.js'

export const KERNEL_NEEDS: KernelNeeds = { package: '@sudoke/infra-postgres', kernel: '^0.16.0' }
