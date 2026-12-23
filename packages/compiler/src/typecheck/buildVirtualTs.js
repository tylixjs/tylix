import { emitStatementLines } from '../codegen/emitStatementLines.js'
import { generateParams } from '../codegen/generateExpression.js'
import { collectTemplateChecks } from './typedTemplateExpr.js'
import { paramNames } from '../codegen/jsGlobals.js'
import { pageSearchRules, searchValuesType } from '../codegen/searchRules.js'

// Array methods that keep the item type.
const SAME_ITEMS = new Set(['filter', 'slice', 'sort', 'toSorted', 'reverse', 'toReversed'])

// Whether the list's type comes from one written in the file: `items`,
// `post.comments`, `items.filter(…)`, `items ?? []`, `x as Item[]`.
function isDeclaredList(node, declared) {
  switch (node.type) {
    case 'Identifier':
      return declared.has(node.name)
    case 'MemberExpression':
      if (node.object.type === 'Identifier' && node.object.name === 'this') return !node.computed && declared.has(node.property)
      return isDeclaredList(node.object, declared)
    case 'CallExpression':
      return node.callee.type === 'MemberExpression' && !node.callee.computed && SAME_ITEMS.has(node.callee.property) && isDeclaredList(node.callee.object, declared)
    case 'NonNullExpression':
      return isDeclaredList(node.expression, declared)
    case 'NullishCoalescingExpression':
      return isDeclaredList(node.left, declared)
    case 'BinaryExpression':
      return node.operator === '||' && isDeclaredList(node.left, declared)
    case 'AsExpression':
      return node.keyword !== 'satisfies'
    default:
      return false
  }
}

// Recursively emits a check tree (see collectTemplateChecks) into
// the virtual __render() body. `each` entries open a real
// `for (const item of __tylixEach(iterable))` so the loop variable is
// an actual TS declaration with the list's own item type. A list whose
// type nobody wrote (isDeclaredList) has `any` items: what TypeScript
// guesses from literals would call `link.external` a mistake because only
// some of the links have it. `declared` has the names with a written type.
// The optional index binding of `{{#each item, i in items}}` is
// declared as a number. `if` entries open a real `if`, so what the
// condition rules out (null, undefined, another member of a union) is
// ruled out inside the block.
function emitChecks(checks, sink, indent, declared) {
  for (const c of checks) {
    if (c.kind === 'each') {
      const typed = c.iterable != null && isDeclaredList(c.iterable, declared)
      // The item's names hide the page's own inside the block.
      const inner = new Set(declared)
      for (const name of [...paramNames([c.itemName]), c.indexName]) {
        if (typed) inner.add(name)
        else inner.delete(name)
      }
      sink.pushLine(
        typed
          ? `${indent}for (const ${c.itemName} of __tylixEach(${c.iterableExpr})) {`
          : `${indent}for (const ${c.itemName} of (${c.iterableExpr} as any[])) {`,
        c.line,
      )
      if (c.indexName) {
        sink.pushLine(`${indent}  const ${c.indexName}: number = 0;`, null)
      }
      emitChecks(c.children, sink, indent + '  ', inner)
      sink.pushLine(`${indent}}`, null)
    } else if (c.kind === 'if') {
      sink.pushLine(`${indent}if (${c.expr}) {`, c.line)
      emitChecks(c.children, sink, indent + '  ', declared)
      if (c.elseChildren.length) {
        sink.pushLine(`${indent}} else {`, null)
        emitChecks(c.elseChildren, sink, indent + '  ', declared)
      }
      sink.pushLine(`${indent}}`, null)
    } else if (c.eventType) {
      const base = c.eventBase ?? 'Event'
      const full = `${base} & { target: ${c.eventType} }`
      // A handler may run or not: what it assigns doesn't narrow the
      // checks after it.
      sink.pushLine(`${indent}if (__tylixMaybe) {`, null)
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

// Prop types written as JavaScript's constructors. To TypeScript, `Object`
// has no fields and `String` is not a `string`; who writes them means any
// object, and text.
const LOOSE_TYPES = { Object: 'any', object: 'any', String: 'string', Number: 'number', Boolean: 'boolean' }

// Strings and member names (`{ Object: string }`, `x.Object`) stay as they
// are, and so do names the file declares itself.
function propTypeSource(type, ownTypes) {
  return type.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|(\.\s*)?\b([A-Za-z_$][\w$]*)\b(?!\s*\??\s*:)/g, (text, dot, name) =>
    !name || dot || ownTypes.has(name) || !Object.hasOwn(LOOSE_TYPES, name) ? text : LOOSE_TYPES[name],
  )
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
    const ownTypes = new Set(helpers.map((h) => h.name).filter(Boolean))
    sink.pushLine(`interface ${className}Props {`, null)
    for (const p of pageNode.props) {
      sink.pushLine(
        `  ${p.name}${p.optional ? '?' : ''}: ${propTypeSource(p.propType, ownTypes)};`,
        p.line,
      )
    }
    sink.pushLine(`}`, null)
    sink.pushLine(``, null)
  }

  sink.pushLine(`class ${className} {`, null)
  sink.pushLine(`  [key: string]: any;`, null)
  // Each prop is a member of the instance; its type is checked once, above.
  for (const p of pageNode.props) {
    sink.pushLine(`  ${p.name}!: ${className}Props[${JSON.stringify(p.name)}];`, p.line)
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
  // `props.title` breaks at run time: the prop is `title`.
  if (pageNode.props.length > 0) {
    sink.pushLine(`  props!: PropsAreReadByTheirOwnName;`, null)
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

  // The members whose type is written in the file.
  const declared = new Set([
    ...pageNode.props,
    ...[pageNode.state, pageNode.inject, pageNode.load].flatMap((list) => (list ?? []).filter((m) => m.typeAnnotation)),
    ...pageNode.computed.filter((c) => c.returnType),
  ].map((m) => m.name))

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
      emitChecks(checks, templateSink, '    ', declared)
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
    emitChecks(checks, { pushLine: (text, line) => sink.pushLine(text, line, section) }, '    ', declared)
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