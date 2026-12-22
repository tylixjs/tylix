import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { budgetBytes, budgetReport, hostedPageSizes } from './budget.js'

const code = (kilobytes) => randomBytes(kilobytes * 512).toString('hex') // compresses to about half
const chunk = (fileName, over = {}) => ({ type: 'chunk', fileName, code: code(10), imports: [], modules: {}, isEntry: false, isDynamicEntry: false, facadeModuleId: null, ...over })

test('a page is the entry, its own chunk and what they import, each counted once', () => {
  const output = [
    chunk('main.js', { isEntry: true, imports: ['vendor.js'], modules: { '/app/src/main.jsx': { renderedLength: 100 } } }),
    chunk('vendor.js', { code: code(100), modules: { '/app/node_modules/react-dom/client.js': { renderedLength: 5000 }, '/app/node_modules/react-dom/x.js': { renderedLength: 1000 }, '/app/node_modules/@tylix/react/i.js': { renderedLength: 10 } } }),
    chunk('Home.js', { isDynamicEntry: true, facadeModuleId: '/app/src/pages/Home.jsx', imports: ['vendor.js'] }),
    chunk('Chart.js', { isDynamicEntry: true, facadeModuleId: '/app/src/pages/Chart.jsx', code: code(400) }),
    { type: 'asset', fileName: 'x.css' },
  ]
  const pages = hostedPageSizes(output, '/app')
  assert.deepEqual(pages.map((p) => p.name), ['src/pages/Home.jsx', 'src/pages/Chart.jsx'])
  const [home, chart] = pages.map((p) => p.bytes / 1024)
  assert.ok(home > 55 && home < 75, `${home}`)
  assert.ok(chart > 230 && chart < 290, `${chart}`)
  assert.deepEqual(pages[0].modules, [
    { name: 'src/main.jsx', bytes: 100 },
    { name: 'react-dom', bytes: 6000 },
    { name: '@tylix/react', bytes: 10 },
  ])
  const report = budgetReport(pages, 200 * 1024)
  assert.match(report[0], /1 page loads more than 200 KB/)
  assert.match(report[1], /src\/pages\/Chart\.jsx/)
  assert.ok(report.some((line) => /5\.9 KB {2}react-dom/.test(line)), report.join('\n'))
  assert.match(budgetReport(pages, 1024 * 1024)[0], /^✔ .*at most/)
  assert.deepEqual(budgetReport(pages, 0), [])
})

test('build.budgetKb', () => {
  assert.equal(budgetBytes({}), 200 * 1024)
  assert.equal(budgetBytes({ build: { budgetKb: 0 } }), 0)
  assert.throws(() => budgetBytes({ build: { budgetKb: '1mb' } }), /build\.budgetKb must be a number/)
})
