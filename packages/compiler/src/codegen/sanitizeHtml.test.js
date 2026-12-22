// sanitizeHtml() (@tylix/shared/html) against a real HTML parser: whatever
// goes in, what a browser makes of the result has only the allowed tags and
// attributes, and parsing it changes nothing dangerous.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { sanitizeHtml } from '@tylix/shared/html'

const PIECES = [
  '<', '>', '</', '/>', '"', "'", '`', '=', ' ', '\n', '\0', '&', '&lt;', '&quot;', '&#x22;', '&#60', '-->', '<!--', '--!>', '<![CDATA[', ']]>', 'x',
  '<script>', '</script>', '<style>', '</style>', '<svg>', '</svg>', '<math>', '<mtext>', '<mglyph>', '<foreignObject>', '<title>', '</title>',
  '<template>', '</template>', '<noscript>', '</noscript>', '<textarea>', '</textarea>', '<select>', '<option>', '<form>', '</form>', '<iframe srcdoc="',
  '<p>', '</p>', '<b>', '</b>', '<a href="', '<a href=javascript:x>', '</a>', '<img src=x onerror=x>', '<img src="', '<table>', '</table>', '<tr>', '<td>', '</td>',
  '<li>', '<ul>', '</ul>', '<div>', '</div>', '<p title="', '<code class="', 'onclick=x', 'style=x', 'java\tscript:x', 'data:text/html,x', '&colon;', '<plaintext>', '<br>', '<h1>',
]
const SAFE_ATTRIBUTES = new Set('dir lang title href cite class span datetime open src alt width height value start reversed type colspan rowspan align scope rel'.split(' '))
const UNSAFE_TAGS = 'script,style,iframe,object,embed,svg,math,template,noscript,textarea,title,select,option,form,plaintext,base,link,meta'

test('random markup: only allowed tags and attributes come out, and the result is stable', () => {
  const { document } = new JSDOM('').window
  let seed = 12345
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return (seed >> 8) % n
  }
  for (let round = 0; round < 6000; round++) {
    let html = ''
    for (let i = 1 + random(14); i > 0; i--) html += PIECES[random(PIECES.length)]
    const clean = sanitizeHtml(html)
    const what = JSON.stringify(html)
    assert.equal(sanitizeHtml(clean), clean, `twice: ${what}`)
    const template = document.createElement('template')
    template.innerHTML = clean
    assert.equal(template.content.querySelector(UNSAFE_TAGS), null, what)
    for (const el of template.content.querySelectorAll('*')) {
      for (const { name, value } of el.attributes) {
        assert.ok(SAFE_ATTRIBUTES.has(name), `${name} from ${what}`)
        if (['href', 'src', 'cite'].includes(name)) assert.doesNotMatch(value.replace(/[\0-\x20]/g, ''), /^(?:javascript|data:text|vbscript):?/i, what)
      }
    }
    // Parsed, written and parsed again (what a DOM copy does): still safe.
    const again = document.createElement('template')
    again.innerHTML = template.innerHTML
    assert.equal(again.content.querySelector(UNSAFE_TAGS), null, `again: ${what}`)
  }
})
