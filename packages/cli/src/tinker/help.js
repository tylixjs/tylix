// help(): the overview. help("request"), help(Post): one thing in detail.

const overview = ({ compiled, ext }) => `
CRUD (no "await" needed)
  Customer.all()                          every row
  Customer.find(1)                        one row by id
  Customer.findOrFail(1)                  one row, throws if missing
  Customer.create({ name: "Ann" })        insert (fillable fields only)
  Customer.update(1, { name: "Bob" })     update by id, returns the row
  Customer.delete(1)                      delete by id (always returns true)
  Customer.destroy(1, 2, 3)               delete several, returns how many existed
  Customer.first()                        first row
  Customer.count()                        number of rows
  Customer.exists()                       true if the table has any row
  Customer.paginate({ page: 2, limit: 10, where: { status: "active" } })

Find or create
  Customer.firstOrCreate({ email: "a@b.com" }, { name: "Ann" })
  Customer.updateOrCreate({ email: "a@b.com" }, { name: "Anna" })

Queries
  Customer.where("status", "active").get()
  Customer.where("age", ">", 18).latest().limit(5).get()
  Customer.where("name", "LIKE", "A%").get()
  Customer.where("status", "<>", "banned").get()
  Customer.where("email", "a@b.com").first()
  Customer.where("deleted_at", null).get()      same as whereNull
  Customer.whereNull("deleted_at").get()
  Customer.whereNotNull("email_verified_at").get()
  Customer.whereIn("id", [1, 2, 3]).get()
  Customer.whereNotIn("status", ["banned", "spam"]).get()
  Customer.latest().first()                     newest row (also: oldest())
  Customer.pluck("email")                       one column as an array
  Customer.pluck("email", "id")                 { id: email, ... }
  Customer.query().where(...).orderBy("name", "ASC").get()

  Conditions can be chained: Customer.whereNull("deleted_at").where("age", ">", 18).get()
  Operators: =  !=  <>  >  <  >=  <=  LIKE (any case)  IN  NOT IN
  Column names must be plain identifiers (letters, digits, underscore).
  IN lists take at most 1000 values and can't contain null.

Relations
  relations(Post)                               the relations a model declares
  Post.with("author", "comments.author").get()  rows with their relations
  Post.belongsTo(post, "customer_id", Customer)
  Customer.hasMany(customer, Post, "customer_id")

Your API (same middleware and auth as a real request${compiled ? `; the ${compiled.label} binary is built and started on first use` : ''})
  request("GET", "/api/posts", { as: 1 })               as user 1
  request("POST", "/api/posts", { as: 1, body: { title: "Hi", body: "…" } })
  request("GET", "/api/public/posts")                   as a guest
  routes()              every API route; 🔒 marks login-required ones

Jobs, schedule and services
  dispatch("SendWelcomeEmail", { userId: 1 })   queue a job (run: tylix queue:work)
  jobs()                jobs waiting or running    failedJobs()   the failed ones
  retryJob(12)          put a failed job back      forgetJob(12)  delete it
  schedule()            what runs when
  Services in app/services are loaded by name, like models.

Inspect
  help(Model)           table, fields, relations, row count (also info(Model))
  help("request")       more about one helper
  globals()             everything Tinker put in scope
  models()              list loaded models and their tables
  methods(Model)        list the methods a model has
  observers(Model)      the observers that run on its writes
  show(Customer)        print rows, a query or one row as a table
  reload()              read models, services and routes again after editing
                        (also reload.models(), reload.services(), reload.routes())

Database
  describe("posts")     its columns    indexes("posts")    foreignKeys("posts")
  tables()              list tables/collections in the connected database
  db.all(sql, params)   raw SELECT returning many rows
  db.get(sql, params)   raw SELECT returning one row
  db.run(sql, params)   raw INSERT/UPDATE/DELETE
  transaction(async () => { ... })   commit when it ends, roll back if it throws
  exportRows(Customer.where("status", "paid"), "paid.csv")   also .json and .xlsx
  migrate()             run pending migrations
  seed()                ${compiled ? `run the seeders the ${compiled.label} backend registers (tylix db:seed)` : `run app/seeders/DatabaseSeeder.${ext}`}

Project
  app()                 name, environment, backend, database, versions
  diagnostics()         check the database, migrations, queue, mail and API
  features()            print each feature's feature.json
  pages()               list page files (app/pages or app/views/pages)
  config()              print the resolved config (secrets masked)
  env()                 print environment variables (secrets masked)
  mail()                show the mail driver and load mailer functions
  cacheEntries()        list current cache table rows
  cache                 cache.get/set/has/forget/clear

Safety
  tylix tinker --read-only             the database refuses every write
  tylix tinker --production            open the production database, read-only
  tylix tinker --production --write    ... and change data; deletes ask first
  tylix tinker --safe                  ask before deletes and bulk updates
  --connection <url> (TINKER_DATABASE_URL)   use another database or user
  history.clear()                      forget the lines typed so far
                                       (--no-history or TINKER_HISTORY=0: never save them)

Scripting
  tylix tinker --eval 'User.count()'           prints the value, then exits
  tylix tinker --eval 'const u = await User.first(); return u.email'
                        several statements: return what should be printed
  tylix tinker --file scripts/fix-orders.js    the same, from a file
  --yes                 delete without a question    --verbose   errors with the stack

Observers run when a model writes one row here. They don't for updateWhere(),
a query's delete() and db.run(), nor for writes a Rust or Go backend makes.

REPL
  .exit / exit()        leave Tinker
  .clear                reset the current multi-line input
`

const topics = ({ compiled }) => ({
  request: `request(method, path, { as, body, headers }) -> { status, data }
Calls the app's API through its real middleware, validation and permissions,
without a server${compiled ? ` (the ${compiled.label} binary, built and started when first needed)` : ''}.
  request("GET", "/api/posts")                      as a guest
  request("GET", "/api/posts", { as: 1 })           as the user with id 1
  request("POST", "/api/posts", { as: user, body: { title: "Hi" } })
\`as\` makes a login for five minutes, signed like a real one. In production
each such request is written to the app's log with who ran it.
A read-only session refuses POST, PUT, PATCH and DELETE.`,

  db: `db: the database itself.
  db.all("SELECT * FROM posts WHERE id > ?", [10])    many rows
  db.get("SELECT * FROM posts WHERE id = ?", [1])     one row
  db.run("UPDATE posts SET title = ? WHERE id = ?", ["Hi", 1])
Always pass values in the list, not in the text. Observers don't run.
tables(), describe("posts"), indexes("posts") and foreignKeys("posts") show
what is there.`,

  reload: `reload()            models, services and routes
reload.models()     app/models
reload.services()   app/services
reload.routes()     builds the API again${compiled ? ` (the ${compiled.label} binary: rebuilt and restarted)` : ''}
Edited files are read again, also the ones they import. Rows and classes you
kept in a variable stay as they were: fetch them again. A file that can't be
loaded is reported, and its name keeps the version from before.`,

  transaction: `transaction(async () => { ... })
Every query inside is saved together when the function ends, or not at all
when it throws.
  transaction(async () => {
    await Account.update(1, { balance: 50 })
    await Account.update(2, { balance: 150 })
  })
Write await inside it. Transactions can't be nested.`,

  show: `show(value) prints a table that fits the terminal.
  show(Post)                         every row
  show(Post.where("status", "live")) a query
  show(Post.find(1))                 one row, a line per column
  show(Post.paginate({ page: 2 }))   a page
  show(db.all("SELECT ..."))
More rows than fit are shown a screen at a time.`,

  exportRows: `exportRows(rows, file, { overwrite })
  exportRows(Post, "posts.csv")
  exportRows(Post.where("status", "live"), "exports/live.xlsx")
  exportRows(db.all("SELECT ..."), "report.json")
.csv, .json or .xlsx (which needs @tylix/excel). A model or query is read a
page at a time, so the table can be of any size. Files go in the app's folder;
one that exists is kept unless { overwrite: true }. Works in a read-only session.`,

  jobs: `jobs()                       waiting and running, newest first
jobs({ status: "done", limit: 10 })   pending, processing, done or failed
failedJobs()                 with their error
retryJob(12, 13)             back on the queue, attempts reset
forgetJob(12)                deletes a failed job
dispatch("SendInvoice", { id: 7 }, { delay: 60 })   queues one, in a minute
Jobs run while "tylix queue:work" does.`,

  schedule: `schedule()
Lists the scheduled tasks and when each runs next. Times are the server's.
Tasks run while "tylix schedule:work" does; nothing runs from here.`,

  cache: `cache.get("key")   cache.has("key")   cache.set("key", value, seconds)
cache.remember("key", seconds, () => compute())
cache.forget("key")   cache.clear("prefix:")   cache.clear()
cacheEntries() lists the cache table.`,

  relations: `relations(Post) lists what the model declares in static relations.
  Post.with("author").get()                 rows with their author
  Post.with("comments.author").first()      nested
  Post.load(rows, "comments")               onto rows you have
Each relation is one query, however many rows there are.`,

  history: `history.clear() empties the history file and the session's lines.
Lines with a password, token or key are never saved. --no-history (or
TINKER_HISTORY=0) saves nothing; production sessions save only with --history.`,

  scripts: `tylix tinker --file scripts/fix-orders.js
The file sees what you see here: models, services and helpers. Write await, and
return what should be printed. There are no import lines; use
  const { x } = await import("./x.js")
--production, --write, --read-only and --yes work as for a session. An error
prints its message and line, and the command fails.`,

  diagnostics: `diagnostics() checks what the running app needs: the database, pending
migrations, the store, waiting and failed jobs, mail, the API, and the models
that loaded. "tylix doctor" checks the whole project.`,
})

const SAME = { forgetJob: 'jobs', retryJob: 'jobs', failedJobs: 'jobs', dispatch: 'jobs', describe: 'db', indexes: 'db', foreignKeys: 'db', tables: 'db', '--file': 'scripts', '--eval': 'scripts' }

/** The text for help(), help("db"), or null for a word it doesn't know. */
export function helpText(topic, about) {
  if (topic === undefined) return overview(about)
  const name = String(topic).replace(/\(\)$/, '')
  const all = topics(about)
  return Object.hasOwn(all, name) ? all[name] : Object.hasOwn(SAME, name) ? all[SAME[name]] : null
}

export const helpTopics = (about) => Object.keys(topics(about))
