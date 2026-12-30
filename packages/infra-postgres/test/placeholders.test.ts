/** `?` → `$n`, without a server: what is a parameter, and what Postgres only reads as text or as a name. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { toDollarPlaceholders } from '../src/placeholders.js'

test('placeholders are numbered in order — and only outside strings, names, comments and dollar quotes', () => {
  const cases: Array<[string, string, string]> = [
    ['plain', 'SELECT * FROM t WHERE a=? AND b IN (?,?)', 'SELECT * FROM t WHERE a=$1 AND b IN ($2,$3)'],
    ['string', "SELECT 'why?' WHERE a=?", "SELECT 'why?' WHERE a=$1"],
    ['doubled quote inside a string', "SELECT 'it''s ?', ?", "SELECT 'it''s ?', $1"],
    ['escape string', String.raw`SELECT E'it\'s ?', ?`, String.raw`SELECT E'it\'s ?', $1`],
    ['a backslash is ordinary in a standard string', String.raw`SELECT 'C:\', ?`, String.raw`SELECT 'C:\', $1`],
    ['an identifier ending in e before a string', "SELECT name'x?', ?", "SELECT name'x?', $1"],
    ['quoted identifier', 'SELECT "odd?", "a""?" FROM t WHERE a=?', 'SELECT "odd?", "a""?" FROM t WHERE a=$1'],
    ['line comment', 'SELECT 1 -- ok? really?\nWHERE a=?', 'SELECT 1 -- ok? really?\nWHERE a=$1'],
    ['line comment at the end', 'SELECT ? -- done?', 'SELECT $1 -- done?'],
    ['an apostrophe inside a comment opens no string', "SELECT 1 -- don't\nWHERE a=?", "SELECT 1 -- don't\nWHERE a=$1"],
    ['block comment', 'SELECT /* a? */ ?', 'SELECT /* a? */ $1'],
    ['nested block comment', 'SELECT /* a /* b? */ c? */ ?', 'SELECT /* a /* b? */ c? */ $1'],
    ['dollar quote', 'DO $$ BEGIN PERFORM 1; -- ?\n END $$; SELECT ?', 'DO $$ BEGIN PERFORM 1; -- ?\n END $$; SELECT $1'],
    ['tagged dollar quote', "SELECT $x$ it's $$ ? $x$, ?", "SELECT $x$ it's $$ ? $x$, $1"],
    ['a dollar quote whose tag is not ASCII', 'SELECT $본문$ ? $본문$, ?', 'SELECT $본문$ ? $본문$, $1'],
    ['a dollar inside a name opens nothing', 'SELECT a$b$c, ?', 'SELECT a$b$c, $1'],
    ['… nor inside a name that is not ASCII', 'SELECT ? AS 한$x$, ? AS y, $x$?$x$ AS z', 'SELECT $1 AS 한$x$, $2 AS y, $x$?$x$ AS z'],
    ['minus and divide are operators', 'SELECT ?-1, ?/2', 'SELECT $1-1, $2/2'],
    ['unterminated runs end with the text', "SELECT 'open ?", "SELECT 'open ?"],
    ['no parameter at all', 'SELECT 1', 'SELECT 1'],
  ]
  for (const [label, sql, expected] of cases) assert.equal(toDollarPlaceholders(sql), expected, label)
})
