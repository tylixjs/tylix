import fs from 'node:fs/promises'
import path from 'node:path'
import { detectLanguage, exists } from '@tylix/shared'

// A Rust app sends mail with ctx.mail() and needs only the view.
async function makeRustMail(name, baseDir) {
  const viewName = name.charAt(0).toLowerCase() + name.slice(1)
  const viewPath = path.join(baseDir, 'resources', 'mail', `${viewName}.html`)
  if (await exists(viewPath)) throw new Error(`${path.relative(baseDir, viewPath)} already exists.`)
  await fs.mkdir(path.dirname(viewPath), { recursive: true })
  await fs.writeFile(viewPath, `<h1>${name}</h1>\n<p>{{ message }}</p>\n`)
  console.log(`\n✔ Mail view created: ${path.relative(baseDir, viewPath)}`)
  console.log(`  Send it from a route or job (Rust):`)
  console.log(`    ctx.mail()?.send(Message::new().to(email).subject("${name}").view("${viewName}", json!({ "message": "..." }))).await?;\n`)
}

// A Go app sends it with c.Mail().Send and needs only the view too.
async function makeGoMail(name, baseDir) {
  const viewName = name.charAt(0).toLowerCase() + name.slice(1)
  const viewPath = path.join(baseDir, 'resources', 'mail', `${viewName}.html`)
  if (await exists(viewPath)) throw new Error(`${path.relative(baseDir, viewPath)} already exists.`)
  await fs.mkdir(path.dirname(viewPath), { recursive: true })
  await fs.writeFile(viewPath, `<h1>${name}</h1>\n<p>{{ message }}</p>\n`)
  console.log(`\n✔ Mail view created: ${path.relative(baseDir, viewPath)}`)
  console.log(`  Send it from a route (Go):`)
  console.log(`    err := c.Mail().Send(c.Context(), mail.Message{To: []string{email}, Subject: "${name}", View: "${viewName}", Data: map[string]any{"message": "..."}})\n`)
}

export async function makeMail(name) {
  const baseDir = process.cwd()
  const { rustCrate, goApp } = await import('./makeRust.js')
  if (await rustCrate(baseDir)) return makeRustMail(name, baseDir)
  if (await goApp(baseDir)) return makeGoMail(name, baseDir)
  const mailDir = path.join(baseDir, 'app', 'mail')
  const viewsDir = path.join(baseDir, 'resources', 'mail')
  await fs.mkdir(mailDir, { recursive: true })
  await fs.mkdir(viewsDir, { recursive: true })

  const language = await detectLanguage(baseDir)
  const ext = language === 'typescript' ? 'ts' : 'js'
  const isTs = language === 'typescript'

  const className = `${name}Mail`
  const viewName = name.charAt(0).toLowerCase() + name.slice(1)

  const mailablePath = path.join(mailDir, `${className}.${ext}`)
  const source = isTs
    ? `import { Mailable } from '@tylix/mail'

export class ${className} extends Mailable {
  constructor(private data: Record<string, unknown> = {}) {
    super()
  }

  build() {
    return {
      subject: '${name}',
      view: '${viewName}',
      data: this.data,
    }
  }
}
`
    : `import { Mailable } from '@tylix/mail'

export class ${className} extends Mailable {
  constructor(data = {}) {
    super()
    this.data = data
  }

  build() {
    return {
      subject: '${name}',
      view: '${viewName}',
      data: this.data,
    }
  }
}
`
  await fs.writeFile(mailablePath, source)

  const viewPath = path.join(viewsDir, `${viewName}.html`)
  const viewSource = `<h1>${name}</h1>
<p>{{ message }}</p>
`
  await fs.writeFile(viewPath, viewSource)

  console.log(`\n✔ Mailable created: ${path.relative(baseDir, mailablePath)}`)
  console.log(`  View: ${path.relative(baseDir, viewPath)}\n`)
}
