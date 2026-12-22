import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitizeHtml, trusted } from './sanitizeHtml.js'

const same = (html) => [html, html]

const VECTORS = {
  'ordinary markup is unchanged': [
    same('<h2>Hi</h2><p>A <strong>bold</strong> <em>word</em>.</p><ul><li>one</li><li>two</li></ul>'),
    same('<pre><code class="language-js">let a = 1 &lt; 2</code></pre>'),
    same('<table><thead><tr><th scope="col" align="right">N</th></tr></thead><tbody><tr><td colspan="2">1</td></tr></tbody></table>'),
    same('<p>caf&eacute; &#233; &#xE9; &amp; co</p>'),
    same('<details open=""><summary>More</summary>text</details>'),
    ['', ''],
    [null, ''],
    [undefined, ''],
    [42, '42'],
  ],
  'text is escaped': [
    ['1 < 2 > 0 & "x"', '1 &lt; 2 &gt; 0 &amp; &quot;x&quot;'],
    ['a <3 b', 'a &lt;3 b'],
    ['&unterminated &#x; &;', '&amp;unterminated &amp;#x; &amp;;'],
    ['a\0b', 'ab'],
  ],
  'tags that run code go with their content': [
    ['a<script>alert(1)</script>b', 'ab'],
    ['a<SCRIPT SRC=//evil></SCRIPT >b', 'ab'],
    ['a<script>"</scripty>"</script>b', 'ab'],
    ['a<script>never closed <b>x</b>', 'a'],
    ['a<style>*{}</style><iframe src=x>y</iframe>b', 'ab'],
    ['<svg><a xlink:href="javascript:1">x</a><svg></svg><script>1</script></svg>b', 'b'],
    ['<math><mtext><img src=x onerror=1></mtext></math>b', 'b'],
    ['a<svg/>b', 'ab'],
    ['<noscript><p title="</noscript><img src=x onerror=alert(1)>">', '<img src="x">&quot;&gt;'],
    ['<template><b>x</b></template>y', 'y'],
    ['<object data=x><embed src=y>z</object>w', 'w'],
  ],
  'other tags go, their text stays': [
    ['<form action=x><center>hi</center></form>', 'hi'],
    ['<html><body onload=1><p>x</p></body></html>', '<p>x</p>'],
    ['<my-tag>x</my-tag>', 'x'],
  ],
  'attributes': [
    ['<p onclick="x()" style="color:red" class="btn" id="login" title="ok">x</p>', '<p title="ok">x</p>'],
    ['<img src=x onerror=alert(1)>', '<img src="x">'],
    ['<img src="a.png"onerror="x">', '<img src="a.png">'],
    ['<img/src="a.png"/onerror=x>', '<img src="a.png">'],
    ['<p title="a&quot; onclick=&quot;x">x</p>', '<p title="a&quot; onclick=&quot;x">x</p>'],
    ["<p title='a\" onclick=\"x'>x</p>", '<p title="a&quot; onclick=&quot;x">x</p>'],
    ['<p title=a title=b>x</p>', '<p title="a">x</p>'],
    ['<code class="btn language-js x">1</code>', '<code class="language-js">1</code>'],
    ['<code class="btn">1</code>', '<code>1</code>'],
    ['<p __proto__=x constructor=y>x</p>', '<p>x</p>'],
    ['<b ="x" title=ok>x</b>', '<b title="ok">x</b>'],
  ],
  'URLs': [
    same('<a href="/posts?a=1&amp;b=2#c">x</a>'),
    same('<a href="mailto:a@b.c">x</a><a href="tel:+1">y</a>'),
    ['<a href="https://x.dev">x</a>', '<a href="https://x.dev" rel="nofollow ugc noopener">x</a>'],
    ['<a href="//x.dev" rel=opener>x</a>', '<a href="//x.dev" rel="nofollow ugc noopener">x</a>'],
    ['<a href="/\\x.dev">x</a>', '<a href="/\\x.dev" rel="nofollow ugc noopener">x</a>'],
    ['<a href="javascript:alert(1)">x</a>', '<a>x</a>'],
    ['<a href=" JaVa\nscript:alert(1)">x</a>', '<a>x</a>'],
    ['<a href="&#106;avascript&colon;alert(1)">x</a>', '<a>x</a>'],
    ['<a href="java&Tab;script&#58alert(1)">x</a>', '<a>x</a>'],
    ['<a href="&#x1;javascript:alert(1)">x</a>', '<a>x</a>'],
    ['<a href="data:text/html,x">x</a><a href="vbscript:x">y</a>', '<a>x</a><a>y</a>'],
    ['<img src="data:image/svg+xml;base64,AA">', '<img>'],
    same('<img src="data:image/png;base64,iVBORw0KGgo=">'),
    ['<blockquote cite="javascript:1">x</blockquote>', '<blockquote>x</blockquote>'],
    ['<a href="/a&quot; onclick=&quot;x">x</a>', '<a href="/a&quot; onclick=&quot;x">x</a>'],
  ],
  'the result is balanced': [
    ['<b>x', '<b>x</b>'],
    ['x</b></div>', 'x'],
    ['<b><i>x</b>y</i>', '<b><i>x</i></b>y'],
    ['<ul><li>a<li>b<ul><li>c</ul></ul>', '<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul>'],
    ['<dl><dt>a<dd>b<dt>c</dl>', '<dl><dt>a</dt><dd>b</dd><dt>c</dt></dl>'],
    ['<table><tr><td>a<td>b<tr><td>c</table>', '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table>'],
    ['<p>a<p>b<div>c</div>', '<p>a</p><p>b</p><div>c</div>'],
    ['<a href=/x>a<a href=/y>b</a>', '<a href="/x">a</a><a href="/y">b</a>'],
    ['<div><table><tr><td></div>x</td></tr></table></div>', '<div><table><tr><td>x</td></tr></table></div>'],
    ['<td>x</td><tr>y', 'xy'],
    ['a<br/>b<hr>c<img src="x" /></img>', 'a<br>b<hr>c<img src="x">'],
  ],
  'comments and broken tags': [
    ['a<!-- <b>x</b> -->b', 'ab'],
    ['a<!-->b<!--->c<!-- x --!>d', 'abcd'],
    ['a<!-- never closed', 'a'],
    ['a<!doctype html><?php x ?>b</ x>c', 'abc'],
    ['a<b title="x', 'a'],
    ['a<b', 'a'],
  ],
}

for (const [name, cases] of Object.entries(VECTORS)) {
  test(`sanitizeHtml: ${name}`, () => {
    for (const [html, expected] of cases) {
      const out = sanitizeHtml(html)
      assert.equal(out, expected, `for ${JSON.stringify(html)}`)
      assert.equal(sanitizeHtml(out), out, `twice, for ${JSON.stringify(html)}`)
    }
  })
}

test('sanitizeHtml: options add tags and attributes, except what runs code', () => {
  const html = '<video src="/a.mp4" controls class="x" onplay=1></video><a href="/x" target="_blank" class="b">y</a>'
  assert.equal(
    sanitizeHtml(html, { tags: ['video'], attributes: { video: ['src', 'controls'], a: ['target'], '*': ['class'] } }),
    '<video src="/a.mp4" controls="" class="x"></video><a href="/x" target="_blank" class="b">y</a>',
  )
  assert.equal(sanitizeHtml(html), '<a href="/x">y</a>', 'the defaults are untouched')
  assert.equal(sanitizeHtml('<video src="javascript:1">x</video>', { tags: ['video'], attributes: { video: ['src'] } }), '<video>x</video>')
  for (const tag of ['script', 'svg', 'STYLE', 'iframe', 'a b']) {
    assert.throws(() => sanitizeHtml('', { tags: [tag] }), /can't be allowed/)
  }
  for (const name of ['onclick', 'srcdoc', 'x"y']) {
    assert.throws(() => sanitizeHtml('', { attributes: { a: [name] } }), /can't be allowed/)
  }
})

test('sanitizeHtml: hostile sizes take linear time and bounded depth', () => {
  const deep = sanitizeHtml('<div>'.repeat(50_000))
  assert.equal(deep.match(/<div>/g).length, 100)
  const started = performance.now()
  for (const part of ['<!--', '<b ', '<script>', '<a href="', '&', '<', '</', '<svg>', '<li>', '<p><b>', "<b a='"]) {
    sanitizeHtml(part.repeat(100_000))
  }
  assert.ok(performance.now() - started < 5000, `${performance.now() - started} ms`)
})

test('trusted changes nothing', () => {
  assert.equal(trusted('<svg onload=1>'), '<svg onload=1>')
  assert.equal(trusted(null), '')
})
