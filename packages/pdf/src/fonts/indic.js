// The scripts of India: Devanagari, Bengali, Gurmukhi, Gujarati, Odia,
// Tamil, Telugu, Kannada and Malayalam. Characters are typed in the order
// they are spoken; here each syllable is put in the order it is written
// (a vowel sign typed after its consonant can stand before it, an r before
// a group of consonants becomes a hook above it), with the font's features
// applied in between, following the OpenType specification for these
// scripts and what HarfBuzz does with it.

// virama; whether r + virama forms a hook (reph) by itself, needs a joiner
// or is a separate character; where the reph ends up; which consonants
// change below a base without a feature naming them.
export const INDIC_SCRIPTS = {
  deva: { block: 0x0900, virama: 0x094d, reph: 'implicit', rephAt: 'beforePost', blwf: 'preAndPost' },
  beng: { block: 0x0980, virama: 0x09cd, reph: 'implicit', rephAt: 'afterSub', blwf: 'preAndPost' },
  guru: { block: 0x0a00, virama: 0x0a4d, reph: 'implicit', rephAt: 'beforeSub', blwf: 'preAndPost' },
  gujr: { block: 0x0a80, virama: 0x0acd, reph: 'implicit', rephAt: 'beforePost', blwf: 'preAndPost' },
  orya: { block: 0x0b00, virama: 0x0b4d, reph: 'implicit', rephAt: 'afterMain', blwf: 'preAndPost' },
  taml: { block: 0x0b80, virama: 0x0bcd, reph: 'implicit', rephAt: 'afterPost', blwf: 'preAndPost' },
  telu: { block: 0x0c00, virama: 0x0c4d, reph: 'explicit', rephAt: 'afterPost', blwf: 'postOnly' },
  knda: { block: 0x0c80, virama: 0x0ccd, reph: 'implicit', rephAt: 'afterPost', blwf: 'postOnly' },
  mlym: { block: 0x0d00, virama: 0x0d4d, reph: 'logRepha', rephAt: 'afterMain', blwf: 'preAndPost' },
}

// Positions in a syllable, in the order they are written.
const P = {
  START: 0, RA_TO_REPH: 1, PRE_M: 2, PRE_C: 3, BASE: 4, AFTER_MAIN: 5, ABOVE_C: 6, BEFORE_SUB: 7, BELOW_C: 8, AFTER_SUB: 9, BEFORE_POST: 10, POST_C: 11, AFTER_POST: 12, SMVD: 13, END: 14,
}
const REPH_AT = { afterMain: P.AFTER_MAIN, beforeSub: P.BEFORE_SUB, afterSub: P.AFTER_SUB, beforePost: P.BEFORE_POST, afterPost: P.AFTER_POST }

// Where vowel signs go when they are written after the base: [right, top,
// bottom] by script.
const MATRA_AT = {
  deva: [P.AFTER_SUB, P.AFTER_SUB, P.AFTER_SUB],
  beng: [P.AFTER_POST, P.AFTER_SUB, P.AFTER_SUB],
  guru: [P.AFTER_POST, P.AFTER_POST, P.AFTER_POST],
  gujr: [P.AFTER_POST, P.AFTER_SUB, P.AFTER_POST],
  orya: [P.AFTER_POST, P.AFTER_MAIN, P.AFTER_SUB],
  taml: [P.AFTER_POST, P.AFTER_SUB, P.AFTER_POST],
  telu: [P.AFTER_SUB, P.BEFORE_SUB, P.BEFORE_SUB],
  knda: [P.AFTER_SUB, P.BEFORE_SUB, P.BEFORE_SUB],
  mlym: [P.AFTER_POST, P.AFTER_SUB, P.AFTER_POST],
}

const set = (text) => new Set(text.split(' ').flatMap((part) => {
  const [a, b = a] = part.split('-').map((x) => parseInt(x, 16))
  return Array.from({ length: b - a + 1 }, (_, i) => a + i)
}))

// Vowel signs by where they are drawn; the rest of the signs go right.
const LEFT = set('093f 094e 09bf 09c7-09c8 0a3f 0abf 0b47 0bc6-0bc8 0d46-0d48')
const TOP = set('0945-0948 0955 093a 0a47-0a48 0a4b-0a4c 0a70-0a71 0ac5 0ac7-0ac8 0b3f 0b56 0bc0 0bcd 0c3e-0c40 0c46-0c48 0c4a-0c4c 0c55 0cbf 0cc6 0ccc 0d4e')
const BOTTOM = set('0941-0944 0956-0957 0962-0963 09c1-09c4 09e2-09e3 0a41-0a42 0ac1-0ac4 0ae2-0ae3 0b41-0b44 0b62-0b63 0c56 0c62-0c63 0ce2-0ce3 0d43-0d44 0d62-0d63')
// Signs made of several parts, which come apart.
const SPLIT = {
  0x09cb: [0x09c7, 0x09be], 0x09cc: [0x09c7, 0x09d7],
  0x0b48: [0x0b47, 0x0b56], 0x0b4b: [0x0b47, 0x0b3e], 0x0b4c: [0x0b47, 0x0b57],
  0x0bca: [0x0bc6, 0x0bbe], 0x0bcb: [0x0bc7, 0x0bbe], 0x0bcc: [0x0bc6, 0x0bd7],
  0x0c48: [0x0c46, 0x0c56],
  0x0cc0: [0x0cbf, 0x0cd5], 0x0cc7: [0x0cc6, 0x0cd5], 0x0cc8: [0x0cc6, 0x0cd6], 0x0cca: [0x0cc6, 0x0cc2], 0x0ccb: [0x0cc6, 0x0cc2, 0x0cd5],
  0x0d4a: [0x0d46, 0x0d3e], 0x0d4b: [0x0d47, 0x0d3e], 0x0d4c: [0x0d46, 0x0d57],
}

// What a character is: C consonant, R the letter ra, V independent vowel,
// N nukta, H virama, M vowel sign, S sign above or after (anusvara...),
// J joiner, Z non-joiner, X anything else, F a repha of its own, D dotted
// circle or placeholder.
function category(cp, script) {
  if (cp === 0x200d) return 'J'
  if (cp === 0x200c) return 'Z'
  if (cp === 0x25cc || cp === 0x00a0 || cp === 0x00d7 || (cp >= 0x2010 && cp <= 0x2014)) return 'D'
  if (cp >= 0x1cd0 && cp <= 0x1cff) return 'S'
  if (cp >= 0xa8e0 && cp <= 0xa8f1) return 'S'
  const o = cp - script.block
  if (o < 0 || o > 0x7f) return 'X'
  if (cp === script.virama) return 'H'
  if (cp === 0x0d4e) return 'F'
  if (cp === 0x0a70 || cp === 0x0a71) return 'S'
  if (cp === 0x0a75) return 'M'
  if (o === 0x3c || cp === 0x0afd || cp === 0x0afe || cp === 0x0aff) return 'N'
  if (o <= 0x03 || (cp >= 0x0afa && cp <= 0x0afc)) return cp === 0x0980 || cp === 0x0c80 ? 'D' : 'S'
  if (o === 0x30 || cp === 0x09f0) return 'R'
  if (o >= 0x15 && o <= 0x39) return 'C'
  if (o >= 0x58 && o <= 0x5f) return 'C'
  if (cp >= 0x0978 && cp <= 0x097f) return 'C'
  if (cp === 0x09f1 || cp === 0x0af9 || cp === 0x0b71 || cp === 0x0cde) return 'C'
  if (cp >= 0x0d7a && cp <= 0x0d7f) return 'C'
  if ((o >= 0x04 && o <= 0x14) || o === 0x60 || o === 0x61 || (cp >= 0x0972 && cp <= 0x0977) || cp === 0x0a72 || cp === 0x0a73) return 'V'
  if ((o >= 0x3e && o <= 0x4c) || (o >= 0x55 && o <= 0x57) || o === 0x62 || o === 0x63 || cp === 0x093a || cp === 0x093b || cp === 0x094e || cp === 0x094f) return 'M'
  if (cp >= 0x0951 && cp <= 0x0954) return 'S'
  if (o >= 0x66 && o <= 0x6f) return 'D'
  return 'X'
}

// One syllable, as the categories of its characters. Longest first.
const CONSONANT = '[CR]'
const JOINER = '[JZ]'
const N = `(?:(?:${JOINER}?N)?)`
const HALANT_GROUP = `(?:${JOINER}?H(?:JN?)?)`
const FINAL_HALANT = `(?:${HALANT_GROUP}|HZ)`
const MATRA = `(?:${JOINER}*(?:M|SM)N?H?)`
const TAIL = `(?:${JOINER}?SN?S*Z?)?`
const HALANT_OR_MATRA = `(?:${FINAL_HALANT}|(?:${HALANT_GROUP}N?)?${MATRA}{0,4})`
const CN = `(?:${CONSONANT}J?${N})`
const REPH = '(?:RH|F)'
const SYLLABLE = new RegExp(
  [
    `(?:F)?(?:${CN}${HALANT_GROUP}){0,4}${CN}${HALANT_OR_MATRA}${TAIL}`,
    `${REPH}?V${N}(?:J|(?:${HALANT_GROUP}${CN}){0,4}${HALANT_OR_MATRA}${TAIL})`,
    `${REPH}?D${N}(?:${HALANT_GROUP}${CN}){0,4}${HALANT_OR_MATRA}${TAIL}`,
    '[\\s\\S]',
  ].join('|'),
  'y',
)

/**
 * Reorders and substitutes the glyphs of a run in place. tags: the
 * script's OpenType tags; chosen: the one the font has (the older ones
 * expect another order); gsub(features): applies features to the run.
 */
export function shapeIndic(font, glyphs, tags, chosen, gsub) {
  const script = INDIC_SCRIPTS[tags[1]]
  const name = tags[1]
  const oldSpec = chosen === tags[1]
  const layout = font.layout
  split(font, glyphs)
  for (const glyph of glyphs) glyph.cat = category(glyph.cp, script)

  // Syllables.
  const cats = glyphs.map((glyph) => glyph.cat).join('')
  let serial = 0
  for (let at = 0; at < cats.length; ) {
    SYLLABLE.lastIndex = at
    const length = Math.max(1, SYLLABLE.exec(cats)?.[0].length ?? 1)
    serial++
    for (let i = at; i < at + length; i++) glyphs[i].syllable = serial
    glyphs[at].wordStart = at === 0 || !/[\p{Cf}\p{L}\p{M}]/u.test(String.fromCodePoint(glyphs[at - 1].cp))
    at += length
  }

  gsub(['locl', 'ccmp'])
  eachSyllable(glyphs, (part) => reorderFirst(part, { font, layout, script, name, tags, oldSpec }))

  const manual = { manualZwnj: true, manualZwj: true, perSyllable: true }
  const basic = (tag, applies) => gsub([{ tag, ...(applies ? { applies } : {}), ...manual }])
  basic('nukt')
  basic('akhn')
  for (const tag of ['rphf', 'rkrf', 'pref', 'blwf', 'abvf', 'half', 'pstf']) basic(tag, tag === 'rkrf' ? null : (glyph) => glyph.features?.has(tag))
  basic('vatu')
  basic('cjct')

  eachSyllable(glyphs, (part) => reorderLast(part, { font, layout, script, name, oldSpec }))
  gsub([
    { tag: 'init', applies: (glyph) => glyph.features?.has('init'), ...manual },
    ...['pres', 'abvs', 'blws', 'psts', 'haln'].map((tag) => ({ tag, ...manual })),
    ...['calt', 'clig', 'rclt'].map((tag) => ({ tag })),
  ])
}

// Vowel signs written on both sides of a consonant become two characters.
function split(font, glyphs) {
  for (let i = glyphs.length - 1; i >= 0; i--) {
    const parts = SPLIT[glyphs[i].cp]
    if (!parts || !parts.every((cp) => font.hasGlyph(String.fromCodePoint(cp)))) continue
    glyphs.splice(i, 1, ...parts.map((cp) => ({ ...glyphs[i], cp, g: font.gid(cp) })))
  }
}

// Runs fn(list) on each syllable's glyphs; fn changes the list.
function eachSyllable(glyphs, fn) {
  const out = []
  for (let i = 0; i < glyphs.length; ) {
    let end = i + 1
    while (end < glyphs.length && glyphs[end].syllable === glyphs[i].syllable) end++
    const part = glyphs.slice(i, end)
    fn(part)
    out.push(...part)
    i = end
  }
  glyphs.splice(0, glyphs.length, ...out)
}

const isConsonant = (glyph) => !glyph.ligated && (glyph.cat === 'C' || glyph.cat === 'R' || glyph.cat === 'V' || glyph.cat === 'D')
const isJoiner = (glyph) => glyph.cat === 'J' || glyph.cat === 'Z'
const isHalant = (glyph) => glyph.cat === 'H' && !glyph.ligated

// Whether a feature turns these characters into something else.
function wouldSubstitute({ layout, tags, font }, tag, cps) {
  const glyphs = cps.map((cp) => ({ g: font.gid(cp), cp, syllable: 1 }))
  const before = glyphs.map((glyph) => glyph.g).join()
  layout.apply('gsub', glyphs, tags, [{ tag, manualZwnj: true, manualZwj: true }])
  return glyphs.map((glyph) => glyph.g).join() !== before
}

// Where a consonant goes when it isn't the base, asked from the font.
const positions = new WeakMap()
function consonantPosition(env, cp) {
  let known = positions.get(env.font)
  if (!known) positions.set(env.font, (known = new Map()))
  const key = `${env.oldSpec}:${cp}`
  let at = known.get(key)
  if (at === undefined) {
    const h = env.script.virama
    const test = (tag) => wouldSubstitute(env, tag, [h, cp]) || wouldSubstitute(env, tag, [cp, h])
    at = test('blwf') || test('vatu') ? P.BELOW_C : test('pstf') || test('pref') ? P.POST_C : P.BASE
    known.set(key, at)
  }
  return at
}

function reorderFirst(part, env) {
  const { script, name, oldSpec } = env
  if (!part.some((glyph) => 'CRVDF'.includes(glyph.cat)) && part.length === 1) return
  const vowel = part.some((glyph) => 'CRVD'.includes(glyph.cat))
  if (!vowel) return

  for (const glyph of part) {
    glyph.features = new Set()
    const { cat, cp } = glyph
    if (cat === 'C' || cat === 'R') glyph.pos = consonantPosition(env, cp)
    else if (cat === 'V' || cat === 'D') glyph.pos = P.BASE
    else if (cat === 'F') glyph.pos = P.RA_TO_REPH
    else if (cat === 'S') glyph.pos = P.SMVD
    else if (cat === 'M') {
      const [right, top, bottom] = MATRA_AT[name]
      glyph.pos = LEFT.has(cp) ? P.PRE_M : TOP.has(cp) ? top : BOTTOM.has(cp) ? bottom : right
      if (glyph.pos === right && ((name === 'telu' && cp <= 0x0c42) || (name === 'knda' && cp < 0x0cc3))) glyph.pos = P.BEFORE_SUB
    } else glyph.pos = P.END
  }

  // The base consonant: the last one that isn't written below or after.
  let start = 0
  let base = part.length
  let hasReph = false
  const end = part.length
  let limit = 0
  if (part.length >= 3 && script.reph !== 'logRepha' && part[0].cat === 'R' && part[1].cat === 'H') {
    const ok = script.reph === 'implicit' ? !isJoiner(part[2]) : part[2].cat === 'J'
    const test = [part[0].cp, part[1].cp]
    if (ok && (wouldSubstitute(env, 'rphf', test) || (script.reph === 'explicit' && wouldSubstitute(env, 'rphf', [...test, 0x200d])))) {
      limit = script.reph === 'explicit' ? 3 : 2
      while (limit < end && isJoiner(part[limit])) limit++
      base = 0
      hasReph = true
    }
  } else if (script.reph === 'logRepha' && part[0].cat === 'F') {
    limit = 1
    while (limit < end && isJoiner(part[limit])) limit++
    base = 0
    hasReph = true
  }
  {
    let seenBelow = false
    let i = end
    do {
      i--
      if (isConsonant(part[i])) {
        if (part[i].pos !== P.BELOW_C && (part[i].pos !== P.POST_C || seenBelow)) {
          base = i
          break
        }
        if (part[i].pos === P.BELOW_C) seenBelow = true
        base = i
      } else if (start < i && part[i].cat === 'J' && part[i - 1].cat === 'H') break
    } while (i > limit)
  }
  if (hasReph && base === 0 && limit - base <= 2) hasReph = false

  // Consonants before the base.
  for (let i = start; i < base; i++) part[i].pos = Math.min(P.PRE_C, part[i].pos)
  if (base < end) part[base].pos = P.BASE
  if (hasReph) part[0].pos = P.RA_TO_REPH

  // Old fonts want the virama after the last consonant, not the first.
  if (oldSpec) {
    const disallowDouble = name === 'knda'
    for (let i = base + 1; i < end; i++) {
      if (part[i].cat !== 'H') continue
      let j = end - 1
      for (; j > i; j--) if (isConsonant(part[j]) || (disallowDouble && part[j].cat === 'H')) break
      if (part[j].cat !== 'H' && j > i) {
        const [virama] = part.splice(i, 1)
        part.splice(j, 0, virama)
      }
      break
    }
  }

  // Signs go with the letter before them.
  let last = P.START
  for (let i = start; i < end; i++) {
    const glyph = part[i]
    if (isJoiner(glyph) || glyph.cat === 'N' || glyph.cat === 'H') {
      glyph.pos = last
      if (glyph.cat === 'H' && glyph.pos === P.PRE_M) {
        for (let j = i; j > start; j--) {
          if (part[j - 1].pos !== P.PRE_M) {
            glyph.pos = part[j - 1].pos
            break
          }
        }
      }
    } else if (glyph.pos !== P.SMVD) last = glyph.pos
  }
  // What is between two consonants after the base goes with the later one.
  last = base
  for (let i = base + 1; i < end; i++) {
    if (isConsonant(part[i])) {
      for (let j = last + 1; j < i; j++) if (part[j].pos < P.SMVD) part[j].pos = part[i].pos
      last = i
    } else if (part[i].cat === 'M') last = i
  }

  const baseGlyph = part[base]
  const sorted = part.map((glyph, i) => ({ glyph, i })).sort((a, b) => a.glyph.pos - b.glyph.pos || a.i - b.i)
  part.splice(0, part.length, ...sorted.map((x) => x.glyph))
  base = baseGlyph ? part.indexOf(baseGlyph) : end
  // Several signs on the left: the last one typed comes first.
  const firstLeft = part.findIndex((glyph) => glyph.pos === P.PRE_M)
  if (firstLeft >= 0) {
    let lastLeft = firstLeft
    while (part[lastLeft + 1]?.pos === P.PRE_M) lastLeft++
    if (lastLeft > firstLeft) {
      const groups = []
      for (const glyph of part.slice(firstLeft, lastLeft + 1)) {
        if (glyph.cat === 'M' || !groups.length) groups.push([glyph])
        else groups.at(-1).push(glyph)
      }
      part.splice(firstLeft, lastLeft - firstLeft + 1, ...groups.reverse().flat())
    }
  }

  // Which features each glyph is a candidate for.
  const give = (i, ...tags) => tags.forEach((tag) => part[i].features.add(tag))
  for (let i = 0; i < end && part[i].pos === P.RA_TO_REPH; i++) give(i, 'rphf')
  for (let i = 0; i < base; i++) {
    give(i, 'half')
    if (!oldSpec && script.blwf === 'preAndPost') give(i, 'blwf')
  }
  for (let i = base + 1; i < end; i++) give(i, 'abvf', 'blwf', 'pstf')

  if (oldSpec && name === 'deva') {
    // Old Devanagari fonts: ra below, except before a joiner.
    for (let i = 0; i + 1 < base; i++) {
      if (part[i].cat === 'R' && part[i + 1].cat === 'H' && (i + 2 === base || part[i + 2].cat !== 'J')) {
        give(i, 'blwf')
        give(i + 1, 'blwf')
      }
    }
  }
  if (base + 2 < end) {
    for (let i = base + 1; i + 1 < end; i++) {
      if (wouldSubstitute(env, 'pref', [part[i].cp, part[i + 1].cp])) {
        give(i, 'pref')
        give(i + 1, 'pref')
        break
      }
    }
  }
  // A non-joiner stops the consonant before it from taking its half form.
  for (let i = 1; i < end; i++) {
    if (!isJoiner(part[i])) continue
    const nonJoiner = part[i].cat === 'Z'
    let j = i
    do {
      j--
      if (nonJoiner) part[j].features.delete('half')
    } while (j > 0 && !isConsonant(part[j]))
  }
}

function reorderLast(part, env) {
  const { script, name } = env
  if (!part[0].features) return
  const wordStart = part.some((glyph) => glyph.wordStart)
  // A virama that became part of something else, then came back.
  const viramaGlyph = env.font.gid(script.virama)
  for (const glyph of part) {
    if (glyph.g === viramaGlyph && glyph.ligated && glyph.multiplied) {
      glyph.cat = 'H'
      glyph.ligated = false
      glyph.multiplied = false
    }
  }
  const end = part.length
  const start = 0
  let tryPref = part.some((glyph) => glyph.features.has('pref'))
  const didLigate = (glyph) => glyph.ligated && !glyph.multiplied

  let base = 0
  for (; base < end; base++) {
    if (part[base].pos < P.BASE) continue
    if (tryPref && base + 1 < end) {
      for (let i = base + 1; i < end; i++) {
        if (!part[i].features.has('pref')) continue
        if (!(part[i].substituted && didLigate(part[i]))) {
          // The font didn't use it: the consonant is the base after all.
          base = i
          while (base < end && isHalant(part[base])) base++
          if (base < end) part[base].pos = P.BASE
          tryPref = false
        }
        break
      }
      if (base === end) break
    }
    if (name === 'mlym') {
      for (let i = base + 1; i < end; i++) {
        while (i < end && isJoiner(part[i])) i++
        if (i === end || !isHalant(part[i])) break
        i++
        while (i < end && isJoiner(part[i])) i++
        if (i < end && isConsonant(part[i]) && part[i].pos === P.BELOW_C) {
          base = i
          part[base].pos = P.BASE
        }
      }
    }
    if (start < base && part[base].pos > P.BASE) base--
    break
  }
  if (base === end && start < base && part[base - 1].cat === 'J') base--
  if (base < end) while (start < base && (part[base].cat === 'N' || part[base].cat === 'H')) base--

  // Vowel signs on the left: next to the base, after the last half form.
  if (start + 1 < end && start < base) {
    let to = base === end ? base - 2 : base - 1
    if (name !== 'mlym' && name !== 'taml') {
      for (;;) {
        while (to > start && !(part[to].cat === 'M' || part[to].cat === 'H')) to--
        if (isHalant(part[to]) && part[to].pos !== P.PRE_M) {
          // Not when a joiner or non-joiner follows the virama.
          if (to + 1 < end) {
            if (part[to + 1].cat === 'J') {
              if (to > start) {
                to--
                continue
              }
            }
            if (part[to + 1].cat === 'Z') to++
          }
        } else to = start
        break
      }
    }
    if (start < to && part[to].pos !== P.PRE_M) {
      for (let i = to; i > start; i--) {
        if (part[i - 1].pos === P.PRE_M) {
          const from = i - 1
          if (from < base && base <= to) base--
          const [sign] = part.splice(from, 1)
          part.splice(to, 0, sign)
          to--
        }
      }
    }
  }

  // The reph, to its place after the base.
  if (start + 1 < end && part[start].pos === P.RA_TO_REPH && (part[start].cat === 'F') !== didLigate(part[start])) {
    let to = -1
    const rephPos = REPH_AT[script.rephAt]
    const afterFirstVirama = () => {
      let i = start + 1
      while (i < base && !isHalant(part[i])) i++
      if (i < base && isHalant(part[i])) {
        if (i + 1 < base && isJoiner(part[i + 1])) i++
        return i
      }
      return -1
    }
    if (rephPos !== P.AFTER_POST) to = afterFirstVirama()
    if (to < 0 && rephPos === P.AFTER_MAIN) {
      to = base
      while (to + 1 < end && part[to + 1].pos <= P.AFTER_MAIN) to++
      if (to >= end) to = -1
    }
    if (to < 0 && rephPos === P.AFTER_SUB) {
      to = base
      while (to + 1 < end && ![P.POST_C, P.AFTER_POST, P.SMVD].includes(part[to + 1].pos)) to++
      if (to >= end) to = -1
    }
    if (to < 0) to = afterFirstVirama()
    if (to < 0) {
      to = end - 1
      while (to > start && part[to].pos === P.SMVD) to--
      // Before a virama at the end, unless it is after a vowel sign.
      if (isHalant(part[to])) for (let i = base + 1; i < to; i++) if (part[i].cat === 'M') to--
    }
    const [reph] = part.splice(start, 1)
    part.splice(to, 0, reph)
    if (start < base && base <= to) base--
  }

  // A ra written before the base (Malayalam, Telugu).
  if (tryPref && base + 1 < end) {
    for (let i = base + 1; i < end; i++) {
      if (!part[i].features.has('pref')) continue
      if (didLigate(part[i])) {
        let to = base
        if (name !== 'mlym' && name !== 'taml') while (to > start && !(part[to - 1].cat === 'M' || part[to - 1].cat === 'H')) to--
        if (to > start && isHalant(part[to - 1])) if (to < end && isJoiner(part[to])) to++
        const [ra] = part.splice(i, 1)
        part.splice(to, 0, ra)
        if (to <= base && base < i) base++
      }
      break
    }
  }

  // A sign on the left at the start of a word has a form of its own.
  if (part[start].pos === P.PRE_M && wordStart) part[start].features.add('init')
}
