export const up = async (schema) => {
  await schema.createTable('jobs', (table) => {
    table.increments('id')
    table.string('job')
    table.text('payload')
    table.string('status')
    table.integer('attempts')
    table.text('error')
    table.datetime('available_at')
    table.timestamps()
  })
}

export const down = async (schema) => {
  await schema.dropTable('jobs')
}
