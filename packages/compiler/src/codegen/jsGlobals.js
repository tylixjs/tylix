// Single source of truth for plain JS/browser globals that templates may
// use bare. Everything else (that isn't a local) is page state/props/
// capability and gets "instance." (or "this." in the virtual .ts).
//
// Intentionally NOT listed, because they are common field or capability
// names: status, name, location, history, event, open, close, print, top,
// length, parent, screen, Notification, Storage, Request, Response,
// Image, File, Event, Audio. Use window.location, window.history, etc.

export const JS_GLOBALS = new Set([
  // values
  'null',
  'true',
  'false',
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',

  // environment
  'console',
  'window',
  'document',
  'navigator',
  'performance',
  'crypto',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'matchMedia',
  'getComputedStyle',
  'getSelection',
  'scrollTo',
  'scrollBy',

  // Tylix runtime helpers (declared in tylix-globals.d.ts). Without
  // these, `{{ postApi(...) }}` or `onclick="{{ () => notFound() }}"`
  // in a template became `instance.postApi` / `instance.notFound`.
  'useApi',
  'getApi',
  'postApi',
  'putApi',
  'deleteApi',
  'useChannel',
  'notFound',
  'navigateTo',
  'nextTick',

  // dialogs
  'alert',
  'confirm',
  'prompt',

  // timers
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
  'queueMicrotask',

  // network
  'fetch',
  'FormData',
  'URL',
  'URLSearchParams',
  'AbortController',
  'AbortSignal',
  'Headers',
  'WebSocket',
  'EventSource',
  'XMLHttpRequest',
  'BroadcastChannel',
  'Worker',
  'EventTarget',

  // streams
  'ReadableStream',
  'WritableStream',
  'TransformStream',

  // core objects (Date and Intl cover toLocaleDateString,
  // Intl.DateTimeFormat, Intl.NumberFormat, ...)
  'Math',
  'JSON',
  'Date',
  'Temporal',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'Function',
  'Set',
  'Map',
  'WeakSet',
  'WeakMap',
  'WeakRef',
  'FinalizationRegistry',
  'Promise',
  'RegExp',
  'Symbol',
  'BigInt',
  'Reflect',
  'Proxy',
  'Intl',
  'Atomics',
  'Iterator',
  'WebAssembly',

  // errors
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'DOMException',

  // binary / files
  'Blob',
  'FileReader',
  'ArrayBuffer',
  'SharedArrayBuffer',
  'DataView',
  'TextEncoder',
  'TextDecoder',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',

  // DOM types
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLOptionElement',
  'HTMLButtonElement',
  'HTMLFormElement',
  'HTMLCanvasElement',
  'HTMLImageElement',
  'HTMLAnchorElement',
  'HTMLDivElement',
  'HTMLSpanElement',
  'HTMLDialogElement',
  'HTMLVideoElement',
  'HTMLAudioElement',
  'HTMLIFrameElement',
  'HTMLTableElement',
  'HTMLLabelElement',
  'SVGElement',
  'Element',
  'Node',
  'NodeList',
  'DocumentFragment',
  'DOMParser',
  'CustomEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
  'FocusEvent',
  'InputEvent',
  'WheelEvent',
  'DragEvent',
  'TouchEvent',
  'SubmitEvent',
  'ClipboardEvent',
  'MutationObserver',
  'IntersectionObserver',
  'ResizeObserver',
  'CSS',

  // functions
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'structuredClone',
  'encodeURIComponent',
  'decodeURIComponent',
  'encodeURI',
  'decodeURI',
  'btoa',
  'atob',
  'reportError',
])

// Identifiers follow the same Unicode rules as the Lexer, so a param
// named `é` or `変数` is still recognised as a local.
const IDENTIFIER_RE = /^[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*$/u
const IDENTIFIER_GLOBAL_RE = /[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*/gu

// Arrow params are stored as source strings ("x", "[k, v]", "{ id }",
// "...args"). This returns the names those params actually bind, so
// they can be treated as locals inside the arrow body.
export function paramNames(params) {
  return params.flatMap((p) =>
    IDENTIFIER_RE.test(p) ? [p] : (p.match(IDENTIFIER_GLOBAL_RE) ?? []),
  )
}