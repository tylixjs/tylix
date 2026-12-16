import fs from 'node:fs/promises'
import path from 'node:path'
import { NODE_ONLY_PATHS } from './writeRustBackend.js'

// The backend layout every Tylix app gets, whatever its frontend: one
// folder per kind of server code, each with a short guide (which also keeps
// empty folders in git), an example middleware, an API test, and a README
// for the project.

const FRONTEND_NAMES = { tylix: 'Tylix (.tyx pages)', react: 'React', svelte: 'Svelte', vue: 'Vue', angular: 'Angular' }

// Folder -> what goes there and which command makes it.
const GUIDES = {
  'app/controllers': [
    'Controllers',
    'Classes whose methods handle requests: read req.params / req.query / req.body, call models or services, and answer with res.json(...) or res.status(code).json(...).',
    'tylix make:controller Invoice',
    'Wire them to URLs in app/routes/web.EXT.',
  ],
  'app/models': [
    'Models',
    'One class per database table, built on @tylix/orm: Post.all(), Post.find(1), Post.where("status", "draft").get(), Post.create({...}).',
    'tylix make:model Invoice   (or tylix make:feature for model + migration + CRUD API)',
  ],
  'app/routes': [
    'Routes',
    'web.EXT is loaded at startup: publicRoutes(router) is open to everyone, protectedRoutes(router) requires a logged-in user (the framework adds the check). Any other file here that exports routes(router) is mounted too.',
    'tylix make:api Invoice',
    'API routes live under /api/. Pages are served by the frontend.',
  ],
  'app/services': [
    'Services',
    'Business logic that more than one controller, job or command needs: billing, imports, sending notifications. Keep controllers thin and put the work here.',
    'tylix make:service Billing',
    'Services are loaded into "tylix tinker" by name, so you can try them there.',
  ],
  'app/middleware': [
    'Middleware',
    'Functions (req, res, next) that run around requests: logging, rate limits, headers, tenant lookup. Register one for every request with router.use(fn) in publicRoutes(), or pass it to a single route.',
    'See logRequests.EXT for an example.',
  ],
  'app/validators': [
    'Validators',
    'Rules for incoming data, e.g. validate(req.body, { title: [required, isString] }) from @tylix/shared. Controllers answer 422 with the errors.',
    'tylix make:validator Invoice title:string total:number',
  ],
  'app/jobs': [
    'Jobs',
    'Work that shouldn\'t make a request wait: emails, exports, webhooks. Each file exports an object with handle(payload).',
    'tylix make:job SendInvoice',
    'Queue one: dispatch("SendWelcomeEmail", { userId }) from @tylix/core. Run them: tylix queue:work',
  ],
  'app/observers': [
    'Observers',
    'Code that runs when a model is created, updated or deleted: creating/created, updating/updated, deleting/deleted. "creating" and "updating" may return changed data. Enable one with static observers = [UserObserver] in the model. UserObserver queues the welcome email when someone registers.',
    'tylix make:observer Audit --model User',
  ],
  'app/traits': [
    'Traits',
    'Reusable model behaviour, mixed in with use(): class Post extends use(Model, Searchable({ fields: ["title"] })). A trait is a function that takes a model class and returns a subclass of it.',
    'tylix make:trait HasSlug',
    'Searchable comes with @tylix/orm and adds Model.search(term).',
  ],
  'app/mail': [
    'Mail',
    'Mailables (subject, view, data) and app/mail/mailer.EXT, which sends them. MAIL_DRIVER=log in .env records mail instead of sending it (see /dev/mail in development).',
    'tylix make:mail Invoice',
  ],
  'app/seeders': [
    'Seeders',
    'DatabaseSeeder.EXT fills the database with starting or sample data.',
    'tylix db:seed',
  ],
  tests: [
    'Tests',
    'Tests with Node\'s built-in test runner. createTestClient() from @tylix/cli/testing calls your routes in-process, as a guest or as any user (client.get(url, { as: user })), with no server running. render() from the same module runs a .tyx component or page in jsdom, with the API answered by the test.',
    'npm test',
  ],
}

function guide(folder, ext) {
  const [title, what, command, more] = GUIDES[folder]
  const lines = [`# ${title}`, '', what.replaceAll('EXT', ext), '', `Command: \`${command.replaceAll('EXT', ext)}\``]
  if (more) lines.push('', more.replaceAll('EXT', ext))
  return lines.join('\n') + '\n'
}

const MIDDLEWARE = {
  ts: `import type { TylixRequest, TylixResponse } from '@tylix/core'

// Logs every request with its status and duration:
//   GET /api/posts 200 4ms
// Register it in app/routes/web.ts, inside publicRoutes():
//   router.use(logRequests)
export async function logRequests(req: TylixRequest, res: TylixResponse, next: () => Promise<void>) {
  const started = performance.now()
  await next()
  const ms = Math.round(performance.now() - started)
  console.log(\`\${req.method} \${String(req.url).split('?')[0]} \${res.statusCode} \${ms}ms\`)
}
`,
  js: `// Logs every request with its status and duration:
//   GET /api/posts 200 4ms
// Register it in app/routes/web.js, inside publicRoutes():
//   router.use(logRequests)
export async function logRequests(req, res, next) {
  const started = performance.now()
  await next()
  const ms = Math.round(performance.now() - started)
  console.log(\`\${req.method} \${String(req.url).split('?')[0]} \${res.statusCode} \${ms}ms\`)
}
`,
}

function apiTest({ authEnabled, posts, ts }) {
  const cases = [`test('an unknown API route answers 404', async () => {
  const res = await client.get('/api/does-not-exist')
  assert.equal(res.status, 404)
})`]
  if (posts) {
    cases.push(`test('public posts are open to everyone', async () => {
  const res = await client.get('/api/public/posts')
  assert.equal(res.status, 200)
  assert.ok(Array.isArray(res.data))
})`)
  }
  if (authEnabled) {
    cases.push(`test('the current user needs a login', async () => {
  const res = await client.get('/api/me')
  assert.equal(res.status, 401)
})

// With a user in the database, call routes as them:
//   const user = await User.first()
//   const res = await client.get('/api/me', { as: user })
//   assert.equal(res.status, 200)`)
  }
  return `import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestClient${ts ? ', type TestClient' : ''} } from '@tylix/cli/testing'

// Runs against the database in .env. Point tests at their own database
// with a separate env file, e.g. DATABASE_FILENAME=database.test.sqlite.

let client${ts ? ': TestClient' : ''}
before(async () => {
  client = await createTestClient()
})
after(async () => {
  await client.close()
})

${cases.join('\n\n')}
`
}

function readme(config, ext) {
  if (config.backend === 'rust') return rustReadme(config, ext)
  if (config.backend === 'go') return goReadme(config)
  const hosted = config.frontend !== 'tylix'
  const frontend = FRONTEND_NAMES[config.frontend] ?? config.frontend
  const pages = hosted
    ? `app/views/            ${frontend} app: pages/, components/, entry-server (SSR)`
    : `app/pages/            .tyx pages (the file name is the URL) and components/`
  return `# ${config.projectName}

A Tylix app: ${frontend} pages on a Tylix backend (API, database, auth, mail, jobs).

## Run it

\`\`\`sh
npm run dev        # http://localhost:3000, reloads on save
npm test           # API tests in tests/
npm run doctor     # checks config, database, migrations and frontend
npm run tinker     # a REPL with your models, services and request()
npm run build      # typecheck and production bundles
npm start          # production server (after build and migrate)
\`\`\`

## Layout

\`\`\`
${pages}
app/routes/           API routes (web.${ext}); everything under /api/
app/controllers/      request handlers
app/models/           one class per table
app/services/         business logic shared by controllers and jobs
app/middleware/       functions that run around requests
app/validators/       rules for incoming data
app/jobs/             background work (tylix queue:work)
app/observers/        code that runs when models change
app/traits/           reusable model behaviour
app/mail/             mailables and the mailer
app/Features/         CRUD features made by tylix make:feature
app/schedule.${ext}         scheduled tasks (tylix schedule:work)
app/seeders/          sample data (tylix db:seed)
database/migrations/  schema changes (tylix migrate)
tests/                API tests
public/               static files, served as-is
\`\`\`

Each folder has a README saying what goes there and which command makes it.

## Make things

\`\`\`sh
tylix make:feature Invoice title:string total:number   # model, migration, CRUD API
tylix make:page Reports --auth                          # a page and its route
tylix make:component StatCard
tylix make:service Billing
tylix make:controller Invoice
tylix make:job SendInvoice                              # background job
tylix make:observer Audit --model User                  # model lifecycle hooks
tylix make:trait HasSlug                                # reusable model behaviour
tylix make:channel chat                                 # live channel + demo page
\`\`\`
`
}

// Folders a Rust app doesn't get: the Node code (see NODE_ONLY_PATHS), and
// services, which make:service writes in server/src/services/.
const RUST_SKIPPED = [...NODE_ONLY_PATHS, 'app/services']

// What a Rust or Go README says about the pages: .tyx pages, or a hosted
// frontend (React, Vue, Svelte, Angular) whose typed client is
// app/views/api.generated.ts.
function compiledPages(config) {
  const hosted = config.frontend && config.frontend !== 'tylix'
  const name = FRONTEND_NAMES[config.frontend] ?? config.frontend
  return hosted
    ? {
        intro: `${name} pages`,
        layout: `app/views/              ${name} app: pages/, components/, entry-server (SSR)`,
        validators: `\napp/validators/         AuthValidator: the form rules the auth pages share with the API`,
        client: 'app/views/api.generated.ts',
        ssr: `\n\nWith frontend.ssr on (tylix.config), the binary renders pages through Node\nworkers it starts from dist/server, so the server needs Node next to it.`,
        makePage: `tylix make:page Reports                                 # a ${name} page`,
      }
    : {
        intro: '.tyx pages',
        layout: 'app/pages/              .tyx pages (the file name is the URL) and components/',
        validators: '',
        client: 'app/types/api.d.ts',
        ssr: '',
        makePage: 'tylix make:page Reports --auth                          # a page and its route',
      }
}

// backend: "rust": the API is the Cargo crate in server/; app/ keeps the
// pages and the Node code the CLI still runs for both backends.
function rustReadme(config, ext) {
  const pages = compiledPages(config)
  return `# ${config.projectName}

A Tylix app: ${pages.intro} with the API in Rust (server/). Needs cargo
(https://rustup.rs).${pages.ssr}

## Run it

\`\`\`sh
npm run dev        # http://localhost:3000; rebuilds server/ when a .rs file is saved
npm test           # tylix test: cargo test in server/
npm run doctor     # checks config, database, migrations and frontend
npm run build      # pages, then cargo build --release (one binary, pages inside)
npm start          # runs that binary (after build and migrate)
\`\`\`

## Layout

\`\`\`
server/src/main.rs      the app: tylix::App with auth, routes, jobs, seeders, schedule
server/src/routes/      API routes, everything under /api/
server/src/jobs/        background jobs (tylix queue:work)
server/src/seeders/     sample data (tylix db:seed)
server/src/schedule.rs  scheduled tasks (tylix schedule:work)
server/src/services/    logic shared by routes and jobs (tylix make:service)
${pages.layout}${pages.validators}
resources/mail/         mail views (ctx.mail() in Rust)
database/migrations/    schema changes (tylix migrate)
public/                 static files, served as-is
\`\`\`

Routes in server/src/routes/ get typed clients in ${pages.client}
(\`tylix routes:types\`, and on every rebuild in dev).

## Make things

\`\`\`sh
tylix make:feature Invoice title:string total:number   # migration and Rust CRUD routes
tylix make:api contact --method=post                    # one Rust route
tylix make:service Billing                              # server/src/services/billing.rs
tylix make:job SendInvoice                              # server/src/jobs/send_invoice.rs
tylix make:mail Invoice                                 # resources/mail/invoice.html
tylix make:migration add_status_to_invoices             # a schema change
${pages.makePage}
\`\`\`
`
}

// backend: "go": the API is the Go module in server/; app/ keeps the pages
// and the Node code the CLI still runs for every backend.
function goReadme(config) {
  const pages = compiledPages(config)
  return `# ${config.projectName}

A Tylix app: ${pages.intro} with the API in Go (server/). Needs Go 1.26 or
newer (https://go.dev/dl).${pages.ssr}

## Run it

\`\`\`sh
npm run dev        # http://localhost:3000; rebuilds server/ when a .go file is saved
npm test           # tylix test: go test ./... in server/
npm run doctor     # checks config, database, migrations and frontend
npm run build      # pages, then go build (one binary, pages inside)
npm start          # runs that binary (after build and migrate)
\`\`\`

## Layout

\`\`\`
server/main.go          the app: tylix.New() with auth, routes, jobs, seeders, schedule
server/routes/          API routes, everything under /api/
server/jobs/            background jobs (tylix queue:work)
server/seeders/         sample data (tylix db:seed)
server/schedule/        scheduled tasks (tylix schedule:work)
server/tylix.pack       the pages the binary serves (written by the build)
${pages.layout}${pages.validators}
resources/mail/         mail views (c.Mail() in Go)
database/migrations/    schema changes (tylix migrate)
public/                 static files, served as-is
\`\`\`

Routes in server/routes/ get typed clients in ${pages.client}
(\`tylix routes:types\`, and on every rebuild in dev): a handler's return
type, and the body type of tylix.PostJSON, PutJSON and PatchJSON.

## Make things

\`\`\`sh
tylix make:feature Invoice title:string total:number   # migration and Go CRUD routes
tylix make:api contact --method=post                    # one Go route
tylix make:service Billing                              # server/services/
tylix make:job SendInvoice                              # server/jobs/
tylix make:mail Invoice                                 # a mail and its view
tylix make:migration add_status_to_invoices             # a schema change
${pages.makePage}
\`\`\`
`
}

export async function writeBackendStructure(config) {
  const targetDir = path.join(process.cwd(), config.projectName)
  const isTs = config.language === 'typescript'
  const ext = isTs ? 'ts' : 'js'
  const write = async (file, content) => {
    const full = path.join(targetDir, file)
    await fs.mkdir(path.dirname(full), { recursive: true })
    // Never replace what an earlier step (or a generator) already wrote.
    await fs.writeFile(full, content, { flag: 'wx' }).catch((err) => {
      if (err.code !== 'EEXIST') throw err
    })
  }

  // A Rust or Go app's API is server/: no Node routes, controllers, validators,
  // middleware or in-process API tests (they would test Node, not Rust).
  const rust = config.backend === 'rust' || config.backend === 'go'
  for (const folder of Object.keys(GUIDES)) {
    if (rust && RUST_SKIPPED.includes(folder)) continue
    await write(path.join(folder, 'README.md'), guide(folder, ext))
  }
  if (!rust) {
    await write(`app/middleware/logRequests.${ext}`, isTs ? MIDDLEWARE.ts : MIDDLEWARE.js)
    await write(
      `tests/api.test.${ext}`,
      apiTest({ authEnabled: config.authEnabled, posts: config.authEnabled, ts: isTs }),
    )
  }
  // Native .tyx pages: a component test with render() (jsdom).
  if (!rust && config.frontend === 'tylix') {
    await write(`tests/components.test.${ext}`, componentTest())
  }
  await write('README.md', readme(config, ext))
}

function componentTest() {
  return `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { render } from '@tylix/cli/testing'

// render() compiles a component (or a page) as tylix dev does and runs it
// in jsdom: click, type and read the DOM. API calls are answered by the
// test: render(file, { api: { 'GET /api/posts': [...] } }).

test('the footer links to the account pages only when there are accounts', async () => {
  const view = await render('app/pages/components/SiteFooter.tyx', { props: { showPosts: false, showAccount: true } })
  assert.ok(view.find('a[href="/register"]'))
  await view.setProps({ showAccount: false })
  assert.equal(view.find('a[href="/register"]'), null)
})
`
}
