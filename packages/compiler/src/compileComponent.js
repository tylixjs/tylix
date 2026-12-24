import { parseComponent } from './parser/parseComponent.js'
import { parseTemplate } from './parser/parseTemplate.js'
import { Lexer } from './lexer/Lexer.js'
import { Parser } from './parser/Parser.js'
import { normalizeLanguageOptions } from './parser/languageOptions.js'
import { generatePage } from './codegen/generatePage.js'
import { generateTemplate } from './codegen/generateTemplate.js'
import {
  generateStatement,
  declaredNames,
} from './codegen/generateStatement.js'
import {
  reactive,
  effect,
  untracked,
  batch,
  nextTick,
  onCleanup,
  computedOf,
  watchOf,
  destroyInstance,
  ifBlock,
  eachBlock,
  awaitBlock,
  lazyBlock,
  __tylixFail,
  __tylixClone,
  __tylixMarkup,
  renderSnippet,
  renderingAs,
  injectOf,
  tryBlock,
  formOf,
  __tylixTransition,
  __tylixRef,
  __tylixUse,
  loadOf,
  loadsReady,
  loadsWatch,
  persistOf,
  persistWatch,
  portalBlock,
  crossfade,
} from './runtime/reactive.js'
import { useApi } from './runtime/useApi.js'
import { sanitizeHtml, trusted } from '@tylix/shared/html'
import * as validationRules from '@tylix/shared/validation'

// A form's rules and requests here are the module's own (in a page they
// are the runtime file's).
const formWith = (instance, name, fields, rules, api, route) => formOf(instance, name, fields, validationRules, useApi, route)

/**
 * Compiles raw .tyx source into a mountable component descriptor.
 *
 *   const Badge = compileComponent(badgeSource, "Badge");
 *   const Counter = compileComponent(counterSource, "Counter");
 *   const { node } = Counter.mount(document, { Badge });
 *
 * The `components` map passed to mount() lets a template reference
 * other compiled components by capitalized tag name (<Badge />);
 * omit it for components that don't nest anything.
 *
 * `languageOption` takes the same compiler switches as
 * renderPageDocument, e.g. { not: 'loose' }.
 *
 * Module-level declarations in the script (function, const, let,
 * class, enum) are scoped to this component and attached to each
 * instance so the template can call them.
 */
export function compileComponent(
  source,
  className = 'Component',
  languageOption = {},
) {
  const language = normalizeLanguageOptions(languageOption ?? {})
  const { script, template } = parseComponent(source)

  const pageNode =
    script.trim().length > 0
      ? new Parser(new Lexer(script).tokenize(), language).parse()
      : { props: [], state: [], computed: [], actions: [], helpers: [] }

  const classSource = generatePage(pageNode, className)

  const helpers = pageNode.helpers ?? []
  const helperSource = helpers
    .map((h) => generateStatement(h, false))
    .filter((s) => s.trim().length > 0)
    .join('\n')
  const exposed = helpers
    .flatMap(declaredNames)
    .map((n) => `${JSON.stringify(n)}: ${n}`)
    .join(', ')

  // The ones a page has as globals, unless the component has its own.
  const own = new Set(helpers.flatMap(declaredNames))
  const htmlHelpers = Object.entries({ sanitizeHtml, trusted }).filter(([name]) => !own.has(name))

  const { Class: ComponentClass, helperValues } = new Function(
    'reactive',
    'useApi',
    'computedOf',
    'nextTick',
    'watchOf',
    'injectOf',
    'formOf',
    'loadOf',
    'loadsReady',
    'loadsWatch',
    'persistOf',
    'persistWatch',
    'crossfade',
    ...htmlHelpers.map(([name]) => name),
    `${helperSource}\nconst __Class = ${classSource};\nreturn { Class: __Class, helperValues: { ${exposed} } };`,
  )(reactive, useApi, computedOf, nextTick, watchOf, injectOf, formWith, loadOf, loadsReady, loadsWatch, persistOf, persistWatch, crossfade, ...htmlHelpers.map(([, helper]) => helper))

  const templateNodes = parseTemplate(template, language)
  const { code, rootVar } = generateTemplate(templateNodes, { actions: (pageNode.actions ?? []).map((a) => a.name) })

  return {
    ComponentClass,
    mount(document, components = {}) {
      const instance = new ComponentClass()
      for (const [name, helper] of htmlHelpers) {
        if (!(name in instance)) instance[name] = helper
      }
      for (const key of Object.keys(helperValues)) {
        instance[key] = helperValues[key]
      }
      // Removed with whatever renders it, like a page's components.
      onCleanup(() => destroyInstance(instance))
      const renderFn = new Function(
        'document',
        'effect',
        'instance',
        'components',
        'reactive',
        'untracked',
        'batch',
        'ifBlock',
        'eachBlock',
        'awaitBlock',
        'lazyBlock',
        '__tylixFail',
        '__tylixClone',
        '__tylixMarkup',
        'renderSnippet',
        'tryBlock',
        '__tylixTransition',
        '__tylixRef',
        '__tylixUse',
        'portalBlock',
        `${code}\nreturn ${rootVar};`,
      )
      const node = renderingAs(instance, () => renderFn(document, effect, instance, components, reactive, untracked, batch, ifBlock, eachBlock, awaitBlock, lazyBlock, __tylixFail, __tylixClone, __tylixMarkup, renderSnippet, tryBlock, __tylixTransition, __tylixRef, __tylixUse, portalBlock))
      return { node, instance, destroy: () => destroyInstance(instance) }
    },
  }
}