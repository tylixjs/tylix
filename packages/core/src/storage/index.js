// Where uploaded files stay (contract/http/uploads.md, "Storing"): a folder
// the server serves (STORAGE_DRIVER=local) or a bucket (s3).
//
//   await storage.put('reports/2026.pdf', bytes, { type: 'application/pdf' })
//   storage.url('reports/2026.pdf')
//   storage.signedUrl('reports/2026.pdf', 600)   // S3: works for 10 minutes
//   await storage.delete('reports/2026.pdf')
import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { escapePath, s3Headers, s3SignedUrl, s3Target } from './s3.js'

const EMPTY = crypto.createHash('sha256').digest('hex')
const MAX_LINK_SECONDS = 604800

function checkKey(key) {
  // eslint-disable-next-line no-control-regex
  const bad = typeof key !== 'string' || /[\\\u0000-\u001f\u007f]/.test(key) || key.split('/').some((part) => part === '' || part === '.' || part === '..')
  if (bad) throw new TypeError(`"${key}" can't be a storage key: use names separated by "/", such as "covers/a.png".`)
  return key
}

const joinUrl = (base, key) => `${base.replace(/\/$/, '')}/${escapePath(key)}`

function localStorage({ folder, url }) {
  const base = path.resolve(folder)
  return {
    driver: 'local',
    async put(key, source, { move = false } = {}) {
      const file = path.join(base, checkKey(key))
      await fs.mkdir(path.dirname(file), { recursive: true })
      if (typeof source !== 'string') await fs.writeFile(file, source)
      else {
        const moved = move && (await fs.rename(source, file).then(() => true, () => false)) // another disk: copied
        if (!moved) await fs.copyFile(source, file)
        // Uploads arrive readable by this user only.
        await fs.chmod(file, 0o644)
      }
      return { key, url: joinUrl(url, key) }
    },
    async delete(key) {
      await fs.rm(path.join(base, checkKey(key)), { force: true })
    },
    url: (key) => joinUrl(url, checkKey(key)),
    signedUrl: (key) => joinUrl(url, checkKey(key)),
  }
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function s3Storage(config, { url, fetch = globalThis.fetch }) {
  const publicUrl = (key) => {
    if (url) return joinUrl(url, key)
    const { origin, path: at } = s3Target(config, key)
    return `${origin}${at}`
  }
  // Sent once more after a 5xx or a broken connection.
  async function send(method, key, { type, sha256 = EMPTY, size, body } = {}) {
    const { origin, path: at } = s3Target(config, key)
    for (let attempt = 1; ; attempt++) {
      let res
      try {
        res = await fetch(`${origin}${at}`, {
          method,
          headers: { ...s3Headers(config, { method, key, type, sha256 }), ...(size === undefined ? {} : { 'content-length': String(size) }) },
          body: body?.(),
          duplex: 'half',
        })
      } catch (err) {
        if (attempt === 1) continue
        throw new Error(`Storage: S3 can't be reached (${err.cause?.message ?? err.message})`, { cause: err })
      }
      const text = await res.text().catch(() => '')
      if (res.ok || (method === 'DELETE' && res.status === 404)) return
      if (res.status >= 500 && attempt === 1) continue
      const found = (tag) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text)?.[1] ?? ''
      throw new Error(`Storage: S3 answered ${res.status} ${found('Code')} ${found('Message')}`.trim())
    }
  }
  return {
    driver: 's3',
    async put(key, source, { type = 'application/octet-stream', sha256, size } = {}) {
      checkKey(key)
      if (typeof source === 'string') {
        const bytes = size ?? (await fs.stat(source)).size
        await send('PUT', key, { type, size: bytes, sha256: sha256 ?? (await hashFile(source)), body: () => createReadStream(source) })
      } else {
        const bytes = Buffer.from(source)
        await send('PUT', key, { type, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), body: () => bytes })
      }
      return { key, url: publicUrl(key) }
    },
    delete: (key) => send('DELETE', checkKey(key)),
    url: (key) => publicUrl(checkKey(key)),
    signedUrl(key, seconds = 3600) {
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_LINK_SECONDS) throw new RangeError(`signedUrl(key, seconds): from 1 to ${MAX_LINK_SECONDS} seconds.`)
      return s3SignedUrl(config, checkKey(key), seconds)
    },
  }
}

export function createStorage(env = process.env, options = {}) {
  const get = (...names) => names.map((name) => env[name]?.trim()).find(Boolean)
  const driver = get('STORAGE_DRIVER') ?? 'local'
  const url = get('STORAGE_URL')
  if (driver === 'local') return localStorage({ folder: get('STORAGE_PATH') ?? 'public/uploads', url: url ?? '/uploads' })
  if (driver !== 's3') throw new Error(`Unknown STORAGE_DRIVER "${driver}": use local or s3.`)
  const endpoint = get('S3_ENDPOINT')
  const config = {
    bucket: get('S3_BUCKET'),
    region: get('S3_REGION', 'AWS_REGION') ?? 'us-east-1',
    endpoint,
    pathStyle: get('S3_PATH_STYLE') ? get('S3_PATH_STYLE') === 'true' : Boolean(endpoint),
    accessKeyId: get('S3_ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID'),
    secretAccessKey: get('S3_SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY'),
    sessionToken: get('S3_SESSION_TOKEN', 'AWS_SESSION_TOKEN'),
  }
  const missing = [['S3_BUCKET', config.bucket], ['S3_ACCESS_KEY_ID', config.accessKeyId], ['S3_SECRET_ACCESS_KEY', config.secretAccessKey]].filter(([, value]) => !value)
  if (missing.length) throw new Error(`STORAGE_DRIVER=s3 needs ${missing.map(([name]) => name).join(', ')}.`)
  return s3Storage(config, { url, ...options })
}

let current = null

// The app's storage, made from the environment at first use.
export function getStorage() {
  return (current ??= createStorage())
}

export function setStorage(storage) {
  current = storage
}

export const storage = {
  get driver() {
    return getStorage().driver
  },
  put: (key, source, options) => getStorage().put(key, source, options),
  delete: (key) => getStorage().delete(key),
  url: (key) => getStorage().url(key),
  signedUrl: (key, seconds) => getStorage().signedUrl(key, seconds),
}
