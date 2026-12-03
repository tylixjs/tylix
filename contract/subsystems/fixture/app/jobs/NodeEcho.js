import { record } from './_record.js'

export const NodeEcho = {
  async handle(payload, job) {
    await record('NodeEcho', payload, job.attempt)
  },
}
