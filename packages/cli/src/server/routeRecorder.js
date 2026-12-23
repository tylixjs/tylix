import { describeRules } from '@tylix/shared/validation'

// Records every route registered through it, so `tylix dev` can print
// what is actually served instead of guessing from manifests.
//
// Auth is detected through a shared symbol: anything returned by
// requireAuth (or the auth() helpers built on it) carries it. Symbol.for
// gives the same symbol in every package without an import.
const AUTH_MARK = Symbol.for('tylix.requireAuth')
// Set by @tylix/permissions guards to what they require ("posts.edit").
const PERMISSION_MARK = Symbol.for('tylix.permission')
// Set by @tylix/core's validated(schema) to the schema it checks.
const VALIDATION_MARK = Symbol.for('tylix.validation')
// Set by @tylix/core's upload() to its rules: { maxBytes, maxFiles, types }.
const UPLOAD_MARK = Symbol.for('tylix.upload')
const VERBS = ['get', 'post', 'put', 'patch', 'delete']

// The body rules of validated(schema), as every backend describes them
// (contract/describe), for .tyx forms built from the route.
function validationOf(handlers) {
  const marked = handlers.find((handler) => typeof handler === 'function' && handler[VALIDATION_MARK])
  return marked ? describeRules(marked[VALIDATION_MARK]) : undefined
}

// (The dev proxy to a Rust or Go backend marks its routes without rules.)
function uploadOf(handlers) {
  const rules = handlers.find((handler) => typeof handler === 'function' && handler[UPLOAD_MARK])?.[UPLOAD_MARK]
  return typeof rules === 'object' ? rules : undefined
}

function isGuarded(handlers) {
  return handlers.some(
    (handler) => typeof handler === 'function' && handler[AUTH_MARK] === true,
  )
}

function requiredPermissions(handlers) {
  return handlers
    .filter((handler) => typeof handler === 'function' && typeof handler[PERMISSION_MARK] === 'string')
    .map((handler) => handler[PERMISSION_MARK])
}

// "/api/authors/:id" and "/api/authors/:authorId" match the same URLs,
// so they count as the same route when looking for duplicates.
function shape(pattern) {
  return pattern.replace(/:[^/]+/g, ':param')
}

// Paths a plugin may never register (RT10, contract/router "Plugin
// routes"). Tylix's files and the operations and PWA routes are served
// after plugin routes, so a plugin pattern that could match one of their
// URLs (`/:slug` and `/health`) is refused. Auth comes before plugins: only
// a route inside its prefix, or the same path, is refused.
export const RESERVED_OVERLAP = ['/_tylix/**', '/health', '/ready', '/metrics', '/sw.js', '/manifest.webmanifest']
export const RESERVED_INSIDE = ['/api/_tylix/**', '/api/auth/**', '/api/me']

// Whether two route patterns can match the same URL: as many segments,
// and each pair equal or a param on either side.
export function patternsOverlap(a, b) {
  const x = a.split('/')
  const y = b.split('/')
  return x.length === y.length && x.every((s, i) => s === y[i] || (s.startsWith(':') && y[i] !== '') || (y[i].startsWith(':') && s !== ''))
}

function reservedBy(pattern) {
  for (const r of RESERVED_OVERLAP) {
    if (!r.endsWith('/**')) {
      if (patternsOverlap(r, pattern)) return r
      continue
    }
    // A pattern that could match the prefix's own segments at its start.
    const base = r.slice(0, -3)
    if (pattern.split('/').length >= base.split('/').length && patternsOverlap(base, pattern.split('/').slice(0, base.split('/').length).join('/'))) return r
  }
  for (const r of RESERVED_INSIDE) {
    if (r.endsWith('/**') ? pattern === r.slice(0, -3) || pattern.startsWith(r.slice(0, -2)) : pattern === r) return r
  }
  return null
}

export function createRouteRecorder(router) {
  const routes = []
  const refused = []
  const seen = new Map()
  let source = 'routes'
  let plugin = null
  // () => [{ path, id }]: the app's pages that need a signed-in visitor,
  // asked for on the first plugin route.
  let guardedPages = null
  let guardedList = null

  // Why a plugin may not register this route, or null.
  async function pluginRefusal(method, pattern) {
    const reserved = reservedBy(pattern)
    if (reserved) return `it could answer for ${reserved}, which is reserved for Tylix`
    const own = routes.find((r) => r.source !== 'plugin' && r.method === method && patternsOverlap(r.pattern, pattern) && (r.auth || r.permissions.length))
    if (own) return `it would answer for the app's protected route ${own.method} ${own.pattern}`
    if (method === 'GET' && guardedPages) {
      guardedList ??= await guardedPages()
      const page = guardedList.find((p) => patternsOverlap(p.path, pattern))
      if (page) return `it would answer for the app's protected page ${page.path}${page.id ? ` (${page.id})` : ''}`
    }
    return null
  }

  function record(method, pattern, handlers) {
    if (typeof pattern !== 'string') return

    const upper = String(method).toUpperCase()
    const key = `${upper} ${shape(pattern)}`

    // The router answers with the first matching route, so a repeat is
    // dead code. Say so instead of letting it fail silently.
    if (seen.has(key)) {
      console.warn(
        `⚠ ${upper} ${pattern} is registered twice (${seen.get(key)}, then ${source}). ` +
          `The first one wins; the second is never reached.`,
      )
    } else {
      seen.set(key, source)
    }

    routes.push({
      method: upper,
      pattern,
      auth: isGuarded(handlers),
      permissions: requiredPermissions(handlers),
      validation: validationOf(handlers),
      upload: uploadOf(handlers),
      source,
    })
  }

  // Methods are called on the real router, so anything the router does
  // internally (calling this.register from get, say) is never recorded twice.
  // A plugin's routes are checked first (pluginRefusal); since that may
  // read the pages, they are queued and registered in order by settle().
  let queue = Promise.resolve()
  function registerFromPlugin(method, pattern, register) {
    const by = plugin
    queue = queue.then(async () => {
      const reason = typeof pattern === 'string' ? await pluginRefusal(String(method).toUpperCase(), pattern) : null
      if (reason) {
        refused.push({ method: String(method).toUpperCase(), pattern, plugin: by, reason })
        console.warn(`⚠ Plugin ${by ?? ''} route ${String(method).toUpperCase()} ${pattern} was not registered: ${reason}.`)
        return
      }
      register()
    })
    return recorded
  }

  const recorded = new Proxy(router, {
    get(target, prop) {
      if (prop === 'register') {
        return (method, pattern, ...handlers) => {
          if (source === 'plugin') {
            return registerFromPlugin(method, pattern, () => {
              record(method, pattern, handlers)
              target.register(method, pattern, ...handlers)
            })
          }
          record(method, pattern, handlers)
          const result = target.register(method, pattern, ...handlers)
          return result === target ? recorded : result
        }
      }
      if (typeof prop === 'string' && VERBS.includes(prop)) {
        return (pattern, ...handlers) => {
          if (source === 'plugin') {
            return registerFromPlugin(prop, pattern, () => {
              record(prop, pattern, handlers)
              target[prop](pattern, ...handlers)
            })
          }
          record(prop, pattern, handlers)
          const result = target[prop](pattern, ...handlers)
          return result === target ? recorded : result
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  return {
    router: recorded,
    routes,
    // Plugin routes that were not registered: [{ method, pattern, plugin, reason }].
    refused,
    setSource(label) {
      source = label
    },
    // The plugin whose routes come next (for messages).
    setPlugin(name) {
      plugin = name
    },
    // How to list the app's protected pages, for plugin routes.
    setGuardedPages(fn) {
      guardedPages = fn
      guardedList = null
    },
    // Resolves once every queued plugin route is registered or refused.
    settle() {
      return queue
    },
  }
}