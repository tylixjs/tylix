// styles.xml -> style objects like the ones Worksheet takes, so a workbook
// that is read, changed and written back keeps its look.

import { attrs } from './refs.js'
import { isDateFormat } from './styles.js'

// Formats Excel knows by number and doesn't write out.
const BUILTIN = {
  1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 12: '# ?/?', 13: '# ??/??', 14: 'mm-dd-yy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy',
  18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yy h:mm', 37: '#,##0 ;(#,##0)', 38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
}

const BASIC = ['000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF']
// prettier-ignore
const INDEXED = [...BASIC, ...BASIC,
  '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080', '9999FF', '993366', 'FFFFCC', 'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF',
  '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF', '00CCFF', 'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99',
  '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699', '969696', '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333']

// The theme's twelve colours, in the order cells number them.
function themeColors(xml) {
  const color = (name) => {
    const body = new RegExp(`<a:${name}>([\\s\\S]*?)</a:${name}>`).exec(xml)?.[1] ?? ''
    return (/srgbClr val="([0-9A-Fa-f]{6})"/.exec(body) ?? /lastClr="([0-9A-Fa-f]{6})"/.exec(body))?.[1]
  }
  return ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map(color)
}

// tint: towards white (> 0) or black (< 0).
function tinted(hex, tint) {
  if (!tint) return hex
  return [0, 2, 4]
    .map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16)
      const out = tint < 0 ? v * (1 + tint) : v + (255 - v) * tint
      return Math.round(Math.min(255, Math.max(0, out))).toString(16).padStart(2, '0')
    })
    .join('')
}

export function parseStyles(xml, themeXml, { values = false } = {}) {
  const theme = values ? [] : themeColors(themeXml)
  const color = (tag) => {
    if (!tag) return undefined
    const a = attrs(tag)
    let hex
    if (a.rgb) {
      const rgb = a.rgb.length === 8 ? a.rgb.slice(2) : a.rgb
      const alpha = a.rgb.length === 8 ? a.rgb.slice(0, 2).toUpperCase() : 'FF'
      // Many programs write 00 for "no transparency".
      hex = alpha === 'FF' || alpha === '00' ? rgb : rgb + alpha
    } else if (a.theme != null) hex = theme[Number(a.theme)]
    else if (a.indexed != null) hex = INDEXED[Number(a.indexed)]
    if (!hex || !/^[0-9A-Fa-f]{6,8}$/.test(hex)) return undefined
    return `#${tinted(hex, Number(a.tint ?? 0)).toLowerCase()}`
  }
  const list = (name, item) => {
    const body = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? ''
    return [...body.matchAll(new RegExp(`<${item}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${item}>)`, 'g'))].map((m) => ({ a: attrs(m[1]), body: m[2] ?? '' }))
  }
  const has = (body, tag) => new RegExp(`<${tag}(?:\\s[^>]*)?/?>`).test(body) && !new RegExp(`<${tag}\\s[^>]*val="(?:0|false|none)"`).test(body)
  const value = (body, tag) => new RegExp(`<${tag}\\b[^>]*\\bval="([^"]*)"`).exec(body)?.[1]

  const formats = new Map(Object.entries(BUILTIN).map(([id, code]) => [Number(id), code]))
  for (const m of xml.matchAll(/<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/g)) {
    for (const f of m[1].matchAll(/<numFmt\b[^>]*>/g)) {
      const a = attrs(f[0])
      formats.set(Number(a.numFmtId), a.formatCode)
    }
  }
  const custom = (id) => (id in BUILTIN ? undefined : formats.get(id))

  const xfs = list('cellXfs', 'xf')
  if (values) return { cells: xfs.map(({ a }) => ({ date: isDateFormat(Number(a.numFmtId ?? 0), custom(Number(a.numFmtId ?? 0))), style: null })), defaultFont: {} }

  const fonts = list('fonts', 'font').map(({ body }) => ({
    font: value(body, 'name'),
    size: Number(value(body, 'sz') ?? 11),
    bold: has(body, 'b'),
    italic: has(body, 'i'),
    strike: has(body, 'strike'),
    underline: has(body, 'u') ? (/<u\s[^>]*val="double/.test(body) ? 'double' : true) : false,
    superscript: value(body, 'vertAlign') === 'superscript',
    subscript: value(body, 'vertAlign') === 'subscript',
    color: color(/<color\b[^>]*>/.exec(body)?.[0]),
  }))
  const normal = fonts[0] ?? { font: 'Calibri', size: 11 }
  const fills = list('fills', 'fill').map(({ body }) => (/patternType="solid"/.test(body) ? color(/<fgColor\b[^>]*>/.exec(body)?.[0]) : undefined))
  const borders = list('borders', 'border').map(({ body }) => {
    const sides = {}
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const m = new RegExp(`<${side}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${side}>)`).exec(body)
      const style = m && attrs(m[1]).style
      if (style && style !== 'none') sides[side] = { style, color: color(/<color\b[^>]*>/.exec(m[2] ?? '')?.[0]) ?? '#000000' }
    }
    return Object.keys(sides).length ? sides : undefined
  })

  const cells = xfs.map(({ a, body }, index) => {
    const id = Number(a.numFmtId ?? 0)
    const style = {}
    const f = fonts[Number(a.fontId ?? 0)] ?? normal
    if (f.font && f.font !== normal.font) style.font = f.font
    if (f.size !== normal.size) style.size = f.size
    for (const key of ['bold', 'italic', 'strike', 'underline', 'superscript', 'subscript']) if (f[key]) style[key] = f[key]
    // The theme's text colour, which every cell has, says nothing.
    if (f.color && f.color !== normal.color && f.color !== '#000000') style.color = f.color
    const fill = fills[Number(a.fillId ?? 0)]
    if (fill) style.fill = fill
    const border = borders[Number(a.borderId ?? 0)]
    if (border) style.border = border
    if (id && formats.has(id)) style.format = formats.get(id)
    const align = attrs(/<alignment\b[^>]*>/.exec(body)?.[0] ?? '')
    if (align.horizontal && align.horizontal !== 'general') style.align = align.horizontal
    if (align.vertical && align.vertical !== 'bottom') style.valign = align.vertical === 'center' ? 'middle' : align.vertical
    if (align.wrapText === '1' || align.wrapText === 'true') style.wrap = true
    if (Number(align.indent)) style.indent = Number(align.indent)
    const turn = Number(align.textRotation ?? 0)
    if (turn) style.rotate = turn > 90 && turn <= 180 ? 90 - turn : turn
    if (align.shrinkToFit === '1') style.shrink = true
    const protection = attrs(/<protection\b[^>]*>/.exec(body)?.[0] ?? '')
    if (protection.locked === '0' || protection.locked === 'false') style.locked = false
    if (protection.hidden === '1' || protection.hidden === 'true') style.hidden = true
    return { date: isDateFormat(id, custom(id)), style: index > 0 && Object.keys(style).length ? style : null }
  })
  return { cells, defaultFont: { ...(normal.font ? { font: normal.font } : {}), fontSize: normal.size } }
}
