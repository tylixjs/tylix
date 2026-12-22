import { emitStatementLines } from '../codegen/emitStatementLines.js'
import { generateParams } from '../codegen/generateExpression.js'
import { collectTemplateChecks } from './typedTemplateExpr.js'
import { pageSearchRules, searchValuesType } from '../codegen/searchRules.js'

// Recursively emits a check tree (see collectTemplateChecks) into
// the virtual __render() body. `each` entries open a real
// `for (const item of (iterable as any[]))` so the loop variable is
// an actual TS declaration, not a bare identifier the checker has
// never seen -- `as any[]` since state/props are typically `any`
// here anyway, and iterating `any` never fails strict mode regardless.
// The optional index binding of `{{#each item, i in items}}` is
// declared as a number.
function emitChecks(checks, sink, indent) {
  for (const c of checks) {
    if (c.kind === 'each') {
      sink.pushLine(
        `${indent}for (const ${c.itemName} of (${c.iterableExpr} as any[])) {`,
        c.line,
      )
      if (c.indexName) {
        sink.pushLine(`${indent}  const ${c.indexName}: number = 0;`, null)
      }
      emitChecks(c.children, sink, indent + '  ')
      sink.pushLine(`${indent}}`, null)
    } else if (c.eventType) {
      const base = c.eventBase ?? 'Event'
      const full = `${base} & { target: ${c.eventType} }`
      sink.pushLine(`${indent}{`, null)
      sink.pushLine(
        `${indent}  const event: ${full} = new Event("synthetic") as unknown as ${full};`,
        null,
      )
      sink.pushLine(`${indent}  const $event = event;`, null)
      sink.pushLine(`${indent}  (${c.expr});`, c.line)
      sink.pushLine(`${indent}}`, null)
    } else {
      sink.pushLine(`${indent}(${c.expr});`, c.line)
    }
  }
}

// extra: { headNodes, titleNodes } -- the `head` section's markup and the
// title's {{ }} parts, checked like the template (their lines count from
// the head section and from the script).
export function buildVirtualPageTs(pageNode, className, templateNodes = null, extra = {}) {
  const lines = []
  const lineMap = []
  const sink = {
    pushLine(text, originalLine, section = 'script') {
      if (originalLine != null) {
        lineMap.push({ virtualLine: lines.length + 1, originalLine, section })
      }
      lines.push(text)
    },
  }

       // Module-level helpers and type declarations go before the class.
     const helpers = pageNode.helpers ?? []
     for (const h of helpers) emitStatementLines(h, sink, '')

  if (pageNode.props.length > 0) {
    sink.pushLine(`interface ${className}Props {`, null)
    for (const p of pageNode.props) {
      sink.pushLine(
        `  ${p.name}${p.optional ? '?' : ''}: ${p.propType};`,
        p.line,
      )
    }
    sink.pushLine(`}`, null)
    sink.pushLine(``, null)
  }

  sink.pushLine(`class ${className} {`, null)
  sink.pushLine(`  [key: string]: any;`, null)
  if (pageNode.props.length > 0) {
    sink.pushLine(`  props!: ${className}Props;`, null)
  }

  // href(), sanitizeHtml() and trusted() in the template are the instance's
  // (__tylixExpose): typed as the globals, unless the page has its own.
  const own = new Set(
    [pageNode.props, pageNode.state, pageNode.computed, pageNode.inject, pageNode.forms, pageNode.load, pageNode.actions, pageNode.uses]
      .flatMap((list) => list ?? [])
      .map((m) => m.name ?? m.alias),
  )
  for (const name of ['href', 'sanitizeHtml', 'trusted']) {
    if (!own.has(name)) sink.pushLine(`  ${name}!: typeof ${name};`, null)
  }

  // The `search` section: values typed from its rules. A rule that breaks
  // is a compile error, reported there.
  const searchEntries = pageNode.search ?? []
  if (searchEntries.length) {
    let rules = null
    try {
      rules = pageSearchRules(pageNode, className)
    } catch {
      rules = null
    }
    if (rules) {
      const values = searchValuesType(rules)
      const line = searchEntries[0].line
      sink.pushLine(`  search!: ${values};`, line)
      sink.pushLine(`  searchErrors!: { [K in keyof ${values}]?: string };`, line)
      sink.pushLine(
        `  setSearch!: (next: { [K in keyof ${values}]?: ${values}[K] | null } | ((current: ${values}) => { [K in keyof ${values}]?: ${values}[K] | null }), options?: TylixNavigateOptions) => void | Promise<TylixNavigationResult>;`,
        line,
      )
    }
  }

  for (const s of pageNode.state) {
    sink.pushLine(`  ${s.name}!: ${s.typeAnnotation ?? 'any'};`, s.line)
  }

  for (const i of pageNode.inject ?? []) {
    sink.pushLine(`  ${i.name}!: ${i.typeAnnotation ?? 'any'};`, i.line)
  }

  // Each `load` entry: its data typed from the entry (else any), and its
  // URL checked as the body of a method.
  ;(pageNode.load ?? []).forEach((l, k) => {
    sink.pushLine(`  ${l.name}!: TylixLoad<${l.typeAnnotation ?? 'any'}>;`, l.line)
    sink.pushLine(`  __loadUrl${k}(): string | null | undefined | false {`, l.line)
    emitStatementLines({ type: 'ReturnStatement', argument: l.url, line: l.line }, sink, '    ')
    sink.pushLine(`  }`, null)
  })

  // Each form, typed from its fields (a field without a type: from its
  // starting value, else string).
  for (const form of pageNode.forms ?? []) {
    const fields = form.fields.map((f) => `${f.name}: ${f.typeAnnotation ?? (f.value ? 'any' : 'string')}`)
    sink.pushLine(`  ${form.name}!: ${form.from ? 'TylixRouteForm' : 'TylixForm'}<{ ${fields.join('; ')} }>;`, form.line)
    // Starting values are checked against their field's type.
    form.fields.forEach((f, k) => {
      if (!f.value) return
      sink.pushLine(`  __formValue_${form.name}_${k}()${f.typeAnnotation ? `: ${f.typeAnnotation}` : ''} {`, f.line)
      emitStatementLines({ type: 'ReturnStatement', argument: f.value, line: f.line }, sink, '    ')
      sink.pushLine(`  }`, null)
    })
  }

  // Each provided value, checked as the body of a getter.
  ;(pageNode.provide ?? []).forEach((p, k) => {
    sink.pushLine(``, null)
    sink.pushLine(`  __provide${k}()${p.typeAnnotation ? `: ${p.typeAnnotation}` : ''} {`, p.line)
    emitStatementLines({ type: 'ReturnStatement', argument: p.value, line: p.line }, sink, '    ')
    sink.pushLine(`  }`, null)
  })

  for (const c of pageNode.computed) {
    sink.pushLine(``, null)
    sink.pushLine(
      `  get ${c.name}()${c.returnType ? `: ${c.returnType}` : ''} {`,
      c.line,
    )
    for (const stmt of c.body) emitStatementLines(stmt, sink, '    ')
    sink.pushLine(`  }`, null)
  }

  for (const a of pageNode.actions) {
    const returnType = a.returnType
      ? a.isAsync
        ? `Promise<${a.returnType}>`
        : a.returnType
      : ''
    sink.pushLine(``, null)
    sink.pushLine(
      `  ${a.isAsync ? 'async ' : ''}${a.name}${a.typeParams ?? ''}(${generateParams(a.params, true)})${returnType ? `: ${returnType}` : ''} {`,
      a.line,
    )
    for (const stmt of a.body) emitStatementLines(stmt, sink, '    ')
    sink.pushLine(`  }`, null)
  }

  // Each `watch` entry: its path is read (so a wrong name is reported)
  // and its body checked like an action's.
  ;(pageNode.watch ?? []).forEach((w, i) => {
    sink.pushLine(``, null)
    sink.pushLine(`  async __watch${i}(${generateParams(w.params, true)}): Promise<any> {`, w.line)
    sink.pushLine(`    void this.${w.path.join('?.')};`, w.line)
    for (const stmt of w.body) emitStatementLines(stmt, sink, '    ')
    sink.pushLine(`  }`, null)
  })

  if (pageNode.onMount && pageNode.onMount.body.length > 0) {
    sink.pushLine(``, null)
    sink.pushLine(`  async __onMount(): Promise<any> {`, pageNode.onMount.line)
    for (const stmt of pageNode.onMount.body) {
      emitStatementLines(stmt, sink, '    ')
    }
    sink.pushLine(`  }`, null)
  }

  if (pageNode.onDestroy && pageNode.onDestroy.body.length > 0) {
    sink.pushLine(``, null)
    sink.pushLine(`  async __onDestroy(): Promise<any> {`, pageNode.onDestroy.line)
    for (const stmt of pageNode.onDestroy.body) {
      emitStatementLines(stmt, sink, '    ')
    }
    sink.pushLine(`  }`, null)
  }

  if (templateNodes) {
    const checks = []
    collectTemplateChecks(templateNodes, new Set(), checks)
    if (checks.length > 0) {
      sink.pushLine(``, null)
      // async so `await` inside event handlers typechecks
      sink.pushLine(`  async __render() {`, null)
      // Template check lines count from the template section's start.
      const templateSink = {
        pushLine: (text, line) => sink.pushLine(text, line, 'template'),
      }
      emitChecks(checks, templateSink, '    ')
      sink.pushLine(`  }`, null)
    }
  }

  for (const [nodes, section, method] of [[extra.headNodes, 'head', '__head'], [extra.titleNodes, 'script', '__title']]) {
    if (!nodes || nodes.length === 0) continue
    const checks = []
    collectTemplateChecks(nodes, new Set(), checks)
    if (checks.length === 0) continue
    sink.pushLine(``, null)
    sink.pushLine(`  ${method}() {`, null)
    emitChecks(checks, { pushLine: (text, line) => sink.pushLine(text, line, section) }, '    ')
    sink.pushLine(`  }`, null)
  }

  sink.pushLine(`}`, null)

       // Module-level helpers (e.g. `const name = ...`) would clash with DOM
     // globals in a script file; `export {}` makes it a module.
     if (helpers.some((h) => h.type !== 'TypeDeclaration')) {
       sink.pushLine('export {};', null)
     }

  return { source: lines.join('\n') + '\n', lineMap }
}

// Like mapVirtualLineToSource, but also says which section the line
// counts from: { line, section: 'script' | 'template' }.
export function mapVirtualLine(lineMap, virtualLine) {
  let best = lineMap[0] ?? { originalLine: 1, section: 'script' }
  for (const entry of lineMap) {
    if (entry.virtualLine <= virtualLine) best = entry
    else break
  }
  return { line: best.originalLine, section: best.section ?? 'script' }
}

export function mapVirtualLineToSource(lineMap, virtualLine) {
  let best = lineMap[0]?.originalLine ?? 1
  for (const entry of lineMap) {
    if (entry.virtualLine <= virtualLine) best = entry.originalLine
    else break
  }
  return best
}