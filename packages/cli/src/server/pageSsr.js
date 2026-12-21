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
//
// The response streams: the top of the document (stylesheets, and preload
// hints for the shared scripts) goes out at once, so the browser downloads
// the files while the server waits for the page's data; then the page; then
// each {{#await}} block as its promise settles. The status (200) and
// headers are decided before the render; a failed render continues with
// the plain document after the head. A page with `required` loads sends
// nothing before they are in: when one answers 4xx/5xx, the page's answer
// is that status and the app's error page, as abort(status, message).
import { HttpError, createResponseEncoder, responseEncoding } from '@tylix/core'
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

// Sends a piece of a server-rendered page, the first one after the status
// and headers. `X-Accel-Buffering: no` asks nginx to pass each piece on
// instead of holding it until the end.
//
// The pieces are compressed when the client accepts it (whatever their
// size: a streamed page is rarely small), each one flushed so it arrives
// as soon as it would uncompressed.
export function streamPart(res, text) {
  if (res.destroyed) return
  if (!res.headersSent && !res.pageEncoder) {
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/html')
    res.setHeader('X-Accel-Buffering', 'no')
    const encoding = responseEncoding(res)
    if (encoding) {
      res.setHeader('Content-Encoding', encoding)
      res.pageEncoder = createResponseEncoder(encoding)
      // A failed encoder can't send the rest; the client sees a cut page.
      res.pageEncoder.on('error', () => res.destroy())
      res.pageEncoder.pipe(res)
    }
  }
  if (res.pageEncoder) {
    res.pageEncoder.write(text)
    res.pageEncoder.flushPiece()
  } else {
    res.write(text)
  }
}

// Ends a page response: the whole page (the Tylix response compresses it
// when it is big enough), or what follows the streamed head.
export function endPage(res, html) {
  if (res.pageEncoder) {
    if (!res.destroyed) res.pageEncoder.end(html)
    return
  }
  if (res.headersSent) {
    if (!res.destroyed) res.end(html)
    return
  }
  res.setHeader('Content-Type', 'text/html')
  res.end(html)
}

// serverRender(req, html, { renderPageOnServer, readAsset, write }) -> the
// document, or once write(piece) was called, what follows the pieces.
export function createPageSsr(router, { production = false, timeoutMs = renderTimeoutMs() } = {}) {
  const request = createInProcessRequest(router)

  // The page's API calls, in-process as the visitor of `req`.
  const loaderFor = (req) => {
    const forward = {}
    for (const name of ['cookie', 'authorization', 'accept-language', 'user-agent']) {
      if (req.headers?.[name]) forward[name] = req.headers[name]
    }
    forward.accept = 'application/json'
    return async (path) => {
      const answer = await request({ method: 'GET', url: path, headers: forward, ip: req.ip, secure: req.secure })
      const data = answer.data
      if (typeof data === 'string' || Buffer.isBuffer(data)) {
        return { status: answer.status, type: answer.headers?.['content-type'] ?? 'text/plain; charset=utf-8', body: String(data) }
      }
      return { status: answer.status, type: 'application/json', body: data === undefined ? '' : JSON.stringify(data) }
    }
  }

  // /_tylix/nav (contract/pages/navigation-data.md): the page at `target`
  // rendered for the visitor of `req`, and only its data kept:
  // { page, loads } from the render's payload, or null when the render
  // gave none (it failed, or a required load answered an error).
  async function navigationData(req, html, target, { renderPageOnServer, readAsset }) {
    const host = req.headers?.host
    const result = await renderPageOnServer({
      html,
      url: target,
      origin: host ? `${req.secure ? 'https' : 'http'}://${host}` : 'http://localhost',
      load: loaderFor(req),
      readAsset,
      timeoutMs,
      userAgent: req.headers?.['user-agent'] ?? '',
      language: String(req.headers?.['accept-language'] ?? ''),
      locale: localeCookie(req.headers?.cookie),
      warn: false,
    })
    return result.rendered ? payloadData(result.html) : null
  }

  async function serverRender(req, html, { renderPageOnServer, readAsset, write = null }) {
    if (!wantsServerRender(req) || typeof renderPageOnServer !== 'function') return html
    const load = loaderFor(req)
    let streamed = false
    const onPart = write
      ? (text) => {
          streamed = true
          write(text)
        }
      : null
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
      language: String(req.headers?.['accept-language'] ?? ''),
      locale: localeCookie(req.headers?.cookie),
      warn: !production,
      onPart,
    })
    if (!result.rendered && result.status && !streamed) {
      throw new HttpError(result.status, result.message || undefined)
    }
    if (!result.rendered && !result.quiet) {
      console.error(
        `[tylix] Server render of ${String(req.url).split('?')[0]} failed${req.id ? ` (request ${req.id})` : ''}; the page renders in the browser instead:`,
        result.error,
      )
    }
    // A compiler from before streaming never calls onPart.
    if (streamed) return result.rest
    return result.rendered ? result.html : html
  }
  serverRender.navigationData = navigationData
  return serverRender
}

// { page, loads } from a server-rendered document's payload
// (<script type="application/json" id="tylix-ssr">), or null. Rust and Go read it the same way.
export function payloadData(html) {
  const start = html.indexOf(PAYLOAD_MARK)
  if (start < 0) return null
  const end = html.indexOf('</script>', start)
  if (end < 0) return null
  try {
    const payload = JSON.parse(html.slice(start + PAYLOAD_MARK.length, end))
    return { page: payload.page ?? null, loads: Array.isArray(payload.loads) ? payload.loads : [] }
  } catch {
    return null
  }
}
const PAYLOAD_MARK = '<script type="application/json" id="tylix-ssr">'

// The `url` of a /_tylix/nav request: a path on this site, or null.
export function navigationTarget(value) {
  const target = typeof value === 'string' ? value : ''
  if (!target.startsWith('/') || target.startsWith('//') || /[\\\s]/.test(target)) return null
  return target
}

// The tylix_locale cookie (setLocale() in a page), for t() on the server.
export function localeCookie(header) {
  const match = /(?:^|;\s*)tylix_locale=([^;]*)/.exec(String(header ?? ''))
  if (!match) return ''
  try {
    return decodeURIComponent(match[1]).slice(0, 35)
  } catch {
    return ''
  }
}
