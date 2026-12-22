// The page cache (contract/pages/README.md, "Page cache"): with a route rule
// `cache: { server: '30s', stale: '5m' }`, a server-rendered page is rendered
// once and kept in the app's store, so every worker and server answers it.
//
// Kept pages are the same for everybody, so they are rendered as nobody:
// the page's loads carry no cookies, no Authorization and no user agent,
// and its language is only the locale that was picked for the visitor. A
// request with a login never reads or writes the cache.
//
// A kept page's name holds a hash of the document before it was rendered,
// so a new build never answers an old page.
import { createHash, randomUUID } from 'node:crypto'
import { cache, parseCookies } from '@tylix/core'

// A longer URL is rendered each time.
export const MAX_CACHED_URL = 512
// Bigger pages aren't kept (in characters).
const MAX_CACHED_HTML = 4 * 1024 * 1024
const NAME_URL = 150

const LOGIN_COOKIES = ['tylix_access_token', 'tylix_refresh_token']

// The rule's { ttlMs, staleMs } when this request's page may come from the
// cache, else null.
export function pageCacheFor(req) {
  const rule = req.pageCache
  if (!rule || (req.method !== 'GET' && req.method !== 'HEAD')) return null
  if (String(req.url).length > MAX_CACHED_URL) return null
  if (req.headers?.authorization) return null
  const cookies = parseCookies(req)
  if (LOGIN_COOKIES.some((name) => cookies[name])) return null
  return rule
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

// page:<path and query>:<hash>, so `cache.clear('page:/posts')` drops the
// pages below /posts. The same name on Node, Rust and Go.
export function pageCacheName({ url, origin, locale = '', source, build = '' }) {
  const shown = String(url).replace(/[^\x21-\x7e]/g, '?').slice(0, NAME_URL)
  const hash = sha256(['1', origin, url, locale, sha256(source), build].join('\n')).slice(0, 32)
  return `page:${shown}:${hash}`
}

// A page's load for a kept page. `complete()` is false once a load answered
// 429 or 5xx: a page with a passing failure in it isn't kept.
export function watchedLoads(load) {
  let failed = false
  const watched = async (...args) => {
    const answer = await load(...args)
    if (answer?.status === 429 || answer?.status >= 500) failed = true
    return answer
  }
  return { load: watched, complete: () => !failed }
}

// { html, hit }: the kept page, or render() -> html (null when there is
// nothing to keep) and keep it. null when there is no page: the request is
// then rendered as one without a rule. A store that fails never stops a page.
export async function cachedPage(rule, name, render) {
  const by = randomUUID()
  try {
    const value = await cache.remember(
      name,
      rule.ttlMs / 1000,
      async () => {
        const html = await render()
        return typeof html === 'string' && html.length <= MAX_CACHED_HTML ? { html, by } : null
      },
      { stale: rule.staleMs / 1000 },
    )
    if (typeof value?.html !== 'string') return null
    return { html: value.html, hit: value.by !== by }
  } catch (err) {
    console.warn(`[tylix] The page cache failed for ${name}: ${err?.message ?? err}`)
    return null
  }
}

// The kept page's headers. Browsers ask again each time (the ETag answers
// 304), unless the rule has a Cache-Control of its own.
export function pageCacheHeaders(res, hit) {
  res.setHeader('Cache-Control', 'private, no-cache')
  res.setHeader('Cache-Status', hit ? 'Tylix; hit' : 'Tylix; fwd=miss')
  res.keepEncoded = true
}
