/**
 * Fields an app names by their path, to have them dropped from what was recorded (dropRetiredContent). A path is spelled as the kernel spells
 * places: `passwordHash`, `device.token`, `lines[].code` (every element), `pair[0].code`, `*.token` (whatever key). What it names is a member of an
 * object: a list or a record goes by its own name, and an element of a list alone cannot go, because the others keep their positions.
 *
 * Internal module: not exported through index.ts.
 */
import { layersOf, partsOf, strangersAt } from './contract-shape.js'

/** Whether a text can be such a path */
export const isFieldPath = (path: unknown): path is string => typeof path === 'string' && /^[^.[\]]+(?:(?:\[\d*\])*\.[^.[\]]+)*$/.test(path)

/** What is left of a path behind one key: '' when it ends there. A key that holds a point is one key, and may be read as two as well */
function behindKey(path: string, key: string): string[] {
  return (key === '' || key === '*' ? ['*'] : [key, '*']).flatMap((step) =>
    path === step ? [''] : path.startsWith(`${step}.`) ? [path.slice(step.length + 1)] : path.startsWith(`${step}[`) ? [path.slice(step.length)] : [],
  )
}
/** The same behind an element: `index` undefined stands for any */
function behindElement(path: string, index: number | undefined): string | undefined {
  const [, at, rest] = /^\[(\d*)\]\.?(.+)$/s.exec(path) ?? []
  return rest !== undefined && (at === '' || index === undefined || Number(at) === index) ? rest : undefined
}

/** A value without the members a path names. `times` says how many there were */
export function withoutField(value: unknown, path: string): { value: unknown; times: number } {
  let times = 0
  const left = (item: unknown, rest: string): unknown => {
    if (!item || typeof item !== 'object') return item
    if (Array.isArray(item))
      return item.map((element, i) => {
        const inside = behindElement(rest, i)
        return inside === undefined ? element : left(element, inside)
      })
    return Object.fromEntries(
      Object.entries(item).flatMap(([key, member]) => {
        const rests = behindKey(rest, key)
        if (rests.includes('')) {
          times++
          return []
        }
        return [[key, rests.reduce(left, member)]]
      }),
    )
  }
  const kept = left(value, path)
  return { value: times > 0 ? kept : value, times }
}

/** Whether a contract declares what a path names, in any of its shapes. What an open object lets through is not declared, also where it says of
 * what type such a value is; an entry of a record is */
export function declaresField(contract: unknown, path: string): boolean {
  const search = (schemas: readonly unknown[], rest: string): boolean =>
    layersOf(schemas).some((layer) =>
      [...partsOf(layer)].some(([step, inside]) => {
        if (step.startsWith('[')) {
          const further = behindElement(rest, step === '[]' ? undefined : Number(step.slice(1, -1)))
          return further !== undefined && search(inside, further)
        }
        const name = step.slice(1)
        if (name === '*' && strangersAt(layer) === 'accepted') return false
        // an entry of a record may have any key, so the first key of the path is one
        const rests = name === '*' ? behindKey(rest, /^[^.[]*/.exec(rest)![0]) : behindKey(rest, name)
        return rests.some((further) => further === '' || search(inside, further))
      }),
    )
  return search([contract], path)
}
