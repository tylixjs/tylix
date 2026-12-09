import fs from 'node:fs/promises'
import path from 'node:path'

import {
  printLogo,
  printDivider,
  printHeavyDivider,
  printSection,
  leds,
  hex,
  BRAND,
  bold,
  dim,
  cyan,
  green,
  yellow,
  red,
} from '@tylix/shared'

import { detectDatabaseUsers } from './utils/detectDatabaseUsers.js'
import { createProgressBar } from './utils/progress.js'
import { select, confirm, text, password } from './utils/prompt.js'
import {
  getPackageManager,
  installCommand,
  execCommand,
  runScriptCommand,
} from './utils/packageManager.js'
import { createProjectStructure } from './steps/createProjectStructure.js'
import { installPackages } from './steps/installPackages.js'
import { generatePwa } from './steps/generatePwa.js'
import { writeStylingConfig } from './steps/writeStylingConfig.js'
import { writeCompilerConfig } from './steps/writeCompilerConfig.js'
import { writeOrmConfig } from './steps/writeOrmConfig.js'
import { writeDatabaseConfig } from './steps/writeDatabaseConfig.js'
import { generateAuth } from './steps/generateAuth.js'
import { generatePostBoilerplate } from './steps/generatePostBoilerplate.js'
import { writePage, writeLayout } from './steps/writePage.js'
import { writeMiddleware } from './steps/writeMiddleware.js'
import { writeComponents } from './steps/writeComponents.js'
import { writeApiRoutes } from './steps/writeApiRoutes.js'
import { writePublicPostRoutes } from './steps/writePublicPostRoutes.js'
import { writeIndexHtml } from './steps/writeIndexHtml.js'
import { runMigrations } from './steps/runMigrations.js'
import { writeCapabilities } from './steps/writeCapabilities.js'
import { writeFrontend } from './steps/writeFrontend.js'
import { writeBackendStructure } from './steps/writeBackendStructure.js'
import { writeRustBackend, pruneNodeApi } from './steps/writeRustBackend.js'
import { fetchGoModules, fetchGoModulesHint, writeGoBackend } from './steps/writeGoBackend.js'
import { initGit } from './steps/initGit.js'

// Values and links in the brand blue; commands keep cyan so they read as
// "type this".
const accent = (text) => hex(BRAND.sky, 'blue')(text)

const DATABASE_LABELS = {
  sqlite: 'SQLite',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  cockroach: 'CockroachDB',
  mongodb: 'MongoDB',
}

const FRONTEND_LABELS = { tylix: 'Tylix', react: 'React', svelte: 'Svelte', vue: 'Vue', angular: 'Angular' }

// Defaults used when --yes is set and a value wasn't passed as a flag.
const DEFAULTS = {
  frontend: 'tylix',
  language: 'typescript',
  database: 'sqlite',
  styling: 'plain-css',
  packageManager: 'npm',
  gitInit: true,
  installNow: true,
  pwa: false,
  backend: 'node',
}

async function runWizard(initialProjectName, options = {}) {
  const nonInteractive = Boolean(options.nonInteractive)

  // A value given as a flag wins. Otherwise ask, unless --yes was
  // passed, in which case use the default.
  const resolve = async (given, fallback, ask) => {
    if (given !== undefined) return given
    if (nonInteractive) return fallback
    const value = await ask()
    printDivider(110)
    return value
  }

  printLogo()
  printDivider()

  const projectName = nonInteractive
    ? initialProjectName
    : await resolve(undefined, undefined, () =>
        text({
          message: 'Project Name',
          initial: initialProjectName || 'tylix-app',
        }),
      )

  const frontend = await resolve(options.frontend, DEFAULTS.frontend, () =>
    select({
      message: 'Choose your frontend',
      choices: [
        // The backend each one can use is said here, before it is asked:
        // only .tyx pages can have the Rust API.
        { label: 'Tylix', value: 'tylix', hint: `(Recommended) .tyx pages ${dim('· Node.js, Rust or Go API')}` },
        { label: 'React', value: 'react', hint: `React + Vite ${dim('· Node.js API')}` },
        { label: 'Svelte', value: 'svelte', hint: `Svelte 5 + Vite ${dim('· Node.js API')}` },
        { label: 'Vue', value: 'vue', hint: `Vue 3 + Vite ${dim('· Node.js API')}` },
        { label: 'Angular', value: 'angular', hint: `Angular + Vite, TypeScript only ${dim('· Node.js API')}` },
      ],
    }),
  )

  // The API server: Node (default), Rust (rfcs/0001-rust-backend.md) or Go
  // (rfcs/0002). Both serve native .tyx pages only, so they are asked only for those.
  const backend = frontend === 'tylix'
    ? await resolve(options.backend, DEFAULTS.backend, () =>
        select({
          message: 'Choose your backend',
          choices: [
            { label: 'Node.js', value: 'node', hint: '(Recommended) API in JavaScript or TypeScript' },
            { label: 'Rust', value: 'rust', hint: `Preview: API in Rust, one binary ${dim('· needs cargo; no MongoDB')}` },
            { label: 'Go', value: 'go', hint: `Preview: API in Go, one binary ${dim('· needs Go; SQLite for now')}` },
          ],
        }),
      )
    : 'node'

  // Angular components need decorators, so Angular is TypeScript-only.
  const language = await resolve(
    frontend === 'angular' ? 'typescript' : options.language,
    DEFAULTS.language,
    () =>
      select({
        // With a Rust API, the language is only for what stays in
        // JavaScript or TypeScript: pages, tylix.config and migrations.
        message: backend === 'rust' || backend === 'go'
          ? `Choose your language ${dim(`for pages, config and migrations (the API is ${backend === 'go' ? 'Go' : 'Rust'})`)}`
          : 'Choose your language',
        choices: [
          {
            label: 'JavaScript',
            value: 'javascript',
            hint: '(Recommended)',
          },
          { label: 'TypeScript', value: 'typescript' },
        ],
      }),
  )

  // The Go backend runs on SQLite until step G4.
  const database = await resolve(
    backend === 'go' ? 'sqlite' : options.database,
    DEFAULTS.database,
    () =>
      select({
        message: 'Choose your database',
        choices: [
          { label: 'SQLite', value: 'sqlite', hint: 'Great for development' },
          { label: 'PostgreSQL', value: 'postgres', hint: 'Advanced SQL' },
          { label: 'MySQL', value: 'mysql', hint: 'Production ready' },
          { label: 'MariaDB', value: 'mariadb', hint: 'Open-source MySQL fork' },
          { label: 'CockroachDB', value: 'cockroach', hint: 'Distributed SQL, PostgreSQL compatible' },
          // The Rust backend speaks SQL only.
          ...(backend === 'rust' ? [] : [{ label: 'MongoDB', value: 'mongodb', hint: 'Document database' }]),
        ],
      }),
  )

  let databaseUser = ''
  let databasePassword = ''
  if (['postgres', 'mysql', 'mariadb', 'cockroach'].includes(database)) {
    const defaultUser = database === 'postgres' ? 'postgres' : 'root'

    databaseUser = await resolve(options.databaseUser, defaultUser, async () => {
      const detectedUsers = detectDatabaseUsers(database)

      const choices = detectedUsers
        ? detectedUsers.map((name) => ({
            label: name,
            value: name,
            hint: name === defaultUser ? 'Default admin user' : undefined,
          }))
        : [
            {
              label: defaultUser,
              value: defaultUser,
              hint: 'Common default — not verified',
            },
          ]

      choices.push({ label: 'Custom…', value: '__custom__' })

      const userChoice = await select({
        message: detectedUsers
          ? 'Database User (detected from your local server)'
          : 'Database User',
        choices,
      })

      if (userChoice !== '__custom__') return userChoice

      printDivider(110)
      return text({
        message: 'Enter database username',
        initial: defaultUser,
      })
    })

    // A local CockroachDB (start-single-node --insecure) has no password.
    databasePassword = await resolve(options.databasePassword, '', () =>
      password({
        message: `Enter the password for the "${databaseUser}" user`,
      }),
    )
  }

  // Every project is a full Starter App, so authentication (login,
  // register, dashboard, posts) is always included. The steps still read
  // config.authEnabled, so it stays on the config.
  const authEnabled = true

  const styling = await resolve(options.styling, DEFAULTS.styling, () =>
    select({
      message: 'Styling',
      choices: [
        { label: 'Tailwind CSS', value: 'tailwind' },
        { label: 'Plain CSS', value: 'plain-css' },
      ],
    }),
  )

  // An installable, offline-ready app (tylix make:pwa after install).
  const pwa = await resolve(options.pwa, DEFAULTS.pwa, () =>
    confirm({ message: 'Installable app (PWA)?', initial: false }),
  )

  // Every project starts from the Starter App (landing page, posts,
  // dashboard): deleting pages is quicker than writing them.
  const starter = 'starter'

  const packageManager = await resolve(
    options.packageManager,
    DEFAULTS.packageManager,
    () =>
      select({
        message: 'Package Manager',
        choices: [
          { label: 'npm', value: 'npm' },
          { label: 'pnpm', value: 'pnpm' },
        ],
      }),
  )

  const gitInit = await resolve(options.gitInit, DEFAULTS.gitInit, () =>
    confirm({ message: 'Initialize Git?' }),
  )

  const installNow = await resolve(
    options.installNow,
    DEFAULTS.installNow,
    () => confirm({ message: 'Install dependencies now?' }),
  )

  console.log(bold('Configuration'))
  console.log(`Project Name      ${accent(projectName)}`)
  console.log(
    `Frontend          ${accent(FRONTEND_LABELS[frontend] ?? frontend)}`,
  )
  console.log(
    `Backend           ${backend === 'rust' || backend === 'go' ? `${accent(backend === 'go' ? 'Go' : 'Rust')} ${dim('(server/)')}` : accent('Node.js')}`,
  )
  console.log(
    `Language          ${accent(language === 'javascript' ? 'JavaScript' : 'TypeScript')}`,
  )
  console.log(`Database          ${accent(DATABASE_LABELS[database] ?? database)}`)
  if (databaseUser) {
    console.log(`Database User     ${accent(databaseUser)}`)
  }
  console.log(`Authentication    ${green('Included')}`)
  console.log(`Styling           ${accent(styling)}`)
  console.log(`PWA               ${pwa ? green('Yes') : dim('No')}`)
  console.log(`Package Manager   ${accent(packageManager)}`)
  console.log(`Git               ${gitInit ? green('Yes') : dim('No')}`)
  printDivider(54)

  // The final confirmation is only for humans. Saying what the keys do
  // matters here: a lone highlighted line reads like a label, not a
  // question waiting for Enter.
  if (!nonInteractive) {
    const go = await select({
      message: `${bold('Ready to create the project?')} ${dim('↑/↓ to choose, Enter to confirm, Ctrl+C to quit')}`,
      choices: [
        { label: 'Create project', value: true, hint: dim('press Enter') },
        { label: 'Cancel', value: false },
      ],
    })
    if (!go) {
      console.log(dim('\nCancelled. Nothing was created.'))
      process.exit(0)
    }
  }

  return {
    projectName,
    frontend,
    language,
    database,
    databaseUser,
    databasePassword,
    authEnabled,
    styling,
    starter,
    packageManager,
    gitInit,
    installNow,
    pwa,
    backend,
  }
}

async function runBuildSteps(config) {
  console.log(`\n${bold('Creating your Tylix application...')}\n`)

  const pm = getPackageManager(config)
  const targetDir = path.join(process.cwd(), config.projectName)

  const steps = [
    {
      label: 'Creating project structure',
      fn: () => createProjectStructure(config),
    },
  ]
  if (config.installNow) {
    steps.push({
      label: 'Installing packages',
      fn: ({ update }) => installPackages(config, { onProgress: update }),
      // Takes most of the time, so it gets most of the bar (set below).
      heavy: true,
    })
  }
  // Connection details and mail settings live in .env (written by
  // createProjectStructure); tylix.config only holds project options.
  steps.push(
    { label: 'Configuring compiler', fn: () => writeCompilerConfig(config) },
    { label: 'Configuring ORM', fn: () => writeOrmConfig(config) },
    { label: 'Writing project config', fn: () => writeDatabaseConfig(config) },
    { label: 'Configuring styling', fn: () => writeStylingConfig(config) },
  )
  // React, Svelte, ...: a frontend served through Vite instead of .tyx pages.
  const hosted = config.frontend !== 'tylix'
  if (!hosted) {
    steps.push({ label: 'Creating HTML shell', fn: () => writeIndexHtml(config) })
  }

  if (config.authEnabled) {
    steps.push({
      label: 'Generating authentication',
      fn: () => generateAuth(config),
      optional: !config.installNow,
      warningMessage: `Authentication was not generated because dependencies weren't installed. Run "cd ${config.projectName} && ${installCommand(pm)} && ${execCommand(pm, 'tylix make:auth')} && ${runScriptCommand(pm, 'migrate')}".`,
    })
  }
  if (hosted) {
    steps.push({
      label: `Creating ${FRONTEND_LABELS[config.frontend]} frontend`,
      fn: () => writeFrontend(config),
    })
  } else {
    steps.push({
      label: 'Creating capabilities',
      fn: () => writeCapabilities(config),
    })

    steps.push({
      label: 'Creating Home page',
      fn: () => writePage(config, 'Home'),
    })
  }

  if (!hosted) {
    steps.push({
      label: 'Creating Not Found page',
      fn: () => writePage(config, '_not_found'),
    })
    steps.push({
      label: 'Creating error pages',
      fn: async () => {
        await writePage(config, 'errors/4xx')
        await writePage(config, 'errors/5xx')
      },
    })
  }

  if (!hosted && config.authEnabled) {
    steps.push(
      { label: 'Creating Login page', fn: () => writePage(config, 'Login') },
      {
        label: 'Creating Register page',
        fn: () => writePage(config, 'Register'),
      },
      {
        label: 'Creating password reset pages',
        fn: async () => {
          await writePage(config, 'forgot-password')
          await writePage(config, 'reset-password')
        },
      },
      { label: 'Creating dashboard', fn: () => writePage(config, 'Dashboard') },
      {
        label: 'Creating Mail page',
        fn: () => writePage(config, 'dashboard/Mail'),
      },
    )
  }

  // backend: 'rust' or 'go': the API is server/, so the Node API folders
  // (routes, controllers, validators, middleware) are left out.
  const rust = config.backend === 'rust'
  const golang = config.backend === 'go'
  // Rust or Go: the API is a binary built from server/.
  const compiled = rust || golang
  if (!compiled) steps.push({ label: 'Creating middleware', fn: () => writeMiddleware(config) })
  if (!hosted) {
    steps.push(
      { label: 'Creating layouts', fn: () => writeLayout(config) },
      { label: 'Creating components', fn: () => writeComponents(config) },
    )
  }
  if (rust) {
    steps.push(
      { label: 'Creating backend folders', fn: () => writeBackendStructure(config) },
      { label: 'Creating the Rust backend', fn: () => writeRustBackend(config) },
    )
  } else if (golang) {
    steps.push(
      { label: 'Creating backend folders', fn: () => writeBackendStructure(config) },
      { label: 'Creating the Go backend', fn: () => writeGoBackend(config) },
      {
        label: 'Fetching Go modules',
        fn: () => fetchGoModules(config),
        optional: true,
        warningMessage: fetchGoModulesHint(config),
      },
    )
  } else {
    steps.push(
      { label: 'Creating API routes', fn: () => writeApiRoutes(config) },
      { label: 'Creating backend folders and tests', fn: () => writeBackendStructure(config) },
    )
  }

  if (config.authEnabled) {
    steps.push(
      {
        label: 'Creating Post feature',
        fn: () => generatePostBoilerplate(config),
      },
      {
        label: hosted ? 'Creating public Posts routes' : 'Creating public Posts pages',
        fn: async () => {
          if (!hosted) {
            await writePage(config, 'posts/Index')
            await writePage(config, 'posts/[id]')
          }
          if (!compiled) await writePublicPostRoutes(config)
        },
      },
    )
  }
  if (compiled) {
    // After make:auth and the Post feature: they write the posts and users
    // models and migrations the Rust or Go app uses, and Node controllers it doesn't.
    steps.push({ label: 'Removing the Node API (served by server/)', fn: () => pruneNodeApi(config) })
  }
  if (config.pwa) {
    steps.push({
      label: 'Making it an installable app (PWA)',
      fn: () => generatePwa(config),
      optional: true,
      warningMessage: `The PWA was not set up. Run "cd ${config.projectName} && ${execCommand(pm, 'tylix make:pwa')}".`,
    })
  }
  // Marked optional: a bad password or an unreachable database server
  // shouldn't abort the whole scaffold. The project is still fully
  // usable without migrations having run -- the dev can fix their
  // .env and run `tylix migrate` by hand afterwards.
  steps.push({
    label: 'Creating migrations',
    fn: () => runMigrations(config),
    optional: true,
    warningMessage:
      "Couldn't connect to the database to run migrations — that's okay, you can always configure it later in your .env file and run `tylix migrate` yourself.",
  })
  if (config.gitInit) {
    steps.push({
      label: 'Initializing Git repository',
      fn: () => initGit(config),
    })
  }

  const warnings = []
  // A heavy step gets 60% of the bar; the rest share 40% evenly.
  const heavy = steps.filter((s) => s.heavy).length
  const light = steps.length - heavy
  const heavyWeight = heavy && light ? (light * 1.5) / heavy : 1
  const progress = createProgressBar(steps.map((s) => (s.heavy ? heavyWeight : 1)))
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    progress.render(step.label, i)
    // Long steps (installing packages) report progress within the step.
    const update = (fraction, detail) =>
      progress.update(step.label, i, fraction, detail)
    try {
      await step.fn({ update })
    } catch (err) {
      if (!step.optional) {
        // Start on a fresh line so the message isn't glued to the progress bar.
        console.log()
        console.log(red(`✖ ${step.label} failed`))

        // Remove the half-built project so a retry starts from zero
        // instead of hitting "Directory already exists". Step 0 is
        // skipped on purpose: if it failed because the directory was
        // already there, that directory is the user's, not ours.
        // createProjectStructure cleans up after its own failures.
        if (i > 0) {
          await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {})
          console.log(dim(`Removed the incomplete "${config.projectName}" folder.`))
        }

        throw err
      }
      warnings.push(
        step.warningMessage ?? `Skipped "${step.label}": ${err.message}`,
      )
    }
  }
  progress.render('Done', steps.length)
  console.log()

  for (const message of warnings) {
    console.log(yellow(`⚠ ${message}`))
  }
  if (warnings.length) console.log()
}

function printSuccessScreen(config) {
  const pm = getPackageManager(config)

  printHeavyDivider()
  console.log(`${leds()}  ${bold('Success!')} Your application has been created.\n`)

  console.log(bold('Project'))
  console.log(`📁 ${accent(config.projectName)}\n`)

  printSection(
    'Pages',
    config.authEnabled
      ? ['Home', 'Login', 'Register', 'Dashboard']
      : ['Home'],
  )
  console.log()

  if (config.authEnabled) {
    printSection('Authentication', [
      'Login',
      'Register',
      'Continue with Google / GitHub',
      'Password Reset',
      'Email Verification',
    ])
    console.log()
  }

  console.log(bold('Database'))
  console.log(`${green('✓')} ${DATABASE_LABELS[config.database] ?? config.database}\n`)

  // Only list routes that actually exist for this configuration.
  if (config.backend === 'rust') {
    console.log(bold('Backend'))
    console.log(`${green('✓')} Rust ${dim('server/ (routes in server/src/routes/)')}\n`)
  }
  if (config.backend === 'go') {
    console.log(bold('Backend'))
    console.log(`${green('✓')} Go ${dim('server/ (routes in server/routes/)')}\n`)
  }

  if (config.authEnabled) {
    console.log(bold('API'))
    if (config.backend === 'rust' || config.backend === 'go') console.log('GET    /api/hello')
    console.log('POST   /api/register')
    console.log('POST   /api/login')
    console.log('POST   /api/auth/refresh')
    console.log('POST   /api/auth/logout')
    console.log('GET    /api/auth/verify-email')
    console.log('POST   /api/auth/forgot-password')
    console.log('POST   /api/auth/reset-password')
    console.log('POST   /api/auth/change-password')
    console.log('GET    /api/auth/sessions')
    console.log('POST   /api/auth/logout-all')
    console.log('GET    /api/me')
    console.log('GET    /api/auth/providers')
    console.log('GET    /api/auth/oauth/:provider')
    console.log('GET    /api/auth/oauth/:provider/callback')
    console.log('GET    /api/posts')
    console.log('POST   /api/posts')
    console.log('GET    /api/posts/:id')
    console.log('DELETE /api/posts/:id')
    console.log('GET    /api/public/posts')
    console.log('GET    /api/public/posts/:id')
    console.log('POST   /api/uploads')
    console.log('GET    /dashboard')
  }
  printHeavyDivider()

  // Commands you type are cyan; names and links you open stay cyanBright.
  console.log(bold('Next Steps'))
  console.log(cyan(`cd ${config.projectName}`))
  if (!config.installNow) {
    console.log(cyan(installCommand(pm)))
  }
  console.log(cyan(runScriptCommand(pm, 'dev')))
  if (config.backend === 'rust') {
    console.log(dim('\nThe first "dev" compiles server/ with cargo, which takes a minute or two.'))
  }
  if (config.backend === 'go') {
    console.log(dim('\nThe first "dev" compiles server/ with go build, which takes a few seconds.'))
  }
  if (config.authEnabled) {
    console.log(
      dim('\nSocial sign-in: add GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET and'),
    )
    console.log(
      dim('GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET to .env (callback URLs are listed there).'),
    )
  }
  printHeavyDivider()

  console.log(bold('Development Server'))
  console.log(accent('http://localhost:3000\n'))
  console.log(bold('Documentation'))
  console.log(accent('https://tylix.dev/docs\n'))
  console.log(bold('Discord'))
  console.log(accent('https://discord.gg/tylix\n'))
  console.log(bold('GitHub'))
  console.log(accent('https://github.com/tylixjs'))
  printHeavyDivider()

  console.log(`${hex(BRAND.blue, 'blue')('▰▰▰')} ${bold('Happy building with Tylix')}`)
}

export async function scaffold({
  projectName: initialProjectName,
  options = {},
} = {}) {
  const config = await runWizard(initialProjectName, options)
  await runBuildSteps(config)
  printSuccessScreen(config)
}