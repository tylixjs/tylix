import { record } from './_record.js'

// Fails its first attempt, then succeeds.
export const NodeFlaky = {
  tries: 3,
  backoff: 0,
  async handle(payload, job) {
    await record('NodeFlaky', payload, job.attempt)
    if (job.attempt === 1) throw new Error('first attempt fails')
  },
}
