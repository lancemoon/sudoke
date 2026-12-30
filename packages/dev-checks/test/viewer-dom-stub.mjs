/**
 * A minimal DOM stand-in for running catalog-viewer.html's script under node — just enough of
 * document/element for the viewer (createElement, textContent via text nodes, attributes, events,
 * replaceChildren, querySelectorAll on 'details.group'). It records what the page built so tests can
 * read the rendered text and click what a user would click. Not a browser: layout and CSS are out of scope.
 */
import vm from 'node:vm'

class Node {}
class Text extends Node {
  constructor(t) {
    super()
    this.text = t
  }
  get textContent() {
    return this.text
  }
}
class El extends Node {
  constructor(tag) {
    super()
    this.tag = tag
    this.attrs = {}
    this.kids = []
    this.listeners = {}
    this.className = ''
    this.value = ''
  }
  setAttribute(k, v) {
    this.attrs[k] = v
  }
  getAttribute(k) {
    return this.attrs[k] ?? null
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ??= []).push(fn)
  }
  append(...nodes) {
    for (const n of nodes) this.kids.push(n instanceof Node ? n : new Text(String(n)))
  }
  replaceChildren(...nodes) {
    this.kids = []
    this.append(...nodes)
  }
  scrollIntoView() {}
  get textContent() {
    return this.kids.map((k) => k.textContent).join('')
  }
  click() {
    for (const fn of this.listeners.click ?? []) fn({ target: this })
  }
  *walk() {
    yield this
    for (const k of this.kids) if (k instanceof El) yield* k.walk()
  }
  all(pred) {
    return [...this.walk()].filter(pred)
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null
  }
  querySelectorAll(sel) {
    // the viewer only asks for 'details.group' and 'summary code'
    const parts = sel.split(' ')
    let found = [this]
    for (const part of parts) {
      const [tag, cls] = part.split('.')
      found = found.flatMap((el) => el.all((x) => x !== el && x.tag === tag && (!cls || x.className.split(' ').includes(cls))))
    }
    return found
  }
}

/** Runs the viewer page's script. Returns the stub page: { main, apps, search(q), go(hash), errors } */
export function runViewer(html) {
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'))
  const byId = { apps: new El('div'), main: new El('main'), q: new El('input') }
  const windowListeners = {}
  const location = { hash: '' }
  const document = {
    createElement: (tag) => new El(tag),
    createTextNode: (t) => new Text(t),
    getElementById: (id) => byId[id] ?? [...byId.main.walk()].find((e) => e.attrs.id === id) ?? null,
    querySelectorAll: (sel) => byId.main.querySelectorAll(sel),
  }
  const ctx = vm.createContext({
    document,
    Node,
    location,
    window: { addEventListener: (type, fn) => ((windowListeners[type] ??= []).push(fn)) },
    requestAnimationFrame: (fn) => fn(),
    console,
  })
  // a hash assignment fires hashchange in a browser — mirror that
  let hash = ''
  Object.defineProperty(location, 'hash', {
    get: () => hash,
    set: (v) => {
      const next = v && !v.startsWith('#') ? '#' + v : v
      if (next === hash) return
      hash = next
      for (const fn of windowListeners.hashchange ?? []) fn()
    },
  })
  vm.runInContext(script, ctx)
  return {
    main: byId.main,
    apps: byId.apps,
    go: (h) => (location.hash = h),
    hash: () => hash,
    search(q) {
      byId.q.value = q
      for (const fn of byId.q.listeners.input ?? []) fn({ target: byId.q })
    },
  }
}
