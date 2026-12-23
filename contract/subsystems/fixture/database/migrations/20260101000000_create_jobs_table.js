export const up = async (schema) => {
  await schema.createTable('jobs', (table) => {
    table.increments('id')
    table.string('job')
    table.text('payload')
    table.string('status')
    table.integer('attempts')
    table.text('error')
    table.datetime('available_at')
    table.string('traceparent')
    table.timestamps()
    table.index(['status', 'available_at'])
  })
}

export const down = async (schema) => {
  await schema.dropTable('jobs')
}
