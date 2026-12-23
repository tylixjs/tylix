import { announceJob } from './notify.js'
import { JobRecord } from './JobRecord.js'
import { SPAN_KIND, trace, traceparent, tracingEnabled } from '../observability/tracing.js'
import { ConnectionManager, createSchema } from '@tylix/orm'

// Whether the jobs table has the traceparent column ("tylix
// make:queue-tracing"), which ties a job to the request that queued it.
// Asked once per database.
const traced = new WeakMap()
function storesTrace() {
  const adapter = ConnectionManager.getAdapter()
  if (!traced.has(adapter)) {
    traced.set(adapter, createSchema(adapter).hasColumn('jobs', 'traceparent').catch(() => {
      traced.delete(adapter)
      return false
    }))
  }
  return traced.get(adapter)
}

// dispatch('SendInvoice', { invoiceId: 7 })
// dispatch('SendInvoice', { invoiceId: 7 }, { delay: 60 })   // run in a minute
export async function dispatch(jobName, payload = {}, options = {}) {
  if (!tracingEnabled()) return store(jobName, payload, options)
  return trace(
    `dispatch ${jobName}`,
    async () => store(jobName, payload, options, (await storesTrace()) ? traceparent() : null),
    { 'messaging.system': 'tylix', 'messaging.operation.name': 'send', 'messaging.destination.name': jobName },
    { kind: SPAN_KIND.producer },
  )
}

async function store(jobName, payload, options, parent = null) {
  const delay = Number(options.delay ?? 0)
  const record = {
    job: jobName,
    payload: JSON.stringify(payload),
    status: 'pending',
    attempts: 0,
  }
  if (parent) record.traceparent = parent
  // Only set when delayed, so a jobs table made before retries (no
  // available_at column) keeps working for jobs that run at once.
  if (delay > 0) record.available_at = new Date(Date.now() + delay * 1000).toISOString()
  try {
    const job = await JobRecord.create(record)
    if (!(delay > 0)) await announceJob(jobName)
    return job
  } catch (err) {
    if (delay > 0 && /available_at/.test(err.message)) {
      throw new Error('dispatch(..., { delay }) needs the available_at column on the jobs table. Run "tylix make:queue-retries" then "tylix migrate".', { cause: err })
    }
    throw err
  }
}
