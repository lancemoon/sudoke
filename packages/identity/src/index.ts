/** Public entry of @sudoke/identity — how somebody proves who they are, for apps that keep their own accounts: password login, user and
 * agent tokens, the first account, and a vault for password hashes outside the ledger. Who an id stands for and what it may do is
 * the kernel's; this package answers its identity port. It uses the kernel's public API and nothing else. */

// assembly
export { registerIdentity } from './settings.js'
export type { IdentityOptions } from './settings.js'
export { ensureIdentityTables, identityOutsideTables, identitySchemaSql, identitySchemaStatements, identityTablesStatus } from './tables.js'

// accounts
export { ensureUser, usersSource, USER_STATUS_ACTIVE, USER_STATUS_DEPRECATED } from './users.js'
export type { UserStatus } from './users.js'

// login and tokens
export { identityFromToken, issueDelegationToken, issueUserToken, login } from './tokens.js'

// passwords
export { hashPassword, hashPasswordAsync, verifyPassword, verifyPasswordAsync } from './passwords.js'
export { checkPassword, removePassword, setPassword, storePasswordHash } from './vault.js'

// moving the passwords out of users.password
export { clearOldPasswords, copyPasswordsToVault, dropOldPasswordHashes, passwordMigrationStatus, removeEmptyPasswords, settleAccountsWithoutPassword } from './migration.js'
export type { PasswordCopy, PasswordCounts, PasswordMigrationStatus, PasswordMigrationStep } from './migration.js'
export type { EventsWithPassword, OldPasswordFields } from './event-passwords.js'
export { findPasswordHashes } from './hash-search.js'
export type { HashesAt, PasswordHashesFound } from './hash-search.js'
