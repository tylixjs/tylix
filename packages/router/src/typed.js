// What the visitor typed into a server-rendered form before the page's
// scripts ran. A framework that takes over the page starts from its own
// state, which knows nothing of it: the fields are emptied, or keep the text
// while the form sends none.
//
//   const restore = keepTyped()   // right before the page is taken over
//   restore()                     // once its fields listen
//
// restore() puts it back the way typing does, with the events a field's
// binding listens to, so the state has it too.

const NOT_TYPED = new Set(['hidden', 'button', 'submit', 'reset', 'image'])
const TICKED = new Set(['checkbox', 'radio'])

const chosen = (select) => [...select.options].map((option) => option.selected)

// What a field has that the server's HTML didn't give it, or null.
function typedIn(field) {
  if (field.localName === 'select') {
    const now = chosen(field)
    const was = [...field.options].map((option) => option.defaultSelected)
    // Without a chosen option, a plain select shows its first.
    if (!field.multiple && !was.includes(true)) was[0] = true
    return now.every((on, i) => on === (was[i] ?? false)) ? null : { chosen: now }
  }
  if (field.localName === 'input') {
    if (NOT_TYPED.has(field.type)) return null
    if (field.type === 'file') return field.files.length ? { files: true } : null
    if (TICKED.has(field.type)) {
      if (field.checked === field.defaultChecked) return null
      // Unticking a radio button is what ticking another one does.
      return field.type === 'radio' && !field.checked ? null : { ticked: field.checked }
    }
  }
  return field.value === field.defaultValue ? null : { value: field.value }
}

const fire = (field, type) => field.dispatchEvent(new Event(type, { bubbles: true }))

// The browser's own setter: React puts one on the field itself, to tell its
// own changes from the visitor's.
function setNative(field, property, value) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), property).set.call(field, value)
}

// The field that stands where `field` did, when the page was rendered again.
function standIn(field) {
  if (field.isConnected) return field
  const { ownerDocument: doc, id, name, localName, type } = field
  const same = (other) => (other && other.localName === localName && other.type === type ? other : null)
  if (id) return same(doc.getElementById(id))
  const named = name ? doc.getElementsByName(name) : []
  return named.length === 1 ? same(named[0]) : null
}

function putBack(old, typed, caret) {
  const field = standIn(old)
  if (!field) return
  if (typed.files) {
    // Files can't be set, but a field that is still there has them.
    if (field === old && field.files.length) fire(field, 'change')
    return
  }
  if (typed.chosen) {
    if (field.options.length !== typed.chosen.length) return
    typed.chosen.forEach((on, i) => {
      if (field.options[i].selected !== on) field.options[i].selected = on
    })
    fire(field, 'input')
    fire(field, 'change')
    return
  }
  if (typed.ticked !== undefined) {
    // From what the page thinks it is to what the visitor made it.
    field.checked = !typed.ticked
    field.click()
    return
  }
  field.value = field.defaultValue
  setNative(field, 'value', typed.value)
  fire(field, 'input')
  if (field.ownerDocument.activeElement === field && caret) {
    try {
      field.setSelectionRange(...caret)
    } catch {
      // Not a field with a caret that can be moved (type="email").
    }
  } else fire(field, 'change')
}

function caretOf(field) {
  try {
    return typeof field.selectionStart === 'number' ? [field.selectionStart, field.selectionEnd, field.selectionDirection] : null
  } catch {
    return null
  }
}

// `within` limits it to some fields: a part of the page taken over later.
export function keepTyped(doc = globalThis.document, within = () => true) {
  if (!doc?.querySelectorAll) return () => {}
  const FIELDS = 'input, textarea, select'
  const kept = new Map()
  const carets = new Map()
  const look = (field) => {
    if (!within(field)) return
    const typed = typedIn(field)
    if (typed) kept.set(field, typed)
    else kept.delete(field)
    if (field === doc.activeElement) carets.set(field, caretOf(field))
  }
  for (const field of doc.querySelectorAll(FIELDS)) look(field)

  // What is typed while the page is being taken over.
  const onInput = (event) => {
    if (event.isTrusted && event.target?.matches?.(FIELDS)) look(event.target)
  }
  doc.addEventListener('input', onInput, true)

  return function restore() {
    doc.removeEventListener('input', onInput, true)
    const fields = [...kept]
    kept.clear()
    for (const [field, typed] of fields) putBack(field, typed, carets.get(field))
  }
}

// keepTyped() for the page the server rendered (__TYLIX_SSR__): the same
// restore() for every caller, and one that does nothing on any other page.
const pages = new WeakMap()
export function keepTypedOnce() {
  const doc = globalThis.document
  if (!doc || !globalThis.__TYLIX_SSR__) return () => {}
  if (!pages.has(doc)) pages.set(doc, keepTyped(doc))
  return pages.get(doc)
}
