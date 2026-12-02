import fs from 'node:fs/promises'
import path from 'node:path'
import { exists, resolveViewsDir } from '@tylix/shared'

// tylix make:error-page [status ...]
//
// Writes app/pages/errors/<status>.tyx. With no status it writes 4xx.tyx
// and 5xx.tyx, which cover every client and server error. A page for one
// status (errors/503.tyx) wins over its family's page.

const STATUS = /^([45]\d\d|[45]xx)$/

const TITLES = {
  '4xx': 'Something is wrong with this request',
  '5xx': 'Something went wrong',
  400: 'Bad request',
  401: 'Sign in required',
  403: 'Access denied',
  404: 'Page not found',
  405: 'Method not allowed',
  419: 'Page expired',
  429: 'Too many requests',
  500: 'Something went wrong',
  501: 'Not implemented',
  502: 'Bad gateway',
  503: 'Down for maintenance',
  504: 'Gateway timeout',
}

export function errorPageSource(status) {
  const pageName = `Error${status.replace(/x/g, 'X')}`
  const title = TITLES[status] ?? (status.startsWith('5') ? TITLES['5xx'] : TITLES['4xx'])
  const scope = /xx$/.test(status)
    ? `every ${status} status that has no page of its own`
    : `status ${status}`
  return `page ${pageName}

// The page browsers get for ${scope}: an unknown URL,
// abort(${/xx$/.test(status) ? (status.startsWith('5') ? 500 : 403) : status}) in a route, or (5xx) a crash in production.
//
// Every prop is filled in by the server:
//   status     the HTTP status, e.g. 403
//   code       the same as text, "403"
//   title      a short title for the status
//   message    abort(status, "...")'s message, or a default for the status
//   requestId  set for server errors; the same id is on the log line
//   path       the address that failed

title "${title}"

props
  status: number
  code: string
  title: string
  message: string
  requestId: string
  path: string

template
  <main data-testid="http-error-page" class="min-h-[70vh] flex flex-col items-center justify-center text-center px-6">
    <p class="font-mono text-6xl font-semibold tracking-tight">{{ code }}</p>
    <h1 class="mt-4 text-2xl font-semibold">{{ title }}</h1>
    <p class="mt-3 max-w-md opacity-70">{{ message }}</p>
    {{#if requestId}}
      <p class="mt-4 font-mono text-xs opacity-60">Reference {{ requestId }}</p>
    {{/if}}
    <div class="mt-8 flex flex-wrap justify-center gap-3">
      <a href="{{ path }}" class="px-5 py-2 rounded-full border font-semibold">Try again</a>
      <a href="/" class="px-5 py-2 rounded-full border font-semibold">Go home</a>
    </div>
  </main>
`
}

// Hosted frontends (React, Vue, Svelte, Angular): the starter's own
// pages/errors/4xx or 5xx file is copied as the new status's page, so it
// keeps the app's framework, language and design. Angular component names
// are made unique.
async function makeHostedErrorPage(dir, status) {
  const entries = await fs.readdir(dir).catch(() => [])
  const family = `${status[0]}xx`
  const base = entries.find((f) => f.replace(/\.[^.]+$/, '') === family)
  if (!base) {
    throw new Error(
      `${path.relative(process.cwd(), path.join(dir, family))}.* is missing, so there is no page to start ${status} from. ` +
        'Projects made with create-tylix 2.1.2 or later have one.',
    )
  }
  const ext = path.extname(base)
  const file = path.join(dir, `${status}${ext}`)
  const relative = path.relative(process.cwd(), file)
  if (await exists(file)) {
    console.log(`• ${relative} already exists, left as is`)
    return
  }
  let source = await fs.readFile(path.join(dir, base), 'utf8')
  // Class/function and selector names: ClientError -> Error403, app-error-4xx -> app-error-403.
  source = source
    .replace(/export default (class|function) \w+/, `export default $1 Error${status}`)
    .replace(new RegExp(`app-error-${family}`, 'g'), `app-error-${status}`)
  await fs.writeFile(file, source)
  console.log(`✔ Created ${relative} (from ${base})`)
}

export async function makeErrorPage(statuses = []) {
  const wanted = statuses.length > 0 ? statuses : ['4xx', '5xx']
  for (const s of wanted) {
    if (!STATUS.test(s)) {
      throw new Error(`"${s}" is not an error status. Use 400-599, 4xx or 5xx, e.g. tylix make:error-page 503`)
    }
  }

  const viewsDir = resolveViewsDir(process.cwd())
  if (await exists(viewsDir)) {
    const dir = path.join(viewsDir, 'pages', 'errors')
    await fs.mkdir(dir, { recursive: true })
    for (const status of wanted) {
      if (/xx$/.test(status)) {
        const rel = path.relative(process.cwd(), dir)
        if ((await fs.readdir(dir)).some((f) => f.startsWith(`${status}.`))) console.log(`• ${rel}/${status}.* already exists, left as is`)
        else throw new Error(`${rel}/${status}.* is missing. Copy it from a new create-tylix project, or make one page per status: tylix make:error-page 404`)
        continue
      }
      await makeHostedErrorPage(dir, status)
    }
    return
  }

  const dir = path.join(process.cwd(), 'app', 'pages', 'errors')
  await fs.mkdir(dir, { recursive: true })
  for (const status of wanted) {
    const file = path.join(dir, `${status}.tyx`)
    const relative = path.relative(process.cwd(), file)
    if (await exists(file)) {
      console.log(`• ${relative} already exists, left as is`)
      continue
    }
    await fs.writeFile(file, errorPageSource(status))
    console.log(`✔ Created ${relative}`)
  }
}
