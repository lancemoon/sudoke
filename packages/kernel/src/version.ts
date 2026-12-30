/**
 * The version of this kernel, for the packages that run on it: each of them checks at its first use that it was made for the kernel it finds,
 * because not every package manager refuses a pair that does not fit. The kernel reads no file at run time, so the version is
 * written here a second time, and test/kernel-version.test.ts holds it to package.json.
 */

/** The version of @sudoke/kernel that is running, as in its package.json */
export const KERNEL_VERSION: string = '0.16.0'
