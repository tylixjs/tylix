// Copies pages of an existing PDF into the document being written.

import { PdfRef } from '../writer/objects.js'
import { PdfReader, SourceRef, SourceStream } from './PdfReader.js'

const PAGE_KEYS = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'Rotate', 'UserUnit', 'Resources', 'Contents', 'Group']
// What isn't copied with an annotation: actions, and ties to the form,
// structure and page tree of the file it came from.
const NOT_IN_ANNOTATIONS = ['A', 'AA', 'P', 'Parent', 'Kids', 'Dest', 'PA', 'StructParent', 'OC']

/** pages: '1-3,5', [1, 2], a number, or all of them. Returns indexes. */
export function pageIndexes(pages, count, name) {
  if (pages === undefined || pages === null) return Array.from({ length: count }, (_, i) => i)
  const out = []
  for (const part of [].concat(pages).flatMap((p) => String(p).split(','))) {
    const m = /^\s*(\d+)\s*(?:(-)\s*(\d+)?)?\s*$/.exec(part)
    if (!m) throw new Error(`pages: "${part}" is not a page or a range (use '1-3,5')`)
    const from = Number(m[1])
    const to = m[2] ? Number(m[3] ?? count) : from
    if (from < 1 || to > count || from > to) throw new Error(`${name} has ${count} page${count === 1 ? '' : 's'}; ${part.trim()} was asked for`)
    for (let i = from; i <= to; i++) out.push(i - 1)
  }
  return out
}

/** Adds pages to the writer. Returns their references, in order. */
export async function copyPages(writer, bytes, { pages, parent, name = 'The PDF' }) {
  const source = await PdfReader.open(bytes, name)
  const chosen = pageIndexes(pages, source.pages.length, name).map((i) => source.pages[i])
  const copied = new Map() // source id -> PdfRef
  const refs = chosen.map((page) => {
    const ref = writer.alloc()
    if (page.id !== null && !copied.has(page.id)) copied.set(page.id, ref)
    return ref
  })
  const pageIds = new Set(source.pages.map((page) => page.id))
  const queue = []

  const copy = (value) => {
    if (value === null || typeof value !== 'object') return value
    if (value instanceof SourceRef) {
      let ref = copied.get(value.id)
      if (!ref) {
        // A page that isn't copied, e.g. from a link to it.
        if (pageIds.has(value.id)) return null
        ref = writer.alloc()
        copied.set(value.id, ref)
        queue.push([value, ref])
      }
      return ref
    }
    if (Array.isArray(value)) return value.map(copy)
    if (Object.getPrototypeOf(value) !== null && Object.getPrototypeOf(value) !== Object.prototype) return value
    const out = {}
    for (const [key, v] of Object.entries(value)) out[key] = copy(v)
    return out
  }

  for (const [i, page] of chosen.entries()) {
    const dict = { Type: '/Page', Parent: parent }
    for (const key of PAGE_KEYS) if (page.dict[key] !== undefined) dict[key] = copy(page.dict[key])
    dict.MediaBox ??= [0, 0, 612, 792]
    dict.Resources ??= {}
    const annotations = await copyAnnotations(source, page, copied, copy, refs[i], writer)
    if (annotations.length) dict.Annots = annotations
    writer.set(refs[i], dict)
  }

  while (queue.length) {
    const [from, ref] = queue.pop()
    const value = await source.get(from)
    if (value instanceof SourceStream) {
      const { Length: _length, ...dict } = value.dict
      writer.setStream(ref, copy(dict), value.data, { filtered: dict.Filter !== undefined })
    } else writer.set(ref, copy(value ?? null))
  }
  return refs
}

async function copyAnnotations(source, page, copied, copy, pageRef, writer) {
  const out = []
  const list = await source.get(page.dict.Annots)
  if (!Array.isArray(list)) return out
  for (const item of list) {
    const annotation = await source.get(item)
    if (!annotation || typeof annotation !== 'object' || annotation.Subtype === '/Popup') continue
    const dict = Object.create(null)
    for (const [key, value] of Object.entries(annotation)) if (!NOT_IN_ANNOTATIONS.includes(key) && key !== 'Popup' && key !== 'IRT') dict[key] = value
    const result = { ...copy(dict), P: pageRef }
    if (annotation.Subtype === '/Link') {
      const target = await linkTarget(source, annotation, copied, copy)
      if (!target) continue
      Object.assign(result, target)
    }
    out.push(writer.add(result))
  }
  return out
}

// Where a link goes: a web address, or a page that was copied too.
async function linkTarget(source, annotation, copied, copy) {
  const action = await source.get(annotation.A)
  if (action?.S === '/URI') return { A: { S: '/URI', URI: copy(await source.get(action.URI)) } }
  let dest = annotation.Dest ?? (action?.S === '/GoTo' ? action.D : undefined)
  dest = await source.get(dest)
  if (dest && !Array.isArray(dest)) dest = await namedDestination(source, dest)
  if (!Array.isArray(dest) || !(dest[0] instanceof SourceRef) || !copied.has(dest[0].id)) return null
  const to = copy(dest)
  return to[0] instanceof PdfRef ? { Dest: to } : null
}

async function namedDestination(source, name) {
  source.names ??= await destinations(source)
  const found = await source.get(source.names.get(typeof name === 'string' ? name : name.hex))
  return Array.isArray(found) ? found : source.get(found?.D)
}

async function destinations(source) {
  const out = new Map()
  const old = await source.get(source.catalog.Dests)
  for (const [key, value] of Object.entries(old ?? {})) out.set('/' + key, value)
  const names = await source.get(source.catalog.Names)
  const seen = new Set()
  const walk = async (ref) => {
    if (ref instanceof SourceRef) {
      if (seen.has(ref.id)) return
      seen.add(ref.id)
    }
    const node = await source.get(ref)
    const list = (await source.get(node?.Names)) ?? []
    for (let i = 0; i + 1 < list.length; i += 2) out.set((await source.get(list[i]))?.hex, list[i + 1])
    for (const kid of (await source.get(node?.Kids)) ?? []) await walk(kid)
  }
  if (names?.Dests) await walk(names.Dests)
  return out
}
