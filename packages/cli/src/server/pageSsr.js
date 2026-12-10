// Server rendering of native .tyx pages (`ssr: true` in tylix.config).
//
// A page's document goes out with the page's HTML already in it, rendered
// by @tylix/compiler's renderPageOnServer from the same document: its
// data loads go through the app's own /api routes in-process, as the
// visitor (their Cookie and Authorization headers). The browser adopts the
// HTML instead of building it (runtime/hydrate.js in the compiler). When
// the render fails or takes too long, the document goes out as before and
// the page renders in the browser.
//
// Only for a browser loading the page (or a crawler): a fetch from client
// navigation gets the plain document, since the page renders in the
// browser anyway.
import { createInProcessRequest } from '../frontend/session.js'

export function ssrSettings(value) {
  if (value == null || value === false) return { ssr: false }
  if (value === true) return { ssr: true }
  throw new Error(`tylix.config: ssr must be true or false, got ${JSON.stringify(value)}`)
}

// A real navigation, or a client that doesn't say (crawlers, curl). Client
// navigation's fetch sends X-Tylix-Navigation, and browsers mark any fetch
// with Sec-Fetch-Mode other than "navigate".
export function wantsServerRender(req) {
  const headers = req.headers ?? {}
  if (headers['x-tylix-navigation']) return false
  const mode = headers['sec-fetch-mode']
  return !mode || mode === 'navigate'
}

export function renderTimeoutMs(env = process.env) {
  const ms = Number(env.TYLIX_RENDER_TIMEOUT_MS)
  return Number.isFinite(ms) && ms > 0 ? ms : 2000
}

// serverRender(req, html, { renderPageOnServer, readAsset }) -> html
export function createPageSsr(router, { production = false, timeoutMs = renderTimeoutMs() } = {}) {
  const request = createInProcessRequest(router)

  return async function serverRender(req, html, { renderPageOnServer, readAsset }) {
    if (!wantsServerRender(req) || typeof renderPageOnServer !== 'function') return html
    const forward = {}
    for (const name of ['cookie', 'authorization', 'accept-language', 'user-agent']) {
      if (req.headers?.[name]) forward[name] = req.headers[name]
    }
    forward.accept = 'application/json'
    const load = async (path) => {
      const answer = await request({ method: 'GET', url: path, headers: forward, ip: req.ip, secure: req.secure })
      const data = answer.data
      if (typeof data === 'string' || Buffer.isBuffer(data)) {
        return { status: answer.status, type: answer.headers?.['content-type'] ?? 'text/plain; charset=utf-8', body: String(data) }
      }
      return { status: answer.status, type: 'application/json', body: data === undefined ? '' : JSON.stringify(data) }
    }
    const host = req.headers?.host
    const origin = host ? `${req.secure ? 'https' : 'http'}://${host}` : 'http://localhost'
    const result = await renderPageOnServer({
      html,
      url: req.url,
      origin,
      load,
      readAsset,
      timeoutMs,
      userAgent: req.headers?.['user-agent'] ?? '',
      language: String(req.headers?.['accept-language'] ?? '').split(',')[0].trim(),
      warn: !production,
    })
    if (result.rendered) return result.html
    if (!result.quiet) {
      console.error(
        `[tylix] Server render of ${String(req.url).split('?')[0]} failed${req.id ? ` (request ${req.id})` : ''}; the page renders in the browser instead:`,
        result.error,
      )
    }
    return html
  }
}
