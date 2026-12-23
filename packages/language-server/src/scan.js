// Names in a .tyx file, with enough scoping to tell a state field from a
// loop variable of the same name: what find references, rename and the
// unknown-name warnings are built on.
import { JS_GLOBALS } from '@tylix/compiler/src/codegen/jsGlobals.js'
import { mustachesIn, regionsOf, stringEnd } from './regions.js'

const IDENT = /[A-Za-z_$][\w$]*/y
const WORDS = new Set(
  ('and or not is has exists missing in of as satisfies from to repeat const let var if else for while do switch case default break continue return ' +
    'async await try catch finally throw new typeof instanceof delete void function this true false null undefined class extends super yield debugger').split(' '),
)

// Keywords after which `{` starts an object and `/` a regular expression.
const VALUE_FOLLOWS = new Set(['return', 'case', 'default', 'and', 'or', 'not', 'is', 'has', 'in', 'of', 'await', 'throw', 'new', 'typeof', 'void', 'yield'])

// The names in JavaScript between start and end, strings and comments
// skipped (${…} inside template literals is read):
//   { name, start, end, path, key, shorthand }
// path: the names before it in a member chain (['this', 'post']), null
// when they are not plain names (call().name). key: it is an object key.
// shorthand: `{ name }`, both.
export function namesInCode(text, start, end) {
  const out = []
  const open = [] // '{' object, 'b' block, '(' or '['
  let prev = '' // the last significant character
  let last = null // the last name, while only a dot has followed it
  let keyword = '' // the word just before, when it is a keyword
  let i = start
  while (i < end) {
    const c = text[i]
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < end && text[i] !== '\n') i++
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2)
      i = close === -1 ? end : close + 2
      continue
    }
    if (c === '/' && (prev === '' || (prev === 'a' && VALUE_FOLLOWS.has(keyword)) || '(,=:[!&|?{};+*%<>~^\n'.includes(prev))) {
      const re = /\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y
      re.lastIndex = i
      const m = re.exec(text)
      if (m) {
        i += m[0].length
        prev = ')'
        last = null
        continue
      }
    }
    if (c === '"' || c === "'" || c === '`') {
      const close = stringEnd(text, i, end)
      if (c === '`') {
        const stop = close === -1 ? end : close
        for (let j = i + 1; j < stop; j++) {
          if (text[j] === '\\') j++
          else if (text[j] === '$' && text[j + 1] === '{') {
            let depth = 1
            let k = j + 2
            while (k < stop && depth > 0) {
              if (text[k] === '{') depth++
              else if (text[k] === '}') depth--
              k++
            }
            out.push(...namesInCode(text, j + 2, k - 1))
            j = k - 1
          }
        }
      }
      i = close === -1 ? i + 1 : close
      prev = c
      last = null
      continue
    }
    IDENT.lastIndex = i
    const word = IDENT.exec(text)
    if (word && !/[\w$]/.test(text[i - 1] ?? '')) {
      const name = word[0]
      const stop = i + name.length
      let path = []
      if (prev === '.') path = last ? [...(last.path ?? [null]), last.name] : null
      if (path?.includes(null)) path = null
      let k = stop
      while (k < end && /\s/.test(text[k])) k++
      const inObject = open.at(-1) === '{' && (prev === '{' || prev === ',')
      const token = {
        name,
        start: i,
        end: stop,
        path,
        key: inObject && text[k] === ':',
        shorthand: inObject && (text[k] === ',' || text[k] === '}' || k >= end),
      }
      if (token.path?.length !== 0 || !WORDS.has(name)) out.push(token)
      last = token
      keyword = WORDS.has(name) ? name : ''
      prev = 'a'
      i = stop
      continue
    }
    if (c === '.' || (c === '?' && text[i + 1] === '.' && !/\d/.test(text[i + 2] ?? ''))) {
      if (text.startsWith('...', i)) {
        prev = ','
        last = null
        i += 3
      } else {
        if (prev !== 'a') last = null
        prev = '.'
        i += c === '?' ? 2 : 1
      }
      continue
    }
    if (c === '{') {
      const block = prev === ')' || prev === '>' || (prev === 'a' && !VALUE_FOLLOWS.has(keyword)) || prev === ';' || prev === '{' || prev === '}'
      open.push(block ? 'b' : '{')
    } else if (c === '(' || c === '[') open.push(c)
    else if (c === '}' || c === ')' || c === ']') open.pop()
    prev = c
    if (!(c === '!' && text[i + 1] === '.')) last = null
    i++
  }
  return out
}

const namesOf = (s) => (s ?? '').match(/[A-Za-z_$][\w$]*/g) ?? []

// Names bound inside one expression: arrow and function parameters,
// const/let/var, catch (e).
function localsIn(code) {
  const out = new Set()
  for (const m of code.matchAll(/(?:\(([^()]*(?:\([^()]*\)[^()]*)*)\)|([A-Za-z_$][\w$]*))\s*=>/g)) for (const n of namesOf(m[1] ?? m[2])) out.add(n)
  for (const m of code.matchAll(/\bfunction\b[^(]*\(([^)]*)\)/g)) for (const n of namesOf(m[1])) out.add(n)
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([^=;]+?)\s*(?:=|;|\bof\b|\bin\b)/g)) for (const n of namesOf(m[1])) out.add(n)
  for (const m of code.matchAll(/\bcatch\s*\(([^)]*)\)/g)) for (const n of namesOf(m[1])) out.add(n)
  return out
}

// The names used in the {{ }} between start and end. Each also has
//   local: bound by an {{#each}}, {{#snippet}}, {{#then}}, … or in the
//          expression itself, so not a member of the page.
function namesInMarkup(text, start, end) {
  const out = []
  const scopes = [] // { block, names }
  for (const m of mustachesIn(text, start, end)) {
    const inner = text.slice(m.start + 2, m.end).replace(/\}\}$/, '')
    const from = m.start + 2
    const add = (a, b) => {
      const locals = localsIn(text.slice(a, b))
      for (const t of namesInCode(text, a, b)) {
        const root = t.path?.[0] ?? t.name
        out.push({ ...t, local: locals.has(root) || scopes.some((s) => s.names.has(root)) })
      }
    }
    const tag = /^\s*([#/@])([a-z]+)/.exec(inner)
    if (!tag) {
      add(from, from + inner.length)
      continue
    }
    const [lead, mark, word] = tag
    const body = from + lead.length
    if (mark === '/') {
      const at = scopes.findLastIndex((s) => s.block === word)
      if (at !== -1) scopes.length = at
    } else if (mark === '@') {
      add(body, from + inner.length)
    } else if (word === 'each') {
      const each = /^\s+([\s\S]+?)\s+(?:in|of)\s+/.exec(inner.slice(lead.length))
      if (!each) {
        add(body, from + inner.length)
        scopes.push({ block: 'each', names: new Set() })
        continue
      }
      const rest = body + each[0].length
      // The list is read outside the loop, `key …` inside it.
      const key = /\s(?:key|virtual)\b/.exec(text.slice(rest, from + inner.length))
      add(rest, key ? rest + key.index : from + inner.length)
      scopes.push({ block: 'each', names: new Set(namesOf(each[1])) })
      const keyed = key && /^\skey\s+([\s\S]*?)(?:\svirtual\b[\s\S]*)?$/.exec(text.slice(rest + key.index, from + inner.length))
      if (keyed) {
        const at = rest + key.index + keyed[0].indexOf(keyed[1], 4)
        add(at, at + keyed[1].length)
      }
    } else if (word === 'snippet') {
      const s = /^\s*([\w$]+)\s*\(([\s\S]*)\)/.exec(inner.slice(lead.length))
      scopes.push({ block: 'snippet', names: new Set(namesOf(s?.[2])) })
    } else if (word === 'await') {
      const then = /\sthen\s+([\s\S]+)$/.exec(inner)
      add(body, from + (then ? then.index : inner.length))
      scopes.push({ block: 'await', names: new Set(namesOf(then?.[1])) })
    } else if (word === 'then' || word === 'catch') {
      const at = scopes.findLastIndex((s) => s.block === 'await' || s.block === 'try')
      if (at !== -1) {
        scopes.length = at + 1
        scopes[at] = { ...scopes[at], names: new Set(namesOf(inner.slice(lead.length))) }
      }
    } else if (word === 'try') {
      scopes.push({ block: 'try', names: new Set() })
    } else {
      add(body, from + inner.length)
    }
  }
  return out
}

// Every name of the file: { name, start, end, path, key, shorthand,
// local, region }.
export function namesIn(text) {
  const out = []
  for (const r of regionsOf(text)) {
    if (r.kind === 'style') continue
    if (r.kind === 'script') {
      for (const t of namesInCode(text, r.start, r.end)) out.push({ ...t, local: false, region: 'script' })
      // title "{{ post.data.title }} · Blog"
      for (const m of text.slice(r.start, r.end).matchAll(/^title[ \t]+["'`].*$/gm)) {
        for (const t of namesInMarkup(text, r.start + m.index, r.start + m.index + m[0].length)) out.push({ ...t, region: 'template' })
      }
    } else {
      for (const t of namesInMarkup(text, r.start, r.end)) out.push({ ...t, region: 'template' })
    }
  }
  return out
}

// Names of {{#snippet}} blocks.
export function snippetNames(text) {
  return new Set([...text.matchAll(/\{\{#snippet\s+([\w$]+)/g)].map((m) => m[1]))
}

// The tags of the template: [{ name, start, end, closing, attributes:
// [{ name, start, end }], contentStart }]. start/end are the name's;
// contentStart is after ">" (or the end of what is typed so far).
export function tagsIn(text) {
  const out = []
  for (const r of regionsOf(text)) {
    if (r.kind !== 'template' && r.kind !== 'head') continue
    const skip = mustachesIn(text, r.start, r.end)
    let next = 0
    const past = (i) => {
      while (next < skip.length && skip[next].end <= i) next++
      const m = skip[next]
      return m && i >= m.start ? m.end : i
    }
    let i = r.start
    while (i < r.end) {
      const jump = past(i)
      if (jump !== i) {
        i = jump
        continue
      }
      if (text.startsWith('<!--', i)) {
        const close = text.indexOf('-->', i)
        i = close === -1 ? r.end : close + 3
        continue
      }
      const m = /<(\/?)([A-Za-z][\w.:-]*)/y
      m.lastIndex = i
      const hit = m.exec(text)
      if (!hit) {
        i++
        continue
      }
      const start = i + 1 + hit[1].length
      const tag = { name: hit[2], start, end: start + hit[2].length, closing: hit[1] === '/', attributes: [], contentStart: r.end }
      out.push(tag)
      i = tag.end
      while (i < r.end) {
        const over = past(i)
        if (over !== i) {
          i = over
          continue
        }
        const c = text[i]
        if (c === '>') {
          i++
          tag.contentStart = i
          break
        }
        if (c === '<') {
          tag.contentStart = i
          break
        }
        if (/[\s/=]/.test(c)) {
          i++
          continue
        }
        if (c === '"' || c === "'") {
          i++
          while (i < r.end && text[i] !== c) {
            const o = past(i)
            i = o === i ? i + 1 : o
          }
          i++
          continue
        }
        const a = /[^\s=>"'/{<]+/y
        a.lastIndex = i
        const attr = a.exec(text)
        if (!attr) {
          i++
          continue
        }
        if (text[i - 1] !== '=') tag.attributes.push({ name: attr[0], start: i, end: i + attr[0].length })
        i += attr[0].length
      }
    }
  }
  return out
}

export { JS_GLOBALS }
