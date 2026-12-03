export const up = async (schema) => {
  await schema.createTable('mail_logs', (table) => {
    table.increments('id')
    table.string('recipient')
    table.string('subject')
    table.text('body')
    table.string('driver')
    table.string('status')
    table.text('error')
    table.timestamps()
  })
}

export const down = async (schema) => {
  await schema.dropTable('mail_logs')
}
