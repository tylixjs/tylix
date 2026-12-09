import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, exists, loadConfig } from '@tylix/shared'
import go from '../server/backends/go.js'
import rust, { rustDir } from '../server/backends/rust.js'

// The make:* commands for an app with backend: "rust" in tylix.config.
// Its server code is the Cargo crate in server/ (backend/ in apps from
// 2.2.0), so make:feature, make:api, make:service and make:job write Rust
// there. Only migrations stay in TypeScript or JavaScript: `tylix migrate`
// runs them for both backends.

// The crate's folder when this is a Rust app, else null.
export async function rustCrate(baseDir) {
  if (!rust.present(baseDir)) return null
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  if (config.backend !== 'rust') return null
  return path.join(baseDir, rustDir(baseDir))
}

// Commands that only write Node code (app/controllers, app/validators,
// app/models, app/Features, ...). Each says what to do instead in a Rust
// app.
export const NODE_API_COMMANDS = {
  'make:controller': 'Routes and their handlers are Rust: run "tylix make:api <name>" or "tylix make:feature <Name> field:type ...", which write server/src/routes/.',
  'make:validator': 'Validate in Rust: a #[derive(Deserialize, Validate)] struct taken as Valid<T> by the route answers 422 with the same errors as the Node validators. "tylix make:feature" writes one.',
  'make:observer': 'Model observers run only for writes made by Node code, and the API writes from Rust. Put the work in the route (or queue a job: "tylix make:job <Name>") instead.',
  'make:model': 'Models are Rust structs: #[derive(Model, Serialize, Deserialize)] with #[model(table = "...")]. "tylix make:feature <Name> field:type ..." writes one with its migration and routes; "tylix make:migration <name>" makes just the table.',
  'make:trait': 'Traits add behaviour to Node ORM models, which a Rust app doesn\'t use. Share code between routes with "tylix make:service <Name>".',
  'field:add': 'Run "tylix make:migration <name>" for the column, then add the field to the structs in server/src/routes/.',
  'field:remove': 'Run "tylix make:migration <name>" to drop the column, then remove the field from the structs in server/src/routes/.',
  'remove:feature': 'Delete server/src/routes/<name>.rs and its line in server/src/routes/mod.rs, then add a migration that drops the table.',
}

// Stops a Node-API-only command in a Rust app, with what to do instead.
export async function refuseInRustApp(command, baseDir = process.cwd()) {
  const hint = NODE_API_COMMANDS[command]
  if (!hint) return
  const crate = await rustCrate(baseDir)
  if (!crate) return
  throw new Error(`${command} writes Node code, which this app doesn't run: its server code is Rust (${path.relative(baseDir, crate)}/). ${hint}`)
}

// server/ when this is a Go app (backend: "go"), else null.
export async function goApp(baseDir) {
  if (!go.present(baseDir)) return null
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  if (config.backend !== 'go') return null
  return path.join(baseDir, go.dir(baseDir))
}

// Commands that only write Node code, in a Go app: what to do instead.
// make:feature, make:api, make:service, make:job, make:channel, make:mail,
// make:pdf, make:export and make:permissions write Go there (makeGo.js).
export const GO_NODE_API_COMMANDS = {
  'make:controller': 'Routes and their handlers are Go: run "tylix make:api <name>" or "tylix make:feature <Name> field:type ...", which write server/routes/.',
  'make:validator': 'Validate in Go: the struct a PostJSON/PutJSON route takes is checked by its validate tags (`validate:"email,max_length=200"`) and answers 422 with the same errors as the Node validators. "tylix make:feature" writes one.',
  'make:observer': 'Model observers run only for writes made by Node code, and the API writes from Go. Put the work in the route (or queue a job: "tylix make:job <Name>") instead.',
  'make:model': 'Models are Go structs embedding tylix.Model (`table:"..." fillable:"..."`). "tylix make:feature <Name> field:type ..." writes one with its migration and routes; "tylix make:migration <name>" makes just the table.',
  'make:trait': 'Traits add behaviour to Node ORM models, which a Go app doesn\'t use. Share code between routes with "tylix make:service <Name>".',
  'field:add': 'Run "tylix make:migration <name>" for the column, then add the field to the structs in server/routes/.',
  'field:remove': 'Run "tylix make:migration <name>" to drop the column, then remove the field from the structs in server/routes/.',
  'remove:feature': 'Delete server/routes/<name>.go and its line in func All of server/routes/routes.go, then add a migration that drops the table.',
}

export async function refuseInGoApp(command, baseDir = process.cwd()) {
  const hint = GO_NODE_API_COMMANDS[command]
  if (!hint) return
  const server = await goApp(baseDir)
  if (!server) return
  throw new Error(`${command} writes Node code, which this app doesn't run: its server code is Go (${path.relative(baseDir, server)}/). ${hint}`)
}

const KEYWORDS = new Set(
  'as async await break const continue crate dyn else enum extern false fn for gen if impl in let loop match mod move mut pub ref return self Self static struct super trait true try type unsafe use where while abstract become box do final macro override priv typeof unsized virtual yield'.split(' '),
)

export function snakeCase(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
}

export function pascalCase(name) {
  return snakeCase(name)
    .split('_')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('')
}

// A Rust identifier for a name: snake_case, never a keyword, never
// starting with a digit.
export function rustIdent(name) {
  let ident = snakeCase(name)
  if (/^[0-9]/.test(ident)) ident = `_${ident}`
  return KEYWORDS.has(ident) ? `${ident}_` : ident
}

// Field type (make:feature) -> Rust type. Booleans come back from SQLite
// and MySQL as 0/1 and are read through db_bool; decimals and JSON vary by
// driver, so they stay JSON values.
const RUST_TYPES = {
  string: 'String',
  text: 'String',
  longText: 'String',
  email: 'String',
  uuid: 'String',
  date: 'String',
  datetime: 'String',
  timestamp: 'String',
  time: 'String',
  integer: 'i64',
  bigInteger: 'i64',
  number: 'f64',
  float: 'f64',
  boolean: 'bool',
  decimal: 'Value',
  json: 'Value',
}

function rustType(field) {
  const type = RUST_TYPES[field.type]
  if (!type) throw new Error(`Field "${field.name}" has type "${field.type}", which make:feature can't map to Rust. Known types: ${Object.keys(RUST_TYPES).join(', ')}.`)
  return type
}

// A struct field: its Rust name, plus a serde rename when the column name
// isn't a valid snake_case identifier.
function fieldLine(field, type, extraSerde = []) {
  const ident = rustIdent(field.name)
  const serde = [...extraSerde]
  if (ident !== field.name) serde.unshift(`rename = "${field.name}"`)
  const lines = []
  if (serde.length) lines.push(`    #[serde(${serde.join(', ')})]`)
  lines.push(`    pub ${ident}: ${type},`)
  return lines
}

// The routes file of a feature: CRUD on its table, answering as the Node
// feature controller does ({ data, meta } lists, { data } rows, 422
// { errors } for bad input, 404 { error }), so a page or dashboard works
// with either backend.
export function featureSource(blueprint, { migration }) {
  const name = blueprint.name
  const table = blueprint.tableName
  const base = `/api/${table}`
  const fields = blueprint.fields
  const publicActions = blueprint.options.publicActions ?? []
  const loginFor = (action) => blueprint.options.auth !== false && !publicActions.includes(action)
  const anyBool = fields.some((f) => f.type === 'boolean')
  const input = `${name}Input`

  // Rows: a column is only known to be set when it was declared required.
  const rowFields = fields.flatMap((f) => {
    const type = rustType(f)
    if (type === 'bool') return fieldLine(f, 'Option<bool>', ['default', 'deserialize_with = "db_bool"'])
    return fieldLine(f, f.nullable === false || type === 'Value' ? type : `Option<${type}>`)
  })
  // Input: every field is required unless declared nullable (as the Node
  // validator has it), and its type is checked.
  const inputFields = fields.flatMap((f) => {
    const type = rustType(f)
    const lines = fieldLine(f, f.nullable === true ? `Option<${type}>` : type)
    if (f.type === 'email') lines.unshift('    #[validate(email)]')
    return lines
  })

  const access = blueprint.options.auth === false
    ? 'Open to everyone.'
    : publicActions.length
      ? `Login required, except: ${publicActions.join(', ')}.`
      : 'Login required.'
  const user = (action) => (loginFor(action) ? ', _user: AuthUser' : '')

  return `//! ${name}: CRUD on the ${table} table at ${base} (written by
//! \`tylix make:feature\`). The table is ${migration}, run by
//! \`tylix migrate\`. ${access}
//! Answers as the Node feature controller does, so pages work with
//! either backend.

use tylix::prelude::*;

pub fn routes(r: &mut Router) {
    r.get("${base}", index);
    r.post("${base}", store);
    r.get("${base}/:id", show);
    r.put("${base}/:id", update);
    r.delete("${base}/:id", destroy);
}

/// A row of the ${table} table.
#[derive(Model, Serialize, Deserialize, Api)]
#[model(table = "${table}")]
pub struct ${name} {
    pub id: i64,
${rowFields.join('\n')}${rowFields.length ? '\n' : ''}    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

/// What a client sends to create or update one. Fields that aren't
/// Options are required; anything not listed here is dropped.
#[derive(Deserialize, Serialize, Validate, Api)]
pub struct ${input} {
${inputFields.join('\n')}${inputFields.length ? '' : '    // No fields yet: add them here and to the migration.'}
}

#[derive(Serialize, Api)]
pub struct One {
    data: ${name},
}

#[derive(Serialize, Api)]
pub struct List {
    data: Vec<${name}>,
    meta: ListMeta,
}

#[derive(Serialize, Api)]
pub struct ListMeta {
    page: u64,
    limit: u64,
    total: u64,
    #[serde(rename = "totalPages")]
    total_pages: u64,
}

#[derive(Deserialize)]
pub struct Paging {
    page: Option<u64>,
    limit: Option<u64>,
}

fn not_found() -> Error {
    Error::json(404, json!({ "error": "${name} not found" }))
}

// ?page=1&limit=20 (limit at most 100).
async fn index(ctx: Ctx${user('index')}, Query(paging): Query<Paging>) -> Result<Json<List>, Error> {
    let page = ${name}::query(ctx.db()?)
        .latest()
        .paginate(paging.page.unwrap_or(1), paging.limit.unwrap_or(20))
        .await?;
    Ok(Json(List {
        data: page.data,
        meta: ListMeta {
            page: page.meta.page,
            limit: page.meta.limit,
            total: page.meta.total,
            total_pages: page.meta.total_pages,
        },
    }))
}

async fn show(ctx: Ctx${user('show')}, Path(id): Path<i64>) -> Result<Json<One>, Error> {
    let row = ${name}::find(ctx.db()?, id).await?.ok_or_else(not_found)?;
    Ok(Json(One { data: row }))
}

async fn store(ctx: Ctx${user('store')}, Valid(input): Valid<${input}>) -> Result<(StatusCode, Json<One>), Error> {
    let row = ${name}::create(ctx.db()?, input).await?;
    Ok((StatusCode::CREATED, Json(One { data: row })))
}

async fn update(ctx: Ctx${user('update')}, Path(id): Path<i64>, Valid(input): Valid<${input}>) -> Result<Json<One>, Error> {
    let db = ctx.db()?;
    let row = ${name}::find(db, id).await?.ok_or_else(not_found)?;
    Ok(Json(One { data: row.update(db, input).await? }))
}

async fn destroy(ctx: Ctx${user('destroy')}, Path(id): Path<i64>) -> Result<StatusCode, Error> {
    let db = ctx.db()?;
    if let Some(row) = ${name}::find(db, id).await? {
        row.delete(db).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}
${anyBool ? `
// SQLite and MySQL store booleans as 0/1.
fn db_bool<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    Ok(match Option::<Value>::deserialize(d)? {
        Some(Value::Bool(b)) => Some(b),
        Some(Value::Number(n)) => Some(n.as_f64() != Some(0.0)),
        Some(Value::String(s)) => Some(s == "1" || s == "true"),
        _ => None,
    })
}
` : ''}`
}

// A make:api route: one handler, logged in unless public.
export function apiSource({ name, method, route, isPublic, params }) {
  const hasBody = ['post', 'put'].includes(method)
  const response = `${pascalCase(name)}Response`
  const args = ['ctx: Ctx']
  if (!isPublic) args.push('user: AuthUser')
  if (params.length === 1) args.push(`Path(${rustIdent(params[0])}): Path<String>`)
  else if (params.length > 1) args.push(`Path((${params.map(rustIdent).join(', ')})): Path<(${params.map(() => 'String').join(', ')})>`)
  if (hasBody) args.push('body: Body<Value>')
  const unused = ['ctx', ...(isPublic ? [] : ['user']), ...params.map(rustIdent), ...(hasBody ? ['body'] : [])]

  return `//! ${method.toUpperCase()} ${route} (written by \`tylix make:api\`). ${isPublic ? 'Open to everyone.' : 'Login required.'}

use tylix::prelude::*;

pub fn routes(r: &mut Router) {
    r.${method}("${route}", handle);
}

/// What the route answers. Its fields become the typed client's
/// (app/types/api.d.ts), so a page calling useApi("${route}") knows them.
#[derive(Serialize, Api)]
pub struct ${response} {
    ok: bool,
}

// For a typed, validated body, take Valid<T> instead of Body<Value>, with T
// a #[derive(Deserialize, Validate, Api)] struct: bad input answers 422.
async fn handle(${args.join(', ')}) -> Result<Json<${response}>, Error> {
    // TODO: implement. ctx.db()? is the database${isPublic ? '' : ', user.user_id the caller'}.
    let _ = ${unused.length === 1 ? `&${unused[0]}` : `(${unused.map((v) => `&${v}`).join(', ')})`};
    Ok(Json(${response} { ok: true }))
}
`
}

export function serviceSource(name) {
  const type = `${pascalCase(name)}Service`
  return `//! ${type} (written by \`tylix make:service\`): logic that more than
//! one route or job needs. Use it from a route:
//!
//!     use crate::services::${rustIdent(name)}::${type};
//!     let service = ${type}::new();

#[allow(dead_code)]
pub struct ${type};

#[allow(dead_code)]
impl ${type} {
    pub fn new() -> Self {
        Self
    }
}
`
}

// Adds "mod <module>;" and "<module>::routes(r);" to routes/mod.rs.
// Returns false (and leaves the file alone) when it doesn't have the
// starter's shape: a `pub fn all(r: &mut Router) {` that ends on a line
// of its own.
export function registerRouteModule(source, module) {
  if (new RegExp(`^\\s*(pub\\s+)?mod\\s+${module}\\s*;`, 'm').test(source)) return source
  const lines = source.split('\n')
  const start = lines.findIndex((l) => /^pub fn all\s*\(\s*r\s*:\s*&mut Router\s*\)\s*\{\s*$/.test(l))
  if (start === -1) return null
  const end = lines.findIndex((l, i) => i > start && l === '}')
  if (end === -1) return null
  lines.splice(end, 0, `    ${module}::routes(r);`)
  let lastMod = -1
  lines.forEach((l, i) => {
    if (i < start && /^\s*(pub\s+)?mod\s+\w+\s*;/.test(l)) lastMod = i
  })
  if (lastMod === -1) {
    // After the leading //! doc comment, before anything else.
    let at = 0
    while (at < lines.length && lines[at].startsWith('//!')) at++
    lines.splice(at, 0, ...(at > 0 ? ['', `mod ${module};`] : [`mod ${module};`]))
  } else {
    lines.splice(lastMod + 1, 0, `mod ${module};`)
  }
  return lines.join('\n')
}

// Adds "mod <module>;" to main.rs, among its other mod lines (sorted when
// they are; a mod under an attribute, such as #[cfg(test)] mod tests,
// stays last). Returns null when main.rs has no "mod routes;".
export function registerMainModule(source, module) {
  if (new RegExp(`^\\s*(pub\\s+)?mod\\s+${module}\\s*;`, 'm').test(source)) return source
  if (!/^mod routes;$/m.test(source)) return null
  const lines = source.split('\n')
  const mods = lines.map((l, i) => (/^mod \w+;$/.test(l) && !/^#\[/.test(lines[i - 1] ?? '') ? i : -1)).filter((i) => i !== -1)
  const after = mods.filter((i) => lines[i].slice(4, -1) < module).pop()
  const at = after === undefined ? mods[0] : after + 1
  lines.splice(at, 0, `mod ${module};`)
  return lines.join('\n')
}

// Adds "mod services;" to main.rs.
export function registerServicesModule(source) {
  return registerMainModule(source, 'services')
}

// Adds `.<method>(<module>::all)` to the App builder in main.rs: at the
// end of the chain in `fn app() -> tylix::App` (the starter since 2.5),
// or before `.run();` (older starters). Returns null when main.rs has
// neither shape.
export function registerAppCall(source, method, module) {
  if (new RegExp(`\\.${method}\\(\\s*${module}::all\\s*\\)`).test(source)) return source
  const lines = source.split('\n')
  const start = lines.findIndex((l) => /^(pub(\(crate\))?\s+)?fn app\s*\(\s*\)\s*->\s*(tylix::)?App\s*\{\s*$/.test(l))
  if (start !== -1) {
    const end = lines.findIndex((l, i) => i > start && l === '}')
    const last = end - 1
    const m = end === -1 ? null : /^([ \t]+)\.\w+\(.*\)[ \t]*$/.exec(lines[last])
    if (!m) return null
    lines.splice(last + 1, 0, `${m[1]}.${method}(${module}::all)`)
    return lines.join('\n')
  }
  const runs = [...source.matchAll(/^([ \t]*)\.run\(\);[ \t]*$/gm)]
  if (runs.length !== 1) return null
  const [line, indent] = runs[0]
  const at = runs[0].index
  return `${source.slice(0, at)}${indent}.${method}(${module}::all)\n${line}${source.slice(at + line.length)}`
}

// A make:job job: `pub async fn handle(job: Job)`, registered by name in
// jobs/mod.rs.
export function jobSource(name) {
  return `//! ${name} (written by \`tylix make:job\`): runs in the background,
//! outside any request, under \`tylix queue:work\`. Queue it from a route:
//!
//!     tylix::queue::dispatch(ctx.db()?, "${name}", json!({ "id": 7 }), Delay::none()).await?;
//!
//! An error retries it (QUEUE_TRIES, default 3), then marks it failed with
//! the error on its row in the jobs table: \`tylix queue:failed\`.

use tylix::prelude::*;

pub async fn handle(job: Job) -> Result<(), JobError> {
    // job.payload is what was dispatched, job.ctx the app (db, mail, cache).
    let db = job.ctx.db()?;
    let _ = (db, &job.payload);
    Ok(())
}
`
}

const JOBS_MOD = `//! Background jobs: \`tylix queue:work\` runs them. \`tylix make:job <Name>\`
//! adds one here.

use tylix::queue::Jobs;

pub fn all(q: &mut Jobs) {
}
`

// Adds "mod <module>;" and `q.job("<Name>", <module>::handle);` to
// jobs/mod.rs. Null when it hasn't the starter's shape.
export function registerJobModule(source, name, module) {
  if (new RegExp(`^\\s*(pub\\s+)?mod\\s+${module}\\s*;`, 'm').test(source)) return source
  const lines = source.split('\n')
  const start = lines.findIndex((l) => /^pub fn all\s*\(\s*q\s*:\s*&mut Jobs\s*\)\s*\{\s*$/.test(l))
  if (start === -1) return null
  const end = lines.findIndex((l, i) => i > start && l === '}')
  if (end === -1) return null
  lines.splice(end, 0, `    q.job("${name}", ${module}::handle);`)
  const lastMod = lines.reduce((last, l, i) => (i < start && /^\s*(pub\s+)?mod\s+\w+\s*;/.test(l) ? i : last), -1)
  if (lastMod !== -1) lines.splice(lastMod + 1, 0, `mod ${module};`)
  else {
    let at = 0
    while (at < lines.length && lines[at].startsWith('//!')) at++
    lines.splice(at, 0, ...(at > 0 ? ['', `mod ${module};`] : [`mod ${module};`]))
  }
  return lines.join('\n')
}

// "get /api/posts" -> true when a .rs file in routes/ already registers
// that method and path. Two routes on one method and path stop the
// binary at startup.
async function routeTaken(routesDir, method, route) {
  const shape = (p) => p.replace(/:[^/]+/g, ':param')
  const wanted = `${method} ${shape(route)}`
  const files = await fs.readdir(routesDir).catch(() => [])
  for (const file of files.filter((f) => f.endsWith('.rs'))) {
    const text = await fs.readFile(path.join(routesDir, file), 'utf8')
    for (const m of text.matchAll(/\.(get|post|put|patch|delete)\(\s*"([^"]+)"/g)) {
      if (`${m[1]} ${shape(m[2])}` === wanted) return file
    }
  }
  return null
}

async function writeRouteModule(baseDir, crate, module, source) {
  const routesDir = path.join(crate, 'src', 'routes')
  const file = path.join(routesDir, `${module}.rs`)
  if (await exists(file)) throw new Error(`${path.relative(baseDir, file)} already exists. Pick another name, or delete it first.`)
  await fs.mkdir(routesDir, { recursive: true })
  await fs.writeFile(file, source)

  const modFile = path.join(routesDir, 'mod.rs')
  const current = await fs.readFile(modFile, 'utf8').catch(() => null)
  const updated = current === null ? null : registerRouteModule(current, module)
  if (updated !== null && updated !== current) await fs.writeFile(modFile, updated)
  return { file, registered: updated !== null, modFile }
}

function printRegistration(baseDir, { registered, modFile }, module) {
  if (registered) return
  console.log(`⚠ Couldn't add it to ${path.relative(baseDir, modFile)} (not the starter's shape). Add:`)
  console.log(`    mod ${module};                 (at the top)`)
  console.log(`    ${module}::routes(r);          (inside pub fn all)\n`)
}

export async function makeRustFeature(blueprint, { baseDir, crate, dashboard }) {
  const { MigrationGenerator, DashboardGenerator } = await import('@tylix/generator')
  const language = await detectLanguage(baseDir)
  const module = rustIdent(blueprint.tableName)
  const routesDir = path.join(crate, 'src', 'routes')
  for (const [method, route] of [['get', `/api/${blueprint.tableName}`], ['get', `/api/${blueprint.tableName}/:id`]]) {
    const taken = await routeTaken(routesDir, method, route)
    if (taken) throw new Error(`${method.toUpperCase()} ${route} is already in ${path.relative(baseDir, path.join(routesDir, taken))}. Pick another name.`)
  }
  // Fails on an unknown field type before anything is written.
  const source = (migration) => featureSource(blueprint, { migration })
  source('')

  const migration = await new MigrationGenerator().generate(blueprint, path.join(baseDir, 'database', 'migrations'), language)
  const written = await writeRouteModule(baseDir, crate, module, source(path.relative(baseDir, migration)))

  console.log(`\n✔ Feature "${blueprint.name}" created (Rust API):\n`)
  console.log(`  Routes:     ${path.relative(baseDir, written.file)}`)
  console.log(`  Migration:  ${path.relative(baseDir, migration)}`)
  if (dashboard) {
    const page = await new DashboardGenerator().generate(blueprint, baseDir)
    console.log(`  Dashboard:  ${path.relative(baseDir, page)}`)
  }
  const publicActions = blueprint.options.publicActions ?? []
  const access = blueprint.options.auth === false
    ? 'public (no login required)'
    : publicActions.length ? `login required, except: ${publicActions.join(', ')}` : 'login required'
  console.log(`\n  Access:     ${access}`)
  console.log(`  Next:       tylix migrate (tylix dev rebuilds the API on save)\n`)
  printRegistration(baseDir, written, module)
}

export async function makeRustApi({ name, method, route, isPublic, params }, { baseDir, crate }) {
  const taken = await routeTaken(path.join(crate, 'src', 'routes'), method, route)
  if (taken) {
    throw new Error(`${method.toUpperCase()} ${route} is already in ${path.relative(baseDir, path.join(crate, 'src', 'routes', taken))}: two routes on one method and path stop the server. Pick another name or --path.`)
  }
  const module = rustIdent(name)
  const written = await writeRouteModule(baseDir, crate, module, apiSource({ name, method, route, isPublic, params }))
  console.log(`\n✔ Created: ${path.relative(baseDir, written.file)} (Rust API)`)
  console.log(`  ${method.toUpperCase()} ${route}  ${isPublic ? '(public)' : '(login required)'}`)
  printRegistration(baseDir, written, module)
}

export async function makeRustService(name, { baseDir, crate }) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name ?? '')) {
    throw new Error(`"${name}" is not a valid service name. Use letters and digits, e.g. Billing.`)
  }
  const module = rustIdent(name)
  const dir = path.join(crate, 'src', 'services')
  const file = path.join(dir, `${module}.rs`)
  if (await exists(file)) throw new Error(`${path.relative(baseDir, file)} already exists.`)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, serviceSource(name))

  const modFile = path.join(dir, 'mod.rs')
  const mods = await fs.readFile(modFile, 'utf8').catch(() => '//! Services: logic shared by routes and jobs.\n')
  if (!new RegExp(`^pub mod ${module};$`, 'm').test(mods)) {
    await fs.writeFile(modFile, `${mods.replace(/\n*$/, '\n')}pub mod ${module};\n`)
  }
  const mainFile = path.join(crate, 'src', 'main.rs')
  const main = await fs.readFile(mainFile, 'utf8').catch(() => null)
  const updated = main === null ? null : registerServicesModule(main)
  if (updated && updated !== main) await fs.writeFile(mainFile, updated)

  console.log(`\n✔ Service created: ${path.relative(baseDir, file)} (Rust)\n`)
  if (updated === null) console.log(`⚠ Add "mod services;" to ${path.relative(baseDir, mainFile)} so it is compiled.\n`)
}

export async function makeRustJob(name, { baseDir, crate }) {
  if (!/^[A-Z][A-Za-z0-9]*$/.test(name ?? '')) {
    throw new Error(`"${name}" is not a valid job name. Use PascalCase letters and digits, e.g. SendInvoice.`)
  }
  const module = rustIdent(name)
  const dir = path.join(crate, 'src', 'jobs')
  const file = path.join(dir, `${module}.rs`)
  if (await exists(file)) throw new Error(`${path.relative(baseDir, file)} already exists.`)
  const modFile = path.join(dir, 'mod.rs')
  const mods = await fs.readFile(modFile, 'utf8').catch(() => null)
  const updated = registerJobModule(mods ?? JOBS_MOD, name, module)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, jobSource(name))
  if (updated !== null && updated !== mods) await fs.writeFile(modFile, updated)

  // A crate from before 2.4 has no jobs module: wire it into main.rs.
  const mainFile = path.join(crate, 'src', 'main.rs')
  const main = await fs.readFile(mainFile, 'utf8').catch(() => null)
  let wired = main === null ? null : registerMainModule(main, 'jobs')
  if (wired !== null) wired = registerAppCall(wired, 'jobs', 'jobs')
  if (wired !== null && wired !== main) await fs.writeFile(mainFile, wired)

  console.log(`\n✔ Job created: ${path.relative(baseDir, file)} (Rust)`)
  console.log(`  Queue it:  tylix::queue::dispatch(ctx.db()?, "${name}", json!({ ... }), Delay::none()).await?`)
  console.log(`  Run jobs:  tylix queue:work\n`)
  if (updated === null) console.log(`⚠ Add to ${path.relative(baseDir, modFile)}: "mod ${module};" and, in pub fn all, q.job("${name}", ${module}::handle);\n`)
  if (wired === null) console.log(`⚠ Add "mod jobs;" and .jobs(jobs::all) to the App in ${path.relative(baseDir, mainFile)}.\n`)
}

// ---- make:channel, make:pdf, make:export ----------------------------------

const CHANNELS_MOD = `//! WebSocket channels: \`tylix channels:work\` serves them on CHANNELS_PORT
//! (6001), and pages join one with useChannel("name"). Send to everyone on
//! a channel from a route or a job with ctx.broadcast("name", &data).
//! \`tylix make:channel <name>\` adds one here.

use tylix::channels::Channels;

pub fn all(c: &mut Channels) {
}
`

// What make:channel adds to channels::all: like Node's default channel,
// what a client sends goes to everyone on it.
export function rustChannelLines(name) {
  return [
    `    c.channel("${name}")`,
    '        .on_connect(|_client, _server| {})',
    '        .on_disconnect(|_client, _server| {})',
    '        // What a client sends goes to everyone on the channel.',
    '        .relay();',
  ]
}

// Adds the channel to `pub fn all(c: &mut Channels)`; null when the file
// hasn't that shape.
export function registerRustChannel(source, name) {
  if (source.includes(`c.channel("${name}")`)) return source
  const lines = source.split('\n')
  const start = lines.findIndex((l) => /^pub fn all\s*\(\s*c\s*:\s*&mut Channels\s*\)\s*\{\s*$/.test(l))
  if (start === -1) return null
  const end = lines.findIndex((l, i) => i > start && l === '}')
  if (end === -1) return null
  lines.splice(end, 0, ...rustChannelLines(name))
  return lines.join('\n')
}

// mod.rs of a folder of documents, and the line that adds one.
function documentsMod(what, command) {
  return `//! The app's ${what} (\`tylix ${command} <Name>\` adds one here).
// A document is used once a route renders it.
#![allow(dead_code)]
`
}

export function registerPubMod(source, module) {
  if (new RegExp(`^\\s*pub\\s+mod\\s+${module}\\s*;`, 'm').test(source)) return source
  return `${source.replace(/\n*$/, '\n')}${/^pub mod /m.test(source) ? '' : '\n'}pub mod ${module};\n`
}

export function rustPdfSource(name) {
  const fn = rustIdent(name)
  const type = `${pascalCase(name)}Item`
  return `//! ${pascalCase(name)} (written by \`tylix make:pdf\`): the description
//! @tylix/pdf renders. In a route:
//!
//!     ctx.download(&crate::pdfs::${fn}::${fn}(&items), "${snakeCase(name)}.pdf").await
//!
//! As a mail attachment: \`ctx.attachment(&${fn}(&items), "${snakeCase(name)}.pdf").await?\`

use tylix::documents::{Format, Pdf, column, table};
use tylix::prelude::*;

/// One line of the table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ${type} {
    pub name: String,
    pub quantity: i64,
    pub price: f64,
}

pub fn ${fn}(items: &[${type}]) -> Pdf {
    Pdf::new()
        .title("${name}")
        .page_numbers()
        .h1("${name}")
        .table(
            table(items)
                .add(column("Item", "name").width("*"))
                .col("Qty", "quantity")
                .col_fmt("Price", "price", Format::Currency)
                .zebra(),
        )
}
`
}

export function rustExportSource(name) {
  const fn = rustIdent(name)
  return `//! ${pascalCase(name)} (written by \`tylix make:export\`): the workbook
//! @tylix/excel renders, from rows such as
//! ctx.db()?.table("${snakeCase(name)}").get().await? returns. In a route:
//!
//!     ctx.download(&crate::exports::${fn}::${fn}(&rows), "${snakeCase(name)}.xlsx").await

use tylix::documents::{Format, Workbook, column, sheet};
use tylix::prelude::*;

pub fn ${fn}(rows: &[Row]) -> Workbook {
    Workbook::new().title("${name}").sheet(
        sheet("${name}")
            .col("ID", "id")
            .col("Name", "name")
            .add(column("Created", "created_at").format(Format::Date))
            .rows(rows),
    )
}
`
}

const rel = (baseDir, file) => path.relative(baseDir, file)

// Adds "mod <module>;" and `.<module>(<module>::all)` to main.rs when
// missing; says what to add when main.rs isn't the starter's shape.
async function wireMain(baseDir, crate, module, appCall) {
  const mainFile = path.join(crate, 'src', 'main.rs')
  const main = await fs.readFile(mainFile, 'utf8').catch(() => null)
  let wired = main === null ? null : registerMainModule(main, module)
  if (wired !== null && appCall) wired = registerAppCall(wired, appCall, module)
  if (wired !== null && wired !== main) await fs.writeFile(mainFile, wired)
  if (wired === null) {
    console.log(`⚠ Add "mod ${module};"${appCall ? ` and .${appCall}(${module}::all) to the App` : ''} in ${rel(baseDir, mainFile)}.\n`)
  }
}

export async function makeRustChannel(channelName, { baseDir, crate }) {
  const file = path.join(crate, 'src', 'channels.rs')
  const current = await fs.readFile(file, 'utf8').catch(() => null)
  if (current?.includes(`c.channel("${channelName}")`)) {
    console.log(`— Channel "${channelName}" already registered in ${rel(baseDir, file)}, skipped`)
    return
  }
  const updated = registerRustChannel(current ?? CHANNELS_MOD, channelName)
  if (updated === null) {
    console.log(`\nHeads up: ${rel(baseDir, file)} isn't the starter's shape and wasn't modified. Add to pub fn all:\n\n${rustChannelLines(channelName).join('\n')}\n`)
    return
  }
  await fs.writeFile(file, updated)
  console.log(`✔ ${rel(baseDir, file)}: "${channelName}" channel registered`)
  await wireMain(baseDir, crate, 'channels', 'channels')
}

async function makeRustDocument(name, { baseDir, crate, folder, what, command, source }) {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name ?? '')) {
    throw new Error(`"${name}" is not a valid name. Use letters and digits, e.g. Invoice.`)
  }
  const module = rustIdent(name)
  const dir = path.join(crate, 'src', folder)
  const file = path.join(dir, `${module}.rs`)
  if (await exists(file)) throw new Error(`${rel(baseDir, file)} already exists.`)
  const modFile = path.join(dir, 'mod.rs')
  const mods = await fs.readFile(modFile, 'utf8').catch(() => null)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(file, source)
  await fs.writeFile(modFile, registerPubMod(mods ?? documentsMod(what, command), module))
  await wireMain(baseDir, crate, folder, null)
  return { file, module }
}

export async function makeRustPdf(name, { baseDir, crate }) {
  const { file, module } = await makeRustDocument(name, { baseDir, crate, folder: 'pdfs', what: 'PDF documents', command: 'make:pdf', source: rustPdfSource(name) })
  console.log(`\n✔ PDF created: ${rel(baseDir, file)} (Rust)`)
  console.log(`  In a route:  ctx.download(&crate::pdfs::${module}::${module}(&items), "${snakeCase(name)}.pdf").await\n`)
}

export async function makeRustExport(name, { baseDir, crate }) {
  const { file, module } = await makeRustDocument(name, { baseDir, crate, folder: 'exports', what: 'Excel exports', command: 'make:export', source: rustExportSource(name) })
  console.log(`\n✔ Export created: ${rel(baseDir, file)} (Rust)`)
  console.log(`  In a route:  ctx.download(&crate::exports::${module}::${module}(&rows), "${snakeCase(name)}.xlsx").await\n`)
}
