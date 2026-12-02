// Error pages for hosted frontends (React, Vue, Svelte, Angular).
//
// When the server answers a browser navigation with an error status
// (abort(403), maintenance, a crash in production), it still sends the
// app's index.html, with the error in window.__TYLIX_ERROR__:
//   { status, code, title, message, requestId, path }
// The app then shows its page from pages/errors/, picked the same way as
// app/pages/errors/ in .tyx apps: <status> first, then 4xx / 5xx.

/**
 * The error the server sent with this page, or null. It belongs to the URL
 * it was sent for: once the app navigates elsewhere, this is null again.
 */
export function httpError(location = globalThis.location) {
  const error = globalThis.__TYLIX_ERROR__
  if (!error || typeof error !== 'object') return null
  if (location && typeof error.path === 'string' && location.pathname !== error.path) return null
  return error
}

/**
 * Picks the module for `status` from a map of error page modules, as
 * returned by Vite's import.meta.glob('./pages/errors/*.vue', { eager: true }):
 * "<status>.<ext>", then "<N>xx.<ext>". Returns the module's default export
 * (or the module itself), or null when there is none.
 */
export function pickErrorPage(modules, status) {
  const byName = new Map()
  for (const [file, mod] of Object.entries(modules ?? {})) {
    const name = file.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase()
    byName.set(name, mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod)
  }
  const code = String(status)
  return byName.get(code) ?? byName.get(`${code[0]}xx`) ?? null
}

/** A not-found error for client-side routes that match nothing. */
export function notFoundError(path = globalThis.location?.pathname ?? '/') {
  return {
    status: 404,
    code: '404',
    title: 'Page not found',
    message: "The page you're looking for doesn't exist or has been moved.",
    requestId: '',
    path,
  }
}
