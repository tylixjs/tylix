// Tinker's helpers for what an app is made of (docs/roadmap/TINKER.md, P1
// and P2): the database's structure, relations, observers, jobs, the
// schedule and the app's state. They print.
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { inspect } from 'node:util'
import { JobRecord, Scheduler, getStore } from '@tylix/core'
import { ConnectionManager, OBSERVER_EVENTS, observersOf, tableColumns, tableForeignKeys, tableIndexes } from '@tylix/orm'
import { checkMigrations, createReporter, warn } from '../commands/doctor.js'
import { localJobNames, retryFailedJobs } from '../commands/queueWork.js'
import { appModuleUrl } from './modules.js'

const tableNameOf = (target) => (typeof target?.getTable === 'function' ? target.getTable() : target)
const print = (...args) => console.log(...args)

// ---- The database's structure ----

export function databaseHelpers({ show }) {
  const adapter = () => ConnectionManager.getAdapter()
  const structure = (name, read) => async (target) => {
    const table = tableNameOf(target)
    if (typeof table !== 'string' || !table) throw new Error(`Name a table or a model: ${name}("posts").`)
    const rows = await read(adapter(), table)
    if (rows.length) await show(rows)
    else print(`"${table}" has none.`)
    if (name === 'describe' && adapter().dialect === 'mongodb') print('MongoDB has no fixed columns: these are the fields of up to 100 documents.')
  }
  const yesNo = (value) => (value ? 'yes' : '')
  return {
    describe: structure('describe', async (db, table) =>
      (await tableColumns(db, table)).map((c) => ({ column: c.name, type: c.type, nullable: yesNo(c.nullable), default: c.default ?? '', key: c.key })),
    ),
    indexes: structure('indexes', async (db, table) =>
      (await tableIndexes(db, table)).map((i) => ({ index: i.name, columns: i.columns.join(', '), kind: i.primary ? 'primary' : i.unique ? 'unique' : '' })),
    ),
    foreignKeys: structure('foreignKeys', async (db, table) =>
      (await tableForeignKeys(db, table)).map((f) => ({ column: f.columns.join(', '), references: `${f.table}.${f.references.join(', ')}`, 'on delete': f.onDelete, name: f.name ?? '' })),
    ),
  }
}

// ---- Models ----

const isModel = (value) => typeof value === 'function' && typeof value.getTable === 'function'

/** "user  belongsTo User (user_id)" for each declared relation. */
export function relationLines(model) {
  return Object.entries(model.relations ?? {}).map(([name, relation]) => {
    let target
    try {
      target = isModel(relation.target) ? relation.target : relation.target()
    } catch (error) {
      return [name, `${relation.kind} (its model can't be read: ${error.message})`]
    }
    return [name, `${relation.kind} ${target?.name ?? '(not a model)'} (${relation.foreignKey})`]
  })
}

function printPairs(pairs) {
  const width = Math.max(...pairs.map(([name]) => name.length))
  for (const [name, text] of pairs) print(`  ${name.padEnd(width)}  ${text}`)
}

export const modelHelpers = {
  relations(model) {
    if (!isModel(model)) throw new Error('Pass a model, such as relations(Post).')
    const lines = relationLines(model)
    if (!lines.length) return print(`${model.name} declares no relations (static relations = { ... }).`)
    print(model.name)
    printPairs(lines)
    print(`Load them with ${model.name}.with("${lines[0][0]}").get().`)
  },
  observers(model) {
    if (!isModel(model)) throw new Error('Pass a model, such as observers(Post).')
    const list = observersOf(model)
    if (!list.length) return print(`${model.name} has no observers.`)
    print(model.name)
    printPairs(
      list.map((observer) => {
        const name = observer.constructor && observer.constructor !== Object ? observer.constructor.name : '(object)'
        return [name, OBSERVER_EVENTS.filter((event) => typeof observer[event] === 'function').join(', ') || '(no hooks)']
      }),
    )
  },
}

// ---- Jobs ----

const STATUSES = ['pending', 'processing', 'done', 'failed']

export function queueHelpers({ baseDir, compiled, show, writes, wrap }) {
  const Job = () => wrap(JobRecord)
  // Which worker runs a job: Node for the ones in app/jobs, else the
  // compiled backend's.
  const jobs = async ({ status = null, limit = 50 } = {}) => {
    if (status !== null && !STATUSES.includes(status)) throw new Error(`jobs({ status }) is one of ${STATUSES.join(', ')}.`)
    const query = JobRecord.query().orderBy('id', 'DESC').limit(limit)
    const found = await (status ? query.where('status', status) : query.whereIn('status', ['pending', 'processing'])).get()
    if (!found.length) return print(status ? `No ${status} jobs.` : 'No jobs are waiting or running.')
    const local = new Set(await localJobNames(baseDir))
    await show(
      found.map((job) => ({
        id: job.id,
        job: job.job,
        status: job.status,
        attempts: job.attempts ?? 0,
        'runs on': local.has(job.job) ? 'Node (app/jobs)' : (compiled?.label ?? 'no handler in app/jobs'),
        payload: job.payload,
        ...(job.available_at && job.status === 'pending' ? { 'not before': job.available_at } : {}),
        ...(job.error ? { error: String(job.error).split('\n')[0] } : {}),
      })),
    )
  }
  return {
    jobs,
    failedJobs: (options) => jobs({ ...options, status: 'failed' }),
    retryJob: writes('retryJob()', async (...ids) => {
      const wanted = ids.flat()
      if (!wanted.length) throw new Error('Name the job: retryJob(12), or several: retryJob(12, 13).')
      const retried = await retryFailedJobs(wanted)
      for (const id of wanted) print(retried.includes(id) ? `✔ Job #${id} is back on the queue.` : `Job #${id} is not a failed job.`)
    }),
    forgetJob: writes('forgetJob()', async (...ids) => {
      const wanted = ids.flat()
      if (!wanted.length) throw new Error('Name the job: forgetJob(12).')
      for (const id of wanted) {
        const deleted = await Job().where('id', id).where('status', 'failed').delete()
        print(deleted ? `✔ Job #${id} is deleted.` : `Job #${id} is not a failed job.`)
      }
    }),
  }
}

// ---- The schedule ----

const every = (ms) => (ms % 3600000 === 0 ? `${ms / 3600000}h` : ms % 60000 === 0 ? `${ms / 60000}m` : `${ms / 1000}s`)
const two = (n) => String(n).padStart(2, '0')

// `daily` tasks run in the server's time zone.
export function nextDaily(hour, minute, now = new Date()) {
  const next = new Date(now)
  next.setHours(hour, minute, 0, 0)
  if (next <= now) next.setDate(next.getDate() + 1)
  return next
}
const localTime = (date) => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`

export function scheduleHelper({ baseDir, ext, compiled, describe, show }) {
  return async function schedule() {
    const rows = []
    if (compiled) {
      // "<name> (every 5m)" or "<name> (daily 03:00)".
      for (const text of (await describe()).schedule ?? []) {
        const [, name, when] = /^(.*) \((.*)\)$/.exec(text) ?? [null, text, '']
        const daily = /^daily (\d+):(\d+)$/.exec(when)
        rows.push({ task: name, runs: when, next: daily ? localTime(nextDaily(Number(daily[1]), Number(daily[2]))) : '', 'runs on': compiled.label })
      }
    }
    const file = path.join(baseDir, 'app', `schedule.${ext}`)
    if (!rows.length && existsSync(file)) {
      const mod = await import(appModuleUrl(file))
      if (typeof mod.schedule !== 'function') throw new Error(`app/schedule.${ext} must export a function named "schedule".`)
      const scheduler = new Scheduler()
      await mod.schedule(scheduler)
      scheduler.tasks.forEach((task, i) => {
        const daily = task.type === 'daily'
        rows.push({
          task: task.handler?.name || `task ${i + 1}`,
          runs: daily ? `daily ${two(task.hour)}:${two(task.minute)}` : `every ${every(task.interval)}`,
          next: daily ? localTime(nextDaily(task.hour, task.minute)) : '',
          'runs on': 'Node',
        })
      })
    }
    if (!rows.length) return print(`Nothing is scheduled${compiled ? `: ${compiled.hints.schedule}` : ` (app/schedule.${ext})`}.`)
    await show(rows)
    print('They run while "tylix schedule:work" does.')
  }
}

// ---- The app ----

const WAITING_MS = 5 * 60_000
const duration = (ms) => (ms < 2 * 3_600_000 ? `${Math.round(ms / 60_000)} minutes` : ms < 48 * 3_600_000 ? `${Math.round(ms / 3_600_000)} hours` : `${Math.round(ms / 86_400_000)} days`)

export function appHelpers({ baseDir, config, session, ext, compiled, state, loaded }) {
  const version = async (folder) => JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf-8').catch(() => '{}')).version ?? null
  return {
    async app() {
      const { app, store, mail, frontend } = config
      print(
        inspect(
          {
            name: app.name,
            environment: session.environment,
            backend: compiled?.label ?? 'Node',
            frontend: frontend.driver,
            versions: { tylix: await version(path.join(import.meta.dirname, '../..')), node: process.versions.node },
            database: `${session.config.database.driver} ${session.database}${session.readOnly ? ' (read-only)' : ''}`,
            store: store.driver,
            mail: mail.driver,
          },
          { colors: Boolean(process.stdout.isTTY), breakLength: 100 },
        ),
      )
    },

    // Lines in tylix doctor's form. doctor checks the project; this checks
    // what the running app needs.
    async diagnostics() {
      const { check, counts } = createReporter()
      const db = ConnectionManager.getAdapter()
      await check('database', async () => {
        await db.ping()
        return `${session.config.database.driver} ${session.database}`
      })
      const files = (await fs.readdir(path.join(baseDir, 'database', 'migrations')).catch(() => [])).filter((f) => f.endsWith(`.${ext}`)).sort()
      await check('pending migrations', () => checkMigrations(db, files))
      await check('store and cache', async () => {
        const store = getStore()
        await store.get('tinker:diagnostics')
        return store.driver
      })
      await check('jobs', async () => {
        const counted = (status) => JobRecord.query().where('status', status).count()
        let waiting, failed, oldest
        try {
          ;[waiting, failed, oldest] = [await counted('pending'), await counted('failed'), await JobRecord.query().where('status', 'pending').orderBy('id', 'ASC').first()]
        } catch {
          return 'no jobs table'
        }
        const text = `${waiting} waiting, ${failed} failed`
        const since = oldest && Date.now() - new Date(oldest.available_at ?? oldest.updated_at ?? oldest.created_at).getTime()
        if (since > WAITING_MS) return warn(`${text}; the oldest has waited ${duration(since)}: is "tylix queue:work" running?`)
        return failed ? warn(`${text}: failedJobs() lists them`) : text
      })
      await check('mail', async () => {
        const { mail } = config
        if (mail.driver !== 'smtp') return `${mail.driver}${mail.driver === 'log' ? ': messages are logged, not sent' : ''}`
        if (!mail.host) throw new Error('MAIL_DRIVER is smtp but MAIL_HOST is not set')
        return `smtp ${mail.host}:${mail.port} (not tried)`
      })
      if (compiled) {
        await check(`${compiled.label} build`, async () => {
          const release = await compiled.binary(baseDir, { release: session.production })
          return existsSync(release) ? path.relative(baseDir, release) : warn('not built yet: the first request() builds it')
        })
        await check(compiled.toolchainName, async () => {
          try {
            return await compiled.toolchainVersion()
          } catch (error) {
            return warn(error.message)
          }
        })
      } else {
        await check('API', async () => {
          const { app, error } = state()
          if (!app) throw new Error(`could not be built: ${error}. Fix it and run reload.routes()`)
          return `${app.routes.length} routes`
        })
      }
      await check('models and services', async () => {
        const { names, failed } = loaded()
        if (failed.length) throw new Error(`could not load ${failed.join(', ')}`)
        return names.length ? names.join(', ') : 'none'
      })
      print(counts.fail ? `${counts.fail} problem${counts.fail === 1 ? '' : 's'}.` : counts.warn ? 'Working, with warnings.' : 'All good.')
    },
  }
}
