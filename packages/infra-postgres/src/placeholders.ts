/**
 * Port-style `?` placeholders → Postgres `$n`.
 *
 * The port speaks one placeholder style so that app SQL runs on every engine; a `?` is a parameter only
 * where SQL has an expression. Everything Postgres reads as text or as a name is copied untouched: '…'
 * strings (and E'…' with its backslash escapes), "…" identifiers, $tag$…$tag$ bodies, and both comment
 * forms (block comments nest). SQLite's own parser draws the same lines, so a statement that works there
 * works here.
 *
 * The jsonb operators ?, ?| and ?& cannot be told apart from a parameter — write jsonb_exists(),
 * jsonb_exists_any() and jsonb_exists_all() instead.
 */
export function toDollarPlaceholders(text: string): string {
  let out = ''
  let params = 0
  let i = 0
  const copyTo = (end: number) => {
    out += text.slice(i, end)
    i = end
  }
  while (i < text.length) {
    const c = text[i]
    if (c === '?') {
      out += `$${++params}`
      i++
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && /[eE]/.test(text[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(text[i - 2] ?? '')
      copyTo(quotedEnd(text, i, c, escapes))
    } else if (c === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i)
      copyTo(end < 0 ? text.length : end)
    } else if (c === '/' && text[i + 1] === '*') {
      copyTo(blockCommentEnd(text, i))
    } else if (c === '$' && !/[A-Za-z0-9_$\u0080-\uffff]/.test(text[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(text.slice(i, i + 64))?.[0]
      if (!tag) copyTo(i + 1)
      else {
        const end = text.indexOf(tag, i + tag.length)
        copyTo(end < 0 ? text.length : end + tag.length)
      }
    } else copyTo(i + 1)
  }
  return out
}

/** The position after a quoted run — a doubled quote stays inside it, and so does a backslash pair in E'…' */
function quotedEnd(text: string, start: number, quote: string, escapes: boolean): number {
  for (let i = start + 1; i < text.length; i++) {
    if (escapes && text[i] === '\\') i++
    else if (text[i] === quote) {
      if (text[i + 1] !== quote) return i + 1
      i++
    }
  }
  return text.length
}

function blockCommentEnd(text: string, start: number): number {
  let depth = 0
  for (let i = start; i < text.length - 1; i++) {
    const pair = text[i] + text[i + 1]
    if (pair === '/*') depth++
    else if (pair === '*/') depth--
    else continue
    i++
    if (depth === 0) return i + 1
  }
  return text.length
}
