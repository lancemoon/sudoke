/**
 * The way of the passwords out of `users.password` and out of the events, where they were up to kernel 0.14, into the vault: four steps the app takes (README, "Moving the passwords out of
 * the ledger"), and one function that says which are done and whether the next is safe.
 *
 *  1. create the vault   2. deploy the version that writes the vault alone   3. copy what is left, once the older version is down   4. remove the old hashes for good
 *
 * What makes it safe is that nothing is compared. The new version writes the vault, and a row there is the last word (vault.ts). The copy fills in accounts without a row and touches no
 * other. So the old column may be emptied or filled again by a rebuild at any moment. It matters to one kind of account alone: one without a row that has, or may have had, a
 * password. Those are `unsettled`, and step 4 waits until there are none.
 *
 * "May have had" is why the events are looked at. When a version whose events have lost the hash goes out before the copy, a rebuild empties the column, and an account whose
 * password is now only in the ledger looks like one that never had any. The event that holds the hash names it. So does the event of an account whose password a version from before the
 * vault took away, and nothing in the database tells the two apart. Such an account is `undecided`: no function here decides about it by itself. Either a rebuild on the version of step 2 brings
 * its password back, or somebody says in a command that it has none (settleAccountsWithoutPassword).
 *
 * dropOldPasswordHashes and settleAccountsWithoutPassword are called in a command. The others are for a script or an operator's console, outside of one.
 *
 * Internal module, except the six functions and their types.
 */
import type { ContentSelection, RetiredContentCounts, RetiredFields } from '@sudoke/kernel'
import { checkedFields, eventsWithPasswords, type EventsWithPassword, type OldPasswordFields } from './event-passwords.js'
import { api } from './kernel.js'
import { isPasswordHash, verifyPasswordAsync } from './passwords.js'
import { identitySettings } from './settings.js'
import { columnsOf, identityTablesStatus, located, notPrepared, onTables, VAULT } from './tables.js'

const { db, dropRetiredContent, GateError, outsideLedger, registriesSealed, storageOf } = api

/** Where the passwords are. `inVault + none + withoutRow` is `accounts` */
export interface PasswordCounts {
  accounts: number
  /** The vault has a password for the account */
  inVault: number
  /** The vault says that the account has none: it was removed, somebody settled it, or no event tells of one */
  none: number
  /** The vault says nothing. Only for these is `users.password` read, with `readOldPasswords` */
  withoutRow: number
  /** Of those without a row: `users.password` has a hash */
  onlyInUsers: number
  /** Rows of `users.password` that are not empty, whatever they hold */
  leftInUsers: number
  /** Of these: what is there is no hash that this package knows. Nobody logs in with it, it is not copied, and clearOldPasswords wipes it: look at it before */
  unrecognised: number
}

interface AccountPassword {
  id: string
  /** In the vault: '' for "has no password", null without a row */
  kept: string | null
  /** In `users.password` */
  old: string | null
}

const vaultReady = async (): Promise<boolean> => (await identityTablesStatus()).missing.every((name) => !name.startsWith(VAULT))

/** Also on a database whose vault is not there yet: that is where the way begins */
async function passwordRows(): Promise<AccountPassword[]> {
  const [old, there] = [(await columnsOf('users')).has('password'), await vaultReady()]
  return onTables(async () =>
    (await db.prepare(`SELECT u.id AS id, ${old ? 'u.password' : 'NULL'} AS old, ${there ? 'v.password_hash' : 'NULL'} AS kept FROM ${located('users')} u${there ? ` LEFT JOIN ${located(VAULT)} v ON v.user_id = u.id` : ''}`).all()) as AccountPassword[])
}

const isUncopied = (r: AccountPassword): boolean => r.kept === null && isPasswordHash(r.old)
function countsOf(rows: readonly AccountPassword[]): PasswordCounts {
  const count = (which: (r: AccountPassword) => boolean) => rows.filter(which).length
  return {
    accounts: rows.length,
    inVault: count((r) => isPasswordHash(r.kept)),
    none: count((r) => r.kept !== null && !isPasswordHash(r.kept)),
    withoutRow: count((r) => r.kept === null),
    onlyInUsers: count(isUncopied),
    leftInUsers: count((r) => !!r.old),
    unrecognised: count((r) => !!r.old && !isPasswordHash(r.old)),
  }
}

interface Findings {
  counts: PasswordCounts
  events: EventsWithPassword[]
  /** Ids */
  undecided: string[]
  unsettled: number
}
/** No row in the vault, and no hash in the old column: only the events can tell more about it */
const isUncertain = (r: AccountPassword): boolean => r.kept === null && !isPasswordHash(r.old)
/** `reading: false` inside a command, where the events are only looked at if there is an account they could name */
async function look(fields: OldPasswordFields['fields'], { reading = true } = {}): Promise<Findings> {
  const rows = await passwordRows()
  const uncertain = new Set(rows.filter(isUncertain).map((r) => r.id))
  const counts = countsOf(rows)
  const { events, named } = reading || uncertain.size > 0 ? await eventsWithPasswords(fields, uncertain, { reading }) : { events: [], named: new Set<string>() }
  return { counts, events, undecided: [...named].sort(), unsettled: counts.onlyInUsers + named.size }
}

const sumOf = (events: readonly EventsWithPassword[], what: 'holding' | 'hidden'): number => events.reduce((sum, e) => sum + e[what], 0)
const accounts = (n: number, has: string, have: string): string => `${n} account${n === 1 ? ` ${has}` : `s ${have}`}`

/** What keeps step 4 waiting, and what to do. It also reaches the caller of a command: numbers, and nobody's name */
function openSentence({ counts: { onlyInUsers }, undecided: { length } }: Pick<Findings, 'counts' | 'undecided'>): string {
  const [them, their] = length === 1 ? ['it', 'its'] : ['them', 'their']
  return [
    onlyInUsers > 0 && `${accounts(onlyInUsers, 'has its', 'have their')} password in users.password and no row in the vault: run copyPasswordsToVault`,
    length > 0 && `${accounts(length, 'has', 'have')} no row in the vault and no hash in users.password, while an event that names ${them} holds a password. Either a version from before the vault took ${their} password away, or a rebuild by a version of step 4 that was out too early emptied the column. Deploy the version of step 2, run rebuildProjections there and copyPasswordsToVault again: that brings back every password the events still have. Whoever is left after it, and really has none, is settled with settleAccountsWithoutPassword in a command`,
  ].filter(Boolean).join('. ')
}

// ===== where the migration stands =====

/** One of the four steps */
export interface PasswordMigrationStep {
  step: 1 | 2 | 3 | 4
  name: string
  /** As far as it can be told from the database and from this process. What it cannot tell is in `reason` */
  done: boolean
  /** Whether it is safe to take it now, or to take it once more */
  mayProceed: boolean
  /** Why, and what to do first where it is not */
  reason: string
}
export interface PasswordMigrationStatus extends PasswordCounts {
  /** Accounts without a row in the vault that have a password in `users.password`, or are named by an event that holds one. **Step 4 waits until this is 0**: every account that has a password has a
   * row in the vault. `onlyInUsers`, and the number of `undecided` */
  unsettled: number
  /** The ids of the accounts without a row and without a hash in `users.password` that an event names which holds a password. Whether they have one the database cannot tell */
  undecided: string[]
  /** Whether this process reads `users.password` for accounts without a row (registerIdentity) */
  readOldPasswords: boolean
  /** Whether the app's commands may write the vault: the projector lists it. Undefined before the seal, when nobody can tell */
  vaultDeclared?: boolean
  /** What is left in the events, for each type that was named */
  events: EventsWithPassword[]
  /** In their order. The next one to take is the first that is not done */
  steps: readonly PasswordMigrationStep[]
}

function isVaultDeclared(): boolean | undefined {
  if (!registriesSealed()) return undefined
  try {
    outsideLedger(VAULT)
    return true
  } catch {
    return false
  }
}

/** Where the move of the passwords stands: the counts, and for each of the four steps whether it is done, whether it may be taken, and why. Call it with the app assembled as it will run (the
 * options of registerIdentity, the event translations and the projector count), in a script, before and after each step.
 *
 * In the events it looks at the named fields and at nothing else (findPasswordHashes searches everywhere). It changes nothing, and it reads all events of the named types. */
export async function passwordMigrationStatus(old: OldPasswordFields): Promise<PasswordMigrationStatus> {
  const fields = checkedFields('passwordMigrationStatus', old)
  const { readOldPasswords } = identitySettings()
  const found = await look(fields)
  const { counts, events, undecided, unsettled } = found
  const [holding, hidden] = [sumOf(events, 'holding'), sumOf(events, 'hidden')]
  const ready = await vaultReady()
  const vaultDeclared = isVaultDeclared()
  const noVault = 'The vault is not there as this version needs it: take step 1'
  const notDeclared = `The app's commands cannot write the vault: ${vaultDeclared === undefined ? 'this cannot be told before the seal, so call it on the whole assembly' : 'list it in the projector, outsideTables: [...identityOutsideTables]'}`
  const settled = ready && unsettled === 0
  const open = openSentence(found)
  // before the copy a rebuild has to be able to fill the column again
  const tooEarly = hidden > 0 && !settled
  const step2Done = ready && vaultDeclared === true && (settled || readOldPasswords) && !tooEarly
  const cleaned = !readOldPasswords && holding === 0 && counts.leftInUsers === 0
  const toDo = [
    (readOldPasswords || holding > hidden) && 'deploy a version whose events no longer have the password, without readOldPasswords',
    holding > 0 && `${holding} event(s) hold a password: dropOldPasswordHashes in a command`,
    counts.leftInUsers > 0 && `${counts.leftInUsers} row(s) of users.password are not empty: clearOldPasswords${counts.unrecognised > 0 ? `. ${counts.unrecognised} of them hold something that is no password hash this package knows. It was not copied and goes as well, so look at it first` : ''}`,
  ].filter(Boolean).join('; ')

  const steps: PasswordMigrationStep[] = [
    { step: 1, name: 'create the vault', done: ready, mayProceed: true, reason: ready ? 'The table is there' : 'No version from before reads it: ensureIdentityTables(), or the script' },
    {
      step: 2, name: 'deploy the version that writes the vault alone', done: step2Done, mayProceed: ready,
      reason: !ready ? noVault
        : vaultDeclared !== true ? notDeclared
        : tooEarly ? `${hidden} event(s) hold a password and are read without it in this version. That belongs to step 4: until then a rebuild empties users.password for accounts whose password is nowhere else. ${open}`
        : !step2Done ? `readOldPasswords is off in this process, so whoever has no row in the vault cannot log in. ${open}`
        : `${readOldPasswords ? 'This process writes the vault, and reads users.password for accounts without a row' : 'Nobody needs users.password'}. What it cannot tell: whether every command that sets or takes away a password calls setPassword or removePassword, and whether an instance of the version before still runs`,
    },
    {
      step: 3, name: 'copy the passwords that are left', done: settled, mayProceed: step2Done,
      reason: !ready ? noVault
        : settled ? 'Every account that has a password has a row in the vault. What an instance of the version before writes from now on does not count for them'
        : !step2Done ? `Step 2 comes first. ${open}`
        : `Once the last instance of the version before is gone: ${open}`,
    },
    {
      step: 4, name: 'remove the old hashes for good', done: settled && cleaned, mayProceed: settled && vaultDeclared === true,
      reason: !ready ? noVault
        : !settled ? `Step 3 comes first. ${open}`
        : vaultDeclared !== true ? notDeclared
        : cleaned ? 'Nothing is left in the named fields and in users.password. findPasswordHashes() looks through everything else that is kept'
        : `Every account that has a password has a row in the vault. To do, and it cannot be undone: ${toDo}`,
    },
  ]
  return { ...counts, unsettled, undecided, readOldPasswords, ...(vaultDeclared === undefined ? {} : { vaultDeclared }), events, steps }
}

// ===== step 3 =====

/** What copyPasswordsToVault did, and where the passwords are after it */
export interface PasswordCopy extends PasswordCounts {
  /** Rows it added to the vault: passwords, and the word that an account has none */
  written: number
  /** The ids of the accounts it left without a row, because an event that holds a password names them and `users.password` has no hash (PasswordMigrationStatus.undecided) */
  undecided: string[]
}

/** How many ids one statement takes. Engines limit its parameters, and nobody waits long for a small one */
const BATCH = 500
const batchesOf = <T>(all: readonly T[]): T[][] => Array.from({ length: Math.ceil(all.length / BATCH) }, (_, i) => all.slice(i * BATCH, (i + 1) * BATCH))
const marksFor = (all: readonly unknown[]): string => all.map(() => '?').join(', ')

/** Gives the accounts that have no row in the vault one: with the hash in `users.password`, or with the word that it has none. A row that is there stays as it is, so it is safe at any time and
 * as often as you like.
 *
 * "Has none" is written only where nothing speaks against it. An account without a hash in the column that an event names which holds a password stays without a row, and `undecided` names it.
 *
 * It writes some hundred accounts at a time, outside of the write lane, so logins and commands go on meanwhile. */
export async function copyPasswordsToVault(old: OldPasswordFields): Promise<PasswordCopy> {
  const fields = checkedFields('copyPasswordsToVault', old)
  if (!(await vaultReady())) throw notPrepared()
  const rows = await passwordRows()
  // the events are read after the accounts: what one of them says about an account is known here
  const { named } = await eventsWithPasswords(fields, new Set(rows.filter(isUncertain).map((r) => r.id)), { reading: false })
  const at = new Date().toISOString()
  // the hash is taken from the column as it is then, and not at all when a rebuild has emptied it meanwhile
  const add = async (ids: readonly string[], hash: "u.password" | "''") => {
    for (const batch of batchesOf(ids))
      await onTables(() =>
        db
          .prepare(
            `INSERT INTO ${located(VAULT)} (user_id, password_hash, updated_at)
             SELECT u.id, ${hash}, CAST(? AS TEXT) FROM ${located('users')} u WHERE u.id IN (${marksFor(batch)})${hash === "''" ? '' : " AND u.password <> ''"}
             ON CONFLICT (user_id) DO NOTHING`,
          )
          .run(at, ...batch),
      )
  }
  await add(rows.filter(isUncopied).map((r) => r.id), 'u.password')
  await add(rows.filter((r) => isUncertain(r) && !named.has(r.id)).map((r) => r.id), "''")
  // the time is the mark of what this call wrote: the engines have no common answer to an INSERT
  const { n } = (await db.prepare(`SELECT count(*) AS n FROM ${located(VAULT)} WHERE updated_at = ?`).get(at)) as { n: unknown }
  const after = await passwordRows()
  return { written: Number(n), ...countsOf(after), undecided: after.filter((r) => isUncertain(r) && named.has(r.id)).map((r) => r.id).sort() }
}

/** Writes down that these accounts have no password: for those the status calls `undecided`, once somebody knows it of each of them. For the `execute` of a command, like removePassword, so it is committed with the
 * command or rolled back with it, and the ledger tells who decided it.
 *
 * It takes nothing away from anybody. An account that has a row in the vault stays as it is and is counted (`alreadyThere`). It refuses, and writes nothing, when the list is empty, holds something
 * that is no id or an id nobody has, or names an account whose hash is in `users.password` and not in the vault: that one has a password, and the copy or removePassword is for it. */
export async function settleAccountsWithoutPassword(userIds: readonly string[]): Promise<{ written: number; alreadyThere: number }> {
  // the caller gave the ids, so numbers will do
  const refuse = (why: string) => new GateError(4, 'schema', `settleAccountsWithoutPassword: ${why}. Nothing was written`, { code: 'gate.schema_invalid' })
  const vault = outsideLedger(VAULT)
  if (!Array.isArray(userIds) || userIds.length === 0) throw refuse('it takes a list of one or more account ids, such as `undecided` of passwordMigrationStatus')
  if (!Array.from(userIds).every((id) => typeof id === 'string' && id !== '')) throw refuse('an account id is a text that is not empty')
  const ids = [...new Set(userIds)]
  const column = (await columnsOf('users')).has('password') ? 'u.password' : 'NULL'
  const found: AccountPassword[] = []
  for (const batch of batchesOf(ids))
    found.push(...((await onTables(() =>
      db.prepare(`SELECT u.id AS id, ${column} AS old, v.password_hash AS kept FROM ${located('users')} u LEFT JOIN ${located(VAULT)} v ON v.user_id = u.id WHERE u.id IN (${marksFor(batch)})`).all(...batch))) as AccountPassword[]))
  if (found.length < ids.length) throw refuse(`${ids.length - found.length} of the ${ids.length} ids belong to no account`)
  const withPassword = found.filter(isUncopied).length
  if (withPassword > 0) throw refuse(`${accounts(withPassword, 'has a', 'have a')} password in users.password that is not in the vault yet. copyPasswordsToVault takes it over, and removePassword takes it away`)
  const missing = found.filter((r) => r.kept === null).map((r) => r.id)
  const at = new Date().toISOString()
  for (const batch of batchesOf(missing))
    await onTables(() =>
      vault.prepare(`INSERT INTO ${located(VAULT)} (user_id, password_hash, updated_at) VALUES ${batch.map(() => "(?, '', ?)").join(', ')} ON CONFLICT (user_id) DO NOTHING`).run(...batch.flatMap((id) => [id, at])),
    )
  return { written: missing.length, alreadyThere: ids.length - missing.length }
}

/** Finds the accounts whose password is the empty text, which kernels up to 0.14 stored like any other, and has the vault say that they have none. Before that, whoever sends an empty field gets in.
 *
 * Nobody can see it by the hash, so each one is computed: about a fifth of a second for an account (a thirtieth for a hash from before 0.12), one after the other. That is why it is a pass of
 * its own and not a part of the copy. Run it before the copy or after it, on the version of step 2. A password that is set meanwhile stays. */
export async function removeEmptyPasswords(): Promise<{ checked: number; removed: string[] }> {
  if (!(await vaultReady())) throw notPrepared()
  const removed: string[] = []
  let checked = 0
  for (const { id, kept, old } of await passwordRows()) {
    const hash = kept ?? old
    if (!isPasswordHash(hash)) continue
    checked++
    if (!(await verifyPasswordAsync('', hash))) continue
    const at = new Date().toISOString()
    await onTables(() =>
      kept === null
        ? db.prepare(`INSERT INTO ${located(VAULT)} (user_id, password_hash, updated_at) VALUES (?, '', ?) ON CONFLICT (user_id) DO NOTHING`).run(id, at)
        : db.prepare(`UPDATE ${located(VAULT)} SET password_hash = '', updated_at = ? WHERE user_id = ? AND password_hash = ?`).run(at, id, hash),
    )
    removed.push(id)
  }
  return { checked, removed }
}

// ===== step 4: it cannot be undone, so both functions ask first whether step 3 is done, and there is no way around it =====

const statusTells = 'Nothing was changed — passwordMigrationStatus shows where the migration stands'
const stillReads = 'this process still reads users.password (readOldPasswords). Run this on the version of step 4, which does without it'

/** dropRetiredContent of the kernel, for the hashes in the ledger and in what is kept of its operations: the same two arguments, the same answer, and also only inside the `execute` of a command. Before it
 * passes them on it makes sure that every account that has a password has a row in the vault, and refuses otherwise. `fields` are those of passwordMigrationStatus: every type and path. */
export async function dropOldPasswordHashes(selection: ContentSelection, named: OldPasswordFields & Pick<RetiredFields, 'resultFields'>): Promise<RetiredContentCounts> {
  const refuse = (why: string) => new GateError(8, 'execute', `dropOldPasswordHashes: ${why}. ${statusTells}`, { code: 'gate.execution_failed' })
  const fields = checkedFields('dropOldPasswordHashes', named)
  if (identitySettings().readOldPasswords) throw refuse(stillReads)
  if (!(await vaultReady())) throw notPrepared()
  const found = await look(fields, { reading: false })
  if (found.unsettled > 0) throw refuse(openSentence(found))
  return dropRetiredContent(selection, named)
}

/** Empties `users.password`, where nobody looks any more. It refuses, and changes nothing, while the column may still matter: an account that has a password has no row in the vault, this process reads
 * the old passwords, or events are read with one, so that a rebuild would fill the column again. `unrecognised` of the values it wiped were no hash this package knows. */
export async function clearOldPasswords(old: OldPasswordFields): Promise<{ cleared: number; unrecognised: number }> {
  const refuse = (why: string) => new Error(`clearOldPasswords: ${why}. ${statusTells}`)
  const fields = checkedFields('clearOldPasswords', old)
  if (identitySettings().readOldPasswords) throw refuse(stillReads)
  if (!(await vaultReady())) throw notPrepared()
  const found = await look(fields)
  const [holding, hidden] = [sumOf(found.events, 'holding'), sumOf(found.events, 'hidden')]
  if (found.unsettled > 0) throw refuse(openSentence(found))
  if (holding > hidden) throw refuse(`${holding - hidden} event(s) are still read with a password in them, and a rebuild would write it into the column again. Give their types a new version, with a translation that drops it`)
  return storageOf().immediate(async () => {
    const column = (await columnsOf('users')).get('password')
    if (!column) return { cleared: 0, unrecognised: 0 }
    const counts = countsOf(await passwordRows()) // the write lane is ours now, so this look is the last word
    if (counts.onlyInUsers > 0) throw refuse(openSentence({ counts, undecided: [] }))
    await db.prepare(`UPDATE ${located('users')} SET password = ${column.required ? "''" : 'NULL'} WHERE password <> ''`).run()
    return { cleared: counts.leftInUsers, unrecognised: counts.unrecognised }
  })
}
