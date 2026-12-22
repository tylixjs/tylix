import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createProjectStructure } from './createProjectStructure.js'

test("a new app's .gitignore covers secrets, the database and generated files", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-structure-'))
  const cwd = process.cwd()
  process.chdir(dir)
  try {
    await createProjectStructure({ projectName: 'app1', frontend: 'tylix', backend: 'node', language: 'javascript', database: 'sqlite', styling: 'tailwind', auth: true })
    const lines = (await fs.readFile(path.join('app1', '.gitignore'), 'utf8')).split('\n')
    for (const entry of ['node_modules/', 'database.sqlite', '.env', '.tylix/', '.tylix_tinker_history', 'public/tailwind.css']) assert.ok(lines.includes(entry), entry)
  } finally {
    process.chdir(cwd)
    await fs.rm(dir, { recursive: true, force: true })
  }
})
