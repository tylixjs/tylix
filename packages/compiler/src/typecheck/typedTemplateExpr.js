import { JS_GLOBALS, paramNames } from '../codegen/jsGlobals.js'
import { parseExpressionString } from '../parser/parseExpressionString.js'
import { joinArrayElements, assignmentPatternSource } from '../codegen/generateExpression.js'

const BUILT_IN_TRANSITIONS = new Set(['fade', 'fly', 'scale', 'slide'])

// generateTemplateExpression's twin, for the virtual .ts class body
// built in buildVirtualPageTs. The REAL compiled template (see
// codegen/generateTemplateExpression.js) prefixes state reads with
// "instance." because the render function receives the page instance
// as a separate closed-over parameter. Inside the virtual class,
// there is no separate "instance" -- state/props are literal class
// members -- so the equivalent prefix is "this.".

function escapeTemplateText(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${')
}

function unaryPrefix(operator) {
  return /^[a-z]/i.test(operator) ? `${operator} ` : operator
}

// `5.toFixed(1)` is a syntax error; `(5).toFixed(1)` is not.
function memberObject(node, scope) {
  const src = typedTemplateExpr(node, scope)
  return node.type === 'Literal' && typeof node.value === 'number'
    ? `(${src})`
    : src
}

export function typedTemplateExpr(node, scope) {
  if (node.type === 'Identifier') {
    if (node.name === '$event' || scope.has(node.name)) return node.name
    if (node.name === 'this') return 'this'
    if (JS_GLOBALS.has(node.name)) return node.name
    return `this.${node.name}`
  }
  if (node.type === 'MemberExpression') {
    if (node.computed) {
      return `${memberObject(node.object, scope)}${node.optional ? '?.' : ''}[${typedTemplateExpr(node.property, scope)}]`
    }
    return `${memberObject(node.object, scope)}${node.optional ? '?.' : '.'}${node.property}`
  }
  if (node.type === 'BinaryExpression') {
    return `(${typedTemplateExpr(node.left, scope)} ${node.operator} ${typedTemplateExpr(node.right, scope)})`
  }
  if (node.type === 'UnaryExpression') {
    return `(${unaryPrefix(node.operator)}${typedTemplateExpr(node.argument, scope)})`
  }
  if (node.type === 'UpdateExpression') {
    const arg = typedTemplateExpr(node.argument, scope)
    return node.prefix ? `(${node.operator}${arg})` : `(${arg}${node.operator})`
  }

  // `(a, b)` -- the comma operator.
  if (node.type === 'SequenceExpression') {
    return `(${node.expressions.map((e) => typedTemplateExpr(e, scope)).join(', ')})`
  }

  // The casts are the whole point of the virtual file: keep them.
  if (node.type === 'AsExpression') {
    return `(${typedTemplateExpr(node.expression, scope)} ${node.keyword ?? 'as'} ${node.typeAnnotation})`
  }
  if (node.type === 'NonNullExpression') {
    return `${typedTemplateExpr(node.expression, scope)}!`
  }

  if (node.type === 'AwaitExpression') {
    return `(await ${typedTemplateExpr(node.argument, scope)})`
  }

  if (node.type === 'TernaryExpression') {
    return `(${typedTemplateExpr(node.condition, scope)} ? ${typedTemplateExpr(node.consequent, scope)} : ${typedTemplateExpr(node.alternate, scope)})`
  }

  if (node.type === 'NullishCoalescingExpression') {
    return `(${typedTemplateExpr(node.left, scope)} ?? ${typedTemplateExpr(node.right, scope)})`
  }

      if (node.type === 'AssignmentExpression') {
       const isPattern =
         node.target.type === 'ObjectExpression' || node.target.type === 'ArrayExpression'
       const target = isPattern
         ? assignmentPatternSource(node.target, (n) => typedTemplateExpr(n, scope))
         : typedTemplateExpr(node.target, scope)
       return `(${target} = ${typedTemplateExpr(node.value, scope)})`
     }
     if (node.type === 'CallExpression') {
       const args = node.args.map((a) => typedTemplateExpr(a, scope)).join(', ')
       const typeArgs = node.typeArgs ? `<${node.typeArgs}>` : ''
       return `${typedTemplateExpr(node.callee, scope)}${node.optional ? '?.' : ''}${typeArgs}(${args})`
     }
     if (node.type === 'NewExpression') {
       const args = node.args.map((a) => typedTemplateExpr(a, scope)).join(', ')
       const typeArgs = node.typeArgs ? `<${node.typeArgs}>` : ''
       return `new ${typedTemplateExpr(node.callee, scope)}${typeArgs}(${args})`
     }

  // Arrow params are typed `any` (`any[]` for rest) unless annotated,
  // matching what generateExpression does in typed mode. Params become
  // locals, so they are referenced bare in the body. Destructured/rest
  // params are stored as source strings; paramNames() extracts the
  // names they bind. Defaults are checked in the arrow's own scope.
  if (node.type === 'ArrowFunctionExpression') {
    if (node.body.type === 'BlockStatement') {
      throw new Error(
        'Block-bodied arrow functions (x => { ... }) are not allowed in templates; use an expression body or move the code into an action',
      )
    }
    const innerScope = new Set([...scope, ...paramNames(node.params)])
    const types = node.paramTypes ?? node.params.map(() => null)
    const defaults = node.paramDefaults ?? []
    const optionals = node.paramOptional ?? []
    const params = node.params
      .map((name, i) => {
        const fallback = name.startsWith('...') ? 'any[]' : 'any'
        const optional = optionals[i] && !defaults[i] ? '?' : ''
        const base = `${name}${optional}: ${types[i] ?? fallback}`
        return defaults[i]
          ? `${base} = ${typedTemplateExpr(defaults[i], innerScope)}`
          : base
      })
      .join(', ')
    const asyncPrefix = node.isAsync ? 'async ' : ''
    const returnType = node.returnType ? `: ${node.returnType}` : ''
    return `(${asyncPrefix}${node.typeParams ?? ''}(${params})${returnType} => (${typedTemplateExpr(node.body, innerScope)}))`
  }

  // Holes (`null` elements) become empty slots: [1, , 3]
  if (node.type === 'ArrayExpression') {
    const parts = node.elements.map((e) =>
      e === null ? '' : typedTemplateExpr(e, scope),
    )
    return `[${joinArrayElements(parts)}]`
  }

  if (node.type === 'ObjectExpression') {
    const properties = node.properties
      .map((p) => {
        if (p.spread) return `...${typedTemplateExpr(p.value, scope)}`
        if (p.method) {
          throw new Error(
            'Methods and getters/setters in object literals ({ fn() {} }, { get x() {} }) are only allowed in script code, not in template expressions',
          )
        }
        const keySrc = p.keyExpr
          ? `[${typedTemplateExpr(p.keyExpr, scope)}]`
          : JSON.stringify(p.key)
        return `${keySrc}: ${typedTemplateExpr(p.value, scope)}`
      })
      .join(', ')
    return `({ ${properties} })`
  }

  if (node.type === 'SpreadElement') {
    return `...${typedTemplateExpr(node.argument, scope)}`
  }

  if (node.type === 'TemplateLiteralExpression') {
    const body = node.parts
      .map((part) =>
        part.type === 'text'
          ? escapeTemplateText(part.value)
          : `\${${typedTemplateExpr(part.expression, scope)}}`,
      )
      .join('')
    return `\`${body}\``
  }

  // tag`text ${x}` -- text parts are emitted as written (`raw`).
  if (node.type === 'TaggedTemplateExpression') {
    const body = node.quasi.parts
      .map((part) =>
        part.type === 'text'
          ? (part.raw ?? escapeTemplateText(part.value))
          : `\${${typedTemplateExpr(part.expression, scope)}}`,
      )
      .join('')
    return `${typedTemplateExpr(node.tag, scope)}\`${body}\``
  }

  if (node.type === 'Literal') {
    return typeof node.value === 'string'
      ? JSON.stringify(node.value)
      : String(node.value)
  }

  if (node.type === 'ClassExpression') {
    throw new Error(
      'Classes are only allowed in script code, not in template expressions',
    )
  }

  throw new Error(`typedTemplateExpr: unsupported node type "${node.type}"`)
}

// Any on<event> attribute is an event listener (see generateTemplate).
const EVENT_ATTR_RE = /^on([a-z]+)(?:\.[a-z0-9]+)*$/i

// [event interface, element type of `event.target`] per DOM event
// name. Anything not listed falls back to a plain Event on a generic
// HTMLElement, same as a real framework would for an unknown handler.
const MOUSE = ['MouseEvent', 'HTMLElement']
const KEY = ['KeyboardEvent', 'HTMLInputElement']
const FOCUS = ['FocusEvent', 'HTMLInputElement']
const POINTER = ['PointerEvent', 'HTMLElement']
const DRAG = ['DragEvent', 'HTMLElement']
const TOUCH = ['TouchEvent', 'HTMLElement']
const EVENT_TYPES = {
  click: MOUSE,
  dblclick: MOUSE,
  auxclick: MOUSE,
  contextmenu: MOUSE,
  mousedown: MOUSE,
  mouseup: MOUSE,
  mousemove: MOUSE,
  mouseenter: MOUSE,
  mouseleave: MOUSE,
  mouseover: MOUSE,
  mouseout: MOUSE,
  keydown: KEY,
  keyup: KEY,
  keypress: KEY,
  input: ['InputEvent', 'HTMLInputElement'],
  change: ['Event', 'HTMLInputElement'],
  submit: ['SubmitEvent', 'HTMLFormElement'],
  reset: ['Event', 'HTMLFormElement'],
  focus: FOCUS,
  blur: FOCUS,
  focusin: FOCUS,
  focusout: FOCUS,
  scroll: ['Event', 'HTMLElement'],
  wheel: ['WheelEvent', 'HTMLElement'],
  pointerdown: POINTER,
  pointerup: POINTER,
  pointermove: POINTER,
  pointerenter: POINTER,
  pointerleave: POINTER,
  pointercancel: POINTER,
  drag: DRAG,
  dragstart: DRAG,
  dragend: DRAG,
  dragenter: DRAG,
  dragleave: DRAG,
  dragover: DRAG,
  drop: DRAG,
  touchstart: TOUCH,
  touchmove: TOUCH,
  touchend: TOUCH,
  touchcancel: TOUCH,
}

function eventTypesFor(eventName) {
  return Object.hasOwn(EVENT_TYPES, eventName.toLowerCase())
    ? EVENT_TYPES[eventName.toLowerCase()]
    : ['Event', 'HTMLElement']
}

// Walks a parsed template AST (from parseTemplate) collecting every
// bindable expression as a tree of check entries, ready for
// buildVirtualPageTs to emit into a synthetic __render() method.
// Entries come in three kinds:
//   { kind: 'check', expr, line, eventType, eventBase } -- a single
//     expression to typecheck (interpolation, #if condition, dynamic
//     attribute). eventType/eventBase are set for event handlers.
//   { kind: 'each', itemName, indexName, iterableExpr, line, children }
//     -- an #each block; children is itself a list of these same entries
//     (without `iterable`, the list's own node, it only binds names)
//   { kind: 'if', expr, line, children, elseChildren } -- an #if block
// The 'each' kind exists so the emitted TS can wrap its children in
// a real `for (const f of ...)` -- without an actual declaration for
// the loop variable, TS has no way to resolve identifiers like `f`
// inside the block, regardless of what our own scope-tracking says.
// {{#else}} branches are collected as ordinary entries after their
// block, in the OUTER scope (an each-else has no loop variable).
export function collectTemplateChecks(nodes, scope, out) {
  for (const node of nodes) {
    if (node.type === 'Interpolation') {
      out.push({
        kind: 'check',
        expr: typedTemplateExpr(node.expression, scope),
        line: node.line,
        eventType: null,
        eventBase: null,
      })
    } else if (node.type === 'If') {
      const children = []
      const elseChildren = []
      collectTemplateChecks(node.children, scope, children)
      if (node.elseChildren) collectTemplateChecks(node.elseChildren, scope, elseChildren)
      out.push({ kind: 'if', expr: typedTemplateExpr(node.condition, scope), line: node.line, children, elseChildren })
    } else if (node.type === 'Each') {
      const iterableExpr = typedTemplateExpr(node.iterable, scope)
      const children = []
      const innerScope = new Set([
        ...scope,
        ...paramNames([node.itemName]),
        ...(node.indexName ? [node.indexName] : []),
      ])
      // The key expression sees the item (and index) like the rows do.
      if (node.key) {
        children.push({ kind: 'check', expr: typedTemplateExpr(node.key, innerScope), line: node.line, eventType: null, eventBase: null })
      }
      collectTemplateChecks(node.children, innerScope, children)
      // `virtual 32`: a row height, in the outer scope.
      if (node.virtual) {
        out.push({ kind: 'check', expr: `((__rowHeight: number) => __rowHeight)(${typedTemplateExpr(node.virtual, scope)})`, line: node.line, eventType: null, eventBase: null })
      }
      out.push({
        kind: 'each',
        itemName: node.itemName,
        indexName: node.indexName ?? null,
        iterable: node.iterable,
        iterableExpr,
        line: node.line,
        children,
      })
      if (node.elseChildren) {
        collectTemplateChecks(node.elseChildren, scope, out)
      }
    } else if (node.type === 'RawHtml') {
      out.push({ kind: 'check', expr: typedTemplateExpr(node.expression, scope), line: node.line, eventType: null, eventBase: null })
    } else if (node.type === 'Try') {
      collectTemplateChecks(node.children, scope, out)
      if (node.catchChildren) {
        const names = [node.errorName, node.retryName].filter(Boolean)
        const inner = []
        collectTemplateChecks(node.catchChildren, new Set([...scope, ...names]), inner)
        if (names.length) out.push({ kind: 'each', itemName: `[${names.join(', ')}]`, indexName: null, iterableExpr: '[]', line: node.line, children: inner })
        else out.push(...inner)
      }
    } else if (node.type === 'Snippet') {
      // Its parameters are bound like an each item (typed any).
      const inner = []
      collectTemplateChecks(node.children, new Set([...scope, ...paramNames(node.params)]), inner)
      if (node.params.length === 0) out.push(...inner)
      else out.push({ kind: 'each', itemName: `[${node.params.join(', ')}]`, indexName: null, iterableExpr: '[]', line: node.line, children: inner })
    } else if (node.type === 'Render') {
      for (const arg of node.args) {
        out.push({ kind: 'check', expr: typedTemplateExpr(arg, scope), line: node.line, eventType: null, eventBase: null })
      }
    } else if (node.type === 'Await') {
      out.push({ kind: 'check', expr: typedTemplateExpr(node.promise, scope), line: node.line, eventType: null, eventBase: null })
      if (node.pending) collectTemplateChecks(node.pending, scope, out)
      // then/catch values are bound like an each item (typed any), so
      // the checker has a real declaration for the name.
      for (const [name, children] of [[node.thenName, node.thenChildren], [node.catchName, node.catchChildren]]) {
        if (!children) continue
        if (!name) {
          collectTemplateChecks(children, scope, out)
          continue
        }
        const inner = []
        collectTemplateChecks(children, new Set([...scope, ...paramNames([name])]), inner)
        out.push({ kind: 'each', itemName: name, indexName: null, iterableExpr: '[]', line: node.line, children: inner })
      }
    } else if (node.type === 'Key') {
      out.push({ kind: 'check', expr: typedTemplateExpr(node.key, scope), line: node.line, eventType: null, eventBase: null })
      collectTemplateChecks(node.children, scope, out)
    } else if (node.type === 'Element') {
      const elementType = `TylixElement<${JSON.stringify(node.tag)}>`
      for (const attr of node.attributes) {
        // use:name="{{ value }}" is the call name(element, value).
        if (attr.name.startsWith('use:') && /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(attr.name.slice(4))) {
          const fn = typedTemplateExpr(parseExpressionString(attr.name.slice(4)), scope)
          const args = [`(undefined as unknown as ${elementType})`]
          if (attr.dynamic) args.push(typedTemplateExpr(attr.value, scope))
          out.push({ kind: 'check', expr: `${fn}(${args.join(', ')})`, line: attr.line, eventType: null, eventBase: null })
          continue
        }
        // transition:pop / in:receive="{{ options }}": your own transition,
        // called as pop(element, options).
        const transition = /^(transition|in|out):([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/.exec(attr.name)
        if (transition && !BUILT_IN_TRANSITIONS.has(transition[2])) {
          const fn = typedTemplateExpr(parseExpressionString(transition[2]), scope)
          const options = attr.dynamic ? typedTemplateExpr(attr.value, scope) : '{}'
          out.push({ kind: 'check', expr: `__tylixCheckTransition(${fn}, (undefined as unknown as ${elementType}), ${options})`, line: attr.line, eventType: null, eventBase: null })
          continue
        }
        // bind:this on an element writes the element to its target.
        if (attr.name === 'bind:this' && attr.dynamic && !/^[A-Z]/.test(node.tag)) {
          out.push({ kind: 'check', expr: `(${typedTemplateExpr(attr.value, scope)} = (undefined as unknown as ${elementType}))`, line: attr.line, eventType: null, eventBase: null })
          continue
        }
        if (!attr.dynamic) continue
        const eventMatch = EVENT_ATTR_RE.exec(attr.name)
        const attrScope = eventMatch
          ? new Set([...scope, '$event', 'event'])
          : scope
        const [eventBase, eventType] = eventMatch
          ? eventTypesFor(eventMatch[1])
          : [null, null]
        out.push({
          kind: 'check',
          expr: typedTemplateExpr(attr.value, attrScope),
          line: attr.line,
          eventType,
          eventBase,
        })
      }
      collectTemplateChecks(node.children, scope, out)
    }
  }
}