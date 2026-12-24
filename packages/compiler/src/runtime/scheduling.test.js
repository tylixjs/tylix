import { test } from 'node:test'
import assert from 'node:assert/strict'
import jsdom from 'jsdom'
import { compileComponent } from '../compileComponent.js'
import {
  reactive,
  effect,
  ifBlock,
  batch,
  memo,
  computedOf,
  onCleanup,
  createRoot,
  stopEffect,
  destroyInstance,
  keepMountCleanup,
} from './reactive.js'

test('outside a batch a write updates before the next line, as before', () => {
  const state = reactive({ n: 0 })
  let seen = -1
  effect(() => {
    seen = state.n
  })
  state.n = 1
  assert.equal(seen, 1)
})

test('batch() runs each effect once, after the last write', () => {
  const state = reactive({ a: 0, b: 0 })
  const seen = []
  effect(() => {
    seen.push(`${state.a}/${state.b}`)
  })
  batch(() => {
    state.a = 1
    state.b = 2
    assert.deepEqual(seen, ['0/0'], 'nothing ran inside the batch')
  })
  assert.deepEqual(seen, ['0/0', '1/2'])
})

test('nested batches flush once, when the outermost ends', () => {
  const state = reactive({ n: 0 })
  let runs = 0
  effect(() => {
    state.n
    runs++
  })
  batch(() => {
    state.n = 1
    batch(() => {
      state.n = 2
    })
    assert.equal(runs, 1)
  })
  assert.equal(runs, 2)
})

test('splice() updates a list reader once and never shows the half-shifted list', () => {
  const state = reactive({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] })
  const seen = []
  effect(() => {
    seen.push(state.rows.map((r) => r.id).join(','))
  })
  state.rows.splice(1, 1)
  assert.deepEqual(seen, ['1,2,3,4', '1,3,4'])
})

test('push() inside an effect that reads the length does not loop', () => {
  const state = reactive({ list: [] })
  let runs = 0
  effect(() => {
    runs++
    if (state.list.length < 3) state.list.push(state.list.length)
  })
  assert.ok(runs < 10)
})

test('queued effects run in creation order, so an outer block runs before what it disposes', () => {
  const state = reactive({ show: true, label: 'a' })
  const log = []
  effect(() => {
    log.push('outer')
    if (state.show) {
      effect(() => {
        log.push(`inner ${state.label}`)
      })
    }
  })
  log.length = 0
  batch(() => {
    state.label = 'b'
    state.show = false
  })
  assert.deepEqual(log, ['outer'], 'the inner effect was disposed before it could run')
})

test('memo: computed once, kept until something it read changes', () => {
  const state = reactive({ n: 2, other: 0 })
  let runs = 0
  const double = memo(() => {
    runs++
    return state.n * 2
  })
  assert.equal(double.value, 4)
  assert.equal(double.value, 4)
  assert.equal(runs, 1)
  state.other = 1
  assert.equal(double.value, 4)
  assert.equal(runs, 1)
  state.n = 5
  assert.equal(runs, 1, 'stale, but not recomputed until read')
  assert.equal(double.value, 10)
  assert.equal(runs, 2)
})

test('memo: an effect that reads it re-runs when it changes', () => {
  const state = reactive({ n: 1 })
  const plusOne = memo(() => state.n + 1)
  const seen = []
  effect(() => {
    seen.push(plusOne.value)
  })
  state.n = 2
  assert.deepEqual(seen, [2, 3])
})

test('memo: fresh inside a batch, right after the write', () => {
  const state = reactive({ n: 1 })
  const triple = memo(() => state.n * 3)
  triple.value
  batch(() => {
    state.n = 2
    assert.equal(triple.value, 6)
  })
})

test('memo: a getter that reads no reactive state is never cached', () => {
  let calls = 0
  const now = memo(() => ++calls)
  assert.equal(now.value, 1)
  assert.equal(now.value, 2)
})

test('memo: an error is thrown on read, not on the write that caused it', () => {
  const state = reactive({ item: { name: 'x' } })
  const name = memo(() => state.item.name.toUpperCase())
  assert.equal(name.value, 'X')
  assert.doesNotThrow(() => {
    state.item = null
  })
  assert.throws(() => name.value, TypeError)
  state.item = { name: 'y' }
  assert.equal(name.value, 'Y')
})

test('computedOf keeps one memo per instance and name', () => {
  const instance = { state: reactive({ n: 1 }) }
  let runs = 0
  const read = () =>
    computedOf(instance, 'n2', () => {
      runs++
      return instance.state.n * 2
    })
  assert.equal(read(), 2)
  assert.equal(read(), 2)
  assert.equal(runs, 1)
  instance.state.n = 3
  assert.equal(read(), 6)
  assert.equal(Object.keys(instance).includes('__memos'), false, 'not enumerable')
})

test('onCleanup runs when its effect re-runs and when it is stopped', () => {
  const state = reactive({ n: 0 })
  const log = []
  const fx = effect(() => {
    const n = state.n
    onCleanup(() => log.push(`cleanup ${n}`))
  })
  state.n = 1
  assert.deepEqual(log, ['cleanup 0'])
  stopEffect(fx)
  assert.deepEqual(log, ['cleanup 0', 'cleanup 1'])
  state.n = 2
  assert.deepEqual(log, ['cleanup 0', 'cleanup 1'])
})

test('createRoot: reads are not tracked, and dispose() stops what it created', () => {
  const state = reactive({ n: 0 })
  let runs = 0
  let inner = 0
  const dispose = createRoot((dispose) => {
    runs++
    state.n
    effect(() => {
      state.n
      inner++
    })
    return dispose
  })
  state.n = 1
  assert.equal(runs, 1)
  assert.equal(inner, 2)
  dispose()
  state.n = 2
  assert.equal(inner, 2)
})

test('an effect re-run from inside another effect keeps its own owner', () => {
  const state = reactive({ a: 0, b: 0 })
  let bRuns = 0
  effect(() => {
    state.b
    bRuns++
  })
  const writer = effect(() => {
    state.b = state.a
  })
  state.a = 1
  assert.equal(bRuns, 2)
  state.a = 2
  assert.equal(bRuns, 3)
  stopEffect(writer)
  state.b = 10
  assert.equal(bRuns, 4, 'the reader was not disposed with the writer')
})

test('destroyInstance runs onDestroy, the onMount cleanup and stops computed values, once', () => {
  const log = []
  const instance = {
    __onDestroy() {
      log.push('onDestroy')
    },
  }
  keepMountCleanup(instance, () => log.push('mount cleanup'))
  computedOf(instance, 'x', () => 1)
  destroyInstance(instance)
  destroyInstance(instance)
  assert.deepEqual(log, ['mount cleanup', 'onDestroy'])
  assert.equal(instance.__destroyed, true)
})

test('a cleanup onMount returns after the component is gone runs at once', () => {
  const instance = {}
  destroyInstance(instance)
  let ran = false
  keepMountCleanup(instance, () => {
    ran = true
  })
  assert.equal(ran, true)
})

test('an {{#if}} block that goes away does so before what is inside it runs again', () => {
  const { window } = new jsdom.JSDOM('<body></body>')
  const before = globalThis.document
  globalThis.document = window.document
  const problems = []
  const { error } = console
  console.error = (...parts) => problems.push(parts.map(String).join(' '))
  try {
    const page = compileComponent(`<script>
state
  user: { name: "Ada", team: { name: "Core" } }
  open: true

computed
  shown() {
    return this.user
  }

action
  set(user) {
    this.user = user
  }
</script>
<template><div>{{#if user}}<a href="{{ \`/\${user.name}\` }}">{{ user.name }}</a>{{#if open and shown.team}}<b>{{ shown.team.name }}</b>{{/if}}{{#else}}nobody{{/if}}</div></template>`)
    const { node, instance } = page.mount(window.document)
    const text = () => node.textContent
    assert.equal(text(), 'AdaCore')
    instance.set({ name: 'Bo', team: null })
    assert.equal(text(), 'Bo')
    instance.set(null)
    assert.equal(text(), 'nobody')
    instance.set({ name: 'Cy', team: { name: 'Docs' } })
    assert.equal(text(), 'CyDocs')
    instance.open = false
    instance.set({ name: 'Di', team: null })
    instance.open = true
    assert.equal(text(), 'Di')
    assert.deepEqual(problems, [])
  } finally {
    console.error = error
    globalThis.document = before
  }
})

test('content that changes its own {{#if}} while it is being built', () => {
  const { window } = new jsdom.JSDOM('<body><!--a--><!--b--></body>')
  const [start, end] = window.document.body.childNodes
  const state = reactive({ step: 0, go: false })
  const built = []
  ifBlock(effect, start, end, () => (state.go ? state.step : -1), (i) => {
    built.push(i)
    if (i === 0) state.step = 1
    return window.document.createTextNode(`step ${i}`)
  })
  state.go = true
  assert.deepEqual(built, [-1, 0, 1])
  assert.equal(window.document.body.textContent, 'step 1')
})
