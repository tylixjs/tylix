// Loading http(s) URLs safely (fonts, images, workbooks). The same file is
// in @tylix/pdf (src/util/remote.js) and @tylix/excel (src/remote.js); a
// test keeps them identical.
//
// A URL can come from user content (an <img> in HTML, an avatar URL), so
// on a server it could reach the server's own network: cloud metadata at
// 169.254.169.254, admin panels on localhost, databases. By default:
//
//   - only public addresses: the host's every address is checked, and
//     again after each redirect;
//   - at most 20 MB, within 15 seconds.
//
// The `remote` option changes that:
//   remote: false                                no URLs at all
//   remote: { hosts: ['cdn.example.com', '*.example.org'] }   only these
//   remote: { allowPrivate: true }               also private addresses
//   remote: { maxBytes, timeoutMs }
//
// In a browser the browser's own rules apply; only literal private
// addresses are refused. Elsewhere, a runtime that can't look up names
// (no node:dns) loads only the hosts listed in `hosts`.

export const REMOTE_DEFAULTS = { maxBytes: 20 * 1024 * 1024, timeoutMs: 15_000, maxRedirects: 5 }

export function isRemote(src) {
  return typeof src === 'string' && /^https?:\/\//i.test(src)
}

export async function fetchRemote(src, remote = true) {
  if (remote === false) throw new Error(`Loading ${src} is turned off (remote: false). Pass the bytes instead.`)
  const options = { ...REMOTE_DEFAULTS, ...(remote === true || remote == null ? {} : remote) }
  const lookup = await dnsLookup()
  const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined'
  const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(options.timeoutMs) : undefined
  let url = new URL(src)
  for (let hop = 0; ; hop++) {
    await checkUrl(url, options, lookup, inBrowser)
    // Off a browser, redirects are followed by hand so each one is checked.
    const res = await fetch(url, { redirect: inBrowser ? 'follow' : 'manual', signal })
    const location = res.headers.get('location')
    if (!inBrowser && res.status >= 300 && res.status < 400 && location) {
      if (hop >= options.maxRedirects) throw new Error(`Couldn't load ${src}: more than ${options.maxRedirects} redirects`)
      await res.body?.cancel().catch(() => {})
      url = new URL(location, url)
      continue
    }
    if (!res.ok) throw new Error(`Couldn't load ${src}: HTTP ${res.status}`)
    return readLimited(res, src, options.maxBytes)
  }
}

async function checkUrl(url, options, lookup, inBrowser) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Couldn't load ${url}: only http and https URLs are allowed`)
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (options.hosts && !options.hosts.some((h) => hostMatches(host, String(h).toLowerCase()))) {
    throw new Error(`Couldn't load ${url}: ${host} is not in the allowed hosts`)
  }
  if (options.allowPrivate) return
  if (!isIp(host) && !lookup && !inBrowser && !options.hosts) {
    throw new Error(`Couldn't load ${url}: this runtime can't check where ${host} points. List it in remote: { hosts: [...] }`)
  }
  const addresses = isIp(host) ? [host] : lookup ? (await lookup(host)).map((a) => a.address) : []
  const blocked = addresses.find(isPrivateAddress)
  if (blocked) throw new Error(`Couldn't load ${url}: ${host} is a private address (${blocked}). Pass the bytes, or set remote: { allowPrivate: true }`)
}

function hostMatches(host, pattern) {
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
  return host === pattern
}

async function dnsLookup() {
  try {
    const dns = await import('node:dns')
    return (host) => dns.promises.lookup(host, { all: true, verbatim: true })
  } catch {
    return null
  }
}

async function readLimited(res, src, maxBytes) {
  const declared = Number(res.headers.get('content-length'))
  const tooBig = () => new Error(`Couldn't load ${src}: larger than ${Math.round(maxBytes / 1024 / 1024)} MB`)
  if (declared > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw tooBig()
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer())
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      throw tooBig()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}

// ---- addresses ----------------------------------------------------------

function isIp(host) {
  return parseV4(host) !== null || host.includes(':')
}

function parseV4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  return parts.every((n) => n <= 255) ? parts : null
}

// Loopback, private, link-local (cloud metadata), carrier-grade NAT,
// documentation, multicast and reserved ranges.
const V4_BLOCKED = [
  [0, 8], [10, 8], [100, 64, 10], [127, 8], [169, 254, 16], [172, 16, 12], [192, 0, 0, 24], [192, 0, 2, 24],
  [192, 168, 16], [198, 18, 15], [198, 51, 100, 24], [203, 0, 113, 24], [224, 4], [240, 4],
]

function v4Blocked([a, b, c, d]) {
  const n = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0
  return V4_BLOCKED.some((r) => {
    const bits = r[r.length - 1]
    const base = r.slice(0, -1).concat([0, 0, 0, 0]).slice(0, 4)
    const start = ((base[0] << 24) | (base[1] << 16) | (base[2] << 8) | base[3]) >>> 0
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (n & mask) >>> 0 === (start & mask) >>> 0
  })
}

function parseV6(s) {
  let text = s.split('%')[0]
  let tail = []
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)
  if (v4) {
    const parts = parseV4(v4[1])
    if (!parts) return null
    tail = [(parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]]
    text = text.slice(0, -v4[1].length)
    // "::ffff:" -> "::ffff"; "64:ff9b::" stays (its "::" is the gap).
    if (text.endsWith(':') && !text.endsWith('::')) text = text.slice(0, -1)
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const read = (part) => (part ? part.split(':').filter((x) => x !== '').map((x) => parseInt(x, 16)) : [])
  const head = read(halves[0])
  const back = halves.length === 2 ? read(halves[1]) : []
  const missing = 8 - head.length - back.length - tail.length
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null
  const words = [...head, ...new Array(missing).fill(0), ...back, ...tail]
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null
}

export function isPrivateAddress(address) {
  const v4 = parseV4(address)
  if (v4) return v4Blocked(v4)
  const w = parseV6(address)
  if (!w) return true // unreadable: refuse
  const embedded = () => [w[6] >> 8, w[6] & 0xff, w[7] >> 8, w[7] & 0xff]
  if (w.slice(0, 7).every((x) => x === 0)) return true // :: and ::1 (and ::a.b.c.d, deprecated)
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return v4Blocked(embedded()) // ::ffff:a.b.c.d
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return v4Blocked(embedded()) // NAT64
  if ((w[0] & 0xfe00) === 0xfc00) return true // unique local
  if ((w[0] & 0xffc0) === 0xfe80) return true // link-local
  if ((w[0] & 0xff00) === 0xff00) return true // multicast
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true // documentation
  return false
}
