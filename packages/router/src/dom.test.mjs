// Test helper, not a test: a jsdom browser whose window, document and
// friends are the globals while it is open. close() puts them back.
import jsdom from 'jsdom'

const GLOBALS = ['window', 'document', 'history', 'location', 'navigator', 'CustomEvent', 'MouseEvent', 'Event', 'HTMLElement', 'Element', 'Node', 'IntersectionObserver', 'requestAnimationFrame', 'SVGElement', 'MathMLElement', 'Text', 'Comment', 'DocumentFragment', 'HTMLAnchorElement', 'getComputedStyle']

export function browser(url, globals = {}, { body = '<main id="root"></main>' } = {}) {
  const virtualConsole = new jsdom.VirtualConsole()
  const reloads = []
  virtualConsole.on('jsdomError', (err) => {
    if (/navigation/i.test(err.message)) reloads.push(err.message)
    else console.error(err)
  })
  const dom = new jsdom.JSDOM(`<!doctype html><html><head><title>Start</title></head><body>${body}</body></html>`, { url, pretendToBeVisual: true, virtualConsole })
  const win = dom.window
  win.scrollTo = () => {}
  win.HTMLElement.prototype.scrollIntoView = () => {}
  win.matchMedia = () => ({ matches: false })
  win.fetch = win.fetch || ((...args) => fetch(...args))
  Object.assign(win, globals)
  const saved = new Map()
  const put = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  for (const key of GLOBALS) put(key, win[key])
  for (const [key, value] of Object.entries(globals)) put(key, value)
  return {
    window: win,
    reloads,
    once: (name) => new Promise((resolve) => win.addEventListener(name, resolve, { once: true })),
    close() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
      win.close()
    },
  }
}
