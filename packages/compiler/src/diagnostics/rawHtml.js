// What {{@html}} is given. An expression wrapped in sanitizeHtml() (cleaned)
// or trusted() (the app vouches for it) is fine, and so is text written in
// the template; anything else goes into the page as it is, so whoever wrote
// the value can run scripts there.

const WRAPPERS = new Set(['sanitizeHtml', 'trusted'])

export function isTrustedHtml(expression) {
  switch (expression?.type) {
    case 'CallExpression':
      return expression.callee?.type === 'Identifier' && WRAPPERS.has(expression.callee.name)
    case 'Literal':
      return true
    case 'Identifier':
      return expression.name === 'undefined'
    case 'TernaryExpression':
      return isTrustedHtml(expression.consequent) && isTrustedHtml(expression.alternate)
    case 'NullishCoalescingExpression':
      return isTrustedHtml(expression.left) && isTrustedHtml(expression.right)
    case 'BinaryExpression':
      // `show && sanitizeHtml(x)` gives a falsy `show`, never markup.
      if (expression.operator === '&&') return isTrustedHtml(expression.right)
      return ['||', '+'].includes(expression.operator) && isTrustedHtml(expression.left) && isTrustedHtml(expression.right)
    case 'TemplateLiteralExpression':
      return expression.parts.every((part) => part.type !== 'expr' || isTrustedHtml(part.expression))
    case 'AsExpression':
    case 'NonNullExpression':
      return isTrustedHtml(expression.expression)
    default:
      return false
  }
}

// Every {{@html}} in a parsed template, wherever it is nested.
export function rawHtmlNodes(nodes, found = []) {
  for (const node of Array.isArray(nodes) ? nodes : [nodes]) {
    if (!node || typeof node !== 'object') continue
    if (node.type === 'RawHtml') {
      found.push(node)
      continue
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') rawHtmlNodes(value, found)
    }
  }
  return found
}

export const RAW_HTML_WARNING =
  '{{@html}} puts this value into the page as it is, scripts included. Wrap it: sanitizeHtml(value) removes what can run code; trusted(value) says it is your own markup'
