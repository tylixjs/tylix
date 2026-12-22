// tylix tinker --eval "code" and --file script.js: code that runs with
// Tinker's helpers in scope, await implicit in --eval's single expression
// and written out in statements.
import fs from 'node:fs/promises'
import module from 'node:module'
import path from 'node:path'
import { inspect } from 'node:util'
import { pathToFileURL } from 'node:url'

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

// The code of a script file, ready to run: types taken out (.ts), and
// import() of "./x.js" made relative to the file. Tinker's code runs in a
// function, where `import x from` can't be.
export async function readScript(file, { baseDir = process.cwd() } = {}) {
  const full = path.resolve(baseDir, file)
  let code
  try {
    code = await fs.readFile(full, 'utf-8')
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? `There is no file ${file}.` : `Could not read ${file}: ${error.message}`)
  }
  code = code.replace(/^#!.*/, '')
  if (/\.m?ts$/.test(full)) {
    if (typeof module.stripTypeScriptTypes !== 'function') throw new Error(`${file}: this Node can't run TypeScript files. Use Node 22.13 or newer, or a .js file.`)
    // The code is a function's body, which may return and await.
    const before = 'async () => {'
    code = module.stripTypeScriptTypes(`${before}${code}\n}`).trimEnd().slice(before.length, -1)
  }
  const at = code.split('\n').findIndex((line) => /^\s*(import\s*[\w{*"']|export\s)/.test(line) && !/^\s*import\s*\(/.test(line))
  if (at !== -1) {
    throw new Error(
      `${file}:${at + 1}: a Tinker script has no import or export lines. Models, services and the helpers are in scope already; for anything else: const { x } = await import('./x.js').`,
    )
  }
  return code.replace(/\bimport\(\s*(['"])(\.{1,2}\/[^'"]+)\1/g, (_, quote, target) => `import(${quote}${new URL(target, pathToFileURL(full)).href}${quote}`)
}

// Runs `code` and prints the value of an expression, or what statements
// return. Names are looked up in `context` as the code runs (a `with` block;
// code built by AsyncFunction is sloppy mode), so names a helper adds, such
// as the mailer functions mail() loads, are callable on the following
// lines. An error prints its message only (with the script's line), so CI
// logs stay readable; the stack with --verbose. Returns whether it worked.
export async function runScript(code, context, { verbose = false, file = null } = {}) {
  // Lines before the code: "async function anonymous(__tinker", ") {", and
  // for statements "with (__tinker) {".
  let before = 2
  const source = file ? `\n//# sourceURL=tinker-script` : ''
  try {
    let fn
    try {
      fn = new AsyncFunction('__tinker', `with (__tinker) { return (${code}\n) }${source}`)
    } catch {
      fn = new AsyncFunction('__tinker', `with (__tinker) {\n${code}\n}${source}`)
      before = 3
    }
    const result = await fn(context)
    if (result !== undefined) {
      console.log(inspect(result, { colors: process.stdout.isTTY, depth: 6, maxArrayLength: 100, breakLength: 100 }))
    }
    return true
  } catch (err) {
    const line = file ? /tinker-script:(\d+)/.exec(String(err?.stack))?.[1] : null
    const place = line ? `${file}:${line - before}: ` : file ? `${file}: ` : ''
    if (verbose || !(err instanceof Error || err?.message)) console.error(err)
    else console.error(`${place}${err.name && err.name !== 'Error' ? `${err.name}: ${err.message}` : err.message}`)
    process.exitCode = 1
    return false
  }
}
