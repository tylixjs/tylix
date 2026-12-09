import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Blueprint } from '@tylix/generator'
import {
  apiSource,
  featureSource,
  goExported,
  goFile,
  goLocal,
  goModule,
  makeGoApi,
  makeGoChannel,
  makeGoExport,
  makeGoFeature,
  makeGoJob,
  makeGoMail,
  makeGoPdf,
  makeGoService,
  registerJob,
  registerMain,
  registerRoute,
} from './makeGo.js'
import { refuseInGoApp } from './makeRust.js'
import { emptyPack, goCommand } from '../server/backends/go.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES = path.resolve(here, '..', '..', '..', 'create-tylix', 'src', 'templates', 'go')
const MONOREPO_GO = path.resolve(here, '..', '..', '..', '..', 'go')

const STARTER_MAIN = `package main

import (
	_ "embed"

	"app/routes"

	"github.com/tylixjs/tylix/go/tylix"
)

func main() {
	tylix.New().
		Pack(pack).
		Routes(routes.All).
		Run()
}
`

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'tylix-make-go-'))
}

async function write(dir, files) {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), content)
  }
}

async function quietly(fn) {
  const log = console.log
  console.log = () => {}
  try {
    return await fn()
  } finally {
    console.log = log
  }
}

function blueprint(name, fields, { publicActions, auth } = {}) {
  const b = new Blueprint(name).table(`${name.toLowerCase()}s`)
  for (const f of fields) b.field(f.name, f.type, f)
  b.timestamps().api().crud()
  if (publicActions) b.public(publicActions)
  if (auth === false) b.options.auth = false
  return b
}

test('Go names: exported, unexported, file names', () => {
  assert.equal(goExported('send_invoice'), 'SendInvoice')
  assert.equal(goExported('3d'), 'N3d')
  assert.equal(goLocal('Product'), 'product')
  assert.equal(goLocal('type'), 'type_')
  assert.equal(goLocal('order-items'), 'orderItems')
  assert.equal(goFile('SendInvoice'), 'send_invoice.go')
  // go test and GOOS suffixes would change how the file builds.
  assert.equal(goFile('load_test'), 'load_test_.go')
  assert.equal(goFile('Windows'), 'windows.go')
  assert.equal(goFile('app_windows'), 'app_windows_.go')
})

test('registerRoute, registerJob: once, and null when not the starter shape', () => {
  const routes = 'package routes\n\nfunc All(r *tylix.Router) {\n\tpostRoutes(r)\n}\n'
  const once = registerRoute(routes, 'productRoutes')
  assert.match(once, /\tpostRoutes\(r\)\n\tproductRoutes\(r\)\n\}/)
  assert.equal(registerRoute(once, 'productRoutes'), once)
  assert.equal(registerRoute('package routes\n', 'x'), null)

  const jobs = 'package jobs\n\nfunc All(q *tylix.Jobs) {\n}\n'
  const job = registerJob(jobs, 'SendInvoice')
  assert.match(job, /\tq\.Job\("SendInvoice", SendInvoice\)\n\}/)
  assert.equal(registerJob(job, 'SendInvoice'), job)
})

test('registerMain adds the import and the App call', () => {
  const out = registerMain(STARTER_MAIN, 'app', 'jobs', 'Jobs')
  assert.match(out, /\t"app\/jobs"\n\t"app\/routes"\n/)
  assert.match(out, /\t\tRoutes\(routes\.All\)\.\n\t\tJobs\(jobs\.All\)\.\n\t\tRun\(\)\n/)
  assert.equal(registerMain(out, 'app', 'jobs', 'Jobs'), out)
  const inline = registerMain('package main\n\nimport (\n\t"github.com/tylixjs/tylix/go/tylix"\n)\n\nfunc main() { tylix.New().Run() }\n', 'app', 'channels', 'Channels')
  assert.match(inline, /tylix\.New\(\)\.Channels\(channels\.All\)\.Run\(\)/)
  assert.match(inline, /import \(\n\t"app\/channels"\n\n\t"github.com/)
  assert.equal(registerMain('package main\n\nfunc main() {}\n', 'app', 'jobs', 'Jobs'), null)
})

test('registerMain: at the end of the chain newApp returns', () => {
  const source = `package main

import (
\t"app/routes"

\t"github.com/tylixjs/tylix/go/tylix"
)

func main() {
\tnewApp().Run()
}

func newApp() *tylix.App {
\treturn tylix.New().
\t\tRoutes(routes.All).
\t\t// tylix schedule:work
\t\tSchedule(schedule.All)
}
`
  const out = registerMain(source, 'app', 'channels', 'Channels')
  assert.match(out, /\t\tSchedule\(schedule\.All\)\.\n\t\tChannels\(channels\.All\)\n\}/)
  assert.match(out, /\tnewApp\(\)\.Run\(\)/)
  assert.equal(registerMain(out, 'app', 'channels', 'Channels'), out)
})

test('featureSource: Node feature answers, required fields, login per action', () => {
  const source = featureSource(
    blueprint('Product', [
      { name: 'name', type: 'string', nullable: false },
      { name: 'contact', type: 'email', nullable: true },
      { name: 'active', type: 'boolean' },
      { name: 'meta', type: 'json' },
    ], { publicActions: ['index', 'show'] }),
    { migration: 'database/migrations/x.ts' },
  )
  assert.match(source, /tylix\.Get\(r, "\/api\/products", productIndex\)\n/)
  assert.match(source, /tylix\.PostJSON\(r, "\/api\/products", productStore\)\.Auth\(\)/)
  assert.match(source, /tylix\.Model `table:"products" fillable:"name,contact,active,meta"`/)
  assert.match(source, /Name +string +`json:"name"`/)
  assert.match(source, /Active +\*db\.Bool +`json:"active"`/)
  assert.match(source, /Contact \*string `json:"contact" validate:"email,nullable"`/)
  assert.match(source, /tylix\.Abort\(404, "Product not found"\)/)
  assert.match(source, /Login required, except: index, show\./)
  assert.throws(() => featureSource(blueprint('X', [{ name: 'a', type: 'blob' }]), { migration: '' }), /can't map to Go/)
})

test('apiSource: typed body for POST/PUT, params, login', () => {
  const post = apiSource({ name: 'publishPost', method: 'post', route: '/api/posts/:id/publish', isPublic: false, params: ['id'] })
  assert.match(post, /tylix\.PostJSON\(r, "\/api\/posts\/:id\/publish", publishPost\)\.Auth\(\)/)
  assert.match(post, /func publishPost\(c \*tylix\.Ctx, in PublishPostInput\) \(PublishPostResponse, error\)/)
  assert.match(post, /id := c\.Param\("id"\)/)
  const get = apiSource({ name: 'stats', method: 'get', route: '/api/stats', isPublic: true, params: [] })
  assert.match(get, /tylix\.Get\(r, "\/api\/stats", stats\)\n/)
  assert.doesNotMatch(get, /Input|_ =/)
})

test('refuseInGoApp: Node-only commands, with what to do in Go', async () => {
  const dir = await tempDir()
  const node = await tempDir()
  try {
    await write(dir, { 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default { backend: "go" }\n', 'server/go.mod': 'module app\n' })
    await write(node, { 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default {}\n', 'server/go.mod': 'module app\n' })
    await assert.rejects(refuseInGoApp('make:controller', dir), /its server code is Go \(server\/\)\. Routes and their handlers are Go/)
    await assert.rejects(refuseInGoApp('make:model', dir), /tylix\.Model/)
    await refuseInGoApp('make:feature', dir)
    await refuseInGoApp('make:job', dir)
    await refuseInGoApp('make:controller', node)
    assert.equal(await goModule(path.join(dir, 'server')), 'app')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
    await fs.rm(node, { recursive: true, force: true })
  }
})

test('make:job in a Go app from before G5 adds the jobs package and wires main.go', async () => {
  const dir = await tempDir()
  try {
    await write(dir, { 'server/go.mod': 'module app\n\ngo 1.26\n', 'server/main.go': STARTER_MAIN })
    const server = path.join(dir, 'server')
    await quietly(() => makeGoJob('SendInvoice', { baseDir: dir, server }))
    const read = (f) => fs.readFile(path.join(server, f), 'utf8')
    assert.match(await read('jobs/send_invoice.go'), /func SendInvoice\(job \*tylix\.Job\) error/)
    assert.match(await read('jobs/jobs.go'), /q\.Job\("SendInvoice", SendInvoice\)/)
    assert.match(await read('main.go'), /Jobs\(jobs\.All\)\.\n\t\tRun\(\)/)
    await assert.rejects(makeGoJob('SendInvoice', { baseDir: dir, server }), /already declares SendInvoice/)
    await assert.rejects(makeGoJob('send', { baseDir: dir, server }), /not a valid job name/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// Everything the generators write, in a starter app, must compile, pass go
// vet and already be gofmt'd. Needs Go (the CI "Go backend" job has it).
let go = null
try {
  go = goCommand()
} catch {}

test('generated Go compiles in the starter app', { skip: go ? false : 'Go is not installed', timeout: 300_000 }, async () => {
  const dir = await tempDir()
  try {
    const server = path.join(dir, 'server')
    const files = ['main.go', 'main_test.go', 'routes/routes.go', 'routes/posts.go', 'routes/uploads.go', 'jobs/jobs.go', 'jobs/send_welcome_email.go', 'seeders/seeders.go', 'schedule/schedule.go']
    for (const file of files) {
      const text = await fs.readFile(path.join(TEMPLATES, file), 'utf8')
      await write(server, { [file]: text.replaceAll('__MODULE__', 'app') })
    }
    await write(server, {
      'go.mod': `module app\n\ngo 1.26\n\nrequire github.com/tylixjs/tylix/go v0.0.0\n\nreplace github.com/tylixjs/tylix/go => ${JSON.stringify(MONOREPO_GO)}\n`,
      'go.sum': await fs.readFile(path.join(MONOREPO_GO, 'go.sum'), 'utf8'),
    })
    await fs.writeFile(path.join(server, 'tylix.pack'), emptyPack())
    await write(dir, { 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default { backend: "go" }\n' })

    const baseDir = dir
    await quietly(async () => {
      await makeGoFeature(blueprint('Product', [
        { name: 'name', type: 'string', nullable: false },
        { name: 'contact', type: 'email', nullable: true },
        { name: 'price', type: 'decimal' },
        { name: 'stock', type: 'integer' },
        { name: 'active', type: 'boolean' },
        { name: 'type', type: 'string' },
        { name: 'meta', type: 'json', nullable: true },
      ], { publicActions: ['index'] }), { baseDir, server })
      await makeGoFeature(blueprint('Note', [], { auth: false }), { baseDir, server })
      await makeGoApi({ name: 'publishProduct', method: 'post', route: '/api/products/:id/publish', isPublic: false, params: ['id'] }, { baseDir, server })
      await makeGoApi({ name: 'stats', method: 'get', route: '/api/stats', isPublic: true, params: [] }, { baseDir, server })
      await makeGoApi({ name: 'move', method: 'put', route: '/api/moves/:from/:to', isPublic: true, params: ['from', 'to'] }, { baseDir, server })
      await makeGoApi({ name: 'dropAll', method: 'delete', route: '/api/all', isPublic: false, params: [] }, { baseDir, server })
      await makeGoService('Billing', { baseDir, server })
      await makeGoJob('SendInvoice', { baseDir, server })
      await makeGoChannel('chat', { baseDir, server })
      await makeGoChannel('orders', { baseDir, server })
      await makeGoPdf('Invoice', { baseDir, server })
      await makeGoExport('Orders', { baseDir, server })
      await makeGoMail('Welcome', { baseDir, server })
    })

    await assert.rejects(quietly(() => makeGoFeature(blueprint('Product', []), { baseDir, server })), /GET \/api\/products is already in server\/routes\/products\.go/)
    await assert.rejects(quietly(() => makeGoApi({ name: 'hello', method: 'get', route: '/api/hello', isPublic: true, params: [] }, { baseDir, server })), /already in server\/routes\/routes\.go/)
    await assert.rejects(makeGoChannel('Bad"name', { baseDir, server }), /not a valid channel name/)

    const read = (f) => fs.readFile(path.join(server, f), 'utf8')
    assert.match(await read('routes/routes.go'), /uploadRoutes\(r\)\n\tproductRoutes\(r\)\n\tnoteRoutes\(r\)\n\tpublishProductRoutes\(r\)/)
    assert.match(await read('main.go'), /"app\/channels"\n\t"app\/jobs"/)
    assert.match(await read('main.go'), /\t\tSchedule\(schedule\.All\)\.\n\t\tChannels\(channels\.All\)\n\}/)
    assert.match(await read('channels/channels.go'), /c\.Channel\("chat"\)[\s\S]*c\.Channel\("orders"\)/)
    assert.match(await fs.readFile(path.join(dir, 'resources', 'mail', 'welcome.html'), 'utf8'), /\{\{ message \}\}/)
    assert.equal((await fs.readdir(path.join(dir, 'database', 'migrations'))).length, 2)

    const env = { ...process.env, GOFLAGS: '-mod=mod', GOTOOLCHAIN: 'local' }
    const vet = spawnSync(go, ['vet', './...'], { cwd: server, encoding: 'utf8', env })
    assert.equal(vet.status, 0, vet.stderr)
    const goroot = spawnSync(go, ['env', 'GOROOT'], { encoding: 'utf8', env }).stdout.trim()
    const unformatted = spawnSync(path.join(goroot, 'bin', 'gofmt'), ['-l', '.'], { cwd: server, encoding: 'utf8' })
    assert.equal(unformatted.status, 0, unformatted.stderr)
    assert.equal(unformatted.stdout.trim(), '', `not gofmt'd:\n${unformatted.stdout}`)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
