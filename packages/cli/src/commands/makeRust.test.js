import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Blueprint } from '@tylix/generator'
import {
  apiSource,
  featureSource,
  refuseInRustApp,
  registerRouteModule,
  registerAppCall,
  registerJobModule,
  registerMainModule,
  registerServicesModule,
  jobSource,
  makeRustApi,
  makeRustChannel,
  makeRustExport,
  makeRustFeature,
  makeRustJob,
  makeRustPdf,
  makeRustService,
  registerPubMod,
  registerRustChannel,
  rustCrate,
  rustIdent,
  serviceSource,
  snakeCase,
} from './makeRust.js'

const STARTER_MOD = `//! The app's routes.

mod posts;
mod uploads;

use tylix::prelude::*;

pub fn all(r: &mut Router) {
    r.get("/api/hello", hello);
    posts::routes(r);
    uploads::routes(r);
}

async fn hello() -> Json<Value> {
    Json(json!({}))
}
`

test('Rust names: snake_case identifiers that are never keywords', () => {
  assert.equal(snakeCase('RustTest'), 'rust_test')
  assert.equal(snakeCase('coverImage'), 'cover_image')
  assert.equal(snakeCase('HTMLParser'), 'html_parser')
  assert.equal(rustIdent('type'), 'type_')
  assert.equal(rustIdent('getPost'), 'get_post')
  assert.equal(rustIdent('3d'), '_3d')
})

test('registerRouteModule adds the mod line and the routes call once', () => {
  const once = registerRouteModule(STARTER_MOD, 'rusttest')
  assert.match(once, /^mod uploads;\nmod rusttest;$/m)
  assert.match(once, /    uploads::routes\(r\);\n    rusttest::routes\(r\);\n\}/)
  assert.equal(registerRouteModule(once, 'rusttest'), once)
  // Not the starter's shape: left to the user.
  assert.equal(registerRouteModule('pub fn routes(r: &mut Router) {}\n', 'x'), null)
})

test('registerRouteModule puts the first mod after the doc comment', () => {
  const source = '//! Routes.\n\nuse tylix::prelude::*;\n\npub fn all(r: &mut Router) {\n}\n'
  const out = registerRouteModule(source, 'orders')
  assert.match(out, /^\/\/! Routes\.\n\nmod orders;\n/)
  assert.match(out, /pub fn all\(r: &mut Router\) \{\n    orders::routes\(r\);\n\}/)
})

test('registerServicesModule adds mod services after mod routes', () => {
  const main = 'mod routes;\n\nfn main() {}\n'
  const out = registerServicesModule(main)
  assert.equal(out, 'mod routes;\nmod services;\n\nfn main() {}\n')
  assert.equal(registerServicesModule(out), out)
  assert.equal(registerServicesModule('fn main() {}\n'), null)
})

test('registerMainModule keeps the mod lines sorted; registerAppCall goes before .run()', () => {
  const main = 'mod jobs;\nmod routes;\nmod seeders;\n\nfn main() {\n    tylix::App::new()\n        .routes(routes::all)\n        .run();\n}\n'
  assert.match(registerMainModule(main, 'schedule'), /^mod routes;\nmod schedule;\nmod seeders;$/m)
  assert.match(registerMainModule(main, 'auth'), /^mod auth;\nmod jobs;$/m)
  assert.equal(registerMainModule(main, 'jobs'), main)
  const wired = registerAppCall(main, 'schedule', 'schedule')
  assert.match(wired, /\.routes\(routes::all\)\n {8}\.schedule\(schedule::all\)\n {8}\.run\(\);/)
  assert.equal(registerAppCall(wired, 'schedule', 'schedule'), wired)
  assert.equal(registerAppCall('fn main() { App::new().run(); }\n', 'jobs', 'jobs'), null)
})

test('registerJobModule adds the mod line and the q.job call once', () => {
  const mods = '//! Jobs.\n\nmod send_welcome_email;\n\nuse tylix::queue::Jobs;\n\npub fn all(q: &mut Jobs) {\n    q.job("SendWelcomeEmail", send_welcome_email::handle);\n}\n'
  const out = registerJobModule(mods, 'SendInvoice', 'send_invoice')
  assert.match(out, /^mod send_welcome_email;\nmod send_invoice;$/m)
  assert.match(out, /handle\);\n {4}q\.job\("SendInvoice", send_invoice::handle\);\n\}/)
  assert.equal(registerJobModule(out, 'SendInvoice', 'send_invoice'), out)
  assert.equal(registerJobModule('fn x() {}\n', 'A', 'a'), null)
  assert.match(jobSource('SendInvoice'), /pub async fn handle\(job: Job\) -> Result<\(\), JobError>/)
})

test('make:job in a Rust app writes server/src/jobs and wires an older main.rs', async () => {
  const dir = await app({
    'package.json': '{"type":"module"}',
    'tylix.config.js': 'export default { backend: "rust" }\n',
    'server/Cargo.toml': '[package]\nname = "a"\n',
    'server/src/main.rs': 'mod routes;\n\nfn main() {\n    tylix::App::new()\n        .routes(routes::all)\n        .run();\n}\n',
  })
  const log = console.log
  console.log = () => {}
  try {
    await makeRustJob('SendInvoice', { baseDir: dir, crate: path.join(dir, 'server') })
    const read = (f) => fs.readFile(path.join(dir, 'server', 'src', f), 'utf8')
    assert.match(await read('jobs/send_invoice.rs'), /pub async fn handle/)
    assert.match(await read('jobs/mod.rs'), /mod send_invoice;[\s\S]*q\.job\("SendInvoice", send_invoice::handle\);/)
    const main = await read('main.rs')
    assert.match(main, /^mod jobs;\nmod routes;$/m)
    assert.match(main, /\.jobs\(jobs::all\)\n {8}\.run\(\);/)
    await assert.rejects(makeRustJob('SendInvoice', { baseDir: dir, crate: path.join(dir, 'server') }), /already exists/)
    await assert.rejects(makeRustJob('send', { baseDir: dir, crate: path.join(dir, 'server') }), /not a valid job name/)
  } finally {
    console.log = log
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function blueprint(name, fields, { publicActions } = {}) {
  const b = new Blueprint(name).table(name.toLowerCase())
  for (const f of fields) b.field(f.name, f.type, f)
  b.timestamps().api().crud()
  if (publicActions) b.public(publicActions)
  return b
}

test('featureSource: CRUD routes, typed input, login per action', () => {
  const source = featureSource(
    blueprint('Gadget', [
      { name: 'title', type: 'string' },
      { name: 'note', type: 'text', nullable: true },
      { name: 'active', type: 'boolean' },
      { name: 'contact', type: 'email' },
      { name: 'type', type: 'integer', nullable: false },
    ], { publicActions: ['index', 'show'] }),
    { migration: 'database/migrations/1_create_gadget_table.ts' },
  )
  for (const route of ['r.get("/api/gadget", index)', 'r.post("/api/gadget", store)', 'r.put("/api/gadget/:id", update)', 'r.delete("/api/gadget/:id", destroy)']) {
    assert.ok(source.includes(route), route)
  }
  assert.match(source, /#\[model\(table = "gadget"\)\]/)
  // Rows: optional unless declared required; booleans read through db_bool.
  assert.match(source, /pub struct Gadget \{\n    pub id: i64,\n    pub title: Option<String>,/)
  assert.match(source, /#\[serde\(default, deserialize_with = "db_bool"\)\]\n    pub active: Option<bool>,/)
  assert.match(source, /#\[serde\(rename = "type"\)\]\n    pub type_: i64,/)
  assert.match(source, /fn db_bool/)
  // Input: required unless nullable; emails checked.
  assert.match(source, /pub struct GadgetInput \{\n    pub title: String,\n    pub note: Option<String>,\n    pub active: bool,\n    #\[validate\(email\)\]\n    pub contact: String,/)
  // index and show are public, the rest need a login.
  assert.match(source, /async fn index\(ctx: Ctx, Query/)
  assert.match(source, /async fn show\(ctx: Ctx, Path/)
  assert.match(source, /async fn store\(ctx: Ctx, _user: AuthUser, Valid/)
  assert.match(source, /async fn destroy\(ctx: Ctx, _user: AuthUser, Path/)
})

test('featureSource: no db_bool without booleans; unknown types fail', () => {
  assert.doesNotMatch(featureSource(blueprint('Note', [{ name: 'body', type: 'text' }]), { migration: 'm' }), /db_bool/)
  assert.throws(() => featureSource(blueprint('Bad', [{ name: 'x', type: 'blob' }]), { migration: 'm' }), /can't map to Rust/)
})

test('apiSource: method, path params, body and login', () => {
  const post = apiSource({ name: 'contact', method: 'post', route: '/api/contact', isPublic: false, params: [] })
  assert.match(post, /r\.post\("\/api\/contact", handle\)/)
  assert.match(post, /async fn handle\(ctx: Ctx, user: AuthUser, body: Body<Value>\)/)
  assert.match(post, /pub struct ContactResponse/)
  const get = apiSource({ name: 'getThing', method: 'get', route: '/api/things/:id/parts/:part', isPublic: true, params: ['id', 'part'] })
  assert.match(get, /async fn handle\(ctx: Ctx, Path\(\(id, part\)\): Path<\(String, String\)>\)/)
  const bare = apiSource({ name: 'ping', method: 'get', route: '/api/ping', isPublic: true, params: [] })
  assert.match(bare, /let _ = &ctx;/)
})

test('serviceSource: a PascalCase type', () => {
  assert.match(serviceSource('billing'), /pub struct BillingService;/)
  assert.match(serviceSource('billing'), /use crate::services::billing::BillingService;/)
})

async function app(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-make-rust-'))
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.join(dir, path.dirname(file)), { recursive: true })
    await fs.writeFile(path.join(dir, file), content)
  }
  return dir
}

test('rustCrate and refuseInRustApp: only for backend "rust" with a crate', async () => {
  const rust = await app({ 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default { backend: "rust" }\n', 'server/Cargo.toml': '[package]\nname = "a"\n' })
  const legacy = await app({ 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default { backend: "rust" }\n', 'backend/Cargo.toml': '[package]\nname = "a"\n' })
  const node = await app({ 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default {}\n', 'server/Cargo.toml': '[package]\nname = "a"\n' })
  try {
    assert.equal(await rustCrate(rust), path.join(rust, 'server'))
    assert.equal(await rustCrate(legacy), path.join(legacy, 'backend'))
    assert.equal(await rustCrate(node), null)
    await assert.rejects(refuseInRustApp('make:controller', rust), /its server code is Rust \(server\/\)\. Routes and their handlers are Rust/)
    await refuseInRustApp('make:controller', node)
    await assert.rejects(refuseInRustApp('make:model', rust), /Models are Rust structs/)
    await assert.rejects(refuseInRustApp('make:trait', rust), /make:service/)
    await refuseInRustApp('make:job', rust)
  } finally {
    for (const dir of [rust, legacy, node]) await fs.rm(dir, { recursive: true, force: true })
  }
})

test('registerAppCall: the end of fn app() in the starter since 2.5', () => {
  const main = 'mod jobs;\nmod routes;\n#[cfg(test)]\nmod tests;\n\nfn main() {\n    app().run();\n}\n\npub fn app() -> tylix::App {\n    tylix::App::new()\n        .routes(routes::all)\n        // tylix queue:work\n        .jobs(jobs::all)\n}\n'
  const wired = registerAppCall(registerMainModule(main, 'channels'), 'channels', 'channels')
  assert.match(wired, /^mod channels;\nmod jobs;$/m)
  assert.match(wired, /\.jobs\(jobs::all\)\n {8}\.channels\(channels::all\)\n\}/)
  // mod lines under an attribute stay last.
  assert.match(registerMainModule(main, 'zebra'), /^mod routes;\nmod zebra;\n#\[cfg\(test\)\]\nmod tests;$/m)
  assert.equal(registerAppCall('pub fn app() -> tylix::App {\n    let a = 1;\n}\n', 'jobs', 'jobs'), null)
})

test('registerRustChannel and registerPubMod', () => {
  const mods = 'use tylix::channels::Channels;\n\npub fn all(c: &mut Channels) {\n}\n'
  const out = registerRustChannel(mods, 'chat')
  assert.match(out, /pub fn all\(c: &mut Channels\) \{\n {4}c\.channel\("chat"\)\n[\s\S]*\.relay\(\);\n\}/)
  assert.equal(registerRustChannel(out, 'chat'), out)
  assert.equal(registerRustChannel('fn x() {}\n', 'chat'), null)
  const pub = registerPubMod('//! PDFs.\n#![allow(dead_code)]\n', 'invoice')
  assert.equal(pub, '//! PDFs.\n#![allow(dead_code)]\n\npub mod invoice;\n')
  assert.equal(registerPubMod(registerPubMod(pub, 'receipt'), 'invoice'), '//! PDFs.\n#![allow(dead_code)]\n\npub mod invoice;\npub mod receipt;\n')
})

// Everything the generators write, in the starter crate, must build with
// its tests (cargo check --all-targets) without warnings. Needs Rust;
// builds in crates/target to share its dependencies. On CI it runs in the
// "Rust backend" job (TYLIX_CARGO_TESTS=1), whose cargo cache is warm, not
// in "Unit tests".
const here = path.dirname(fileURLToPath(import.meta.url))
const RUST_TEMPLATES = path.resolve(here, '..', '..', '..', 'create-tylix', 'src', 'templates', 'rust')
const CRATES = path.resolve(here, '..', '..', '..', '..', 'crates')
const cargo = spawnSync('cargo', ['--version']).status === 0
const cargoSkip = !cargo ? 'cargo is not installed' : process.env.CI && !process.env.TYLIX_CARGO_TESTS ? 'runs in the CI "Rust backend" job' : false

test('generated Rust builds in the starter crate', { skip: cargoSkip, timeout: 900_000 }, async () => {
  const dir = await app({ 'package.json': '{"type":"module"}', 'tylix.config.js': 'export default { backend: "rust" }\n' })
  try {
    const crate = path.join(dir, 'server')
    for (const file of ['build.rs', 'src/main.rs', 'src/tests.rs', 'src/routes/mod.rs', 'src/routes/posts.rs', 'src/routes/uploads.rs', 'src/jobs/mod.rs', 'src/jobs/send_welcome_email.rs', 'src/seeders/mod.rs', 'src/schedule.rs']) {
      await fs.mkdir(path.dirname(path.join(crate, file)), { recursive: true })
      await fs.copyFile(path.join(RUST_TEMPLATES, file), path.join(crate, file))
    }
    const manifest = (await fs.readFile(path.join(RUST_TEMPLATES, 'Cargo.toml.template'), 'utf8'))
      .replace('__CRATE__', 'app')
      .replace('__TYLIX__', `{ path = ${JSON.stringify(path.join(CRATES, 'tylix'))} }`)
      .replace('__TYLIX_PAGES__', `{ path = ${JSON.stringify(path.join(CRATES, 'tylix-pages'))} }`)
    await fs.writeFile(path.join(crate, 'Cargo.toml'), manifest)
    await fs.copyFile(path.join(CRATES, 'Cargo.lock'), path.join(crate, 'Cargo.lock'))

    const baseDir = dir
    const log = console.log
    console.log = () => {}
    try {
      await makeRustFeature(blueprint('Product', [
        { name: 'name', type: 'string', nullable: false },
        { name: 'price', type: 'decimal' },
        { name: 'stock', type: 'integer' },
        { name: 'active', type: 'boolean' },
      ], { publicActions: ['index'] }), { baseDir, crate })
      await makeRustApi({ name: 'stats', method: 'get', route: '/api/stats', isPublic: true, params: [] }, { baseDir, crate })
      await makeRustApi({ name: 'publishProduct', method: 'post', route: '/api/products/:id/publish', isPublic: false, params: ['id'] }, { baseDir, crate })
      await makeRustService('Billing', { baseDir, crate })
      await makeRustJob('SendInvoice', { baseDir, crate })
      await makeRustChannel('chat', { baseDir, crate })
      await makeRustChannel('orders', { baseDir, crate })
      await makeRustPdf('Invoice', { baseDir, crate })
      await makeRustPdf('Receipt', { baseDir, crate })
      await makeRustExport('Orders', { baseDir, crate })
    } finally {
      console.log = log
    }
    await assert.rejects(makeRustPdf('Invoice', { baseDir, crate }), /already exists/)

    const read = (f) => fs.readFile(path.join(crate, 'src', f), 'utf8')
    const main = await read('main.rs')
    assert.match(main, /^mod channels;\nmod exports;\nmod jobs;\nmod pdfs;\nmod routes;/m)
    assert.match(main, /\.schedule\(schedule::all\)\n {8}\.channels\(channels::all\)\n\}/)
    assert.match(await read('channels.rs'), /c\.channel\("chat"\)[\s\S]*c\.channel\("orders"\)/)
    assert.match(await read('pdfs/mod.rs'), /^pub mod invoice;\npub mod receipt;$/m)

    const env = { ...process.env, CARGO_TARGET_DIR: path.join(CRATES, 'target'), RUSTFLAGS: '-D warnings', TYLIX_APP_DIR: dir }
    const check = spawnSync('cargo', ['check', '--all-targets', '--manifest-path', path.join(crate, 'Cargo.toml'), '--color', 'never'], { encoding: 'utf8', env })
    assert.equal(check.status, 0, check.stderr.split('\n').filter((l) => !/^\s+(Compiling|Checking|Locking|Adding)/.test(l)).join('\n'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
