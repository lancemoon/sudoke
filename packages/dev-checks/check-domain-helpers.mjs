/**
 * The judging helpers of check-domain — only the reading of source text lives here, shared by the check and its tests.
 * The script itself has no main guard (the check runs whatever path starts it), so what the tests call is kept here.
 */

/** A path relative to the app root, always separated by / — pure string work, so Windows and POSIX agree
 *  (process.cwd() and readdir use the same separators, so replacing \\ with / is enough) */
export const relPathFor = (appRoot, p) => {
  const root = String(appRoot).replaceAll('\\', '/').replace(/\/+$/, '')
  const target = String(p).replaceAll('\\', '/')
  if (target === root) return '.'
  return target.startsWith(root + '/') ? target.slice(root.length + 1) : target
}

// ===== Pieces of source — code, strings, comments =====

/** Where a regex literal can stand — a division follows a value, a regex stands where a value is expected */
const VALUE_EXPECTED = /(?:^|[(,=:[!&|?{};]|\breturn)\s*$/

/** Where a regex literal ends. If it does not close on the same line, it is not a regex (-1) */
const regexEnd = (src, from) => {
  let inClass = false
  for (let i = from + 1; i < src.length && src[i] !== '\n'; i++) {
    if (src[i] === '\\') i++
    else if (src[i] === '[') inClass = true
    else if (src[i] === ']') inClass = false
    else if (src[i] === '/' && !inClass) return i + 1
  }
  return -1
}

/** Splits source into pieces — { kind: 'code' | 'string' | 'comment', text, start, end, level }.
 *  The inside of a template's ${…} is read as code one level deeper (level + 1); the template text keeps only a _ there.
 *  An unpaired quote ends at the end of its line — a misreading never spreads past that line. */
const piecesOf = (src) => {
  const pieces = []
  let i = 0
  const push = (kind, start, text, level) => pieces.push({ kind, start, end: i, text: text ?? src.slice(start, i), level })

  const readString = (level) => {
    const quote = src[i]
    const start = i++
    const piece = { kind: 'string', start, end: start, text: '', level }
    pieces.push(piece)
    while (i < src.length) {
      const c = src[i]
      if (c === '\\') {
        piece.text += src[i + 1] ?? ''
        i += 2
      } else if (c === quote) {
        i++
        break
      } else if (c === '\n' && quote !== '`') break
      else if (c === '$' && src[i + 1] === '{' && quote === '`') {
        piece.text += '_'
        i += 2
        readCode(level + 1)
      } else {
        piece.text += c
        i++
      }
    }
    piece.end = i
  }

  /** Level 0 reads to the end of the source, any other level to the } that closes the template's ${ */
  const readCode = (level) => {
    let start = i
    let depth = 0
    let before = '' // the code just before — tells a regex from a division
    const flush = () => {
      if (i > start) push('code', start, undefined, level)
    }
    while (i < src.length) {
      const c = src[i]
      const two = c + (src[i + 1] ?? '')
      if (two === '//' || two === '/*') {
        flush()
        const from = i
        const close = two === '//' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2)
        i = close < 0 ? src.length : two === '//' ? close : close + 2
        push('comment', from, undefined, level)
        start = i
      } else if (c === "'" || c === '"' || c === '`') {
        flush()
        readString(level)
        before = c // a string is a value
        start = i
      } else if (c === '/' && VALUE_EXPECTED.test(before) && regexEnd(src, i) > 0) {
        i = regexEnd(src, i)
        before = c // so is a regex
      } else {
        if (c === '{') depth++
        if (c === '}' && depth-- === 0 && level > 0) {
          flush()
          i++
          return
        }
        before = (before + c).slice(-12)
        i++
      }
    }
    flush()
  }

  readCode(0)
  return pieces
}

/** The source without its comments — lines and positions stay. A command or contract that is commented out must not
 *  count as being there */
export const withoutComments = (src) => {
  let out = ''
  let at = 0
  for (const p of piecesOf(src)) {
    if (p.kind !== 'comment') continue
    out += src.slice(at, p.start) + p.text.replace(/[^\n]/g, ' ')
    at = p.end
  }
  return out + src.slice(at)
}

/** Collects the names written as `<before>'object.verb'<after>` in code — [{ name, index }].
 *  Quote style and line breaks belong to the app's formatter, so they do not matter. Only names with a dot are read
 *  (the convention for commands and events); digits, underscores and hyphens are allowed. before/after are regex source. */
export const namesIn = (code, before, after = '') =>
  [...code.matchAll(new RegExp(`${before}(['"\`])([^\\s'"\`.]+(?:\\.[^\\s'"\`.]+)+)\\1${after}`, 'g'))].map((m) => ({ name: m[2], index: m.index }))

/** Names in the key position of an object or type — a ternary (? 'a.b' :) and case 'a.b': are not keys */
export const keysIn = (code) => namesIn(code, '(?<!\\?\\s*)(?<!\\bcase\\s*)', '\\s*:').map((m) => m.name)

// ===== Direct reads of the ledger =====

/** In a comment on the same line (or the line above), this skips the finding — for a table that is certainly not the
 *  kernel's, such as the app's own events table in another schema. Write the reason next to it */
const ALLOW_MARK = 'check:domain-allow'

const T = '(?:[`"[]?\\w+[`"\\]]?\\.)?[`"[]?(events|idempotency|attempts)\\b[`"\\]]?'
/** The ways a kernel table can stand in a table position of SQL. UPDATE needs a SET after it, so that prose such as
 *  'Update events of a calendar' is not read as SQL */
const KERNEL_TABLE_RES = [
  `\\b(?:from|into|join|table|truncate|copy)\\s+(?:only\\s+)?${T}`,
  `\\bupdate\\s+(?:only\\s+)?${T}\\s+(?:as\\s+\\w+\\s+|\\w+\\s+)?set\\b`,
  `\\bfrom\\s+[^;()]*?,\\s*${T}`, // FROM a, events
  `\\bindex\\b[^;]*?\\bon\\s+(?:only\\s+)?${T}`, // CREATE INDEX … ON events
  `\\btable_info\\(\\s*['"]?${T}`,
].map((re) => new RegExp(re, 'i'))
const kernelTableIn = (sql) => KERNEL_TABLE_RES.map((re) => re.exec(sql)).find(Boolean)
const SQL_VERB_RE = /\b(?:select|insert|update|delete|create|alter|drop|truncate|pragma|replace|merge|copy|with)\b/i

/** The strings of a source — [{ text, start }]. Strings joined only by +, like 'SELECT … ' + 'FROM events', are one
 *  string at run time and count as one (comments and line breaks may stand between; a variable breaks the chain) */
const stringChunksOf = (src) => {
  const chunks = []
  const last = [] // per depth: the last string, and whether a + followed it
  for (const p of piecesOf(src)) {
    if (p.kind === 'comment') continue
    const at = last[p.level]
    if (p.kind === 'code') {
      if (!p.text.trim()) continue
      if (at && p.text.trim() === '+') at.joined = true
      else last[p.level] = undefined
    } else if (at?.joined) {
      at.chunk.text += p.text
      at.joined = false
    } else {
      const chunk = { text: p.text, start: p.start }
      chunks.push(chunk)
      last[p.level] = { chunk, joined: false }
      last.length = p.level + 1 // what deeper levels remember has nothing to do with this string
    }
  }
  return chunks
}

/** Where the kernel's own tables (the ledger events, the resend record idempotency, the attempts that did not succeed) are touched — [{ line, table }].
 *  SQL lives in strings, so only strings are read. It counts only when an SQL verb stands before (or at) the table name:
 *  prose like "reads rows from events" has no verb and passes; lowercase SQL and schema names (sudoke.events) are caught */
export const kernelTableUsesIn = (src) => {
  const lines = src.split('\n')
  return stringChunksOf(src)
    .flatMap(({ text, start }) => {
      const verb = SQL_VERB_RE.exec(text)
      const hit = verb && kernelTableIn(text.slice(verb.index))
      return hit ? [{ line: src.slice(0, start).split('\n').length, table: hit[1].toLowerCase() }] : []
    })
    .filter(({ line }) => ![lines[line - 1], lines[line - 2]].some((l) => l?.includes(ALLOW_MARK)))
}

export const readsLedgerDirectly = (src) => kernelTableUsesIn(src).some((use) => use.table === 'events')
