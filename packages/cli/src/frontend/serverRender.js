// One server render of a hosted frontend's page (rfcs/0003 F3): what Node's
// frontend host does in-process and what the render worker
// (renderWorker.js) does for the Rust and Go backends, so the two can't
// drift. No imports beyond Node's own: the worker loads this and the app's
// dist/server/entry-server.js, nothing else.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// JSON is not safe inside <script> as-is: a user named "</script><script>…"
// would end the tag. Escaping <, > and & (plus the JS line separators)
// keeps the value inert.
export function serializeForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

// The URL an error page renders for. A malformed one (the very reason for
// a 400) can't be decoded by Vite or a router, so the page renders as "/"
// and shows the error from __TYLIX_ERROR__ (its path is checked against
// location.pathname, which the browser keeps as sent).
export function errorDocumentUrl(url) {
  try {
    decodeURI(String(url))
    return url
  } catch {
    return '/'
  }
}

// ---- loads a page is known to need ----
//
// A page's API loads start when its components ask for them, so one that
// depends on another waits for it, and React and Svelte render again after
// each. This remembers which URLs a page URL asked for last time and starts
// all of them together, before the page renders. Only the list is kept,
// never an answer: every render loads for its own visitor.
//
// URLs a signed-in visitor's page asked for can be theirs alone
// (/api/teams/7), so they are started again only for that visitor, until
// a second one asks for the same.
const MAX_PAGES = 500
const MAX_LOADS = 16
const MAX_URL = 1000

function visitorOf(session) {
  if (!session?.user) return 'guest'
  const id = session.user.id ?? session.user.user?.id
  return id === undefined || id === null ? null : `user ${id}`
}

export function createLoadMemory({ maxPages = MAX_PAGES } = {}) {
  // page URL -> Map(API URL -> the visitor who asked, or true for several)
  const pages = new Map()
  return {
    expected(page, visitor) {
      if (visitor === null) return []
      return [...(pages.get(page) ?? [])].filter(([, who]) => who === true || who === visitor).map(([url]) => url)
    },
    learn(page, visitor, asked) {
      if (visitor === null || page.length > MAX_URL) return
      const before = pages.get(page)
      pages.delete(page) // the least recently used goes first
      const urls = [...asked].filter((url) => url.startsWith('/api/') && url.length <= MAX_URL).slice(0, MAX_LOADS)
      if (!urls.length) return
      pages.set(page, new Map(urls.map((url) => [url, before?.has(url) && before.get(url) !== visitor ? true : visitor])))
      if (pages.size > maxPages) pages.delete(pages.keys().next().value)
    },
  }
}

// load() with the expected URLs under way. A page that asks for one gets the
// load that is running, once; asking again loads again. For React and
// Svelte (createLoadCache in @tylix/client):
//   load.started()   the URLs under way that nobody asked for yet
//   load.peek(url)   the answer to one, without asking for it
function withExpected(load, urls) {
  const started = new Map()
  const asked = new Set()
  for (const url of urls) {
    const answer = Promise.resolve().then(() => load(url))
    answer.catch(() => {}) // reported to whoever asks for it
    started.set(url, answer)
  }
  const early = (url) => {
    asked.add(String(url))
    const answer = started.get(url)
    started.delete(url)
    return answer ?? load(url)
  }
  early.started = () => [...started.keys()]
  early.peek = (url) => started.get(url)
  return { load: early, asked }
}

const loadMemory = createLoadMemory()

// Calls the server entry's render({ url, session, load, error? }).
// Resolves one of:
//   { redirect }                                   send a 302 there
//   { rendered: true, html, head, data, status }   the page's markup
//   { rendered: false, error, quiet }              send the client-rendered
//                                                  page (log `error` unless quiet)
// An error page never redirects (a guard on the failed URL): the browser
// renders it from the embedded error instead, so that counts as a quiet
// failure.
export async function runServerRender(render, { url, session, load, error = null, memory = loadMemory }) {
  if (load && !error) {
    const visitor = visitorOf(session)
    const early = withExpected(load, memory.expected(url, visitor))
    const out = await renderOnce(render, { url, session, load: early.load, error })
    if (!out.error) memory.learn(url, visitor, early.asked)
    return out
  }
  return renderOnce(render, { url, session, load, error })
}

async function renderOnce(render, { url, session, load, error }) {
  try {
    const out = await render(error ? { url, session, load, error } : { url, session, load })
    if (out?.redirect && !error) return { redirect: out.redirect }
    if (out?.redirect) return { rendered: false, error: new Error('render redirected an error page'), quiet: true }
    return {
      rendered: true,
      html: out?.html ?? '',
      // Head content the render produced (Svelte's <svelte:head>, Angular's
      // component styles) goes at the end of <head>.
      head: out?.head ?? '',
      data: out?.data ?? {},
      status: out?.status ?? 200,
    }
  } catch (err) {
    return { rendered: false, error: err, quiet: Boolean(err?.quiet) }
  }
}

// A digest of every file in dist/server (names and bytes), so a backend can
// refuse a render worker that loads a different server build than the
// client build it serves (manifest.json's serverBuild).
export function serverBuildHash(dir) {
  const hash = createHash('sha256')
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const file = path.join(current, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) {
        hash.update(path.relative(dir, file).split(path.sep).join('/')).update('\0').update(fs.readFileSync(file)).update('\0')
      }
    }
  }
  walk(dir)
  return hash.digest('hex')
}
