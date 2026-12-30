# @sudoke/identity

Who is calling an app on [`@sudoke/kernel`](https://www.npmjs.com/package/@sudoke/kernel), for apps that keep their own accounts:
password login, tokens for people and for agents, the first account, and a vault for password hashes outside the ledger.

The kernel knows who an id is *now* and what it may do. It does not know how somebody proved to be that id. This package is one answer to
that. If your accounts live in an identity provider, you do not need it:
[a function of yours](https://unpkg.com/@sudoke/kernel/docs/integration-guide.md#5-authenticating-callers-yourself) takes its place.

```bash
npm install @sudoke/kernel @sudoke/infra-sqlite @sudoke/identity zod
```

1. [Quick start](#quick-start)
2. [Options and the secret](#options-and-the-secret)
3. [Accounts](#accounts)
4. [Passwords and the vault](#passwords-and-the-vault)
5. [Tokens](#tokens)
6. [Tables without DDL at run time](#tables-without-ddl-at-run-time)
7. [Moving the passwords out of the ledger](#moving-the-passwords-out-of-the-ledger)

## Quick start

<!-- runnable: app.ts -->
```ts
import { registerAppProjector, registerCommand, registerEventContracts, registerRoles, registerStorage, registerUndoPolicies, registerUndoReadGate, sealRegistries } from '@sudoke/kernel'
import { sqliteStorage } from '@sudoke/infra-sqlite'
import { ensureIdentityTables, ensureUser, identityFromToken, identityOutsideTables, login, registerIdentity } from '@sudoke/identity'
import { accountEvents, accountRegister, accountRules } from './accounts.ts'

const secret = process.env.APP_JWT_SECRET // 32 random bytes or more: openssl rand -hex 32
const adminPassword = process.env.APP_ADMIN_PASSWORD
if (!secret || !adminPassword) throw new Error('Set APP_JWT_SECRET and APP_ADMIN_PASSWORD')

registerStorage(sqliteStorage({ dataDir: process.env.APP_DATA_DIR, jwtSecret: secret }))
registerIdentity({ secret }) // accounts come from the table users, tokens are signed with this
await ensureIdentityTables()

registerRoles(['admin', 'clerk'])
registerEventContracts(accountEvents)
registerAppProjector({
  initTables: [],
  preservedTables: [{ table: 'users', reason: 'the first account is made by ensureUser, the others by events' }],
  outsideTables: [...identityOutsideTables], // the vault
  rules: accountRules,
})
registerUndoReadGate(async () => {})
registerUndoPolicies({ 'user.registered': { kind: 'unavailable', category: 'security', code: 'undo.unavailable', reason: 'Deactivate the account instead' } })
registerCommand(accountRegister)
sealRegistries()

await ensureUser('admin@example.com', 'Admin', 'admin', adminPassword) // the first account, once

/** POST /api/auth/login */
export async function loginRoute(request: Request): Promise<Response> {
  const { email, password } = await request.json()
  const session = await login(email, password) // { token, user }, or null for a wrong pair
  return session ? Response.json(session) : Response.json({ ok: false, code: 'auth.login_failed' }, { status: 401 })
}

/** Every other route: who is it? Then executeCommand(name, body, me), or executeQuery */
export const callerOf = (request: Request) => identityFromToken(request.headers.get('authorization') ?? undefined)
```

A whole REST surface: the kernel's [integration guide](https://unpkg.com/@sudoke/kernel/docs/integration-guide.md). MCP: [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md).

- **Throttle the login.** Nothing here counts failed attempts. Limit them per account and per address.
- **A refused login takes the same time whoever it was**: an unknown address, an account that is not in force or has no password, or a wrong password. It asks the same single statement of the database, too, also with
  `readOldPasswords`. Answer all of them alike.
- `login` and `identityFromToken` answer `null` for somebody who is not identified, and **throw a `GateError` when the accounts cannot be read** or the app has [no secret](#a-secret-that-comes-later). Never make a 401
  of that: a client that reads 401 signs the person out. `refusalShapeOf` of the kernel makes an answer of it.

## Options and the secret

| `registerIdentity({…})` | Default | |
|---|---|---|
| `secret` | — | signs the tokens. Text or bytes, or [a function that answers them](#a-secret-that-comes-later). Required. **Whoever has it can sign in as anyone**. One of fewer than 32 bytes is accepted, and the boot warns of it (`identity.short_secret`, in `assemblyDiagnostics()` too): whoever has a token can try secrets against it |
| `userTokenTtlSeconds` | 12 hours | lifetime of the tokens of `login` and `issueUserToken`, 60 seconds to 30 days. There is no refresh: the user signs in again |
| `readOldPasswords` | `false` | for the time of [the migration](#moving-the-passwords-out-of-the-ledger): an account that has no row in the vault yet logs in with the hash in `users.password`. Where there is a row, it alone counts |

The engine wants a secret as well (`jwtSecret`), for something else: it keys the stored hashes of requests and undo plans. Pass the same environment
variable to both, as above. If the two differ, everything works, because each is used by its own side alone. What counts is that neither changes:

- another `secret` here ends every session and makes every agent's token useless;
- another `jwtSecret` there turns the resend of an earlier request into a refusal.

**Coming from kernel 0.14**, whose tokens were signed with the `jwtSecret` of the engine: pass that value, and they stay valid. A SQLite app that never passed one has it in the
file `secret.key`; then it is `registerIdentity({ secret: storageOf().jwtSecret() })`.

### A secret that comes later

Some platforms hand out secrets with a request, after the assembly: Cloudflare Workers do. There, give a function:

```ts
registerIdentity({ secret: () => secretOfThisDeployment })
```

- It is called at the first use, which is a login or a token to sign or to check, and neither at `registerIdentity` nor at the seal. So the app can be assembled without the value, by [`check:app`](https://unpkg.com/@sudoke/dev-checks/README.md) too.
  What it answered is kept until the process ends. [The whole assembly of a Worker](https://unpkg.com/@sudoke/infra-postgres/README.md#a-connection-per-request).
- **While it throws, or answers nothing or an empty value, the app is not set up**, and that is nobody's wrong password: `login`, `identityFromToken` and both token issuers throw a `GateError` (`gate.execution_failed`, "stop"), also for a pair that is wrong and a token that is forged.
  The standard error says `identity.secret_unavailable` and why, once a minute for each cause; it never has the value, nor the text of an error your function threw. The next use asks again.
- **The boot cannot judge it.** A missing secret shows at the first use, not at the start. One of fewer than 32 bytes is said on the standard error then, once, with the code `identity.short_secret`, and is not in `assemblyDiagnostics()`.
- It answers at once: an `async` function is refused, because a promise is no secret.

`registerIdentity` also registers the accounts as the kernel's identity source. An app that signs people in by itself and only keeps its accounts here registers those
alone, `registerIdentitySource(usersSource)`, and has no tokens of this package.

## Accounts

The table `users`: `id` · `email` (unique) · `name` · `role` · `status` · `password` (empty; it held the hash up to kernel 0.14).

- **Your app writes it**: with commands whose projection rules insert and update rows, so that the ledger tells who gave whom which role. Declare it in the projector like
  a table of your own. On Postgres it is in the kernel's schema: `sudoke.users`.
- **With a first account from `ensureUser` it is a table of `preservedTables`**: no event tells of that account, so a rebuild must not empty the table. The rows are then still there when
  the events are applied again, and a plain `INSERT` would stop `rebuildProjections()` with `UNIQUE constraint failed`. Let the rule insert **or update**, as [below](#passwords-and-the-vault), and leave the
  e-mail address and the status out of the update. If events tell of *every* account, `initTables` and a plain `INSERT` are right.
- **Only the status `active` is somebody.** Any other value refuses, one nobody thought of included. So does a role that `registerRoles` does not list; the standard error then names
  the role (`identity.role_not_registered`).
- Name, role and status are read again at every request, and inside the transaction of every write. A change counts at once.
- **`ensureUser(email, name, role, password?)` makes the first account.** Nobody is there yet who could pass the gate, so it writes past it. That makes it a step of
  the operator, for a seed or the boot; commands make the others. It leaves an account that exists as it is, its password too, and answers its id. An empty password is refused, because that is what an unset variable
  becomes. Without one (`undefined`) it makes an account that
  nobody can log in to, for a scheduled job for example. It cannot be called inside a command.

## Passwords and the vault

Hashes are in a table of their own, `user_credentials`, **outside the ledger**. An event is kept for good and copied into every backup, so none may hold a hash. A command
records *that* an account or a new password came, and puts the hash into the vault. Both are committed together, or neither:

<!-- runnable: accounts.ts -->
```ts
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { db, secret, type CommandDefinition, type ProjectionRules } from '@sudoke/kernel'
import { setPassword } from '@sudoke/identity'

const input = z.strictObject({ email: z.email(), name: z.string().min(1), role: z.enum(['admin', 'clerk']) })
const output = z.strictObject({ userId: z.string(), temporaryPassword: secret(z.string()) }) // answered once, stored nowhere

export const accountRegister: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'account.register', version: '1.0.0', allowedRoles: ['admin'], scope: 'none',
  description: 'Create an account with a temporary password',
  example: 'account.register {"email":"mina@example.com","name":"Mina","role":"clerk"}',
  input,
  output,
  execute: async (account) => {
    const userId = randomUUID()
    const temporaryPassword = randomBytes(12).toString('base64url')
    await setPassword(userId, temporaryPassword)
    return { events: [{ type: 'user.registered', aggregate_type: 'user', aggregate_id: userId, payload: { userId, ...account } }], result: { userId, temporaryPassword } }
  },
}

export const accountEvents = { 'user.registered': z.strictObject({ userId: z.string(), email: z.string(), name: z.string(), role: z.string() }) }

export const accountRules = (on: ProjectionRules): void => {
  on('user.registered', async (e) => {
    // a rebuild leaves the rows of `users` where they are and applies the events again: insert, or update
    await db.prepare(`INSERT INTO users (id, email, name, role, password) VALUES (?, ?, ?, ?, '')
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, role = excluded.role`).run(e.userId, e.email, e.name, e.role)
  }, { writes: ['users'] })
}
```

| Function | |
|---|---|
| `setPassword(userId, password)` | sets or replaces it. For `execute`. It asks nobody: who may do it is your command's to decide |
| `removePassword(userId)` | takes it away: nobody can log in to the account until `setPassword` gives it one. For `execute` as well. An event that empties `users.password` does **not** do that |
| `settleAccountsWithoutPassword(userIds)` | for [the migration](#moving-the-passwords-out-of-the-ledger) alone: writes into the vault that these accounts have no password, where it says nothing about them yet. It takes nothing away from anybody |
| `storePasswordHash(userId, hash)` | like `setPassword`, for a hash you have made already. It refuses whatever is no such hash |
| `checkPassword(userId, password)` | is this the password of the account? For a command that asks for the current one |
| `hashPasswordAsync` · `verifyPasswordAsync` | the hash itself (scrypt). **Always `await` them**: a promise is true, and a forgotten `await` accepts every password. `hashPassword` and `verifyPassword` stop the whole process for the 150–200 ms one takes |
| `identityOutsideTables` | the entry for the projector's `outsideTables`. Without it `setPassword` is refused |

- **Mark the fields** a password comes in or goes out through with `secret(…)`. Then it is in no audit record, no recorded attempt and no stored result.
- **An empty password is refused** wherever one is stored or hashed, and so is one in which nothing can be seen (blanks, zero-width and other invisible characters): `gate.schema_invalid`, "correct the input". How good one has to be is up to the schema of your command. A hash of the empty password that
  kernel 0.14 stored still lets people in, until [`removeEmptyPasswords`](#moving-the-passwords-out-of-the-ledger) finds it.
- **A login may write to the vault**, never to the ledger: a hash in the vault that was made at a lower cost than today's is made anew. If the
  write fails, the login succeeds all the same, and the standard error says `identity.vault_not_updated`. A command that calls `login` in `execute` lists the vault in its projector.
- **`''` for `users.password`** is right everywhere, and no password ever verifies against it. A SQLite file that kernel 0.14 made insists on a value (`NOT NULL`, which SQLite
  cannot take back). On Postgres, and in new files, you can leave the column out. Keep the column itself: 0.14 needs it, should you go back.
- **A replay leaves the vault alone.** It has no foreign key to `users`, because a rebuild empties that table where the ledger fills it. Back the vault up: no ledger brings it back.
- **To take a password away, call `removePassword`; do not delete the row.** The row says that the account has none. When the account itself goes, its row goes like any row outside the ledger:
  `outsideLedger('user_credentials').prepare('DELETE FROM user_credentials WHERE user_id = ?')`.

## Tokens

| Function | |
|---|---|
| `issueUserToken(userId)` | a token for a person, for an app that has checked by other means who it is |
| `issueDelegationToken({ id, subjectId, name, scopes }, expiresAt)` | a token for an agent that acts under a [delegation](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md#8-accounts-and-delegations). It does not wait, so a command can answer it |
| `identityFromToken(authorizationHeader)` | the identity behind `Bearer …`, or `null` when it is missing, forged, expired or revoked, or the account is not in force |

A token names an id and, for an agent, a delegation. Role, status and what the delegation covers are read from the database at every request, whatever the token says, so
taking one of them away needs no new token. Tokens are JWTs signed with HS256.

With [`@sudoke/mcp`](https://unpkg.com/@sudoke/mcp/README.md#who-is-calling): `buildMcpServer(appInfo, { resolveIdentity: () => identityFromToken(header) })`.

## Tables without DDL at run time

`ensureIdentityTables()` creates `users` and `user_credentials`, or brings those of kernel 0.14 up to date. It only looks when all is well. Where your migrations own the schema, leave the call
out and apply the script, after the kernel's and before the code that needs it goes out:

```ts
import { identitySchemaSql } from '@sudoke/identity'

console.log(identitySchemaSql('sudoke')) // Postgres, for the kernel's schema. Without a name: SQLite
```

It is safe to repeat, and the version before runs on the result. `identitySchemaStatements` answers the same as a list. `identityTablesStatus()` looks
whether it is needed: `{ missing, problem? }`. [`db:status`](https://unpkg.com/@sudoke/dev-checks/README.md#dbstatus) asks it together with the kernel's tables. A database without the tables refuses with `gate.storage_not_prepared`, and the
standard error says what to apply.

On SQLite `ensureIdentityTables()` is the way: the script adds no column to a table that is there.

**`user_credentials` holds password hashes.** If its schema is served by a data API (Supabase `public`), revoke the API roles' rights and enable row-level security in the same migration.

A role that owns no tables needs, besides [what the kernel's tables need](https://unpkg.com/@sudoke/infra-postgres/README.md#rights-of-a-role-that-owns-nothing):

| Table | Always | For |
|---|---|---|
| `users` | `SELECT` | `INSERT` and `UPDATE` where rules or `ensureUser` write it, and for `clearOldPasswords` · `DELETE` for a rebuild, if it is in `initTables` |
| `user_credentials` | `SELECT`, `INSERT`, `UPDATE` (a login updates too) | `DELETE` if you delete the rows of accounts that are gone |

## Moving the passwords out of the ledger

Up to kernel 0.14 an app put the hash into its account events, and a projection rule wrote it into `users.password`. Four steps take it out of both:

1. create the vault,
2. deploy the version that writes the vault alone,
3. copy the passwords that are left, once the older version is down,
4. remove the old hashes for good.

**The rule behind it.** Where an account has a row in the vault, that row alone counts, also when it says "no password". Only an account without a row logs in with `users.password`. The two are never
compared, and the copy never replaces a row, so a rebuild of the read tables does no harm between the steps.

**What that asks of you.** From step 2 on, nothing but the new version may write passwords:

- **Old and new version side by side is a matter of seconds, not of days.** When an instance of the old one lingers and changes the password of an account that has a row in the vault, the change does not count:
  the person gets in with the one from before, not with the new one. When it *takes a password away*, that password goes on working. Nothing reports either, and step 4 erases what it wrote. Set or remove it again with the new version. A copy that is made while the old version still
  serves has the same effect, because it gives everybody a row who has a password there.
- **Do not leave the account commands as they were** when you take this package's login into use. `ensureUser` writes the vault, so an old "change password" does nothing for the accounts it made.

Take the steps on a restored backup first, from beginning to end, with a real login, a changed password, a removed one and a temporary one.

**`passwordMigrationStatus` leads through it.** Call it in a script, with the app assembled as it will run, before and after every step. All functions of the migration take the same thing: where your events
have, or ever had, a password hash, by event type and path, as `dropRetiredContent` of the kernel takes it. If none ever did, `{ fields: {} }`.

```ts
import { passwordMigrationStatus } from '@sudoke/identity'

const old = { fields: { 'user.registered': ['passwordHash'], 'user.passwordChanged': ['passwordHash'] } }
const { steps, ...rest } = await passwordMigrationStatus(old)
for (const { step, name, done, mayProceed, reason } of steps) console.log(`${step}. ${name}: ${done ? 'done' : mayProceed ? 'may be taken' : 'NOT YET'} — ${reason}`)
console.log(rest)
```

The next step is the first that is not done. **Take it only if `mayProceed` is true**; `reason` says what is in the way. It changes nothing. Beside `steps` it answers what they rest on:

| | |
|---|---|
| `accounts` | all of them: the three below together |
| `inVault` · `none` · `withoutRow` | the vault has a password · says that there is none · says nothing |
| `onlyInUsers` | of those without a row: `users.password` has a hash |
| `undecided` | the ids of those without a row and without a hash in `users.password` that an event names which holds one. Whether they have a password nobody can tell from the database ([step 3](#moving-the-passwords-out-of-the-ledger)) |
| `unsettled` | **step 4 waits until this is 0.** `onlyInUsers`, and the number of `undecided` |
| `leftInUsers` · `unrecognised` | rows of `users.password` that are not empty · of these, what is there is no password hash this package knows. It is not copied, and step 4 wipes it: look at it first |
| `events` | for each type you named: `holding`, the events with something at the path, and `hidden`, those of them that are read without it, because a translation drops it |
| `readOldPasswords` · `vaultDeclared` | how this process is assembled |

What it cannot see: whether an instance of an older version still runs, whether each of your commands calls `setPassword` and `removePassword`, a field you did not name, an event that says whose password it holds by something else than the id of the account, and an account whose row in the vault was deleted by hand (use
`removePassword`). `events` shows what your names found: 0 before step 4 means that a path is wrong.

**1. Create the vault.** `ensureIdentityTables()`, or the script. The version before runs on it.

**2. Deploy the version that writes the vault alone**, with `registerIdentity({ secret, readOldPasswords: true })` and `...identityOutsideTables` in the projector:

- a command that sets a password calls `await setPassword(userId, password)`, and its event records `passwordHash: ''`;
- **the command that takes a password away calls `await removePassword(userId)`.** So far it was enough that its event emptied the column. That does nothing for an account with a row;
- a command that compared the current password with `users.password` calls `checkPassword(userId, password)`.

**Leave the field in the event contract and the projection rules as they are.** Until step 3 the old events are where a rebuild finds the passwords that are not copied yet. Replace all instances at once.

**3. Copy**, in a script with the version of step 2, once the last instance of the version before is down:

```ts
import { copyPasswordsToVault, removeEmptyPasswords } from '@sudoke/identity'

const old = { fields: { 'user.registered': ['passwordHash'], 'user.passwordChanged': ['passwordHash'] } }
const { checked, removed } = await removeEmptyPasswords()
console.log(`${removed.length} of ${checked} accounts had the empty password`, removed)
console.log(await copyPasswordsToVault(old))
```

- `copyPasswordsToVault` gives the accounts without a row one: the hash in `users.password`, or the word that there is none. It writes 500 accounts at a time and does not stand in the write lane, so the app goes on meanwhile.
  (SQLite has one writer, so there a command may wait for one of these writes.) Repeat it as often as you like.
- **It leaves open what the database cannot tell.** An account with no hash in `users.password`, but with an event that holds one, stays without a row, and `undecided` has its id. Either 0.14 took its password away, or a version of step 4 that was out
  too early emptied the column in a rebuild. If such a version ever was out, run `rebuildProjections()` with the version of step 2 and copy again: that brings back every password the events still have. Whoever is left really has none, and
  somebody has to say so, in a command:

<!-- runnable: settle.ts -->
```ts
import { z } from 'zod'
import type { CommandDefinition } from '@sudoke/kernel'
import { settleAccountsWithoutPassword } from '@sudoke/identity'

const input = z.strictObject({ userIds: z.array(z.string()).min(1).describe('`undecided` of passwordMigrationStatus, once each of them was looked at') })
const output = z.strictObject({ written: z.number(), alreadyThere: z.number() })

export const accountSettle: CommandDefinition<z.infer<typeof input>, z.infer<typeof output>> = {
  name: 'account.settleWithoutPassword', version: '1.0.0', allowedRoles: ['admin'], scope: 'none',
  description: 'Record that these accounts have no password. Do it only for accounts of which that is known',
  example: 'account.settleWithoutPassword {"userIds":["…"]}',
  input,
  output,
  // no event: the audit record has the ids, and who said it
  execute: async ({ userIds }) => ({ events: [], result: await settleAccountsWithoutPassword(userIds) }),
}
```

  It writes only where there is no row, and refuses an empty list, an id nobody has, and an account whose hash is still in `users.password`. **If you settle an account that does have a password, that password is gone with step 4**; until then the person
  cannot log in either, so `setPassword` is what helps.
- `removeEmptyPasswords` finds the accounts whose password is the empty text, which 0.14 made of a variable that was not set, for instance for the first administrator. **They have no password afterwards**, so give them one with a command. If the only administrator may be one of them, change that password before. It has
  to compute every hash, about a fifth of a second for each, one after the other: an hour for 18,000 accounts. It may run beside the app, before the copy or after it. If you
  rebuild and copy again, run it again.
- *Check:* `unsettled` is 0, so step 4 may be taken, and `inVault` is the number of accounts you know to have a password.

**4. Remove the old hashes. This cannot be undone**, not even with a backup from later. Have the owner of the data agree, and make a backup you will delete again.

- Deploy a version without the field: raise the version of the event types, register a [translation](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md#changing-the-shape-of-an-event)
  that drops it (`({ passwordHash, ...rest }) => rest`), let the projection rules write `''`, and take `readOldPasswords` out. *Check:* `verifyEventTranslations()` answers `[]`. **Not before step 3 is done**: a rebuild with this
  version empties the column, and whoever was not copied cannot log in. Nothing is lost: the copy leaves these accounts open, and both functions below refuse. Deploy the version of step 2 again, run `rebuildProjections()` **there**, and copy again. (It cannot read
  events that the version of step 4 has written meanwhile. Then deploy that one with a translation that keeps the field.)
- From the ledger, and what is kept of its operations: a command that calls `dropOldPasswordHashes(selection, old)` in `execute`. It is `dropRetiredContent` of the kernel
  ([example](https://unpkg.com/@sudoke/kernel/docs/domain-development-guide.md#removing-a-retired-field-for-good)) with the question before it whether step 3 is done. `findPasswordHashes()` names the rows in the form it takes, at most
  1000 of a kind at a time: `events` by type, `audits`, `attempts` and `storedResults` (its `requests`). Accounts of `ensureUser` have no event, so select events by their sequence, not by account.
- From the column: `await clearOldPasswords(old)` in a script.
- Both **refuse**, and change nothing, while `unsettled` is not 0 or this process has `readOldPasswords` on. `clearOldPasswords` also refuses while events are read with a hash. There is no way to force them.
- *Check:* step 4 is done, and everybody can log in. The status looks at the named fields alone. `findPasswordHashes()` searches everything that is kept for both forms a hash has had, `scrypt$…` and, from kernels before 0.12,
  `salt:hash`: what it still finds is either forgotten, or a hash of something else, such as a PIN. Then rebuild the read tables on the copy, and compare.
- Backups from before still hold the hashes, and so may the free pages of the database
  ([what else to think of](https://unpkg.com/@sudoke/kernel/docs/operations-guide.md#erasing-content)).

**Going back to kernel 0.14**, whose login reads `users.password` alone:

| After step | Who can log in there |
|---|---|
| 1 | everybody |
| 2 and 3 | everybody whose password was not set since. **One who changed it has the password from before there**, or none, where your projection rule writes the empty text of the new event into the column. Accounts made since, by a command or by `ensureUser`, have none. A removed password stays removed, if the event empties the column |
| 4, the new version | the same, until a rebuild empties the column. The older app cannot read events of the new version |
| 4, the hashes removed | nobody. There is no way back |

And forward again: what was set or taken away under 0.14 meanwhile does not count for accounts that have a row in the vault. After step 3 that is everybody but the accounts 0.14 made since.

## What it needs

A peer dependency on the kernel, of which an app has exactly one. An installation that does not hold to it (npm in an app that is installed already, `--legacy-peer-deps`, some settings of pnpm) is found out at the first use: `registerIdentity` and
`ensureIdentityTables` stop with a sentence that says which package to raise to what. And a storage engine whose SQL knows `INSERT … ON CONFLICT`: both shipped engines, and any Postgres.

It uses the kernel's public API and nothing else, so whatever it does, a package of yours can do as well.

**Upgrading:** all `@sudoke` packages move in one step. [Upgrading](https://unpkg.com/@sudoke/kernel/docs/upgrading.md) lists what each version asks of an app.

## License

[Apache-2.0](https://unpkg.com/@sudoke/identity/LICENSE)
