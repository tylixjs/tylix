// HTML and CSS inside .tyx files, from VS Code's own language features.
//
// A request in the template or in `style` is asked again about a virtual
// document that holds only the file's HTML (or CSS) at the same positions
// (virtualDocument in packages/language-server/src/regions.js), and the
// answer is used as it is.
const vscode = require('vscode')
const { embeddedLanguageAt, virtualDocument } = require('@tylix/language-server/regions')

const SCHEME = 'tylix-embedded'
const KEPT = 20

const enabled = () => vscode.workspace.getConfiguration('tylix').get('embeddedLanguages.enabled', true)

function createEmbedded(context) {
  const contents = new Map() // virtual uri -> text, the latest few
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent: (uri) => contents.get(uri.toString()) ?? '',
    }),
  )

  // The virtual document for a position, or null (script, {{ }}). Its uri
  // has the version, so VS Code never answers from an older text.
  function documentAt(document, position) {
    if (!enabled()) return null
    const text = document.getText()
    const language = embeddedLanguageAt(text, document.offsetAt(position))
    if (!language) return null
    const uri = vscode.Uri.from({
      scheme: SCHEME,
      authority: language,
      path: `${document.uri.path}.${language}`,
      query: `v=${document.version}`,
    })
    const key = uri.toString()
    if (!contents.has(key)) {
      contents.set(key, virtualDocument(text, language))
      if (contents.size > KEPT) contents.delete(contents.keys().next().value)
    }
    return { uri, language }
  }

  const listOf = (result) => (Array.isArray(result) ? result : result?.items ?? [])

  return {
    async provideCompletionItem(document, position, completionContext, token, next) {
      const embedded = documentAt(document, position)
      if (!embedded) return next(document, position, completionContext, token)
      const trigger = completionContext.triggerCharacter
      const [own, theirs] = await Promise.all([
        next(document, position, completionContext, token),
        vscode.commands.executeCommand('vscode.executeCompletionItemProvider', embedded.uri, position, trigger),
      ])
      if (token.isCancellationRequested) return null
      const items = listOf(own)
      const names = new Set(items.map((i) => (typeof i.label === 'string' ? i.label : i.label.label)))
      for (const item of listOf(theirs)) {
        // Words of the virtual document, and attributes Tylix has better.
        const label = typeof item.label === 'string' ? item.label : item.label.label
        if (item.kind !== vscode.CompletionItemKind.Text && !names.has(label)) items.push(item)
      }
      return new vscode.CompletionList(items, Boolean(own?.isIncomplete || theirs?.isIncomplete))
    },

    async provideHover(document, position, token, next) {
      const own = await next(document, position, token)
      const embedded = own ? null : documentAt(document, position)
      if (!embedded) return own
      const found = await vscode.commands.executeCommand('vscode.executeHoverProvider', embedded.uri, position)
      return found?.[0] ?? null
    },
  }
}

module.exports = { createEmbedded, SCHEME }
