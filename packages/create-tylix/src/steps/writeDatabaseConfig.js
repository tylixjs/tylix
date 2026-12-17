import fs from 'node:fs/promises'
import path from 'node:path'

// Project options, in the spirit of vite.config. Anything that changes
// between machines or is secret (the database connection, the auth secret,
// mail credentials) lives in .env and is not repeated here. Values set in
// .env take priority over this file.
const frontendBlock = (driver, label, { ssr = false, tylixRouter = false } = {}) => `  // Pages are a ${label} app in app/views, served through Vite. Remove
  // this block (or set driver: "tylix") for native .tyx pages.
  frontend: {
    driver: "${driver}",${
      ssr
        ? `
    // Server-side rendering: pages arrive as HTML with their data, then
    // hydrate (app/views/entry-server). false = client rendering only.
    ssr: true,`
        : ''
    }${
      tylixRouter
        ? `
    // Pages and their URLs are the files in app/views/pages, routed by
    // @tylix/router. The server reads them too: guests asking for a page
    // whose meta says auth: true go to /login?next=... before any HTML is
    // sent. The API stays protected by requireAuth either way.
    router: "tylix",
    // More paths for guests to be sent away from: "/x/**" is /x and
    // everything below it.
    protected: [],
  },
  router: {
    // A URL no page has answers with status 404 (and the not-found page).
    strictNotFound: true,
  },
`
        : `
    // Guests asking for these are redirected to /login?next=... by the
    // server, before any HTML is sent. "/x/**" means /x and everything
    // below it. The API stays protected by requireAuth either way.
    protected: ["/dashboard/**"],
  },
`
    }`

const FRONTEND_BLOCK = {
  react: frontendBlock('react', 'React', { ssr: true, tylixRouter: true }),
  svelte: frontendBlock('svelte', 'Svelte', { ssr: true, tylixRouter: true }),
  vue: frontendBlock('vue', 'Vue', { ssr: true, tylixRouter: true }),
  angular: frontendBlock('angular', 'Angular', { ssr: true, tylixRouter: true }),
}

// defineConfig only types the object (editor autocompletion and checks);
// loadConfig validates it again when the app starts.
const TYLIX_CONFIG = `import { defineConfig } from "@tylix/shared";

export default defineConfig({
__BACKEND____FRONTEND__  auth: {
    // Lifetime of an access token, in seconds. Kept short on purpose: the
    // refresh session (rotated on every use, 30 days) keeps people signed
    // in, and ending it (logout, password reset) applies at once.
    tokenExpiresInSeconds: 15 * 60,
    // Refuse passwords found in public data breaches (Have I Been Pwned).
    checkBreachedPasswords: false,
  },
  logging: {
    // LOG_CHANNEL picks the channel; "stack" writes to every channel in
    // LOG_STACK (default console,daily). Daily files are kept in
    // storage/logs for LOG_DAILY_DAYS (14) days. Use them with
    // Log.info(...), Log.channel("name").error(...) from @tylix/core.
    channels: {
      // payments: { driver: "daily", path: "storage/logs/payments.log", level: "warning" },
    },
  },
  queue: {
    // Defaults for every job; a job can set its own tries/backoff/timeout.
    tries: 3,
    backoff: "exponential",
  },
  // Plugins: packages, files, or plugin objects. Files in app/plugins/
  // are loaded too.
  plugins: [],
});
`

// backend: "rust" or "go": where the API is, and what the build makes. A
// hosted frontend with SSR also needs Node on the server, for the render
// workers the binary starts.
function backendBlock(config) {
  const label = { rust: 'Rust', go: 'Go' }[config.backend]
  if (!label) return ''
  const hosted = config.frontend && config.frontend !== 'tylix'
  const lines = [
    `The API runs in ${label}: server/ (tylix dev builds and runs it; tylix`,
    hosted
      ? 'build makes one binary with the built frontend inside; tylix start runs'
      : 'build makes one binary with the pages inside; tylix start runs it).',
  ]
  if (hosted) lines.push('it, and with ssr on it starts Node render workers from dist/server).')
  return `${lines.map((l) => `  // ${l}`).join('\n')}\n  backend: "${config.backend}",\n`
}

export async function writeDatabaseConfig(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const ext = config.language === 'typescript' ? 'ts' : 'js'
  const frontend = FRONTEND_BLOCK[config.frontend] ?? ''
  await fs.writeFile(
    path.join(targetDir, `tylix.config.${ext}`),
    TYLIX_CONFIG.replace('__FRONTEND__', frontend).replace('__BACKEND__', backendBlock(config)),
  )
}