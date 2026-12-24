// Reading XML parts. Each of these goes through the text once whatever is
// in it. A pattern such as /<c>(.*?)<\/c>/ or /<col\b[^>]*>/ looks for the
// end again from every tag that starts, which takes minutes on a small
// file made for that.

// Where <name …> starts, from `p`. Not another tag that starts the same,
// such as <col> for <c>.
function startOf(text, open, p) {
  while ((p = text.indexOf(open, p)) !== -1) {
    const next = text.charCodeAt(p + open.length)
    if (next <= 32 || next === 62 || next === 47) return p
    p += open.length
  }
  return -1
}

/** The attributes' text of every <name> tag, whatever is inside it. */
export function* tags(text, name) {
  const open = `<${name}`
  let p = 0
  while ((p = startOf(text, open, p)) !== -1) {
    const gt = text.indexOf('>', p)
    if (gt === -1) return
    yield text.slice(p + open.length, text.charCodeAt(gt - 1) === 47 ? gt - 1 : gt)
    p = gt + 1
  }
}

export function firstTag(text, name) {
  for (const tag of tags(text, name)) return tag
  return undefined
}

/** Every <name> element: { tag: its attributes' text, body, start, end }. */
export function* elements(text, name) {
  const open = `<${name}`
  const close = `</${name}>`
  let start = 0
  while ((start = startOf(text, open, start)) !== -1) {
    const gt = text.indexOf('>', start)
    if (gt === -1) return
    let end = gt + 1
    if (text.charCodeAt(gt - 1) === 47) yield { tag: text.slice(start + open.length, gt - 1), body: '', start, end }
    else {
      const last = text.indexOf(close, gt)
      if (last === -1) return
      end = last + close.length
      yield { tag: text.slice(start + open.length, gt), body: text.slice(gt + 1, last), start, end }
    }
    start = end
  }
}

export function firstElement(text, name) {
  for (const element of elements(text, name)) return element
  return undefined
}

export const first = (text, name) => firstElement(text, name)?.body

/** The text without its <name> elements. */
export function without(text, name) {
  let out = ''
  let p = 0
  for (const { start, end } of elements(text, name)) {
    out += text.slice(p, start)
    p = end
  }
  return out + text.slice(p)
}
