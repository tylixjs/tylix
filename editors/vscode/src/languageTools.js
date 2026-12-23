// "Tylix: Language Tools", and the one suggestion a Tylix app gets when a
// file of its backend or frontend is opened without that language's
// extension. Installing is always the developer's own click.
const vscode = require('vscode')
const { LANGUAGES, languageFor, statusOf } = require('./languages.js')

const isInstalled = (id) => vscode.extensions.getExtension(id) !== undefined
const statusFor = (language) => statusOf(language, isInstalled)
const showExtension = (id) => vscode.commands.executeCommand('extension.open', id)

const TEXT = {
  own: () => 'built into Tylix',
  'built-in': () => 'built into VS Code',
  installed: (s) => `installed (${s.extension})`,
  missing: (s, language) => (language.backend ? 'errors when you save' : 'highlighting only'),
}

async function pickLanguageTool() {
  const items = LANGUAGES.map((language) => {
    const status = statusFor(language)
    return {
      label: `$(${status.state === 'missing' ? 'circle-outline' : 'check'}) ${language.name}`,
      description: TEXT[status.state](status, language),
      detail: status.state === 'missing' ? `Show ${status.extension} (${language.server})` : undefined,
      extension: status.extension,
    }
  })
  const picked = await vscode.window.showQuickPick(items, { title: 'Language tools', placeHolder: 'Pick a language to see its extension' })
  if (picked?.extension) await showExtension(picked.extension)
}

function suggestLanguageTools(context, inTylixApp) {
  const asked = new Set() // this session
  const look = async (document) => {
    const language = languageFor(document.languageId)
    if (!language?.stack || asked.has(language.name) || document.uri.scheme !== 'file') return
    const key = `languageTools.never.${language.name}`
    if (!vscode.workspace.getConfiguration('tylix').get('languages.suggest', true) || context.globalState.get(key)) return
    const status = statusFor(language)
    if (status.state !== 'missing' || !(await inTylixApp(document.uri))) return
    if (asked.has(language.name)) return
    asked.add(language.name)
    const answer = await vscode.window.showInformationMessage(
      language.backend
        ? `Tylix shows errors in ${language.name} files when you save. Completion, and errors as you type, come from the ${status.extension} extension.`
        : `${language.name} files have highlighting only: completion and errors come from the ${status.extension} extension.`,
      'Show extension',
      `Not for ${language.name}`,
    )
    if (answer === 'Show extension') await showExtension(status.extension)
    else if (answer) await context.globalState.update(key, true)
  }
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument((d) => void look(d)))
  for (const d of vscode.workspace.textDocuments) void look(d)
}

module.exports = { pickLanguageTool, statusFor, suggestLanguageTools, TEXT }
