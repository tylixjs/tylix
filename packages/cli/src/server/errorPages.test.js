import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { diagnoseTyx } from '@tylix/compiler'
import { errorPageCandidates, isErrorPageFile } from './createApp.js'
import { errorPageSource } from '../commands/makeErrorPage.js'

const pages = '/project/app/pages'

test('only <status>.tyx, 4xx.tyx and 5xx.tyx directly in errors/ are error pages', () => {
  for (const name of ['404.tyx', '501.tyx', '4xx.tyx', '5xx.tyx']) {
    assert.equal(isErrorPageFile(pages, path.join(pages, 'errors', name)), true, name)
  }
  for (const file of [
    path.join(pages, 'errors', 'Help.tyx'),
    path.join(pages, 'errors', '3xx.tyx'),
    path.join(pages, 'errors', 'nested', '404.tyx'),
    path.join(pages, 'docs', 'errors', '404.tyx'),
    path.join(pages, '404.tyx'),
  ]) {
    assert.equal(isErrorPageFile(pages, file), false, file)
  }
})

test('a status looks for its own page, then its family', () => {
  assert.deepEqual(errorPageCandidates(503), ['503.tyx', '5xx.tyx'])
  assert.deepEqual(errorPageCandidates(404), ['404.tyx', '4xx.tyx'])
})

test('make:error-page output compiles and type-checks', () => {
  for (const status of ['4xx', '5xx', '404', '501']) {
    const { diagnostics } = diagnoseTyx(errorPageSource(status), { typecheck: true })
    assert.deepEqual(diagnostics, [], status)
  }
})
