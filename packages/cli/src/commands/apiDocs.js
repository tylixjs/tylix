// tylix api:docs [--out <file>] [--check] [--stdout]
//
// Writes openapi.json: the app's API routes as an OpenAPI 3.1 document,
// from the routes the app itself registers, on any backend.
import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, exists, loadConfig, loadEnv } from '@tylix/shared'
import { generateOpenApi } from '../routes/openapi.js'
import { routesApp } from './routesTypes.js'

const LOCAL = /^https?:\/\/(localhost|127\.|\[::1\])/

function outFile(args) {
  const i = args.findIndex((a) => a === '--out' || a.startsWith('--out='))
  if (i === -1) return 'openapi.json'
  const file = args[i] === '--out' ? args[i + 1] : args[i].slice('--out='.length)
  if (!file || file.startsWith('--')) throw new Error('--out needs a file: tylix api:docs --out docs/openapi.json')
  return file
}

async function documentOf(baseDir) {
  await loadEnv(baseDir)
  const config = await loadConfig(baseDir, await detectLanguage(baseDir))
  const pkg = await fs.readFile(path.join(baseDir, 'package.json'), 'utf8').then(JSON.parse).catch(() => ({}))
  const app = await routesApp(baseDir, config)
  try {
    return generateOpenApi({
      routes: app.routes,
      features: app.features,
      definitions: app.apiDefinitions,
      name: config.app?.name ?? pkg.name,
      version: pkg.version,
      // An address of this machine helps nobody else.
      url: LOCAL.test(config.app?.url ?? '') ? undefined : config.app?.url,
    })
  } finally {
    await app.close()
  }
}

export async function apiDocs(args = []) {
  const baseDir = process.cwd()
  const target = path.resolve(baseDir, outFile(args))
  if (args.includes('--stdout')) {
    // Only the document goes there: what the app logs goes to stderr.
    const { log } = console
    console.log = console.error
    try {
      process.stdout.write(JSON.stringify(await documentOf(baseDir), null, 2) + '\n')
    } finally {
      console.log = log
    }
    return
  }
  const document = await documentOf(baseDir)
  const text = JSON.stringify(document, null, 2) + '\n'
  const shown = path.relative(baseDir, target)
  if (args.includes('--check')) {
    const current = (await exists(target)) ? await fs.readFile(target, 'utf8') : null
    if (current === text) return console.log(`✔ ${shown} is up to date.`)
    console.error(`✘ ${shown} is ${current === null ? 'missing' : 'out of date'}. Run "tylix api:docs".`)
    process.exitCode = 1
    return
  }
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, text)
  const count = Object.values(document.paths).reduce((n, methods) => n + Object.keys(methods).length, 0)
  console.log(`✔ ${shown}: ${count} API routes (OpenAPI 3.1)`)
}
