import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, exists } from '@tylix/shared'
import { goApp, pascalCase, snakeCase } from './makeRust.js'

// The make:* commands for an app with backend: "go" in tylix.config. Its
// server code is the Go module in server/: make:feature and make:api write
// server/routes/, make:job server/jobs/, make:channel server/channels/,
// make:service server/services/, make:pdf and make:export server/pdfs/ and
// server/exports/, make:mail server/mails/. Migrations stay in TypeScript
// or JavaScript: `tylix migrate` runs them for every backend.

export { goApp }

const KEYWORDS = new Set(
  'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var any bool byte error false float32 float64 int int64 nil string true uint'.split(' '),
)

// camelCase for unexported Go names, never a keyword.
export function goLocal(name) {
  const pascal = pascalCase(name)
  let ident = pascal ? pascal[0].toLowerCase() + pascal.slice(1) : '_'
  if (/^[0-9]/.test(ident)) ident = `n${ident}`
  return KEYWORDS.has(ident) ? `${ident}_` : ident
}

// PascalCase for exported Go names (a leading digit gets an "N").
export function goExported(name) {
  const pascal = pascalCase(name)
  return /^[0-9]/.test(pascal) ? `N${pascal}` : pascal
}

// A file name: snake_case, never ending in _test (go test's files) or a
// GOOS/GOARCH suffix that would build it on one platform only.
export function goFile(name) {
  let file = snakeCase(name) || 'file'
  if (/_(test|windows|linux|darwin|js|wasm|amd64|arm64|386|arm)$/.test(file)) file += '_'
  return `${file}.go`
}

// The module path in server/go.mod.
export async function goModule(serverDir) {
  const text = await fs.readFile(path.join(serverDir, 'go.mod'), 'utf8').catch(() => '')
  return /^module\s+("?)([^\s"]+)\1/m.exec(text)?.[2] ?? null
}

// Field type (make:feature) -> Go types for a row and for the input. Rows
// read booleans through db.Bool (0/1 on SQLite and MySQL); decimals and
// JSON vary by driver, so they stay any.
const GO_TYPES = {
  string: 'string',
  text: 'string',
  longText: 'string',
  email: 'string',
  uuid: 'string',
  date: 'string',
  datetime: 'string',
  timestamp: 'string',
  time: 'string',
  integer: 'int64',
  bigInteger: 'int64',
  number: 'float64',
  float: 'float64',
  boolean: 'bool',
  decimal: 'any',
  json: 'any',
}

function goType(field) {
  const type = GO_TYPES[field.type]
  if (!type) throw new Error(`Field "${field.name}" has type "${field.type}", which make:feature can't map to Go. Known types: ${Object.keys(GO_TYPES).join(', ')}.`)
  return type
}

// Struct lines, aligned the way gofmt aligns them.
function structFields(fields) {
  // An embedded field (no tag of its own: its tag is in the type column)
  // doesn't widen the type column.
  const w0 = Math.max(0, ...fields.map((f) => f[0].length))
  const w1 = Math.max(0, ...fields.filter((f) => f[2]).map((f) => f[1].length))
  return fields.map(([name, type, tag]) => `\t${name.padEnd(w0)} ${tag ? `${type.padEnd(w1)} ${tag}` : type}`.trimEnd()).join('\n')
}

// The routes file of a feature: CRUD on its table, answering as the Node
// feature controller does ({ data, meta } lists, { data } rows, 422
// { errors } for bad input, 404 { error }), so a page or dashboard works
// with either backend.
export function featureSource(blueprint, { migration }) {
  const name = goExported(blueprint.name)
  const local = goLocal(blueprint.name)
  const table = blueprint.tableName
  const base = `/api/${table}`
  const fields = blueprint.fields
  const publicActions = blueprint.options.publicActions ?? []
  const loginFor = (action) => blueprint.options.auth !== false && !publicActions.includes(action)
  const input = `${name}Input`
  const used = new Set(['ID', 'CreatedAt', 'UpdatedAt'])
  const fieldName = (f) => {
    let n = goExported(f.name) || 'Field'
    while (used.has(n)) n += '_'
    used.add(n)
    return n
  }
  const names = fields.map(fieldName)

  // Rows: a column is only known to be set when it was declared required.
  const rowFields = fields.map((f, i) => {
    let type = goType(f)
    if (type === 'bool') type = 'db.Bool'
    if (type !== 'any' && f.nullable !== false) type = `*${type}`
    return [names[i], type, `\`json:"${f.name}"\``]
  })
  // Input: every field is required unless declared nullable (as the Node
  // validator has it), and its type is checked.
  const inputFields = fields.map((f, i) => {
    const type = goType(f)
    const rules = []
    if (f.type === 'email') rules.push('email')
    if (f.nullable === true) rules.push('nullable')
    const nilable = f.nullable === true && type !== 'any'
    return [names[i], nilable ? `*${type}` : type, `\`json:"${f.name}"${rules.length ? ` validate:"${rules.join(',')}"` : ''}\``]
  })
  const fillable = fields.map((f) => f.name).join(',')

  const access = blueprint.options.auth === false
    ? 'Open to everyone.'
    : publicActions.length
      ? `Login required, except: ${publicActions.join(', ')}.`
      : 'Login required.'
  const auth = (action) => (loginFor(action) ? '.Auth()' : '')

  return `package routes

// ${name}: CRUD on the ${table} table at ${base} (written by
// \`tylix make:feature\`). The table is ${migration}, run by
// \`tylix migrate\`. ${access}
// Answers as the Node feature controller does, so pages work with either
// backend.

import (
	"strconv"

${fields.some((f) => f.type === 'boolean') ? '\t"github.com/tylixjs/tylix/go/db"\n' : ''}\t"github.com/tylixjs/tylix/go/tylix"
)

func ${local}Routes(r *tylix.Router) {
	tylix.Get(r, "${base}", ${local}Index)${auth('index')}
	tylix.PostJSON(r, "${base}", ${local}Store)${auth('store')}
	tylix.Get(r, "${base}/:id", ${local}Show)${auth('show')}
	tylix.PutJSON(r, "${base}/:id", ${local}Update)${auth('update')}
	tylix.Delete(r, "${base}/:id", ${local}Destroy)${auth('destroy')}
}

// ${name} is a row of the ${table} table.
type ${name} struct {
${structFields([['tylix.Model', `\`table:"${table}" fillable:"${fillable}"\``, ''], ['ID', 'int64', '`json:"id"`'], ...rowFields, ['CreatedAt', '*string', '`json:"created_at"`'], ['UpdatedAt', '*string', '`json:"updated_at"`']])}
}

// ${input} is what a client sends to create or update one. Fields that
// aren't pointers are required; anything not listed here is dropped. A
// request that breaks the rules gets 422 before the handler runs.
type ${input} struct {
${inputFields.length ? structFields(inputFields) : '\t// No fields yet: add them here and to the migration.'}
}

// ${name}One is a single row: { data }.
type ${name}One struct {
	Data *${name} \`json:"data"\`
}

func ${local}NotFound() error { return tylix.Abort(404, "${name} not found") }

func ${local}ID(c *tylix.Ctx) (int64, error) {
	id, err := c.ParamInt64("id")
	if err != nil {
		return 0, ${local}NotFound()
	}
	return id, nil
}

// ?page=1&limit=20 (limit at most 100).
func ${local}Index(c *tylix.Ctx) (tylix.Page[${name}], error) {
	page, err := strconv.ParseInt(c.Query("page"), 10, 64)
	if err != nil {
		page = 1
	}
	limit, err := strconv.ParseInt(c.Query("limit"), 10, 64)
	if err != nil {
		limit = 20
	}
	return tylix.Query[${name}](c).Latest().Paginate(c.Context(), page, limit)
}

func ${local}Show(c *tylix.Ctx) (${name}One, error) {
	id, err := ${local}ID(c)
	if err != nil {
		return ${name}One{}, err
	}
	row, err := tylix.Find[${name}](c, id)
	if err != nil {
		return ${name}One{}, err
	}
	if row == nil {
		return ${name}One{}, ${local}NotFound()
	}
	return ${name}One{Data: row}, nil
}

func ${local}Store(c *tylix.Ctx, in ${input}) (${name}One, error) {
	row, err := tylix.Create[${name}](c, in)
	if err != nil {
		return ${name}One{}, err
	}
	c.Status(201)
	return ${name}One{Data: row}, nil
}

func ${local}Update(c *tylix.Ctx, in ${input}) (${name}One, error) {
	id, err := ${local}ID(c)
	if err != nil {
		return ${name}One{}, err
	}
	row, err := tylix.Update[${name}](c, id, in)
	if err != nil {
		return ${name}One{}, err
	}
	if row == nil {
		return ${name}One{}, ${local}NotFound()
	}
	return ${name}One{Data: row}, nil
}

func ${local}Destroy(c *tylix.Ctx) (*tylix.Reply, error) {
	id, err := ${local}ID(c)
	if err != nil {
		return nil, err
	}
	if _, err := tylix.Destroy[${name}](c, id); err != nil {
		return nil, err
	}
	return tylix.NoContent(), nil
}
`
}

// A make:api route: one handler, logged in unless public.
export function apiSource({ name, method, route, isPublic, params }) {
  const hasBody = ['post', 'put', 'patch'].includes(method)
  const type = goExported(name)
  const local = goLocal(name)
  const response = `${type}Response`
  const input = `${type}Input`
  const register = hasBody
    ? `tylix.${method[0].toUpperCase()}${method.slice(1)}JSON(r, "${route}", ${local})`
    : `tylix.${method === 'delete' ? 'Delete' : 'Get'}(r, "${route}", ${local})`
  const reads = params.map((p) => `\t${goLocal(p)} := c.Param("${p}")`)
  const unused = params.map(goLocal)
  if (hasBody) unused.push('in')
  if (!isPublic) {
    reads.unshift('\tuser := c.User() // the caller: user.UserID, user.Email, ...')
    unused.unshift('user')
  }

  return `package routes

// ${method.toUpperCase()} ${route} (written by \`tylix make:api\`). ${isPublic ? 'Open to everyone.' : 'Login required.'}

import "github.com/tylixjs/tylix/go/tylix"

func ${local}Routes(r *tylix.Router) {
	${register}${isPublic ? '' : '.Auth()'}
}

// ${response} is what the route answers. Its fields become the typed
// client's (app/types/api.d.ts), so a page calling useApi("${route}")
// knows them.
type ${response} struct {
	OK bool \`json:"ok"\`
}
${hasBody ? `
// ${input} is the body. Fields that aren't pointers are required, and
// validate tags add rules (\`validate:"email"\`, \`max_length=200\`, ...):
// a request that breaks them gets 422 before the handler runs.
type ${input} struct {
	// Name string \`json:"name" validate:"max_length=100"\`
}
` : ''}
func ${local}(c *tylix.Ctx${hasBody ? `, in ${input}` : ''}) (${response}, error) {
	// TODO: implement. c.DB() is the database.
${reads.join('\n')}${reads.length ? '\n' : ''}${unused.length ? `\t_ = ${unused.length === 1 ? unused[0] : `[]any{${unused.join(', ')}}`}\n` : ''}\treturn ${response}{OK: true}, nil
}
`
}

export function serviceSource(name) {
  const type = `${goExported(name)}Service`
  return `// Package services holds logic that more than one route or job needs.
package services

// ${type} (written by \`tylix make:service\`). Use it from a route or a job:
//
//	import "<module>/services"
//	service := services.New${type}()
type ${type} struct{}

// New${type} makes one.
func New${type}() *${type} {
	return &${type}{}
}
`
}

// A make:job job: a func(*tylix.Job) error registered by name in jobs.All.
export function jobSource(name) {
  return `package jobs

import "github.com/tylixjs/tylix/go/tylix"

// ${name} (written by \`tylix make:job\`) runs in the background, outside
// any request, under \`tylix queue:work\`. Queue it from a route:
//
//	c.Dispatch("${name}", tylix.Map{"id": 7})
//
// An error retries it (QUEUE_TRIES, default 3), then marks it failed with
// the error on its row in the jobs table (\`tylix queue:failed\`);
// queue.Permanent(err) fails it at once.
func ${name}(job *tylix.Job) error {
	var payload struct {
		ID any \`json:"id"\`
	}
	if err := job.Bind(&payload); err != nil {
		return err
	}
	// job.DB(), job.Mail(), job.Cache(), job.Documents(): the app's.
	return nil
}
`
}

export const JOBS_FILE = `// Package jobs holds the app's background jobs: work that shouldn't make a
// request wait (emails, exports, webhooks). \`tylix queue:work\` runs them.
// \`tylix make:job SendInvoice\` adds one here.
package jobs

import "github.com/tylixjs/tylix/go/tylix"

// All registers every job.
func All(q *tylix.Jobs) {
}
`

export const CHANNELS_FILE = `// Package channels holds the app's WebSocket channels: \`tylix
// channels:work\` serves them on CHANNELS_PORT (6001), and pages join one
// with useChannel("name"). Send to everyone on a channel from a route or a
// job with c.Broadcast("name", data). \`tylix make:channel <name>\` adds one
// here.
package channels

import "github.com/tylixjs/tylix/go/channels"

// All registers every channel.
func All(c *channels.Channels) {
}
`

// What make:channel adds to channels.All: like Node's default channel, what
// a client sends goes to everyone on it.
export function channelLines(name) {
  return [
    `\tc.Channel("${name}").`,
    '\t\tOnConnect(func(cl *channels.Client, s *channels.Server) {}).',
    '\t\tOnDisconnect(func(cl *channels.Client, s *channels.Server) {}).',
    '\t\tRelay() // what a client sends goes to everyone on the channel',
  ]
}

export function pdfSource(name) {
  const fn = goExported(name)
  return `// Package pdfs holds the app's PDF documents.
package pdfs

import "github.com/tylixjs/tylix/go/documents"

// ${fn}Item is one line of the table.
type ${fn}Item struct {
	Name     string  \`json:"name"\`
	Quantity int64   \`json:"quantity"\`
	Price    float64 \`json:"price"\`
}

// ${fn} (written by \`tylix make:pdf\`) is the description @tylix/pdf
// renders. In a route:
//
//	return c.Download(pdfs.${fn}(items), "${snakeCase(name)}.pdf")
//
// As a mail attachment: att, err := c.Attachment(pdfs.${fn}(items), "${snakeCase(name)}.pdf")
func ${fn}(items []${fn}Item) *documents.PDF {
	return documents.NewPDF().Title("${name}").PageNumbers().
		H1("${name}").
		Table(documents.Table(items).
			Add(documents.Column("Item", "name").Width("*")).
			Col("Qty", "quantity").
			ColFmt("Price", "price", documents.Currency).
			Zebra())
}
`
}

export function exportSource(name) {
  const fn = goExported(name)
  return `// Package exports holds the app's Excel exports.
package exports

import "github.com/tylixjs/tylix/go/documents"

// ${fn} (written by \`tylix make:export\`) is the workbook @tylix/excel
// renders, from rows such as c.DB().Table("${snakeCase(name)}").Get(...)
// returns. In a route:
//
//	return c.Download(exports.${fn}(rows), "${snakeCase(name)}.xlsx")
func ${fn}(rows any) *documents.Workbook {
	return documents.NewWorkbook().Title("${name}").Sheet(
		documents.NewSheet("${name}").
			Col("ID", "id").
			Col("Name", "name").
			Add(documents.Column("Created", "created_at").Format(documents.Date)).
			Rows(rows))
}
`
}

export function mailSource(name, view) {
  const fn = goExported(name)
  return `// Package mails holds the app's emails.
package mails

import "github.com/tylixjs/tylix/go/mail"

// ${fn} (written by \`tylix make:mail\`) is the email with the view
// resources/mail/${view}.html (and ${view}.txt for the text part when there
// is one). Send it from a route or a job:
//
//	_, err := c.Mail().Send(c.Context(), mails.${fn}(user.Email, map[string]any{"message": "..."}))
func ${fn}(to string, data map[string]any) mail.Message {
	return mail.Message{
		To:      []string{to},
		Subject: "${name}",
		View:    "${view}",
		Data:    data,
	}
}
`
}

// Inserts lines before the closing brace of `func <fn>(<param>) {`.
// Returns null when the function isn't the starter's shape (its closing
// brace alone on a line).
export function insertIntoFunc(source, header, newLines) {
  const lines = source.split('\n')
  const start = lines.findIndex((l) => header.test(l))
  if (start === -1) return null
  const end = lines.findIndex((l, i) => i > start && l === '}')
  if (end === -1) return null
  lines.splice(end, 0, ...newLines)
  return lines.join('\n')
}

// Adds `<call>(r)` to routes.All.
export function registerRoute(source, call) {
  if (new RegExp(`^\\s*${call}\\(r\\)\\s*$`, 'm').test(source)) return source
  return insertIntoFunc(source, /^func All\s*\(\s*r\s+\*tylix\.Router\s*\)\s*\{\s*$/, [`\t${call}(r)`])
}

// Adds `q.Job("<Name>", <Name>)` to jobs.All.
export function registerJob(source, name) {
  if (source.includes(`q.Job("${name}"`)) return source
  return insertIntoFunc(source, /^func All\s*\(\s*q\s+\*tylix\.Jobs\s*\)\s*\{\s*$/, [`\tq.Job("${name}", ${name})`])
}

// Adds the channel to channels.All.
export function registerChannel(source, name) {
  if (source.includes(`c.Channel("${name}")`)) return source
  return insertIntoFunc(source, /^func All\s*\(\s*c\s+\*channels\.Channels\s*\)\s*\{\s*$/, channelLines(name))
}

// Adds `.<Method>(<pkg>.All)` at the end of the App chain newApp returns
// (the starter's shape since step G6). Null when there's no such newApp.
function appendToNewApp(source, call) {
  const lines = source.split('\n')
  const start = lines.findIndex((l) => /^func newApp\(\)\s*\*tylix\.App\s*\{\s*$/.test(l))
  if (start === -1) return null
  const end = lines.findIndex((l, i) => i > start && l === '}')
  let last = end - 1
  while (last > start && (lines[last].trim() === '' || lines[last].trim().startsWith('//'))) last--
  if (last <= start || lines[last].trimEnd().endsWith('.') || !/\)\s*$/.test(lines[last])) return null
  const indent = /^\s*/.exec(lines[last])[0]
  lines[last] = `${lines[last].trimEnd()}.`
  lines.splice(last + 1, 0, `${indent}${call}`)
  return lines.join('\n')
}

// Adds `import "<module>/<pkg>"` and `.<Method>(<pkg>.All)` to the App
// chain in main.go: at the end of newApp's, or before `Run()` in apps
// made before step G6. Null when main.go isn't the starter's shape.
export function registerMain(source, modulePath, pkg, method) {
  const importPath = `"${modulePath}/${pkg}"`
  let out = source
  if (!new RegExp(`\\b${method}\\(\\s*${pkg}\\.All\\s*\\)`).test(out)) {
    const own = [...out.matchAll(/^([ \t]*)Run\(\)[ \t]*$/gm)]
    const inline = [...out.matchAll(/\.Run\(\)/g)]
    const inNewApp = appendToNewApp(out, `${method}(${pkg}.All)`)
    if (inNewApp !== null) {
      out = inNewApp
    } else if (own.length === 1) {
      const [line, indent] = own[0]
      out = `${out.slice(0, own[0].index)}${indent}${method}(${pkg}.All).\n${line}${out.slice(own[0].index + line.length)}`
    } else if (inline.length === 1) {
      out = out.replace('.Run()', `.${method}(${pkg}.All).Run()`)
    } else {
      return null
    }
  }
  if (!out.includes(importPath)) {
    const lines = out.split('\n')
    const start = lines.findIndex((l) => /^import \($/.test(l))
    if (start === -1) return null
    const end = lines.findIndex((l, i) => i > start && l === ')')
    const local = lines
      .map((l, i) => (i > start && i < end && l.trim().startsWith(`"${modulePath}/`) ? i : -1))
      .filter((i) => i !== -1)
    if (local.length) {
      const after = local.filter((i) => lines[i].trim() < importPath).pop()
      lines.splice(after === undefined ? local[0] : after + 1, 0, `\t${importPath}`)
    } else {
      lines.splice(start + 1, 0, `\t${importPath}`, '')
    }
    out = lines.join('\n')
  }
  return out
}

// "get /api/posts" -> the .go file in routes/ that already registers that
// method and path. Two routes on one method and path stop the binary at
// startup.
async function routeTaken(routesDir, method, route) {
  const shape = (p) => p.replace(/:[^/]+/g, ':param')
  const wanted = `${method} ${shape(route)}`
  const files = await fs.readdir(routesDir).catch(() => [])
  for (const file of files.filter((f) => f.endsWith('.go'))) {
    const text = await fs.readFile(path.join(routesDir, file), 'utf8')
    for (const m of text.matchAll(/tylix\.(Get|Post|Put|Patch|Delete)(?:JSON)?\(\s*\w+\s*,\s*"([^"]+)"/g)) {
      if (`${m[1].toLowerCase()} ${shape(m[2])}` === wanted) return file
    }
  }
  return null
}

// The file in dir that already declares a top-level name, or null. Go
// packages share one namespace across their files.
async function nameTaken(dir, names) {
  const files = await fs.readdir(dir).catch(() => [])
  for (const file of files.filter((f) => f.endsWith('.go'))) {
    const text = await fs.readFile(path.join(dir, file), 'utf8')
    for (const name of names) {
      if (new RegExp(`^(func|type|var|const)\\s+${name}\\b`, 'm').test(text)) return { file, name }
    }
  }
  return null
}

const rel = (baseDir, p) => path.relative(baseDir, p)

async function writeNewFile(baseDir, file, source) {
  if (await exists(file)) throw new Error(`${rel(baseDir, file)} already exists. Pick another name, or delete it first.`)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, source)
}

// Writes a route file and registers its <local>Routes in routes.All.
async function writeRoutes(baseDir, server, fileName, local, names, source) {
  const routesDir = path.join(server, 'routes')
  const taken = await nameTaken(routesDir, names)
  if (taken) throw new Error(`${rel(baseDir, path.join(routesDir, taken.file))} already declares ${taken.name}. Pick another name.`)
  const file = path.join(routesDir, fileName)
  await writeNewFile(baseDir, file, source)
  const allFile = path.join(routesDir, 'routes.go')
  const current = await fs.readFile(allFile, 'utf8').catch(() => null)
  const updated = current === null ? null : registerRoute(current, `${local}Routes`)
  if (updated !== null && updated !== current) await fs.writeFile(allFile, updated)
  return { file, registered: updated !== null, allFile, call: `${local}Routes(r)` }
}

function printRouteRegistration(baseDir, { registered, allFile, call }) {
  if (registered) return
  console.log(`⚠ Couldn't add it to ${rel(baseDir, allFile)} (not the starter's shape). Add to func All:`)
  console.log(`    ${call}\n`)
}

// Wires a package into main.go, saying what to add when it can't.
async function wireMain(baseDir, server, pkg, method) {
  const mainFile = path.join(server, 'main.go')
  const main = await fs.readFile(mainFile, 'utf8').catch(() => null)
  const modulePath = await goModule(server)
  const updated = main === null || !modulePath ? null : registerMain(main, modulePath, pkg, method)
  if (updated !== null && updated !== main) await fs.writeFile(mainFile, updated)
  if (updated === null) console.log(`⚠ Add import "${modulePath ?? '<module>'}/${pkg}" and .${method}(${pkg}.All) to the App in ${rel(baseDir, mainFile)}.\n`)
}

export async function makeGoFeature(blueprint, { baseDir, server, dashboard }) {
  const { MigrationGenerator, DashboardGenerator } = await import('@tylix/generator')
  const language = await detectLanguage(baseDir)
  const routesDir = path.join(server, 'routes')
  for (const [method, route] of [['get', `/api/${blueprint.tableName}`], ['get', `/api/${blueprint.tableName}/:id`]]) {
    const taken = await routeTaken(routesDir, method, route)
    if (taken) throw new Error(`${method.toUpperCase()} ${route} is already in ${rel(baseDir, path.join(routesDir, taken))}. Pick another name.`)
  }
  // Fails on an unknown field type before anything is written.
  const source = (migration) => featureSource(blueprint, { migration })
  source('')
  const name = goExported(blueprint.name)
  const local = goLocal(blueprint.name)
  const taken = await nameTaken(routesDir, [name, `${name}Input`, `${name}One`, `${local}Routes`, `${local}Index`])
  if (taken) throw new Error(`${rel(baseDir, path.join(routesDir, taken.file))} already declares ${taken.name}. Pick another name.`)
  const file = path.join(routesDir, goFile(blueprint.tableName))
  if (await exists(file)) throw new Error(`${rel(baseDir, file)} already exists. Pick another name, or delete it first.`)

  const migration = await new MigrationGenerator().generate(blueprint, path.join(baseDir, 'database', 'migrations'), language)
  const written = await writeRoutes(baseDir, server, goFile(blueprint.tableName), local, [], source(rel(baseDir, migration)))

  console.log(`\n✔ Feature "${blueprint.name}" created (Go API):\n`)
  console.log(`  Routes:     ${rel(baseDir, written.file)}`)
  console.log(`  Migration:  ${rel(baseDir, migration)}`)
  if (dashboard) {
    const page = await new DashboardGenerator().generate(blueprint, baseDir)
    console.log(`  Dashboard:  ${rel(baseDir, page)}`)
  }
  const publicActions = blueprint.options.publicActions ?? []
  const access = blueprint.options.auth === false
    ? 'public (no login required)'
    : publicActions.length ? `login required, except: ${publicActions.join(', ')}` : 'login required'
  console.log(`\n  Access:     ${access}`)
  console.log(`  Next:       tylix migrate (tylix dev rebuilds the API on save)\n`)
  printRouteRegistration(baseDir, written)
}

export async function makeGoApi({ name, method, route, isPublic, params }, { baseDir, server }) {
  const taken = await routeTaken(path.join(server, 'routes'), method, route)
  if (taken) {
    throw new Error(`${method.toUpperCase()} ${route} is already in ${rel(baseDir, path.join(server, 'routes', taken))}: two routes on one method and path stop the server. Pick another name or --path.`)
  }
  const type = goExported(name)
  const local = goLocal(name)
  const written = await writeRoutes(baseDir, server, goFile(name), local, [local, `${local}Routes`, `${type}Response`, `${type}Input`], apiSource({ name, method, route, isPublic, params }))
  console.log(`\n✔ Created: ${rel(baseDir, written.file)} (Go API)`)
  console.log(`  ${method.toUpperCase()} ${route}  ${isPublic ? '(public)' : '(login required)'}`)
  printRouteRegistration(baseDir, written)
}

export async function makeGoService(name, { baseDir, server }) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name ?? '')) {
    throw new Error(`"${name}" is not a valid service name. Use letters and digits, e.g. Billing.`)
  }
  const dir = path.join(server, 'services')
  const type = `${goExported(name)}Service`
  const taken = await nameTaken(dir, [type, `New${type}`])
  if (taken) throw new Error(`${rel(baseDir, path.join(dir, taken.file))} already declares ${taken.name}.`)
  const file = path.join(dir, goFile(name))
  await writeNewFile(baseDir, file, serviceSource(name))
  console.log(`\n✔ Service created: ${rel(baseDir, file)} (Go)`)
  console.log(`  Use it:  services.New${type}()   (import "${(await goModule(server)) ?? '<module>'}/services")\n`)
}

export async function makeGoJob(name, { baseDir, server }) {
  if (!/^[A-Z][A-Za-z0-9]*$/.test(name ?? '')) {
    throw new Error(`"${name}" is not a valid job name. Use PascalCase letters and digits, e.g. SendInvoice.`)
  }
  const dir = path.join(server, 'jobs')
  const taken = await nameTaken(dir, [name])
  if (taken) throw new Error(`${rel(baseDir, path.join(dir, taken.file))} already declares ${name}.`)
  const file = path.join(dir, goFile(name))
  const allFile = path.join(dir, 'jobs.go')
  const current = await fs.readFile(allFile, 'utf8').catch(() => null)
  const updated = registerJob(current ?? JOBS_FILE, name)
  await writeNewFile(baseDir, file, jobSource(name))
  if (updated !== null && updated !== current) await fs.writeFile(allFile, updated)
  // An app from before G5 has no jobs package: wire it into main.go.
  if (current === null) await wireMain(baseDir, server, 'jobs', 'Jobs')

  console.log(`\n✔ Job created: ${rel(baseDir, file)} (Go)`)
  console.log(`  Queue it:  c.Dispatch("${name}", tylix.Map{ ... })`)
  console.log(`  Run jobs:  tylix queue:work\n`)
  if (updated === null) console.log(`⚠ Add to func All in ${rel(baseDir, allFile)}: q.Job("${name}", ${name})\n`)
}

// The server side of make:channel; the demo page is written by makeChannel.
export const validChannelName = (name) => /^[a-z0-9][a-z0-9_.:-]*$/.test(name)

export async function makeGoChannel(channelName, { baseDir, server }) {
  if (!validChannelName(channelName)) {
    throw new Error(`"${channelName}" is not a valid channel name. Use letters, digits, "-", "_", "." and ":", e.g. chat.`)
  }
  const dir = path.join(server, 'channels')
  const file = path.join(dir, 'channels.go')
  const current = await fs.readFile(file, 'utf8').catch(() => null)
  if (current?.includes(`c.Channel("${channelName}")`)) {
    console.log(`— Channel "${channelName}" already registered in ${rel(baseDir, file)}, skipped`)
    return
  }
  const updated = registerChannel(current ?? CHANNELS_FILE, channelName)
  if (updated === null) {
    console.log(`\nHeads up: ${rel(baseDir, file)} isn't the starter's shape and wasn't modified. Add to func All:\n\n${channelLines(channelName).join('\n')}\n`)
    return
  }
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, updated)
  console.log(`✔ ${rel(baseDir, file)}: "${channelName}" channel registered`)
  if (current === null) await wireMain(baseDir, server, 'channels', 'Channels')
}

export async function makeGoPdf(name, { baseDir, server }) {
  const dir = path.join(server, 'pdfs')
  const taken = await nameTaken(dir, [goExported(name), `${goExported(name)}Item`])
  if (taken) throw new Error(`${rel(baseDir, path.join(dir, taken.file))} already declares ${taken.name}.`)
  const file = path.join(dir, goFile(name))
  await writeNewFile(baseDir, file, pdfSource(name))
  console.log(`\n✔ PDF created: ${rel(baseDir, file)} (Go)`)
  console.log(`  In a route:  return c.Download(pdfs.${goExported(name)}(items), "${snakeCase(name)}.pdf")\n`)
}

export async function makeGoExport(name, { baseDir, server }) {
  const dir = path.join(server, 'exports')
  const taken = await nameTaken(dir, [goExported(name)])
  if (taken) throw new Error(`${rel(baseDir, path.join(dir, taken.file))} already declares ${taken.name}.`)
  const file = path.join(dir, goFile(name))
  await writeNewFile(baseDir, file, exportSource(name))
  console.log(`\n✔ Export created: ${rel(baseDir, file)} (Go)`)
  console.log(`  In a route:  return c.Download(exports.${goExported(name)}(rows), "${snakeCase(name)}.xlsx")\n`)
}

// make:mail: the view every backend reads, and a Go function that makes
// the message.
export async function makeGoMail(name, { baseDir, server }) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name ?? '')) {
    throw new Error(`"${name}" is not a valid mail name. Use letters and digits, e.g. Welcome.`)
  }
  const view = name.charAt(0).toLowerCase() + name.slice(1)
  const viewPath = path.join(baseDir, 'resources', 'mail', `${view}.html`)
  const dir = path.join(server, 'mails')
  const file = path.join(dir, goFile(name))
  const taken = await nameTaken(dir, [goExported(name)])
  if (taken) throw new Error(`${rel(baseDir, path.join(dir, taken.file))} already declares ${taken.name}.`)
  if (await exists(file)) throw new Error(`${rel(baseDir, file)} already exists.`)
  const viewExists = await exists(viewPath)
  if (!viewExists) {
    await fs.mkdir(path.dirname(viewPath), { recursive: true })
    await fs.writeFile(viewPath, `<h1>${name}</h1>\n<p>{{ message }}</p>\n`)
  }
  await writeNewFile(baseDir, file, mailSource(name, view))
  console.log(`\n✔ Mail created (Go):`)
  console.log(`  Message:  ${rel(baseDir, file)}`)
  console.log(`  View:     ${rel(baseDir, viewPath)}${viewExists ? ' (already there, kept)' : ''}`)
  console.log(`  Send it:  _, err := c.Mail().Send(c.Context(), mails.${goExported(name)}(email, map[string]any{"message": "..."}))\n`)
}
