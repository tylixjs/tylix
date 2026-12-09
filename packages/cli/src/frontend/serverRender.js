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

// Calls the server entry's render({ url, session, load, error? }).
// Resolves one of:
//   { redirect }                                   send a 302 there
//   { rendered: true, html, head, data, status }   the page's markup
//   { rendered: false, error, quiet }              send the client-rendered
//                                                  page (log `error` unless quiet)
// An error page never redirects (a guard on the failed URL): the browser
// renders it from the embedded error instead, so that counts as a quiet
// failure.
export async function runServerRender(render, { url, session, load, error = null }) {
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
