import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MAX_URLS, robotsTxt, routePaths, sitemapFiles, sitemapSettings, sitemapUrls, writeSeoFiles } from './sitemap.js'

const page = (id, p, extra = {}) => ({ id, path: p, params: [...p.matchAll(/:(\w+)/g)].map((m) => m[1]), meta: {}, permissions: [], ...extra })
const pages = [
  page('home', '/home'),
  page('about', '/about', { meta: { priority: 0.8, changefreq: 'monthly' } }),
  page('admin', '/admin', { permissions: ['admin.view'] }),
  page('account', '/account', { meta: { auth: true } }),
  page('drafts', '/drafts', { meta: { sitemap: false } }),
  page('posts.$id', '/posts/:id'),
  page('teams.$team.$page', '/teams/:team/:page'),
  page('home', '/', { alias: 'home' }),
]

test('settings: off, on, an address from app.url', () => {
  assert.equal(sitemapSettings({}), null)
  assert.deepEqual(sitemapSettings({ sitemap: true, app: { url: 'https://a.dev' } }), { baseUrl: 'https://a.dev', exclude: [], robots: true, locales: null })
  assert.equal(sitemapSettings({ sitemap: { baseUrl: 'https://b.dev' }, app: { url: 'https://a.dev' } }).baseUrl, 'https://b.dev')
})

test('public pages, params from export.paths, home at /', async () => {
  const config = {
    sitemap: { exclude: ['/teams/**'] },
    app: { url: 'https://acme.dev/' },
    export: { paths: { 'posts.$id': async () => [{ id: 1 }, 'a b'], '/teams/:team/:page': [{ team: 'x', page: 'y' }] } },
  }
  const { urls, problems } = await sitemapUrls(config, pages)
  assert.deepEqual(problems, [])
  assert.deepEqual(urls, [
    { loc: 'https://acme.dev/about', priority: 0.8, changefreq: 'monthly' },
    { loc: 'https://acme.dev/posts/1' },
    { loc: 'https://acme.dev/posts/a%20b' },
    { loc: 'https://acme.dev/' },
  ])
})

test('problems: no address, an unknown route, a missing param', async () => {
  assert.match((await sitemapUrls({ sitemap: true }, pages)).problems[0], /app\.url/)
  const { problems } = await routePaths({ export: { paths: { nope: [], 'teams.$team.$page': [{ team: 'x' }], 'posts.$id': 'x' } } }, pages)
  assert.equal(problems.length, 3)
  assert.match(problems[0], /"nope"/)
})

test('files: escaping, an index past the limit, robots', () => {
  const one = sitemapFiles([{ loc: 'https://a.dev/?a=1&b=<2>' }], 'https://a.dev')
  assert.match(one['sitemap.xml'], /<loc>https:\/\/a\.dev\/\?a=1&amp;b=&lt;2&gt;<\/loc>/)
  const many = sitemapFiles(Array.from({ length: MAX_URLS + 1 }, (_, i) => ({ loc: `https://a.dev/${i}` })), 'https://a.dev/')
  assert.deepEqual(Object.keys(many).sort(), ['sitemap-1.xml', 'sitemap-2.xml', 'sitemap.xml'])
  assert.match(many['sitemap.xml'], /<sitemapindex[\s\S]*https:\/\/a\.dev\/sitemap-2\.xml/)
  assert.equal(robotsTxt({ baseUrl: 'https://a.dev', robots: true }), 'User-agent: *\nDisallow: /api/\n\nSitemap: https://a.dev/sitemap.xml\n')
  assert.equal(robotsTxt({ baseUrl: 'https://a.dev', robots: 'User-agent: *\nDisallow: /x' }), 'User-agent: *\nDisallow: /x\n\nSitemap: https://a.dev/sitemap.xml\n')
  assert.equal(robotsTxt({ baseUrl: 'https://a.dev', robots: false }), null)
})

test('writing .tylix/public, leaving out files the app has', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tylix-sitemap-'))
  try {
    await fs.mkdir(path.join(dir, 'public'))
    await fs.writeFile(path.join(dir, 'public', 'robots.txt'), 'mine\n')
    const { written, count } = await writeSeoFiles(dir, { sitemap: true, app: { url: 'https://a.dev' } }, pages)
    assert.deepEqual(written, ['sitemap.xml'])
    assert.equal(count, 2)
    assert.match(await fs.readFile(path.join(dir, '.tylix', 'public', 'sitemap.xml'), 'utf8'), /<loc>https:\/\/a\.dev\/<\/loc>/)
    await writeSeoFiles(dir, {}, pages)
    await assert.rejects(fs.access(path.join(dir, '.tylix', 'public')))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('i18n.prefix: every page once per locale', async () => {
  const config = { sitemap: { baseUrl: 'https://a.dev', locales: ['en', 'fr'] }, i18n: { default: 'en', prefix: true } }
  const { urls } = await sitemapUrls(config, [page('about', '/about'), page('home', '/home'), page('home', '/', { alias: 'home' })])
  assert.deepEqual(urls.map((u) => u.loc), ['https://a.dev/about', 'https://a.dev/fr/about', 'https://a.dev/', 'https://a.dev/fr'])
})

test('i18n.prefix: exclude names app paths and leaves the page out in every locale', async () => {
  const config = { sitemap: { baseUrl: 'https://a.dev', locales: ['en', 'fr'], exclude: ['/drafts/**', '/marker'] }, i18n: { default: 'en', prefix: true } }
  const { urls } = await sitemapUrls(config, [page('about', '/about'), page('marker', '/marker'), page('drafts.list', '/drafts/list')])
  assert.deepEqual(urls.map((u) => u.loc), ['https://a.dev/about', 'https://a.dev/fr/about'])
})
