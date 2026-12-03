import { record } from './_record.js'

// Fails every attempt; a permanent error on the second.
export const NodeFails = {
  tries: 5,
  backoff: 0,
  async handle(payload, job) {
    await record('NodeFails', payload, job.attempt)
    if (job.attempt === 2) throw Object.assign(new Error('gave up'), { retryable: false })
    throw new Error('always fails')
  },
}
