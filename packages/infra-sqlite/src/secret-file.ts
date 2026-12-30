import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { pause } from './boot.js'

const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code

/**
 * The server's secret kept beside the data — read when it exists, generated once when it does not.
 *
 * An app may sign its tokens with it, and then whoever can read this file can sign one for any account, so it is created readable by its owner only.
 * The creation is exclusive: of two processes booting on an empty folder one writes the file and the other
 * reads it, instead of both signing with keys of their own. For an instant the file exists without its content,
 * so an empty one is read again for a second before it counts as empty. Only "the file does not exist" leads to a new
 * secret — a file that cannot be read, or an empty one, stops the boot: replacing it would silently end
 * every session, and signing with an empty key would let anyone in.
 */
export function loadOrCreateSecret(file: string): string {
  const read = (): string => {
    for (const deadline = Date.now() + 1000; ; pause(10)) {
      const secret = readFileSync(file, 'utf8').trim()
      if (secret) return secret
      if (Date.now() > deadline)
        throw new Error(`The file of the server's secret is empty: ${file} — delete it to have a new one generated (every token signed with the old one stops working, and no earlier request can be sent again under its requestKey), or pass jwtSecret`)
    }
  }
  try {
    return read()
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') throw err
  }
  const fresh = randomBytes(32).toString('hex')
  try {
    writeFileSync(file, fresh, { mode: 0o600, flag: 'wx' })
    return fresh
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw err
    return read() // another process created it in between — its secret is the one on disk
  }
}
