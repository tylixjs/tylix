#!/usr/bin/env node
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { permissionCommand, PERMISSION_COMMANDS } from './commands/permission.js'

// Each command's module is imported when that command runs. Importing all
// of them up front loaded the compiler, the ORM and every generator for
// every command (`tylix dev` paid it twice: supervisor and server).
const lazy = (file, name) => (...args) => import(file).then((m) => m[name](...args))
const makeModel = lazy('./commands/makeModel.js', 'makeModel')
const makeCapability = lazy('./commands/makeCapability.js', 'makeCapability')
const listFeatures = lazy('./commands/listFeatures.js', 'listFeatures')
const makeMigration = lazy('./commands/makeMigration.js', 'makeMigration')
const makeController = lazy('./commands/makeController.js', 'makeController')
const makeValidator = lazy('./commands/makeValidator.js', 'makeValidator')
const makeFeature = lazy('./commands/makeFeature.js', 'makeFeature')
const removeFeature = lazy('./commands/removeFeature.js', 'removeFeature')
const makeAuth = lazy('./commands/makeAuth.js', 'makeAuth')
const makePage = lazy('./commands/makePage.js', 'makePage')
const makeComponent = lazy('./commands/makeComponent.js', 'makeComponent')
const makeJob = lazy('./commands/makeBackend.js', 'makeJob')
const makeObserver = lazy('./commands/makeBackend.js', 'makeObserver')
const makeTrait = lazy('./commands/makeBackend.js', 'makeTrait')
const makeQueueRetries = lazy('./commands/makeBackend.js', 'makeQueueRetries')
const makeQueueTracing = lazy('./commands/makeBackend.js', 'makeQueueTracing')
const makeQueueIndex = lazy('./commands/makeBackend.js', 'makeQueueIndex')
const scheduleWork = lazy('./commands/scheduleWork.js', 'scheduleWork')
const channelsWork = lazy('./commands/channelsWork.js', 'channelsWork')
const queueWork = lazy('./commands/queueWork.js', 'queueWork')
const queueFailed = lazy('./commands/queueWork.js', 'queueFailed')
const queueRetry = lazy('./commands/queueWork.js', 'queueRetry')
const queueFlush = lazy('./commands/queueWork.js', 'queueFlush')
const queuePrune = lazy('./commands/queueWork.js', 'queuePrune')
const makeChannel = lazy('./commands/makeChannel.js', 'makeChannel')
const fieldAdd = lazy('./commands/fieldAdd.js', 'fieldAdd')
const fieldRemove = lazy('./commands/fieldRemove.js', 'fieldRemove')
const tinker = lazy('./commands/tinker.js', 'tinker')
const doctor = lazy('./commands/doctor.js', 'doctor')
const runTests = lazy('./commands/test.js', 'test')
const dbSeed = lazy('./commands/dbSeed.js', 'dbSeed')
const migrate = lazy('./commands/migrate.js', 'migrate')
const migrateFresh = lazy('./commands/migrate.js', 'migrateFresh')
const migrateRefresh = lazy('./commands/migrate.js', 'migrateRefresh')
const migrateReset = lazy('./commands/migrate.js', 'migrateReset')
const migrateRollback = lazy('./commands/migrate.js', 'migrateRollback')
const migrateStatus = lazy('./commands/migrate.js', 'migrateStatus')
const icons = lazy('./commands/icons.js', 'icons')
const makeIcon = lazy('./commands/makeIcon.js', 'makeIcon')
const maintenanceOff = lazy('./commands/maintenance.js', 'maintenanceOff')
const maintenanceOn = lazy('./commands/maintenance.js', 'maintenanceOn')
const makeErrorPage = lazy('./commands/makeErrorPage.js', 'makeErrorPage')
const makeRedirect = lazy('./commands/makeRedirect.js', 'makeRedirect')
const makeService = lazy('./commands/makeService.js', 'makeService')
const makeMail = lazy('./commands/makeMail.js', 'makeMail')
const makePdf = lazy('./commands/makeDocument.js', 'makePdf')
const makeExport = lazy('./commands/makeDocument.js', 'makeExport')
const makeApi = lazy('./commands/makeApi.js', 'makeApi')
const dev = lazy('./commands/dev.js', 'dev')
const build = lazy('./commands/build.js', 'build')
const start = lazy('./commands/start.js', 'start')
const check = lazy('./commands/check.js', 'check')
const logTail = lazy('./commands/logs.js', 'logTail')
const logClear = lazy('./commands/logs.js', 'logClear')
const listPlugins = lazy('./commands/plugins.js', 'listPlugins')
const runPluginCommand = lazy('./commands/plugins.js', 'runPluginCommand')
const routesTypes = lazy('./commands/routesTypes.js', 'routesTypes')
const apiDocs = lazy('./commands/apiDocs.js', 'apiDocs')
const routesList = lazy('./commands/routes.js', 'routes')
const routerCompat = lazy('./commands/routerCompat.js', 'routerCompat')
const routerUpgrade = lazy('./commands/routerCompat.js', 'upgrade')
const routesCheck = lazy('./commands/routes.js', 'routesCheck')
const routesExplain = lazy('./commands/routes.js', 'routesExplain')
const routesGraph = lazy('./commands/routes.js', 'routesGraph')
const routesExport = lazy('./commands/routes.js', 'routesExport')
const exportStatic = lazy('./commands/exportStatic.js', 'exportStatic')
const deployInit = lazy('./commands/deployInit.js', 'deployInit')
const makePermissions = lazy('./commands/makePermissions.js', 'makePermissions')
const makePwa = lazy('./commands/makePwa.js', 'makePwa')

const projectRoot = process.cwd()
if (existsSync(path.join(projectRoot, 'tsconfig.json'))) {
  const requireFromProject = createRequire(
    path.join(projectRoot, 'package.json'),
  )
  const tsxApiPath = requireFromProject.resolve('tsx/esm/api')
  const { register } = await import(pathToFileURL(tsxApiPath).href)
  register()
}

const [, , command, ...rest] = process.argv

// Reads "--name=value" or "--name value". Returns undefined if absent.
function flagValue(args, name) {
  const inline = args.find((a) => a.startsWith(`--${name}=`))
  if (inline) return inline.slice(name.length + 3)

  const i = args.indexOf(`--${name}`)
  if (i !== -1 && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) {
    return args[i + 1]
  }
  return undefined
}

// Returns a valid port number, or undefined so the command can fall
// back to PORT from .env.
function portFlag(args) {
  const raw = flagValue(args, 'port')
  if (raw === undefined) return undefined
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`Invalid --port "${raw}"`)
    process.exit(1)
  }
  return port
}

// Arguments that are not flags (and not the value of a "--flag value" pair).
function positionalArgs(args, valueFlags) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('--')) {
      if (valueFlags.includes(arg.slice(2)) && !arg.includes('=')) i++
      continue
    }
    out.push(arg)
  }
  return out
}

async function main() {
  // Commands that only write Node API code stop in a Rust app, saying what
  // to do instead.
  if (['make:controller', 'make:validator', 'make:observer', 'make:model', 'make:trait', 'field:add', 'field:remove', 'remove:feature'].includes(command)) {
    const { refuseInRustApp } = await import('./commands/makeRust.js')
    await refuseInRustApp(command)
  }
  if (command?.startsWith('make:') || command?.startsWith('field:') || command === 'remove:feature') {
    const { refuseInGoApp } = await import('./commands/makeRust.js')
    await refuseInGoApp(command)
  }

  if (command === 'migrate') {
    await migrate()
    return
  }

  if (command?.startsWith('migrate:')) {
    const force = rest.includes('--force')
    const seed = rest.includes('--seed')
    const run = {
      'migrate:status': () => migrateStatus(),
      'migrate:rollback': () => {
        const raw = flagValue(rest, 'step')
        const step = raw === undefined ? undefined : Number(raw)
        if (step !== undefined && (!Number.isInteger(step) || step < 1)) throw new Error(`--step must be a whole number above 0, got "${raw}".`)
        return migrateRollback({ step, force })
      },
      'migrate:reset': () => migrateReset({ force }),
      'migrate:refresh': () => migrateRefresh({ force, seed }),
      'migrate:fresh': () => migrateFresh({ force, seed }),
    }[command]
    if (run) {
      await run()
      return
    }
  }

   if (command === 'dev') {
    await dev({ port: portFlag(rest) })
    return
  }

  if (command === 'build') {
    await build()
    return
  }

  if (command === 'check') {
    await check(rest)
    return
  }

  if (command === 'start') {
    await start({ port: portFlag(rest), workers: flagValue(rest, 'workers') })
    return
  }

  if (command === 'deploy:init') {
    const [name] = positionalArgs(rest, [])
    await deployInit(name, { force: rest.includes('--force') })
    return
  }

  if (command === 'export') {
    try {
      await exportStatic({ outDir: flagValue(rest, 'out') })
    } catch (err) {
      console.error(`\n✘ ${err.message}\n`)
      process.exit(1)
    }
    process.exit(0)
  }

  if (command === 'routes:types') {
    await routesTypes({ check: rest.includes('--check') })
    return
  }

  // The route table: pages and API routes (contract/router/manifest.md).
  const routeCommands = { routes: routesList, 'routes:check': routesCheck, 'routes:explain': routesExplain, 'routes:graph': routesGraph, 'routes:export': routesExport, 'api:docs': apiDocs, 'router:compat': routerCompat, upgrade: routerUpgrade }
  if (Object.hasOwn(routeCommands, command)) {
    try {
      await routeCommands[command](rest)
    } catch (err) {
      console.error(`\n✘ ${err.message}\n`)
      process.exit(1)
    }
    // A Node app's handles (database pools, timers) don't keep it running;
    // what was printed goes out first (a pipe can be asynchronous).
    await new Promise((resolve) => process.stdout.write('', resolve))
    process.exit(process.exitCode ?? 0)
  }

  if (command === 'plugins') {
    await listPlugins()
    return
  }

  if (command === 'log:tail') {
    const [channel] = positionalArgs(rest, ['lines', 'level'])
    const lines = Number(flagValue(rest, 'lines') ?? 50)
    await logTail({ channel, lines: Number.isInteger(lines) && lines > 0 ? lines : 50, level: flagValue(rest, 'level'), follow: !rest.includes('--no-follow') })
    return
  }

  if (command === 'log:clear') {
    const [channel] = positionalArgs(rest, [])
    await logClear({ channel })
    return
  }

  if (command === 'make:migration') {
    const [name, ...fieldArgs] = positionalArgs(rest, ['table', 'create'])
    try {
      await makeMigration(name, fieldArgs, { table: flagValue(rest, 'table'), create: flagValue(rest, 'create') })
    } catch (err) {
      console.error(`\n✘ ${err.message}\n`)
      process.exit(1)
    }
    return
  }

  if (command === 'list:features') {
    await listFeatures()
    return
  }

  if (command === 'make:pwa') {
    await makePwa()
    return
  }

  if (command === 'make:permissions') {
    await makePermissions()
    return
  }

  if (PERMISSION_COMMANDS.includes(command)) {
    await permissionCommand(command, rest)
    return
  }

  if (command === 'db:seed') {
    await dbSeed({ only: flagValue(rest, 'class') ?? null })
    return
  }

  if (command === 'make:redirect') {
    await makeRedirect(rest)
    return
  }

  if (command === 'make:error-page') {
    await makeErrorPage(rest.filter((a) => !a.startsWith('--')))
    return
  }

  if (command === 'icons') {
    await icons(rest)
    return
  }

  if (command === 'make:icon') {
    const [name, ...pathParts] = rest
    const pathData = pathParts.join(' ')
    if (!name || !pathData) {
      console.error('Usage: tylix make:icon <Name> "<svg path d attribute>"')
      process.exit(1)
    }
    await makeIcon(name, pathData)
    return
  }

  if (command === 'make:capability') {
    const [name] = rest
    if (!name) {
      console.error('Usage: tylix make:capability <Name>')
      process.exit(1)
    }
    await makeCapability(name)
    return
  }

  if (command === 'tinker') {
    const { parseTinkerArgs, TINKER_USAGE } = await import('./tinker/args.js')
    const options = parseTinkerArgs(rest)
    if (options.problem) {
      console.error(`${options.problem}\n${TINKER_USAGE}`)
      process.exit(1)
    }
    await tinker(options)
    return
  }

  if (command === 'doctor') {
    await doctor()
    return
  }

  if (command === 'test') {
    await runTests(rest)
    return
  }

  if (command === 'field:add') {
    const [featureName, ...fieldArgs] = rest
    await fieldAdd(featureName, fieldArgs)
    return
  }

  if (command === 'field:remove') {
    const [featureName, ...fieldNames] = rest
    await fieldRemove(featureName, fieldNames)
    return
  }

  // Maintenance mode: "tylix off" takes the site offline, "tylix on" brings
  // it back ("down" and "up" work too).
  if (command === 'off' || command === 'down') {
    const values = (name) => {
      const out = []
      for (let i = 0; i < rest.length; i++) {
        if (rest[i].startsWith(`--${name}=`)) out.push(rest[i].slice(name.length + 3))
        else if (rest[i] === `--${name}` && rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) out.push(rest[++i])
      }
      return out
    }
    const password = flagValue(rest, 'password') ?? (rest.includes('--password') ? true : undefined)
    await maintenanceOff({
      password,
      message: flagValue(rest, 'message'),
      retry: flagValue(rest, 'retry'),
      allow: values('allow').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean),
    })
    return
  }

  if (command === 'on' || command === 'up') {
    await maintenanceOn()
    return
  }

  if (command === 'schedule:work') {
    await scheduleWork()
    return
  }

  if (command === 'queue:work') {
    // --only A,B: run just these jobs (a dedicated worker); --poll <ms>;
    // --concurrency <n>: jobs at the same time.
    const value = (name) => {
      const i = rest.findIndex((a) => a === name || a.startsWith(`${name}=`))
      if (i === -1) return undefined
      return rest[i].includes('=') ? rest[i].split('=').slice(1).join('=') : rest[i + 1]
    }
    const only = value('--only')
    const poll = Number(value('--poll'))
    const concurrency = value('--concurrency')
    if (concurrency !== undefined && !/^[1-9]\d*$/.test(concurrency)) {
      console.error(`✘ --concurrency must be a whole number above 0, got "${concurrency}".`)
      process.exit(1)
    }
    await queueWork({
      ...(concurrency ? { concurrency: Number(concurrency) } : {}),
      ...(only ? { only: only.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
      ...(poll > 0 ? { pollMs: poll } : {}),
    })
    return
  }

  if (command === 'queue:failed') {
    await queueFailed()
    return
  }

  if (command === 'queue:retry') {
    await queueRetry(positionalArgs(rest, []))
    return
  }

  if (command === 'queue:flush') {
    await queueFlush()
    return
  }

  if (command === 'queue:prune') {
    const raw = flagValue(rest, 'days')
    const days = raw === undefined ? undefined : Number(raw)
    if (days !== undefined && !(days > 0)) throw new Error('Usage: tylix queue:prune [--days N] (N > 0)')
    await queuePrune({ days })
    return
  }

  if (command === 'make:queue-retries') {
    await makeQueueRetries()
    return
  }

  if (command === 'make:queue-tracing') {
    await makeQueueTracing()
    return
  }

  if (command === 'make:queue-index') {
    await makeQueueIndex()
    return
  }

  if (command === 'channels:work') {
    await channelsWork()
    return
  }

  if (command === 'make:service') {
    const [name] = rest
    if (!name) {
      console.error('Usage: tylix make:service <Name>')
      process.exit(1)
    }
    await makeService(name)
    return
  }

  if (command === 'make:mail') {
    const [name] = rest
    if (!name) {
      console.error('Usage: tylix make:mail <Name>')
      process.exit(1)
    }
    await makeMail(name)
    return
  }

  if (command === 'make:pdf' || command === 'make:export') {
    const [name] = rest
    if (!name) {
      console.error(`Usage: tylix ${command} <Name>`)
      process.exit(1)
    }
    await (command === 'make:pdf' ? makePdf : makeExport)(name)
    return
  }

  if (command === 'make:api') {
    const [name] = positionalArgs(rest, ['method', 'path'])
    if (!name) {
      console.error(
        'Usage: tylix make:api <name> [--method=get|post|put|delete] [--path=/api/...] [--public]',
      )
      process.exit(1)
    }
    await makeApi(name, {
      method: flagValue(rest, 'method'),
      path: flagValue(rest, 'path'),
      public: rest.includes('--public'),
    })
    return
  }

  if (command === 'make:channel') {
    const [name] = rest
    if (!name) {
      console.error('Usage: tylix make:channel <name>')
      process.exit(1)
    }
    await makeChannel(name)
    return
  }

  if (command === 'make:auth') {
    await makeAuth()
    return
  }

  if (command === 'make:page') {
    const auth = rest.includes('--auth')
    const [name] = rest.filter((a) => a !== '--auth')
    if (!name) {
      console.error('Usage: tylix make:page <Name> [--auth]')
      process.exit(1)
    }
    try {
      await makePage(name, { auth })
    } catch (err) {
      console.error(`\n✘ ${err.message}\n`)
      process.exit(1)
    }
    return
  }

  if (command === 'make:validator') {
    const [name, ...fieldArgs] = rest
    if (!name) {
      console.error('Usage: tylix make:validator <Name> [field:type ...]')
      process.exit(1)
    }
    await makeValidator(name, fieldArgs)
    return
  }

  if (command === 'make:job' || command === 'make:observer' || command === 'make:trait') {
    // --model <Model> (make:observer) takes the next argument as its value.
    const modelAt = rest.indexOf('--model')
    const model = modelAt === -1 ? undefined : rest[modelAt + 1]
    const positional = modelAt === -1 ? rest : rest.filter((_, i) => i !== modelAt && i !== modelAt + 1)
    const [name] = positional
    if (!name) {
      const usage = { 'make:job': '<Name>', 'make:observer': '<Name> [--model Model]', 'make:trait': '<Name>' }
      console.error(`Usage: tylix ${command} ${usage[command]}`)
      process.exit(1)
    }
    try {
      if (command === 'make:job') await makeJob(name)
      else if (command === 'make:observer') await makeObserver(name, { model })
      else await makeTrait(name)
    } catch (err) {
      console.error(`\n✘ ${err.message}\n`)
      process.exit(1)
    }
    return
  }

  if (command === 'make:component') {
    const [name] = rest
    if (!name) {
      console.error('Usage: tylix make:component <Name>')
      process.exit(1)
    }
    try {
      await makeComponent(name)
    } catch (err) {
      console.error(`\n✘ ${err.message}\n`)
      process.exit(1)
    }
    return
  }

  if (command === 'remove:feature') {
    const yes = rest.includes('--yes') || rest.includes('-y')
    const [name] = rest.filter((a) => a !== '--yes' && a !== '-y')
    if (!name) {
      console.error('Usage: tylix remove:feature <Name> [--yes]')
      process.exit(1)
    }
    await removeFeature(name, { yes })
    return
  }
  // --dashboard is a flag, not a field:type argument -- pull it out
  // before splitting subject/fields so it doesn't get misparsed as a
  // field definition by makeFeature's field-arg loop.
  const dashboard = rest.includes('--dashboard')
  const positional = rest.filter((a) => a !== '--dashboard')

  const [subject, ...fieldArgs] = positional
  const COMMANDS = {
    'make:model': makeModel,
    'make:migration': makeMigration,
    'make:controller': makeController,
    'make:feature': makeFeature,
  }

  const handler = COMMANDS[command]
  let pluginCommands = []
  if (!handler && command) {
    const ran = await runPluginCommand(command, rest)
    if (ran === true) return
    pluginCommands = ran?.available ?? []
  }
  if (!handler) {
    console.error(`Unknown command: ${command}`)
    if (pluginCommands.length) console.error(`Plugin commands: ${pluginCommands.join(', ')}`)
    console.error(
      `Available commands: dev, build, start, check, off, on, migrate, migrate:status, migrate:rollback, migrate:reset, migrate:refresh, migrate:fresh, db:seed, make:auth, make:permissions, make:pwa, permission:create-role, permission:create-permission, permission:assign, permission:revoke, permission:show, permission:sync, make:page, make:capability, make:component, make:validator, make:service, make:job, make:observer, make:trait, make:mail, make:pdf, make:export, make:api, make:channel, icons, make:icon, make:error-page, make:redirect, field:add, field:remove, schedule:work, queue:work, queue:failed, queue:retry, queue:flush, queue:prune, make:queue-retries, make:queue-tracing, make:queue-index, channels:work, log:tail, log:clear, routes, routes:check, routes:explain, routes:graph, routes:export, routes:types, api:docs, router:compat, upgrade, export, deploy:init, plugins, tinker, doctor, remove:feature, list:features, test, ${Object.keys(COMMANDS).join(', ')}`,
    )
    process.exit(1)
  }

  if (!subject) {
    console.error(`Usage: tylix ${command} <Name> [field:type ...]`)
    process.exit(1)
  }

  if (command === 'make:feature') {
    await handler(subject, fieldArgs, { dashboard })
  } else {
    await handler(subject, fieldArgs)
  }
}

main().catch((err) => {
  console.error('Error:', err.message)
  process.exit(1)
})