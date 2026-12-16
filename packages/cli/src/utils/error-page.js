import path from 'node:path'

export class CompileError extends Error {
  constructor(
    message,
    { line = null, column = null, file = null, source = null } = {},
  ) {
    super(message)
    this.name = 'CompileError'
    this.line = line
    this.column = column
    this.file = file
    this.source = source
  }
}

function extractLine(message) {
  const match = /at line (\d+)/.exec(message || '')
  return match ? Number(match[1]) : null
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const KNOWN_ISSUES = [
  {
    test: /Expected ':' after object key.*got DOT/,
    hint: 'This usually means an arrow function has a block body — arrow functions here only support a single expression, not <code>{ ... }</code>. Try removing the braces: <code>(x) =&gt; expr</code> instead of <code>(x) =&gt; { expr }</code>.',
  },
  {
    test: /Unexpected token DOT/,
    hint: 'A decimal number written without a leading zero (like <code>.5</code>) lexes as a bare dot. Write <code>0.5</code> instead.',
  },
  {
    test: /Unclosed block: reached end of template looking for/,
    hint: 'A <code>{{#if}}</code> or <code>{{#each}}</code> is missing its matching <code>{{/if}}</code> or <code>{{/each}}</code>. Check for a block that was never closed above this point.',
  },
  {
    test: /Invalid \{\{#each\}\} header/,
    hint: 'The header inside <code>{{#each ...}}</code> must read as <code>item in items</code> — check for a typo in the "in" keyword or the collection name.',
  },
  {
    test: /Mismatched closing tag/,
    hint: 'An HTML tag was opened with one name and closed with another — check for a copy-paste mismatch, like <code>&lt;div&gt;...&lt;/span&gt;</code>.',
  },
  {
    test: /Unterminated interpolation: missing/,
    hint: 'An <code>{{ }}</code> interpolation is missing its closing <code>}}</code> — check for a stray single <code>}</code>.',
  },
]

function findHint(message) {
  const match = KNOWN_ISSUES.find((issue) => issue.test.test(message || ''))
  return match ? match.hint : null
}

// The target line with the [column, endColumn) span wrapped in <mark>.
function markSpan(text, span) {
  if (!span?.column) return escapeHtml(text)
  const from = Math.min(text.length, span.column - 1)
  const to =
    span.endLine === span.line && span.endColumn > span.column
      ? Math.min(text.length, span.endColumn - 1)
      : Math.min(text.length, from + 1)
  if (to <= from) {
    return `${escapeHtml(text)}<mark class="frame-hit frame-hit--end"> </mark>`
  }
  return `${escapeHtml(text.slice(0, from))}<mark class="frame-hit">${escapeHtml(text.slice(from, to))}</mark>${escapeHtml(text.slice(to))}`
}

const CODE_KEYWORDS = new Set(
  ('break case catch class const continue default delete do else export extends finally for function if import in instanceof let new of ' +
    'return super switch this throw try typeof var void while yield async await true false null undefined page component state computed ' +
    'action template style props uses needs form watch provide inject onMount onDestroy init is not and or fn pub impl struct enum match ' +
    'mut use mod self trait where loop move Some None Ok Err func package go defer chan map range type interface nil').split(' '),
)

// Light syntax colors for a line of .tyx, JS, Rust or Go.
function highlightCode(line) {
  const re = /(\/\/.*$)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g
  let out = ''
  let last = 0
  let m
  while ((m = re.exec(line))) {
    out += escapeHtml(line.slice(last, m.index))
    const [token, comment, str, num, word] = m
    if (comment) out += `<span class="t-com">${escapeHtml(token)}</span>`
    else if (str) out += `<span class="t-str">${escapeHtml(token)}</span>`
    else if (num) out += `<span class="t-num">${escapeHtml(token)}</span>`
    else if (CODE_KEYWORDS.has(word)) out += `<span class="t-kw">${escapeHtml(token)}</span>`
    else if (line[re.lastIndex] === '(') out += `<span class="t-fn">${escapeHtml(token)}</span>`
    else out += escapeHtml(token)
    last = re.lastIndex
  }
  return out + escapeHtml(line.slice(last))
}

function renderCodeFrame(source, line, contextLines = 2, span = null, anchor = true) {
  if (!source || !line) return ''

  const lines = source.split('\n')
  const start = Math.max(1, line - contextLines)
  const end = Math.min(lines.length, line + contextLines)

  let rows = ''
  for (let i = start; i <= end; i++) {
    const isTarget = i === line
    const raw = lines[i - 1] ?? ''
    const content = isTarget && span ? markSpan(raw, span) : highlightCode(raw)
    rows += `
      <div class="frame-line${isTarget ? ' frame-line--error' : ''}"${isTarget && anchor ? ' id="error-line"' : ''}>
        <span class="frame-marker">${isTarget ? '›' : ''}</span>
        <span class="frame-gutter">${i}</span>
        <span class="frame-code">${content}</span>
      </div>`
  }
  return rows
}

function editorLink(file, line, column) {
  if (!file || !path.isAbsolute(file)) return null
  return `vscode://file${encodeURI(file)}:${line ?? 1}:${column ?? 1}`
}

// opts.diagnostics (from locateCompileError) gives exact positions:
//   [{ file, source, line, column, endLine, endColumn, message, origin }]
// Without it the page falls back to the "at line N" in the message.
// Diagnostics from a compiled backend carry its name as their origin.
const BACKEND_COMPILERS = { rust: 'Rust', go: 'Go', java: 'Java' }

export function renderErrorPage(error, opts = {}) {
  const diagnostics =
    Array.isArray(opts.diagnostics) && opts.diagnostics.length > 0
      ? opts.diagnostics
      : null
  const primary = diagnostics?.[0] ?? null
  const file = primary?.file || error.file || opts.file || 'unknown file'
  const line = primary?.line ?? error.line ?? extractLine(error.message)
  const column = primary?.column ?? error.column ?? null
  const source = primary?.source || error.source || opts.source || null
  const message = primary?.message ?? error.message
  const stack = error.stack || ''
  const hint = findHint(error.message) ?? findHint(message)
  const fileName =
    opts.baseDir && path.isAbsolute(file)
      ? path.relative(opts.baseDir, file)
      : file.split('/').pop()
  const offendingLine =
    !primary && source && line ? (source.split('\n')[line - 1] || '').trim() : null
  const eyebrow = !primary
    ? 'Template Compile Error'
    : primary.origin === 'typecheck'
      ? 'Type Error'
      : BACKEND_COMPILERS[primary.origin]
        ? `${BACKEND_COMPILERS[primary.origin]} Compile Error`
        : 'Compile Error'
  const openLink = primary ? editorLink(file, line, column) : null
  const others = diagnostics ? diagnostics.slice(1) : []

  const copyPayload = escapeHtml(
    JSON.stringify(
      {
        file,
        line,
        column,
        message,
        problems: diagnostics?.map((d) => ({
          file: d.file,
          line: d.line,
          column: d.column,
          message: d.message,
        })),
        stack,
      },
      null,
      2,
    ),
  )

  const [dir, base] = splitPath(fileName)
  const position = primary ? `:${line}:${column}` : line ? `:${line}` : ''
  const problemCount = others.length ? `${others.length + 1} problems in this file` : null

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${eyebrow} — ${escapeHtml(fileName)}</title>
<script>
  (function () {
    var stored = null;
    try { stored = localStorage.getItem("theme"); } catch (e) {}
    var prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    if (stored === "dark" || (!stored && prefersDark)) document.documentElement.classList.add("dark");
  })();
</script>
<style>${CSS}</style>
</head>
<body>
<div class="topbar"><div class="topbar-in">
  <div class="brand"><span class="logo">${BOLT}</span>Tylix <small>Dev</small></div>
  <div class="top-right">
    <span>Fix the file and save: this page reloads by itself.</span>
    <button class="btn btn-icon" id="theme-toggle" title="Toggle theme (t)" aria-label="Toggle theme">${SUN}${MOON}</button>
  </div>
</div></div>

<div class="shell">
  <header class="hero">
    <div class="chips">
      <span class="chip danger">${eyebrow}</span>
      ${problemCount ? `<span class="chip">${problemCount}</span>` : ''}
    </div>
    <h1>${escapeHtml(message)}</h1>
    <p class="where mono"><span class="dir">${escapeHtml(dir)}</span><b>${escapeHtml(base)}</b><span class="pos">${position}</span></p>
    ${offendingLine ? `<pre class="message mono">${escapeHtml(offendingLine)}</pre>` : ''}
    <div class="hero-actions">
      <button class="btn" onclick="copyErrorDetails(this)">${COPY}<span>Copy details</span></button>
      ${openLink ? `<a class="btn" href="${escapeHtml(openLink)}">${EXTERNAL}<span>Open in editor</span></a>` : ''}
    </div>
  </header>

  <main class="stack-col">
    ${hint ? `<div class="callout"><span class="ci">${BULB}</span><div><strong>How to fix</strong>${hint}</div></div>` : ''}

    ${
      source && line
        ? `<section class="card">
      <div class="card-head"><h2>Where it is</h2></div>
      <div class="filebar mono"><span class="dir">${escapeHtml(dir)}</span><b>${escapeHtml(base)}</b><span class="pos">${position}</span></div>
      <div class="code mono">${renderCodeFrame(source, line, 4, primary)}</div>
    </section>`
        : ''
    }

    ${
      others.length
        ? `<section class="card">
      <div class="card-head"><h2>More problems</h2></div>
      ${others
        .map(
          (d) => `<div class="other">
        <p class="other-msg"><span class="pos mono">${d.line}:${d.column}</span>${escapeHtml(d.message)}</p>
        <div class="code mono">${renderCodeFrame(d.source, d.line, 1, d, false)}</div>
      </div>`,
        )
        .join('')}
    </section>`
        : ''
    }

    ${
      stack
        ? `<details class="card stack-details">
      <summary><h2>${escapeHtml(opts.detailsTitle ?? 'Stack trace')}</h2></summary>
      <pre class="raw mono">${escapeHtml(stack)}</pre>
    </details>`
        : ''
    }
  </main>

  <footer class="foot">Shown by <code>tylix dev</code> only. Shortcut: <code>t</code> toggles the theme.</footer>
</div>

<script>
  function copyErrorDetails(btn) {
    const payload = ${JSON.stringify(copyPayload)}.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    navigator.clipboard.writeText(payload).then(() => {
      const label = btn.querySelector('span');
      const original = label.textContent;
      btn.classList.add('copied');
      label.textContent = 'Copied';
      setTimeout(() => { btn.classList.remove('copied'); label.textContent = original; }, 1800);
    });
  }
  function toggleTheme() {
    const dark = document.documentElement.classList.toggle('dark');
    try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch (e) {}
  }
  document.getElementById('theme-toggle').addEventListener('click', toggleTheme);
  document.addEventListener('keydown', (e) => {
    if (e.key === 't' && !e.metaKey && !e.ctrlKey && !e.altKey && !/input|textarea/i.test(e.target.tagName)) toggleTheme();
  });
  document.getElementById('error-line')?.scrollIntoView({ block: 'center' });
</script>
</body>
</html>`
}

function splitPath(p) {
  const i = Math.max(String(p).lastIndexOf('/'), String(p).lastIndexOf('\\'))
  return i < 0 ? ['', String(p)] : [String(p).slice(0, i + 1), String(p).slice(i + 1)]
}

const svg = (body, cls = '') => `<svg class="i ${cls}" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`
const BOLT = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>'
const COPY = svg('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>')
const EXTERNAL = svg('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/>')
const BULB = svg('<path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>')
const SUN = svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>', 'i-sun')
const MOON = svg('<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>', 'i-moon')

// The same look as the Node debug page (@tylix/core http/debug) and the
// browser overlay (devOverlay.js).
const CSS = `
* { box-sizing:border-box; }
:root {
  --bg:#eef2f7; --surface:#ffffff; --surface-2:#f6f8fb; --border:#dde3ec; --border-strong:#c3ccd9;
  --text:#0f172a; --text-2:#475569; --text-3:#8492a6;
  --accent:#059669; --accent-soft:rgba(5,150,105,.09); --accent-ring:rgba(5,150,105,.28);
  --danger:#e11d48; --danger-soft:rgba(225,29,72,.08); --danger-ring:rgba(225,29,72,.3); --hit:rgba(225,29,72,.09);
  --code-bg:#f6f8fb; --shadow:0 1px 2px rgba(15,23,42,.05), 0 8px 24px rgba(15,23,42,.05);
  --kw:#7c3aed; --str:#047857; --num:#b45309; --com:#94a3b8; --fn:#2563eb;
}
html.dark {
  --bg:#050816; --surface:#0d1424; --surface-2:#0a101e; --border:#1c2740; --border-strong:#2b3a5c;
  --text:#e6edf8; --text-2:#9aa8c2; --text-3:#64748b;
  --accent:#34d399; --accent-soft:rgba(52,211,153,.1); --accent-ring:rgba(52,211,153,.3);
  --danger:#fb7185; --danger-soft:rgba(251,113,133,.1); --danger-ring:rgba(251,113,133,.35); --hit:rgba(251,113,133,.12);
  --code-bg:#080d1a; --shadow:none;
  --kw:#c4b5fd; --str:#6ee7b7; --num:#fbbf24; --com:#5b6b8a; --fn:#7dd3fc;
}
html { color-scheme:light; } html.dark { color-scheme:dark; }
body { margin:0; background:var(--bg); color:var(--text); -webkit-font-smoothing:antialiased;
  font-family:ui-sans-serif, system-ui, -apple-system, "Segoe UI", Inter, sans-serif; font-size:14px; line-height:1.55; }
.mono, pre, code { font-family:ui-monospace, "JetBrains Mono", "SF Mono", Consolas, monospace; }
.i { display:block; } html.dark .i-moon { display:none; } html:not(.dark) .i-sun { display:none; }
.topbar { position:sticky; top:0; z-index:10; background:color-mix(in srgb, var(--bg) 82%, transparent);
  backdrop-filter:blur(10px); border-bottom:1px solid var(--border); }
.topbar-in { max-width:1000px; margin:0 auto; padding:10px 24px; display:flex; align-items:center; justify-content:space-between; gap:16px; }
.brand { display:flex; align-items:center; gap:10px; font-weight:700; }
.logo { width:26px; height:26px; border-radius:8px; display:grid; place-items:center; color:#fff; background:linear-gradient(135deg,#10b981,#059669); }
.brand small { font-weight:600; font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:var(--text-3);
  border:1px solid var(--border-strong); border-radius:999px; padding:1px 8px; }
.top-right { display:flex; align-items:center; gap:12px; color:var(--text-3); font-size:12px; }
.shell { max-width:1000px; margin:0 auto; padding:28px 24px 48px; }
.btn { font:inherit; font-size:13px; font-weight:500; display:inline-flex; align-items:center; gap:7px; padding:7px 14px;
  border-radius:10px; cursor:pointer; text-decoration:none; color:var(--text); background:var(--surface);
  border:1px solid var(--border-strong); transition:border-color .12s, background .12s; }
.btn:hover { border-color:var(--accent); background:var(--accent-soft); }
.btn.copied { border-color:var(--accent-ring); color:var(--accent); background:var(--accent-soft); }
.btn-sm { font-size:12px; padding:5px 10px; border-radius:8px; }
.btn-icon { padding:7px; }
.hero { position:relative; overflow:hidden; background:var(--surface); border:1px solid var(--border);
  border-radius:18px; padding:28px 30px 24px; box-shadow:var(--shadow); margin-bottom:18px; }
.hero::before { content:""; position:absolute; inset:0 0 auto 0; height:4px; background:linear-gradient(90deg,var(--danger),#f97316); }
.hero::after { content:""; position:absolute; inset:0; pointer-events:none; background:radial-gradient(600px 160px at 0% 0%, var(--danger-soft), transparent 70%); }
.hero > * { position:relative; z-index:1; }
.chips { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px; }
.chip { font-size:11px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; padding:3px 10px;
  border-radius:999px; border:1px solid var(--border-strong); color:var(--text-2); background:var(--surface-2); }
.chip.danger { color:var(--danger); background:var(--danger-soft); border-color:var(--danger-ring); }
h1 { font-size:24px; line-height:1.3; margin:0 0 10px; font-weight:750; letter-spacing:-.01em; white-space:pre-wrap; word-break:break-word; }
.where { margin:0 0 16px; font-size:13.5px; color:var(--text-2); word-break:break-all; }
.where .dir, .filebar .dir { color:var(--text-3); } .where b, .filebar b { color:var(--text); font-weight:650; } .pos { color:var(--text-3); }
.message { margin:0 0 16px; padding:11px 14px; font-size:13px; color:var(--text-2); background:var(--code-bg);
  border:1px solid var(--border); border-left:3px solid var(--danger); border-radius:10px; white-space:pre; overflow-x:auto; }
.hero-actions { display:flex; flex-wrap:wrap; gap:8px; }
.stack-col { display:flex; flex-direction:column; gap:18px; }
.card { background:var(--surface); border:1px solid var(--border); border-radius:14px; box-shadow:var(--shadow); overflow:hidden; }
.card-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 16px; border-bottom:1px solid var(--border); }
h2 { margin:0; font-size:11.5px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; color:var(--text-2); display:inline; }
.callout { display:flex; gap:12px; padding:14px 16px; border-radius:14px; border:1px solid var(--accent-ring); background:var(--accent-soft); line-height:1.6; }
.callout .ci { flex:none; margin-top:2px; color:var(--accent); }
.callout strong { display:block; font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:var(--accent); margin-bottom:2px; }
.callout code { background:var(--surface); border:1px solid var(--border); padding:0 5px; border-radius:5px; font-size:12px; }
.filebar { padding:8px 16px; font-size:12.5px; color:var(--text-2); background:var(--surface-2); border-bottom:1px solid var(--border); word-break:break-all; }
.code { background:var(--code-bg); padding:8px 0; overflow-x:auto; font-size:13px; line-height:1.8; tab-size:4; }
.frame-line { display:flex; white-space:pre; min-width:max-content; }
.frame-marker { width:24px; flex:none; text-align:center; color:var(--danger); font-weight:700; }
.frame-gutter { width:44px; flex:none; text-align:right; padding-right:16px; color:var(--text-3); user-select:none; }
.frame-code { padding-right:20px; color:var(--text-2); }
.frame-line--error { background:var(--hit); box-shadow:inset 3px 0 0 var(--danger); }
.frame-line--error .frame-gutter { color:var(--danger); font-weight:700; }
.frame-line--error .frame-code { color:var(--text); }
.frame-hit { background:transparent; color:inherit; text-decoration:underline wavy var(--danger); text-underline-offset:4px; text-decoration-thickness:1.5px; }
.frame-hit--end { text-decoration:none; border-bottom:2px solid var(--danger); }
.t-kw { color:var(--kw); } .t-str { color:var(--str); } .t-num { color:var(--num); } .t-com { color:var(--com); font-style:italic; } .t-fn { color:var(--fn); }
.other { border-top:1px solid var(--border); } .other:first-of-type { border-top:0; }
.other-msg { margin:0; padding:10px 16px; font-size:13px; display:flex; gap:10px; }
.other-msg .pos { color:var(--danger); font-weight:600; flex:none; }
details.stack-details summary { cursor:pointer; padding:12px 16px; list-style:none; }
details.stack-details summary::-webkit-details-marker { display:none; }
details.stack-details summary::before { content:"▸ "; color:var(--text-3); }
details.stack-details[open] summary::before { content:"▾ "; }
.raw { margin:0; padding:14px 16px; font-size:12px; color:var(--text-2); white-space:pre-wrap; word-break:break-word;
  border-top:1px solid var(--border); background:var(--code-bg); max-height:420px; overflow:auto; }
.foot { margin-top:28px; text-align:center; color:var(--text-3); font-size:12px; }
.foot code { border:1px solid var(--border-strong); border-radius:5px; padding:0 5px; }
@media (max-width: 720px) { .hero { padding:22px 18px; } h1 { font-size:20px; } .top-right span { display:none; } }
`
