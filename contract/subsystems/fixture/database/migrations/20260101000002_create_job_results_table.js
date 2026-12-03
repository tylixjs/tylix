// What the conformance jobs write when they run: which worker ran which
// job, with which payload, on which attempt.
export const up = async (schema) => {
  await schema.createTable('job_results', (table) => {
    table.increments('id')
    table.string('worker')
    table.string('job')
    table.text('payload')
    table.integer('attempt')
    table.timestamps()
  })
}

export const down = async (schema) => {
  await schema.dropTable('job_results')
}
