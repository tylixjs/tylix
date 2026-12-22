// The Content-Security-Policy the server sends (CSP_MODE, CSP_POLICY,
// CSP_STRICT, CSP_TRUSTED_TYPES). The Rust and Go servers build the same headers
// (contract/pages/README.md, "Content-Security-Policy").
import { createHash } from 'node:crypto'
import { MAINTENANCE_LIVE_SCRIPT } from './maintenance.js'
import { STATUS_THEME_SCRIPT } from './statusPage.js'

// Blocks framing, base-tag and form hijacking, plugins, and data being sent
// to other origins. ws:/wss: is open because the channels server runs on
// its own port. 'unsafe-inline' in script-src is only for pages built by
// 3.1 or earlier, which had an inline page script; the strict policy below
// drops it. Override the whole policy with CSP_POLICY if needed.
export const DEFAULT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  'frame-src https://challenges.cloudflare.com',
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ')

// A script-src source for one inline script: 'sha256-<base64>' of its text.
export function scriptHash(code) {
  return `'sha256-${createHash('sha256').update(code, 'utf8').digest('base64')}'`
}

// The inline scripts the server's own pages have: the status page (404s,
// errors) and the maintenance page.
export const BUILT_IN_SCRIPT_HASHES = [scriptHash(STATUS_THEME_SCRIPT), scriptHash(MAINTENANCE_LIVE_SCRIPT)].sort()

// The policy without 'unsafe-inline' in script-src: the given hashes
// (sorted, once each) go right after 'self'. A policy without script-src
// gets one, from default-src.
export function strictCsp(policy, hashes = []) {
  const sorted = [...new Set(hashes)].sort()
  const directives = policy.split(';').map((d) => d.trim()).filter(Boolean)
  const at = directives.findIndex((d) => /^script-src\s/i.test(d) || /^script-src$/i.test(d))
  let sources
  if (at >= 0) {
    sources = directives[at].split(/\s+/).slice(1).filter((s) => s.toLowerCase() !== "'unsafe-inline'")
  } else {
    const fallback = directives.find((d) => /^default-src(\s|$)/i.test(d))
    sources = fallback ? fallback.split(/\s+/).slice(1) : ["'self'"]
  }
  const self = sources.indexOf("'self'")
  const rest = sources.filter((s) => s !== "'self'")
  const value = ['script-src', ...(self >= 0 ? ["'self'"] : []), ...sorted, ...rest].join(' ')
  if (at >= 0) directives[at] = value
  else directives.splice(1, 0, value)
  return directives.join('; ')
}

// CSP_TRUSTED_TYPES=true: added to the strict policy. The browser then
// refuses a plain string where markup or a script's URL goes (innerHTML,
// script.src): only values from the policies named here pass. `tylix` is the
// page runtime's (and {{@html}} with sanitizeHtml() or trusted()), the
// others are the hosted frontends' own and DOMPurify's.
export const TRUSTED_TYPES =
  "require-trusted-types-for 'script'; trusted-types tylix default dompurify vue svelte-trusted-html angular angular#bundler goog#html"

// CSP_STRICT: how the strict policy is sent. "enforce" (the default)
// enforces it in place of the policy; "report" sends it as
// Content-Security-Policy-Report-Only next to the enforced policy, so a
// page that would break shows in the console first; "off" sends only the
// policy. A custom CSP_POLICY is sent as it is. With CSP_MODE=report-only
// the strict policy is the reported one.
//
// Returns [[header, value], ...] for a response; `hashes` are the inline
// scripts of the pages the app serves (the page bundle's
// manifest.csp.scriptHashes, or one page's in development).
export function cspHeaders({ mode, strict = 'enforce', policy = DEFAULT_CSP, custom = false, trustedTypes = false }, hashes = []) {
  if (mode !== 'enforce' && mode !== 'report-only') return []
  if (custom || strict === 'off') {
    return [[mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only', policy]]
  }
  const strictPolicy = strictCsp(policy, [...BUILT_IN_SCRIPT_HASHES, ...hashes]) + (trustedTypes ? `; ${TRUSTED_TYPES}` : '')
  if (mode === 'report-only') return [['Content-Security-Policy-Report-Only', strictPolicy]]
  if (strict === 'enforce') return [['Content-Security-Policy', strictPolicy]]
  return [
    ['Content-Security-Policy', policy],
    ['Content-Security-Policy-Report-Only', strictPolicy],
  ]
}

// The CSP_STRICT the server uses: "enforce" only when the pages it serves
// were built for the strict policy (`ready`). Pages built by 3.1 or earlier
// have an inline page script the strict policy would block, so it is
// reported for them instead of breaking the site.
export function effectiveStrict(strict, ready) {
  return strict === 'enforce' && !ready ? 'report' : strict
}

// Why an app's pages aren't ready, for the warning a server logs once.
export const NOT_READY_WARNING =
  'The pages were built by Tylix 3.1 or earlier, so the strict Content-Security-Policy (CSP_STRICT=enforce) is only reported, not enforced. Run `tylix build` again to enforce it.'
