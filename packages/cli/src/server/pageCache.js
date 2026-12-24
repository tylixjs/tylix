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
// What the pages this process keeps may take together, in characters. Every
// address has a page of its own, and anybody can make up addresses
// (/posts?x=1, /posts?x=2...): without an end to it they fill the store.
export const MAX_KEPT = 256 * 1024 * 1024
// For the entry around a page.
const PER_PAGE = 1024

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

// The pages this process has put in the store and that are still there.
export class KeptPages {
  constructor(max = MAX_KEPT) {
    this.max = max
    this.size = 0
    this.pages = new Map() // name -> { size, until }
    this.sweptAt = 0
    this.warned = false
  }

  // Whether another page may be kept under this name.
  hasRoom(name, now = Date.now()) {
    if (this.size < this.max || this.pages.has(name)) return true
    if (now - this.sweptAt >= 1000) {
      this.sweptAt = now
      for (const [key, page] of this.pages) {
        if (page.until > now) continue
        this.pages.delete(key)
        this.size -= page.size
      }
    }
    if (this.size < this.max) return true
    if (!this.warned) {
      this.warned = true
      console.warn('[tylix] The page cache is full: pages that are not in it are rendered for each request, until older ones expire.')
    }
    return false
  }

  add(name, length, until) {
    this.size += length + PER_PAGE - (this.pages.get(name)?.size ?? 0)
    this.pages.set(name, { size: length + PER_PAGE, until })
  }
}

const keptPages = new KeptPages()

// { html, hit }: the kept page, or render() -> html (null when there is
// nothing to keep) and keep it. null when there is no page: the request is
// then rendered as one without a rule. A store that fails never stops a page.
export async function cachedPage(rule, name, render, kept = keptPages) {
  const by = randomUUID()
  try {
    const value = await cache.remember(
      name,
      rule.ttlMs / 1000,
      async () => {
        if (!kept.hasRoom(name)) return null
        const html = await render()
        if (typeof html !== 'string' || html.length > MAX_CACHED_HTML) return null
        kept.add(name, html.length, Date.now() + rule.ttlMs + rule.staleMs)
        return { html, by }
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
