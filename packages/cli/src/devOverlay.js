// Dev only: the error overlay every dev page gets (hotReload.js puts it in
// .tyx pages; frontendHost.js in a hosted frontend's document). It shows,
// one at a time:
//   - browser errors: uncaught errors, unhandled rejections, and what the
//     .tyx runtime catches and logs (a template expression, an action, a
//     component's onMount), placed in the app's own file by
//     POST /__tylix/locate (server/devLocate.js);
//   - server errors: a debug payload an API answered with (useApi and
//     @tylix/client hand it over), from Node, Rust or Go.
//
// window.__TYLIX_OVERLAY__ = { report(error, where), server(debug, method,
// url), push(message, where, stack), hide(), open(), errors() }.
//
// overlayClient is serialized with toString(): it must not use anything
// from this module.
export function overlayClient() {
  if (window.__TYLIX_OVERLAY__) return
  var entries = []
  var index = 0
  var state = 'closed' // closed | open | minimized
  var showAll = false
  var host = null
  var root = null
  var seen = typeof WeakSet === 'function' ? new WeakSet() : null

  var KEYWORDS = new Set(('break case catch class const continue debugger default delete do else export extends finally for function if import in ' +
    'instanceof let new of return super switch this throw try typeof var void while with yield async await true false null undefined ' +
    'page component state computed action template style props uses needs form watch provide inject onMount onDestroy init is not and or ' +
    'fn pub impl struct enum match mut use mod crate self Self trait where loop move ref dyn Some None Ok Err func package go defer chan map range type interface nil').split(' '))

  var CSS = [
    ':host{all:initial}',
    '*{box-sizing:border-box}',
    '.root{--bg:rgba(15,23,42,.38);--surface:#fff;--surface-2:#f6f8fb;--border:#dde3ec;--border-strong:#c3ccd9;--text:#0f172a;--text-2:#475569;--text-3:#8492a6;',
    '--accent:#059669;--accent-soft:rgba(5,150,105,.09);--accent-ring:rgba(5,150,105,.28);--danger:#e11d48;--danger-soft:rgba(225,29,72,.08);--danger-ring:rgba(225,29,72,.3);',
    '--warn:#b45309;--warn-soft:rgba(245,158,11,.12);--code-bg:#f6f8fb;--kw:#7c3aed;--str:#047857;--num:#b45309;--com:#94a3b8;--fn:#2563eb;--hit:rgba(225,29,72,.09);',
    'font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Inter,sans-serif;color:var(--text);-webkit-font-smoothing:antialiased}',
    '.root.dark{--bg:rgba(2,6,23,.62);--surface:#0d1424;--surface-2:#0a101e;--border:#1c2740;--border-strong:#2b3a5c;--text:#e6edf8;--text-2:#9aa8c2;--text-3:#64748b;',
    '--accent:#34d399;--accent-soft:rgba(52,211,153,.1);--accent-ring:rgba(52,211,153,.3);--danger:#fb7185;--danger-soft:rgba(251,113,133,.1);--danger-ring:rgba(251,113,133,.35);',
    '--warn:#fbbf24;--warn-soft:rgba(251,191,36,.1);--code-bg:#080d1a;--kw:#c4b5fd;--str:#6ee7b7;--num:#fbbf24;--com:#5b6b8a;--fn:#7dd3fc;--hit:rgba(251,113,133,.12)}',
    '.mono,pre,code{font-family:ui-monospace,"JetBrains Mono","SF Mono",Consolas,monospace}',
    '.backdrop{position:fixed;inset:0;z-index:2147483646;background:var(--bg);backdrop-filter:blur(3px);display:flex;align-items:flex-start;justify-content:center;padding:6vh 16px;overflow:auto}',
    '.panel{width:100%;max-width:980px;background:var(--surface);border:1px solid var(--border);border-radius:18px;box-shadow:0 24px 70px rgba(2,6,23,.35);overflow:hidden;position:relative}',
    '.panel::before{content:"";position:absolute;inset:0 0 auto 0;height:4px;background:linear-gradient(90deg,var(--danger),#f97316)}',
    '.bar{display:flex;align-items:center;gap:10px;padding:14px 18px 12px;border-bottom:1px solid var(--border)}',
    '.brand{display:flex;align-items:center;gap:9px;font-weight:700}',
    '.logo{width:24px;height:24px;border-radius:7px;display:grid;place-items:center;color:#fff;background:linear-gradient(135deg,#10b981,#059669)}',
    '.grow{flex:1}',
    '.chip{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:3px 10px;border-radius:999px;border:1px solid var(--border-strong);color:var(--text-2);background:var(--surface-2);white-space:nowrap}',
    '.chip.danger{color:var(--danger);background:var(--danger-soft);border-color:var(--danger-ring)}',
    '.chip.accent{color:var(--accent);background:var(--accent-soft);border-color:var(--accent-ring)}',
    '.chip.plain{text-transform:none;letter-spacing:0;font-weight:600}',
    '.nav{display:flex;align-items:center;gap:4px;color:var(--text-3);font-size:12px}',
    'button,a.btn{all:unset;box-sizing:border-box;font:500 12.5px/1 ui-sans-serif,system-ui,sans-serif;display:inline-flex;align-items:center;gap:6px;padding:7px 11px;border-radius:9px;cursor:pointer;color:var(--text);border:1px solid var(--border-strong);background:var(--surface)}',
    'button:hover,a.btn:hover{border-color:var(--accent);background:var(--accent-soft)}',
    'button:focus-visible,a.btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
    'button.icon{padding:6px 8px}',
    'button[disabled]{opacity:.4;cursor:default;pointer-events:none}',
    '.body{padding:22px 24px 8px;display:flex;flex-direction:column;gap:16px;max-height:calc(88vh - 120px);overflow:auto}',
    '.chips{display:flex;flex-wrap:wrap;gap:8px}',
    'h1{margin:0;font-size:22px;line-height:1.3;font-weight:750;letter-spacing:-.01em;word-break:break-word;white-space:pre-wrap}',
    '.req{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--text-2)}',
    '.method{font-size:11px;font-weight:800;letter-spacing:.06em;padding:3px 9px;border-radius:7px;color:var(--accent);background:var(--accent-soft);border:1px solid var(--accent-ring)}',
    '.card{border:1px solid var(--border);border-radius:14px;overflow:hidden;background:var(--surface)}',
    '.card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--border)}',
    'h2{margin:0;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--text-2)}',
    '.filebar{padding:8px 14px;font-size:12.5px;color:var(--text-2);background:var(--surface-2);border-bottom:1px solid var(--border);word-break:break-all}',
    '.filebar .dir{color:var(--text-3)}.filebar b{color:var(--text);font-weight:650}.pos{color:var(--text-3)}',
    '.code{background:var(--code-bg);padding:8px 0;overflow-x:auto;font-size:12.5px;line-height:1.75;tab-size:4}',
    '.cl{display:flex;white-space:pre;min-width:max-content}',
    '.cl-mark{width:22px;flex:none;text-align:center;color:var(--danger);font-weight:700}',
    '.cl-n{width:42px;flex:none;text-align:right;padding-right:14px;color:var(--text-3);user-select:none}',
    '.cl-t{padding-right:18px;color:var(--text)}',
    '.cl.hit{background:var(--hit);box-shadow:inset 3px 0 0 var(--danger)}.cl.hit .cl-n{color:var(--danger);font-weight:700}',
    '.t-kw{color:var(--kw)}.t-str{color:var(--str)}.t-num{color:var(--num)}.t-com{color:var(--com);font-style:italic}.t-fn{color:var(--fn)}',
    '.callout{display:flex;gap:10px;padding:12px 14px;border-radius:12px;border:1px solid var(--accent-ring);background:var(--accent-soft);font-size:13px}',
    '.callout strong{display:block;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--accent);margin-bottom:2px}',
    '.callout.warn{border-color:rgba(245,158,11,.35);background:var(--warn-soft)}.callout.warn strong{color:var(--warn)}',
    '.sql{margin:0;padding:12px 14px;font-size:12.5px;background:var(--code-bg);white-space:pre-wrap;word-break:break-word}',
    '.frames{list-style:none;margin:0;padding:6px 0;font-size:12.5px}',
    '.frame{display:flex;align-items:center;gap:10px;padding:6px 14px}',
    '.frame.other{color:var(--text-3)}.frame.other .ffn{color:var(--text-3)}',
    '.frame .ffn{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.frame .floc{color:var(--text-2);margin-left:auto;text-align:right;word-break:break-all}',
    '.frame a{color:inherit;text-decoration:none}.frame a:hover{text-decoration:underline}',
    '.tag{font-size:10.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;padding:1px 7px;border-radius:999px;color:var(--accent);background:var(--accent-soft);flex:none}',
    '.muted{color:var(--text-3);font-size:13px;padding:12px 14px}',
    '.raw{margin:0;padding:12px 14px;font-size:12px;color:var(--text-2);white-space:pre-wrap;word-break:break-word;max-height:220px;overflow:auto;background:var(--code-bg)}',
    '.foot{display:flex;gap:14px;flex-wrap:wrap;justify-content:space-between;padding:12px 24px 16px;color:var(--text-3);font-size:12px}',
    'kbd{font:600 10.5px ui-monospace,monospace;border:1px solid var(--border-strong);border-radius:5px;padding:0 5px;color:var(--text-2)}',
    '.pill{position:fixed;right:16px;bottom:16px;z-index:2147483646;display:flex;align-items:center;gap:8px;padding:9px 14px;border-radius:999px;',
    'background:var(--surface);color:var(--text);border:1px solid var(--danger-ring);box-shadow:0 10px 30px rgba(2,6,23,.25);font-weight:600;font-size:13px}',
    '.dot{width:9px;height:9px;border-radius:50%;background:var(--danger);box-shadow:0 0 0 4px var(--danger-soft)}',
    '.count{font-size:11px;color:var(--text-3);font-weight:600}',
  ].join('')

  var ICON_BOLT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>'

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
    })
  }

  function highlight(line) {
    var re = /(\/\/.*$|#.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g
    var out = ''
    var last = 0
    var m
    while ((m = re.exec(line))) {
      out += esc(line.slice(last, m.index))
      if (m[1]) out += '<span class="t-com">' + esc(m[0]) + '</span>'
      else if (m[2]) out += '<span class="t-str">' + esc(m[0]) + '</span>'
      else if (m[3]) out += '<span class="t-num">' + esc(m[0]) + '</span>'
      else if (KEYWORDS.has(m[4])) out += '<span class="t-kw">' + esc(m[0]) + '</span>'
      else if (line[re.lastIndex] === '(') out += '<span class="t-fn">' + esc(m[0]) + '</span>'
      else out += esc(m[0])
      last = re.lastIndex
    }
    return out + esc(line.slice(last))
  }

  function splitPath(p) {
    var i = Math.max(String(p).lastIndexOf('/'), String(p).lastIndexOf('\\'))
    return i < 0 ? ['', String(p)] : [String(p).slice(0, i + 1), String(p).slice(i + 1)]
  }

  // "at fn (url:1:2)", "at url:1:2" (V8) and "fn@url:1:2" (Firefox, Safari).
  function parseStack(stack) {
    var frames = []
    String(stack || '').split('\n').forEach(function (line) {
      var m = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/.exec(line) || /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/.exec(line)
      if (!m) return
      frames.push({ fn: m[1] || null, url: m[2], line: Number(m[3]), column: Number(m[4]) })
    })
    return frames
  }

  function theme() {
    var stored = null
    try {
      stored = localStorage.getItem('theme')
    } catch (e) {}
    return stored === 'dark' || (!stored && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  }

  function add(entry) {
    var key = entry.key
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].key === key) {
        entries[i].count++
        var again = entries.splice(i, 1)[0]
        entries.unshift(again)
        index = 0
        render()
        return
      }
    }
    entry.count = 1
    entries.unshift(entry)
    if (entries.length > 20) entries.length = 20
    index = 0
    // A new error opens the panel; the same one again only counts.
    state = 'open'
    render()
  }

  function browserEntry(error, where, origin) {
    var message = error && error.message !== undefined ? String(error.message) : String(error)
    var stack = error && error.stack ? String(error.stack) : ''
    var frames = parseStack(stack)
    var entry = {
      kind: 'browser',
      origin: origin,
      name: (error && error.name) || 'Error',
      message: message,
      where: where || '',
      stack: stack,
      frames: frames,
      located: null,
      key: 'b:' + message + ':' + (frames[0] ? frames[0].url + ':' + frames[0].line + ':' + frames[0].column : where),
    }
    if (frames.length) locate(entry)
    return entry
  }

  function locate(entry) {
    var list = entry.frames.slice(0, 20).map(function (f) {
      return { url: f.url, line: f.line, column: f.column }
    })
    fetch('/__tylix/locate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ frames: list }) })
      .then(function (r) {
        return r.ok ? r.json() : null
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.frames)) return
        entry.located = data.frames
        render()
      })
      .catch(function () {})
  }

  function report(error, where, origin) {
    try {
      if (error && typeof error === 'object' && seen) {
        if (seen.has(error)) return
        seen.add(error)
      }
      add(browserEntry(error, where, origin || 'runtime'))
    } catch (e) {}
  }

  function server(debug, method, url) {
    try {
      if (!debug || typeof debug !== 'object') return
      var first = (debug.frames || []).filter(function (f) {
        return f.kind === 'app'
      })[0]
      add({
        kind: 'server',
        name: debug.name || 'Error',
        message: debug.title || debug.message || 'Server error',
        detail: debug.title && debug.message !== debug.title ? debug.message : '',
        debug: debug,
        method: method || (debug.request && debug.request.method) || '',
        url: url || (debug.request && debug.request.url) || '',
        key: 's:' + (debug.message || '') + ':' + (first ? first.file + ':' + first.line : ''),
      })
    } catch (e) {}
  }

  // ---- rendering ----

  function sourceCard(src, title) {
    if (!src || !src.lines) return ''
    var parts = splitPath(src.file)
    var rows = src.lines
      .map(function (text, i) {
        var n = src.start + i
        var hit = n === src.line
        return '<div class="cl' + (hit ? ' hit' : '') + '"><span class="cl-mark">' + (hit ? '›' : '') + '</span><span class="cl-n">' + n +
          '</span><span class="cl-t">' + (highlight(text) || ' ') + '</span></div>'
      })
      .join('')
    var abs = src.abs || src.file
    return '<section class="card"><div class="card-head"><h2>' + esc(title || 'Where it happened') + '</h2>' +
      '<a class="btn" href="vscode://file/' + esc(abs) + ':' + src.line + ':' + (src.column || 1) + '">Open in editor</a></div>' +
      '<div class="filebar mono"><span class="dir">' + esc(parts[0]) + '</span><b>' + esc(parts[1]) + '</b><span class="pos">:' + src.line +
      (src.column ? ':' + src.column : '') + '</span></div><div class="code mono">' + rows + '</div></section>'
  }

  function frameRow(f, mine, located) {
    var where = located
      ? '<a href="vscode://file/' + esc(located.abs) + ':' + located.line + '">' + esc(located.file) + ':' + located.line + '</a>'
      : esc(f.short || f.file || f.url) + ':' + f.line + (f.column ? ':' + f.column : '')
    return '<li class="frame' + (mine ? '' : ' other') + '"><span class="ffn mono">' + esc(f.fn || '<anonymous>') + '</span>' +
      (mine ? '<span class="tag">your code</span>' : '') + '<span class="floc mono">' + where + '</span></li>'
  }

  function stackCard(rows, hidden) {
    if (!rows.length) return ''
    return '<section class="card"><div class="card-head"><h2>Stack</h2>' +
      (hidden ? '<button data-act="all">' + (showAll ? 'Only your code' : 'Show all (' + hidden + ' more)') + '</button>' : '') +
      '</div><ol class="frames">' + rows.join('') + '</ol></section>'
  }

  function browserBody(e) {
    var located = e.located || []
    var firstAt = -1
    for (var i = 0; i < located.length; i++) if (located[i]) { firstAt = i; break }
    var head = '<div class="chips"><span class="chip danger">' + esc(e.origin === 'promise' ? 'Unhandled rejection' : 'Browser error') + '</span>' +
      '<span class="chip">' + esc(e.name) + '</span>' + (e.where ? '<span class="chip plain mono">' + esc(e.where) + '</span>' : '') +
      (e.count > 1 ? '<span class="chip plain">' + e.count + '×</span>' : '') + '</div><h1>' + esc(e.message) + '</h1>'
    var where = firstAt >= 0
      ? sourceCard(located[firstAt])
      : e.frames.length
        ? '<section class="card"><div class="card-head"><h2>Where it happened</h2></div><div class="filebar mono">' + esc(e.frames[0].url) + ':' +
          e.frames[0].line + ':' + e.frames[0].column + '</div><p class="muted">' + (e.located ? 'Not in a file of the app (a library, or the framework).' : 'Finding the file…') + '</p></section>'
        : ''
    var rows = []
    var hidden = 0
    var previous = null
    e.frames.forEach(function (f, i) {
      var mine = !!located[i]
      if (!mine && !showAll) {
        hidden++
        return
      }
      // Several frames on one line of the app (a guard, its effect) show once.
      var at = mine ? located[i].file + ':' + located[i].line : f.url + ':' + f.line + ':' + f.column
      if (at === previous) return
      previous = at
      rows.push(frameRow(f, mine, located[i]))
    })
    if (!rows.length && e.frames.length && !showAll) {
      rows = e.frames.slice(0, 6).map(function (f) {
        return frameRow(f, false, null)
      })
      hidden = Math.max(0, e.frames.length - 6)
    }
    return head + where + stackCard(rows, hidden)
  }

  function serverBody(e) {
    var d = e.debug
    var runtime = d.env && (d.env.runtime || (d.env.node ? 'Node ' + d.env.node : ''))
    var head = '<div class="chips"><span class="chip danger">Server error · ' + esc(d.status || 500) + '</span><span class="chip">' + esc(e.name) + '</span>' +
      (runtime ? '<span class="chip accent">' + esc(runtime) + '</span>' : '') + (d.code ? '<span class="chip plain mono">' + esc(d.code) + '</span>' : '') +
      (e.count > 1 ? '<span class="chip plain">' + e.count + '×</span>' : '') + '</div><h1>' + esc(e.message) + '</h1>' +
      (e.method || e.url ? '<div class="req"><span class="method">' + esc(e.method) + '</span><span class="mono">' + esc(e.url) + '</span></div>' : '')
    var parts = [head]
    if (e.detail) parts.push('<pre class="raw">' + esc(e.detail) + '</pre>')
    if (d.hint) parts.push('<div class="callout"><div><strong>How to fix</strong>' + esc(d.hint) + '</div></div>')
    if (d.cause && d.cause.message && d.cause.message !== d.message) {
      parts.push('<div class="callout warn"><div><strong>The driver said</strong><span class="mono">' + esc(d.cause.name) + ': ' + esc(d.cause.message) + '</span></div></div>')
    }
    parts.push(sourceCard(d.source))
    if (d.sql) parts.push('<section class="card"><div class="card-head"><h2>Query</h2></div><pre class="sql">' + esc(d.sql) + '</pre></section>')
    var rows = []
    var hidden = 0
    ;(d.frames || []).forEach(function (f) {
      var mine = f.kind === 'app'
      if (!mine && !showAll) {
        hidden++
        return
      }
      rows.push(frameRow(f, mine, mine && f.file ? { abs: f.file, file: f.short || f.file, line: f.line } : null))
    })
    parts.push(stackCard(rows, hidden))
    return parts.join('')
  }

  function markdown(e) {
    var lines = []
    if (e.kind === 'server') {
      var d = e.debug
      lines.push('## ' + (d.status || 500) + ' ' + e.name + ': ' + e.message, '', '`' + e.method + ' ' + e.url + '`')
      if (d.source) lines.push('', 'At `' + d.source.file + ':' + d.source.line + '`', '', '```', d.source.lines.join('\n'), '```')
      if (d.sql) lines.push('', '```sql', d.sql, '```')
      lines.push('', '```', (d.frames || []).map(function (f) {
        return (f.fn || '<anonymous>') + ' ' + (f.short || f.file) + ':' + f.line
      }).join('\n'), '```')
    } else {
      lines.push('## ' + e.name + ': ' + e.message)
      var at = (e.located || []).filter(Boolean)[0]
      if (at) lines.push('', 'At `' + at.file + ':' + at.line + '`', '', '```', at.lines.join('\n'), '```')
      if (e.stack) lines.push('', '```', e.stack, '```')
    }
    return lines.join('\n')
  }

  // Trusted Types (CSP_TRUSTED_TYPES): the page runtime's policy, made here
  // when the overlay shows before the runtime has run.
  function markup(html) {
    if (!window.trustedTypes) return html
    try {
      window.__tylixPolicy = window.__tylixPolicy || window.trustedTypes.createPolicy('tylix', { createHTML: String, createScript: String, createScriptURL: String })
      return window.__tylixPolicy.createHTML(html)
    } catch (err) {
      return html
    }
  }

  function render() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', render, { once: true })
      return
    }
    if (!host) {
      host = document.createElement('tylix-error-overlay')
      root = host.attachShadow({ mode: 'open' })
    }
    if (!host.isConnected) document.body.appendChild(host)
    if (!entries.length || state === 'closed') {
      host.style.display = 'none'
      return
    }
    host.style.display = ''
    var e = entries[Math.min(index, entries.length - 1)]
    var cls = 'root' + (theme() ? ' dark' : '')
    if (state === 'minimized') {
      root.innerHTML = markup('<style>' + CSS + '</style><div class="' + cls + '"><button class="pill" data-act="open" title="Show (Tylix dev)"><span class="dot"></span>' +
        entries.length + (entries.length === 1 ? ' error' : ' errors') + '</button></div>')
    } else {
      root.innerHTML = markup('<style>' + CSS + '</style><div class="' + cls + '"><div class="backdrop" data-act="backdrop">' +
        '<div class="panel" role="dialog" aria-modal="true" aria-label="Error">' +
        '<div class="bar"><span class="brand"><span class="logo">' + ICON_BOLT + '</span>Tylix</span><span class="chip">Dev</span><span class="grow"></span>' +
        (entries.length > 1
          ? '<span class="nav"><button class="icon" data-act="prev" title="Newer (←)"' + (index === 0 ? ' disabled' : '') + '>‹</button>' + (index + 1) + ' of ' +
            entries.length + '<button class="icon" data-act="next" title="Older (→)"' + (index >= entries.length - 1 ? ' disabled' : '') + '>›</button></span>'
          : '') +
        '<button data-act="copy" title="Copy as Markdown">Copy</button><button class="icon" data-act="min" title="Minimize (Esc)">–</button>' +
        '<button class="icon" data-act="clear" title="Dismiss all">✕</button></div>' +
        '<div class="body">' + (e.kind === 'server' ? serverBody(e) : browserBody(e)) + '</div>' +
        '<div class="foot"><span><kbd>Esc</kbd> minimize · <kbd>←</kbd> <kbd>→</kbd> other errors</span><span>Only in development: <code>tylix dev</code>.</span></div>' +
        '</div></div></div>')
    }
    var act = function (name, fn) {
      var nodes = root.querySelectorAll('[data-act="' + name + '"]')
      for (var i = 0; i < nodes.length; i++) nodes[i].addEventListener('click', fn)
    }
    act('open', function () {
      state = 'open'
      render()
    })
    act('min', minimize)
    act('clear', function () {
      entries = []
      state = 'closed'
      render()
    })
    act('prev', function () {
      index = Math.max(0, index - 1)
      render()
    })
    act('next', function () {
      index = Math.min(entries.length - 1, index + 1)
      render()
    })
    act('all', function () {
      showAll = !showAll
      render()
    })
    act('copy', function (ev) {
      var button = ev.currentTarget
      try {
        navigator.clipboard.writeText(markdown(e)).then(function () {
          button.textContent = 'Copied'
        })
      } catch (err) {}
    })
    act('backdrop', function (ev) {
      if (ev.target === ev.currentTarget) minimize()
    })
  }

  function minimize() {
    state = entries.length ? 'minimized' : 'closed'
    render()
  }

  window.addEventListener('error', function (e) {
    if (!e.error && !e.message) return // a resource that failed to load
    if (e.error) report(e.error, '', 'window')
    else add(browserEntry({ name: 'Error', message: e.message, stack: e.filename ? '    at ' + e.filename + ':' + e.lineno + ':' + e.colno : '' }, '', 'window'))
  })
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason
    report(r && typeof r === 'object' ? r : { name: 'Error', message: String(r), stack: '' }, '', 'promise')
  })
  window.addEventListener('keydown', function (e) {
    if (state !== 'open') return
    if (e.key === 'Escape') minimize()
    else if (e.key === 'ArrowLeft' && index > 0) {
      index--
      render()
    } else if (e.key === 'ArrowRight' && index < entries.length - 1) {
      index++
      render()
    }
  })

  window.__TYLIX_OVERLAY__ = {
    report: function (error, where) {
      report(error, where, 'runtime')
    },
    server: server,
    // The older entry point: a message, where, and a stack.
    push: function (message, where, stack) {
      add(browserEntry({ name: 'Error', message: message, stack: stack || '' }, where, 'runtime'))
    },
    hide: minimize,
    open: function () {
      state = 'open'
      render()
    },
    errors: function () {
      return entries.slice()
    },
  }
}

export const OVERLAY_SCRIPT = `<script>(${overlayClient.toString()})();</script>`
