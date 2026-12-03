// The page itself lives in @tylix/core, so the HTTP server can show it for
// errors too (a production 500 to a browser).
export { renderStatusPage } from '@tylix/core'

// True for a browser navigation, false for fetch/curl/API clients.
// Same rule as Server.js: Sec-Fetch-Mode navigate (a page load, also one a
// service worker passes on), then Sec-Fetch-Dest, then Accept.
export function wantsHtml(req) {
  if (req.method !== 'GET') return false
  if (req.headers?.['sec-fetch-mode'] === 'navigate') return true
  const dest = req.headers?.['sec-fetch-dest']
  if (dest) return dest === 'document'
  return String(req.headers?.accept ?? '').includes('text/html')
}