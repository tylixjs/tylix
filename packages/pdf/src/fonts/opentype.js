// OpenType layout: applies a font's GSUB (glyph substitution) and GPOS
// (glyph positioning) lookups to a list of glyphs. shape.js decides which
// features apply to which glyphs.
//
// A glyph is { g, cp, ... }: g its id, cp the character it came from.
// Here it gains lig / comp (which ligature it belongs to, for marks),
// and in GPOS adv, dx, dy (font units) and attach / attachType.

import { readU16, readI16, readU32 } from '../util/bytes.js'

const ZWNJ = 0x200c
const ZWJ = 0x200d

const BASE = 1
const LIGATURE = 2
const MARK = 3

const MAX_DEPTH = 6

let ligatureCounter = 0

export class OpenTypeLayout {
  constructor(bytes, tables) {
    this.b = bytes
    this.gsub = tables.GSUB ? new LayoutTable(bytes, tables.GSUB.offset, 7) : null
    this.gpos = tables.GPOS ? new LayoutTable(bytes, tables.GPOS.offset, 9) : null
    const gdef = tables.GDEF?.offset
    this.classes = new Map()
    this.attachClasses = new Map()
    this.markSets = []
    if (gdef) {
      const at = (o) => (readU16(bytes, gdef + o) ? gdef + readU16(bytes, gdef + o) : 0)
      if (at(4)) this.classes = readClasses(bytes, at(4))
      if (at(10)) this.attachClasses = readClasses(bytes, at(10))
      if (readU16(bytes, gdef + 2) >= 2 && at(12)) {
        const sets = at(12)
        const n = readU16(bytes, sets + 2)
        for (let i = 0; i < n; i++) this.markSets.push(readCoverage(bytes, sets + readU32(bytes, sets + 4 + i * 4)))
      }
    }
    this.hasClasses = this.classes.size > 0
  }

  glyphClass(glyph) {
    if (this.hasClasses) return this.classes.get(glyph.g) ?? 0
    return glyph.mark ? MARK : BASE
  }

  // Runs the lookups `features` name (in the order they have in the font).
  // features: [{ tag, applies?(glyph), manualZwnj, manualZwj, perSyllable }].
  apply(kind, glyphs, scripts, features) {
    const table = this[kind]
    if (!table) return
    const lookups = new Map() // index -> features
    for (const feature of features) {
      for (const index of table.featureLookups(scripts, feature.tag)) {
        if (!lookups.has(index)) lookups.set(index, [])
        lookups.get(index).push(feature)
      }
    }
    for (const index of [...lookups.keys()].sort((a, b) => a - b)) {
      const wanted = lookups.get(index)
      const always = wanted.some((f) => !f.applies)
      this.run(kind, glyphs, table.lookup(index), {
        applies: always ? null : (glyph) => wanted.some((f) => f.applies(glyph)),
        manualZwnj: wanted.some((f) => f.manualZwnj),
        manualZwj: wanted.some((f) => f.manualZwj),
        perSyllable: wanted.some((f) => f.perSyllable),
      })
    }
  }

  run(kind, glyphs, lookup, feature) {
    if (!lookup) return
    const ctx = { layout: this, kind, glyphs, lookup, feature, depth: 0, end: Infinity }
    if (kind === 'gsub' && lookup.type === 8) {
      for (let i = glyphs.length - 1; i >= 0; i--) if (this.usable(ctx, i)) reverseChain(ctx, i)
      return
    }
    let i = 0
    while (i < glyphs.length) {
      const next = this.usable(ctx, i) ? this.applyAt(ctx, lookup, i) : -1
      i = next > i ? next : i + 1
    }
  }

  usable(ctx, i) {
    const glyph = ctx.glyphs[i]
    if (ctx.feature.applies && !ctx.feature.applies(glyph)) return false
    return !this.ignored(glyph, ctx.lookup)
  }

  // Whether the lookup's flags skip this glyph.
  ignored(glyph, lookup) {
    const { flag } = lookup
    if (!(flag & 0xff1e)) return false
    const cls = this.glyphClass(glyph)
    if (cls === BASE) return Boolean(flag & 2)
    if (cls === LIGATURE) return Boolean(flag & 4)
    if (cls !== MARK) return false
    if (flag & 8) return true
    if (flag & 0x10) return !this.markSets[lookup.markSet]?.has(glyph.g)
    if (flag & 0xff00) return this.attachClasses.get(glyph.g) !== flag >> 8
    return false
  }

  // Applies one lookup at position i. Returns the position after, or -1.
  applyAt(ctx, lookup, i) {
    const fns = ctx.kind === 'gsub' ? GSUB : GPOS
    for (const sub of lookup.subtables) {
      const next = fns[lookup.type]?.(ctx, sub, i) ?? -1
      if (next >= 0) return next
    }
    return -1
  }
}

class LayoutTable {
  constructor(bytes, offset, extensionType) {
    this.b = bytes
    this.offset = offset
    this.extensionType = extensionType
    this.scriptList = offset + readU16(bytes, offset + 4)
    this.featureList = offset + readU16(bytes, offset + 6)
    this.lookupList = offset + readU16(bytes, offset + 8)
    this.lookups = new Map()
    this.cache = new Map()
  }

  tag(o) {
    const b = this.b
    return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])
  }

  // The first of `scripts` the font has, e.g. ['dev2', 'deva'].
  script(scripts) {
    const n = readU16(this.b, this.scriptList)
    for (const wanted of scripts) {
      for (let i = 0; i < n; i++) {
        const r = this.scriptList + 2 + i * 6
        if (this.tag(r) === wanted) return { tag: wanted, offset: this.scriptList + readU16(this.b, r + 4) }
      }
    }
    return null
  }

  // Lookup indexes of a feature in the script's default language.
  featureLookups(scripts, tag) {
    const key = scripts.join() + '/' + tag
    let found = this.cache.get(key)
    if (found) return found
    found = []
    this.cache.set(key, found)
    const script = this.script(scripts)
    if (!script) return found
    const b = this.b
    const lang = readU16(b, script.offset)
    if (!lang) return found
    const sys = script.offset + lang
    const required = readU16(b, sys + 2)
    const count = readU16(b, sys + 4)
    const features = []
    for (let i = 0; i < count; i++) features.push(readU16(b, sys + 6 + i * 2))
    const add = (f) => {
      const table = this.featureList + readU16(b, this.featureList + 2 + f * 6 + 4)
      const n = readU16(b, table + 2)
      for (let i = 0; i < n; i++) found.push(readU16(b, table + 4 + i * 2))
    }
    for (const f of features) if (this.tag(this.featureList + 2 + f * 6) === tag) add(f)
    if (required !== 0xffff && this.tag(this.featureList + 2 + required * 6) === tag) add(required)
    return found
  }

  lookup(index) {
    if (this.lookups.has(index)) return this.lookups.get(index)
    const b = this.b
    if (index >= readU16(b, this.lookupList)) return null
    const o = this.lookupList + readU16(b, this.lookupList + 2 + index * 2)
    let type = readU16(b, o)
    const flag = readU16(b, o + 2)
    const n = readU16(b, o + 4)
    const subtables = []
    for (let i = 0; i < n; i++) {
      let s = o + readU16(b, o + 6 + i * 2)
      if (readU16(b, o) === this.extensionType) {
        type = readU16(b, s + 2)
        s += readU32(b, s + 4)
      }
      subtables.push(new Subtable(b, s))
    }
    const lookup = { type, flag, subtables, markSet: flag & 0x10 ? readU16(b, o + 6 + n * 2) : 0, table: this }
    this.lookups.set(index, lookup)
    return lookup
  }
}

// A lookup subtable with its coverage and class tables parsed when first
// used.
class Subtable {
  constructor(b, o) {
    this.b = b
    this.o = o
    this.format = readU16(b, o)
    this.parsed = new Map()
  }

  u16(at) {
    return readU16(this.b, this.o + at)
  }

  // The coverage table whose offset is stored at `at`.
  coverage(at = 2) {
    let c = this.parsed.get(at)
    if (!c) {
      c = readCoverage(this.b, this.o + this.u16(at))
      this.parsed.set(at, c)
    }
    return c
  }

  classes(at) {
    let c = this.parsed.get(at)
    if (!c) {
      c = this.u16(at) ? readClasses(this.b, this.o + this.u16(at)) : new Map()
      this.parsed.set(at, c)
    }
    return c
  }
}

function readCoverage(b, o) {
  const map = new Map()
  const n = readU16(b, o + 2)
  if (readU16(b, o) === 1) {
    for (let i = 0; i < n; i++) map.set(readU16(b, o + 4 + i * 2), i)
  } else {
    for (let i = 0; i < n; i++) {
      const r = o + 4 + i * 6
      const start = readU16(b, r)
      const end = readU16(b, r + 2)
      const first = readU16(b, r + 4)
      for (let g = start; g <= end; g++) map.set(g, first + g - start)
    }
  }
  return map
}

function readClasses(b, o) {
  const map = new Map()
  if (readU16(b, o) === 1) {
    const start = readU16(b, o + 2)
    const n = readU16(b, o + 4)
    for (let i = 0; i < n; i++) map.set(start + i, readU16(b, o + 6 + i * 2))
  } else {
    const n = readU16(b, o + 2)
    for (let i = 0; i < n; i++) {
      const r = o + 4 + i * 6
      const cls = readU16(b, r + 4)
      for (let g = readU16(b, r); g <= readU16(b, r + 2); g++) map.set(g, cls)
    }
  }
  return map
}

// Matching. Glyphs the lookup ignores are passed over, and invisible
// joiners too, unless they are what is asked for.

// 0: must match here; 1: pass over; 2: pass over if it doesn't match.
function skipping(ctx, glyph, context) {
  if (ctx.layout.ignored(glyph, ctx.lookup)) return 1
  if (glyph.ignorable && !glyph.substituted) {
    const zwnjOk = ctx.kind === 'gpos' || (context && !ctx.feature.manualZwnj) || glyph.cp !== ZWNJ
    const zwjOk = context || !ctx.feature.manualZwj || glyph.cp !== ZWJ
    if (zwnjOk && zwjOk) return 2
  }
  return 0
}

// An invisible joiner between a mark and its letter.
const passedOver = (ctx, glyph) => glyph.ignorable && !glyph.substituted && !(ctx.feature.manualZwj && glyph.cp === ZWJ)

// The next glyph from `i` in a direction that `matches`, or -1. Without
// `matches`, any that isn't passed over.
function step(ctx, i, dir, matches, { context = false, masked = false, syllable } = {}) {
  const { glyphs } = ctx
  for (let j = i + dir; j >= 0 && j < glyphs.length && j < ctx.end; j += dir) {
    const glyph = glyphs[j]
    const skip = skipping(ctx, glyph, context)
    if (skip === 1) continue
    const ok =
      (!masked || !ctx.feature.applies || ctx.feature.applies(glyph)) &&
      (!syllable || glyph.syllable === syllable) &&
      (matches ? matches(glyph) : skip === 0)
    if (ok) return j
    if (skip === 0) return -1
  }
  return -1
}

const syllableOf = (ctx, i) => (ctx.feature.perSyllable ? ctx.glyphs[i].syllable : undefined)

// Positions of an input sequence starting at i, or null.
function matchInput(ctx, i, count, matches) {
  const positions = [i]
  const syllable = syllableOf(ctx, i)
  let j = i
  for (let k = 1; k < count; k++) {
    j = step(ctx, j, 1, (glyph) => matches(glyph, k), { masked: true, syllable })
    if (j < 0) return null
    positions.push(j)
  }
  return sameLigature(ctx, positions) ? positions : null
}

function matchAround(ctx, i, dir, count, matches) {
  const syllable = syllableOf(ctx, Math.min(i, ctx.glyphs.length - 1))
  let j = i
  for (let k = 0; k < count; k++) {
    j = step(ctx, j, dir, (glyph) => matches(glyph, k), { context: true, syllable })
    if (j < 0) return false
  }
  return true
}

// GSUB

function replace(ctx, i, g) {
  const glyph = ctx.glyphs[i]
  glyph.g = g
  glyph.substituted = true
  return i + 1
}

const GSUB = {
  1(ctx, s, i) {
    const index = s.coverage().get(ctx.glyphs[i].g)
    if (index === undefined) return -1
    return replace(ctx, i, s.format === 1 ? (ctx.glyphs[i].g + s.u16(4)) & 0xffff : s.u16(6 + index * 2))
  },

  // One glyph to several.
  2(ctx, s, i) {
    const glyph = ctx.glyphs[i]
    const index = s.coverage().get(glyph.g)
    if (index === undefined) return -1
    const seq = s.u16(6 + index * 2)
    const n = s.u16(seq)
    if (n === 1) return replace(ctx, i, s.u16(seq + 2))
    const isLigature = ctx.layout.glyphClass(glyph) === LIGATURE
    const out = []
    for (let k = 0; k < n; k++) {
      out.push({
        ...glyph,
        g: s.u16(seq + 2 + k * 2),
        substituted: true,
        multiplied: true,
        // Marks can go to one of the parts.
        ...(isLigature || glyph.lig ? {} : { comp: k }),
        chars: k ? '' : glyph.chars,
      })
    }
    ctx.glyphs.splice(i, 1, ...out)
    if (ctx.end !== Infinity) ctx.end += n - 1
    ctx.grew = (ctx.grew ?? 0) + n - 1
    return i + n
  },

  // Alternates: the first one.
  3(ctx, s, i) {
    const index = s.coverage().get(ctx.glyphs[i].g)
    if (index === undefined) return -1
    const set = s.u16(6 + index * 2)
    return s.u16(set) ? replace(ctx, i, s.u16(set + 2)) : -1
  },

  // Several glyphs to one.
  4(ctx, s, i) {
    const { glyphs, layout } = ctx
    const index = s.coverage().get(glyphs[i].g)
    if (index === undefined) return -1
    const set = s.u16(6 + index * 2)
    const n = s.u16(set)
    for (let k = 0; k < n; k++) {
      const lig = set + s.u16(set + 2 + k * 2)
      const count = s.u16(lig + 2)
      if (count === 1) return replace(ctx, i, s.u16(lig))
      const positions = matchInput(ctx, i, count, (glyph, c) => glyph.g === s.u16(lig + 2 + c * 2))
      if (!positions) continue
      ligate(ctx, positions, s.u16(lig), layout)
      return i + 1
    }
    return -1
  },

  5: context,
  6: chainContext,
}

// Marks may only join a ligature with marks of the same letter (not one
// from the first and one from the second part of a ligature).
function sameLigature(ctx, positions) {
  const first = ctx.glyphs[positions[0]]
  const lig = first.lig ?? 0
  const comp = first.isLig ? 0 : (first.comp ?? 0)
  for (const p of positions.slice(1)) {
    const glyph = ctx.glyphs[p]
    const thisLig = glyph.lig ?? 0
    const thisComp = glyph.isLig ? 0 : (glyph.comp ?? 0)
    if (lig && comp) {
      if (thisLig !== lig || thisComp !== comp) return false
    } else if (thisLig && thisComp && thisLig !== lig) return false
  }
  return true
}

function ligate(ctx, positions, g, layout) {
  const { glyphs } = ctx
  const parts = positions.map((p) => glyphs[p])
  const isMark = (glyph) => layout.glyphClass(glyph) === MARK
  // Marks only: the result is a mark of the same letter.
  const marksOnly = parts.every(isMark)
  const baseWithMarks = !marksOnly && layout.glyphClass(parts[0]) === BASE && parts.slice(1).every(isMark)
  const plain = marksOnly || baseWithMarks
  const id = plain ? 0 : ++ligatureCounter
  const count = (glyph) => (glyph.isLig ? glyph.comps : 1)
  const total = parts.reduce((s, glyph) => s + count(glyph), 0)

  let lastLig = parts[0].lig ?? 0
  let lastCount = count(parts[0])
  let soFar = lastCount
  // Marks between the parts now belong to the ligature's components.
  const retag = (from, to) => {
    for (let j = from; j < to; j++) {
      const mark = glyphs[j]
      if (!id || !isMark(mark)) continue
      const own = mark.lig === lastLig && mark.comp ? mark.comp : lastCount
      mark.comp = soFar - lastCount + Math.min(own, lastCount)
      mark.lig = id
      mark.isLig = false
    }
  }
  for (let k = 1; k < positions.length; k++) {
    retag(positions[k - 1] + 1, positions[k])
    lastLig = parts[k].lig ?? 0
    lastCount = count(parts[k])
    soFar += lastCount
  }
  if (id && lastLig) {
    let j = positions.at(-1) + 1
    while (j < glyphs.length && isMark(glyphs[j]) && glyphs[j].lig === lastLig && glyphs[j].comp) j++
    retag(positions.at(-1) + 1, j)
  }
  const first = parts[0]
  first.g = g
  first.substituted = true
  first.ligated = true
  first.multiplied = false
  first.chars = parts.map((glyph) => glyph.chars).join('')
  if (id) Object.assign(first, { lig: id, isLig: true, comps: total, comp: 0 })
  for (const p of positions.slice(1).reverse()) glyphs.splice(p, 1)
  if (ctx.end !== Infinity) ctx.end -= positions.length - 1
  ctx.grew = (ctx.grew ?? 0) - (positions.length - 1)
}

function reverseChain(ctx, i) {
  for (const s of ctx.lookup.subtables) {
    const index = s.coverage().get(ctx.glyphs[i].g)
    if (index === undefined) continue
    const before = s.u16(4)
    const after = s.u16(6 + before * 2)
    const out = 8 + (before + after) * 2
    if (!matchAround(ctx, i, -1, before, (glyph, k) => s.coverage(6 + k * 2).has(glyph.g))) continue
    if (!matchAround(ctx, i, 1, after, (glyph, k) => s.coverage(8 + before * 2 + k * 2).has(glyph.g))) continue
    replace(ctx, i, s.u16(out + index * 2))
    return
  }
}

// Lookups that apply others where a sequence is found (GSUB 5 and 6,
// GPOS 7 and 8).

function context(ctx, s, i) {
  const g = ctx.glyphs[i].g
  if (s.format === 3) {
    const n = s.u16(2)
    if (!s.coverage(6).has(g)) return -1
    const positions = matchInput(ctx, i, n, (glyph, k) => s.coverage(6 + k * 2).has(glyph.g))
    return positions ? nested(ctx, positions, s, 6 + n * 2, s.u16(4)) : -1
  }
  const index = s.coverage().get(g)
  if (index === undefined) return -1
  const byClass = s.format === 2
  const classes = byClass ? s.classes(4) : null
  const valueOf = byClass ? (glyph) => classes.get(glyph.g) ?? 0 : (glyph) => glyph.g
  const set = s.u16((byClass ? 8 : 6) + (byClass ? valueOf(ctx.glyphs[i]) : index) * 2)
  if (!set) return -1
  for (let r = 0; r < s.u16(set); r++) {
    const rule = set + s.u16(set + 2 + r * 2)
    const n = s.u16(rule)
    const positions = matchInput(ctx, i, n, (glyph, k) => valueOf(glyph) === s.u16(rule + 2 + k * 2))
    if (positions) return nested(ctx, positions, s, rule + 4 + (n - 1) * 2, s.u16(rule + 2))
  }
  return -1
}

function chainContext(ctx, s, i) {
  const g = ctx.glyphs[i].g
  const around = (positions, before, after) =>
    matchAround(ctx, positions[0], -1, before.count, before.matches) && matchAround(ctx, positions.at(-1), 1, after.count, after.matches)

  if (s.format === 3) {
    const nb = s.u16(2)
    const input = 4 + nb * 2
    const n = s.u16(input)
    const look = input + 2 + n * 2
    const na = s.u16(look)
    const records = look + 2 + na * 2
    if (!n || !s.coverage(input + 2).has(g)) return -1
    const positions = matchInput(ctx, i, n, (glyph, k) => s.coverage(input + 2 + k * 2).has(glyph.g))
    if (!positions) return -1
    const ok = around(
      positions,
      { count: nb, matches: (glyph, k) => s.coverage(4 + k * 2).has(glyph.g) },
      { count: na, matches: (glyph, k) => s.coverage(look + 2 + k * 2).has(glyph.g) },
    )
    return ok ? nested(ctx, positions, s, records + 2, s.u16(records)) : -1
  }

  const index = s.coverage().get(g)
  if (index === undefined) return -1
  const byClass = s.format === 2
  const value = (at) => (byClass ? (glyph) => s.classes(at).get(glyph.g) ?? 0 : (glyph) => glyph.g)
  const [back, inp, ahead] = [value(4), value(6), value(8)]
  const set = s.u16((byClass ? 12 : 6) + (byClass ? inp(ctx.glyphs[i]) : index) * 2)
  if (!set) return -1
  for (let r = 0; r < s.u16(set); r++) {
    const rule = set + s.u16(set + 2 + r * 2)
    const nb = s.u16(rule)
    const input = rule + 2 + nb * 2
    const n = s.u16(input)
    const look = input + 2 + (n - 1) * 2
    const na = s.u16(look)
    const records = look + 2 + na * 2
    const positions = matchInput(ctx, i, n, (glyph, k) => inp(glyph) === s.u16(input + k * 2))
    if (!positions) continue
    const ok = around(
      positions,
      { count: nb, matches: (glyph, k) => back(glyph) === s.u16(rule + 2 + k * 2) },
      { count: na, matches: (glyph, k) => ahead(glyph) === s.u16(look + 2 + k * 2) },
    )
    if (ok) return nested(ctx, positions, s, records + 2, s.u16(records))
  }
  return -1
}

// Applies the lookups a matched sequence names, each at its position.
function nested(ctx, positions, s, at, count) {
  if (ctx.depth >= MAX_DEPTH) return -1
  let list = [...positions]
  let end = list.at(-1) + 1
  for (let k = 0; k < count; k++) {
    const where = s.u16(at + k * 4)
    const lookup = ctx.lookup.table.lookup(s.u16(at + k * 4 + 2))
    if (where >= list.length || !lookup || list[where] >= ctx.glyphs.length) continue
    const inner = { ...ctx, lookup, depth: ctx.depth + 1, grew: 0, end: Infinity }
    if (ctx.layout.ignored(ctx.glyphs[list[where]], lookup)) continue
    const before = ctx.glyphs.length
    if (ctx.kind === 'gsub' && lookup.type === 8) reverseChain(inner, list[where])
    else ctx.layout.applyAt(inner, lookup, list[where])
    const delta = ctx.glyphs.length - before
    if (!delta) continue
    end += delta
    if (end <= list[where]) end = list[where]
    if (delta > 0) {
      const added = Array.from({ length: delta }, (_, d) => list[where] + d + 1)
      list = [...list.slice(0, where + 1), ...added, ...list.slice(where + 1).map((p) => p + delta)]
    } else {
      const removed = Math.min(-delta, list.length - where - 1)
      list = [...list.slice(0, where + 1), ...list.slice(where + 1 + removed).map((p) => p + delta)]
    }
  }
  return end
}

// GPOS

const VALUE_SIZE = Array.from({ length: 256 }, (_, f) => {
  let n = 0
  for (let bit = f; bit; bit >>= 1) n += bit & 1
  return n * 2
})

function addValue(s, at, format, glyph) {
  let o = s.o + at
  const next = () => {
    const v = readI16(s.b, o)
    o += 2
    return v
  }
  if (format & 1) glyph.dx += next()
  if (format & 2) glyph.dy += next()
  if (format & 4) glyph.adv += next()
}

function anchor(s, at) {
  return { x: readI16(s.b, s.o + at + 2), y: readI16(s.b, s.o + at + 4) }
}

const GPOS = {
  1(ctx, s, i) {
    const glyph = ctx.glyphs[i]
    const index = s.coverage().get(glyph.g)
    if (index === undefined) return -1
    const format = s.u16(4)
    addValue(s, s.format === 1 ? 6 : 8 + index * VALUE_SIZE[format], format, glyph)
    return i + 1
  },

  // Pairs (kerning).
  2(ctx, s, i) {
    const { glyphs } = ctx
    const index = s.coverage().get(glyphs[i].g)
    if (index === undefined) return -1
    const j = step(ctx, i, 1)
    if (j < 0) return -1
    const f1 = s.u16(4)
    const f2 = s.u16(6)
    const size = VALUE_SIZE[f1] + VALUE_SIZE[f2]
    let record = -1
    if (s.format === 1) {
      const set = s.u16(10 + index * 2)
      let lo = 0
      let hi = s.u16(set) - 1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        const at = set + 2 + mid * (2 + size)
        const g = s.u16(at)
        if (g === glyphs[j].g) {
          record = at + 2
          break
        }
        if (g < glyphs[j].g) lo = mid + 1
        else hi = mid - 1
      }
      if (record < 0) return -1
    } else {
      const c1 = s.classes(8).get(glyphs[i].g) ?? 0
      const c2 = s.classes(10).get(glyphs[j].g) ?? 0
      if (c1 >= s.u16(12) || c2 >= s.u16(14)) return -1
      record = 16 + (c1 * s.u16(14) + c2) * size
    }
    addValue(s, record, f1, glyphs[i])
    addValue(s, record + VALUE_SIZE[f1], f2, glyphs[j])
    return f2 ? j + 1 : j
  },

  // Cursive joining: the exit point of one letter meets the entry point of
  // the next.
  3(ctx, s, i) {
    const { glyphs } = ctx
    const entryOf = (glyph) => {
      const index = s.coverage().get(glyph.g)
      const at = index === undefined ? 0 : s.u16(6 + index * 4)
      return at ? anchor(s, at) : null
    }
    const exitOf = (glyph) => {
      const index = s.coverage().get(glyph.g)
      const at = index === undefined ? 0 : s.u16(8 + index * 4)
      return at ? anchor(s, at) : null
    }
    const entry = entryOf(glyphs[i])
    if (!entry) return -1
    const j = step(ctx, i, -1)
    if (j < 0) return -1
    const exit = exitOf(glyphs[j])
    if (!exit) return -1
    const prev = glyphs[j]
    const cur = glyphs[i]
    if (ctx.layout.rtl) {
      const d = exit.x + prev.dx
      prev.adv -= d
      prev.dx -= d
      cur.adv = entry.x + cur.dx
    } else {
      prev.adv = exit.x + prev.dx
      const d = entry.x + cur.dx
      cur.adv -= d
      cur.dx -= d
    }
    // Which of the two moves up or down (lookup flag: right to left).
    let child = j
    let parent = i
    let y = entry.y - exit.y
    if (!(ctx.lookup.flag & 1)) {
      child = i
      parent = j
      y = -y
    }
    // Don't close a circle.
    for (let p = glyphs[parent], n = 0; p?.cursive && n < 64; n++) {
      if (p.cursive === glyphs[child]) {
        p.cursive = null
        break
      }
      p = p.cursive
    }
    glyphs[child].cursive = glyphs[parent]
    glyphs[child].dy = y
    return i + 1
  },

  // A mark on a letter.
  4(ctx, s, i) {
    const { glyphs, layout } = ctx
    const markIndex = s.coverage(2).get(glyphs[i].g)
    if (markIndex === undefined) return -1
    let j = i - 1
    for (; j >= 0; j--) {
      const glyph = glyphs[j]
      if (layout.glyphClass(glyph) === MARK) continue
      if (passedOver(ctx, glyph)) continue
      // Of a letter that became several glyphs, the first.
      if (glyph.multiplied && glyph.comp && j > 0 && glyphs[j - 1].multiplied && glyphs[j - 1].cluster === glyph.cluster && glyphs[j - 1].comp === glyph.comp - 1 && !s.coverage(4).has(glyph.g)) continue
      break
    }
    if (j < 0) return -1
    const baseIndex = s.coverage(4).get(glyphs[j].g)
    if (baseIndex === undefined) return -1
    return attach(ctx, s, i, j, markIndex, s.u16(10), baseIndex)
  },

  // A mark on a ligature: on the part it was typed after.
  5(ctx, s, i) {
    const { glyphs, layout } = ctx
    const markIndex = s.coverage(2).get(glyphs[i].g)
    if (markIndex === undefined) return -1
    let j = i - 1
    while (j >= 0 && (layout.glyphClass(glyphs[j]) === MARK || passedOver(ctx, glyphs[j]))) j--
    if (j < 0) return -1
    const ligIndex = s.coverage(4).get(glyphs[j].g)
    if (ligIndex === undefined) return -1
    const array = s.u16(10)
    const lig = array + s.u16(array + 2 + ligIndex * 2)
    const parts = s.u16(lig)
    if (!parts) return -1
    const mark = glyphs[i]
    const part = glyphs[j].lig && glyphs[j].lig === mark.lig && mark.comp > 0 ? Math.min(parts, mark.comp) - 1 : parts - 1
    return attach(ctx, s, i, j, markIndex, lig, part)
  },

  // A mark on another mark.
  6(ctx, s, i) {
    const { glyphs, layout } = ctx
    const mark = glyphs[i]
    const markIndex = s.coverage(2).get(mark.g)
    if (markIndex === undefined) return -1
    const plain = { ...ctx, lookup: { ...ctx.lookup, flag: ctx.lookup.flag & ~0xe } }
    const j = step(plain, i, -1)
    if (j < 0 || layout.glyphClass(glyphs[j]) !== MARK) return -1
    const other = glyphs[j]
    const [id1, id2] = [mark.lig ?? 0, other.lig ?? 0]
    const [c1, c2] = [mark.isLig ? 0 : (mark.comp ?? 0), other.isLig ? 0 : (other.comp ?? 0)]
    const good = id1 === id2 ? !id1 || c1 === c2 : (id1 && !c1) || (id2 && !c2)
    if (!good) return -1
    const index = s.coverage(4).get(other.g)
    if (index === undefined) return -1
    return attach(ctx, s, i, j, markIndex, s.u16(10), index)
  },

  7: context,
  8: chainContext,
}

function attach(ctx, s, i, j, markIndex, matrix, row) {
  const classes = s.u16(6)
  const marks = s.u16(8)
  const cls = s.u16(marks + 2 + markIndex * 4)
  const at = s.u16(matrix + 2 + (row * classes + cls) * 2)
  if (!at) return -1
  const base = anchor(s, matrix + at)
  const own = anchor(s, marks + s.u16(marks + 4 + markIndex * 4))
  const mark = ctx.glyphs[i]
  mark.dx = base.x - own.x
  mark.dy = base.y - own.y
  mark.attached = ctx.glyphs[j]
  return i + 1
}

// After GPOS: marks are placed relative to where the glyph they sit on is
// drawn, and joined letters follow each other up and down.
export function settlePositions(glyphs, rtl) {
  const index = new Map(glyphs.map((glyph, i) => [glyph, i]))
  const done = new Set()
  const settle = (glyph, depth = 0) => {
    if (done.has(glyph) || depth > 64) return
    done.add(glyph)
    if (glyph.cursive) {
      settle(glyph.cursive, depth + 1)
      glyph.dy += glyph.cursive.dy
    }
    if (glyph.attached) {
      settle(glyph.attached, depth + 1)
      const i = index.get(glyph)
      const j = index.get(glyph.attached)
      if (j === undefined) return
      glyph.dx += glyph.attached.dx
      glyph.dy += glyph.attached.dy
      if (rtl) for (let k = j + 1; k <= i; k++) glyph.dx += glyphs[k].adv
      else for (let k = j; k < i; k++) glyph.dx -= glyphs[k].adv
    }
  }
  for (const glyph of glyphs) settle(glyph)
}
