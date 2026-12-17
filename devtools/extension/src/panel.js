// The Tylix panel. Everything it knows comes from
// window.__TYLIX_DEVTOOLS_HOOK__ in the inspected page (installed by
// `tylix dev`), read with devtools.inspectedWindow.eval. The page is
// polled for the hook's `version`, and the tree and details are only
// re-read when it changes.
;(function () {
  const api = globalThis.browser ?? globalThis.chrome
  const POLL_MS = 600
  const HOOK = 'window.__TYLIX_DEVTOOLS_HOOK__'

  const $ = (id) => document.getElementById(id)
  const els = {
    status: $('status'),
    filter: $('filter'),
    refresh: $('refresh'),
    instances: $('instances'),
    capabilities: $('capabilities'),
    navigations: $('navigations'),
    routes: $('routes'),
    routeCurrent: $('route-current'),
    routeSnapshot: $('route-snapshot'),
    routeReplay: $('route-replay'),
    routeReplayStatus: $('route-replay-status'),
    details: $('details'),
    nohook: $('nohook'),
  }

  let snapshot = null
  let selected = null // instance id, 'cap:Name' or SNAPSHOT
  const SNAPSHOT = 'route:snapshot'
  let lastVersion = -2
  let editing = null // key being edited in the details pane

  if (api.devtools.panels.themeName === 'dark') document.documentElement.classList.add('dark')

  // ------------------------------------------------------------ page I/O

  function evalInPage(expression) {
    return new Promise((resolve) => {
      api.devtools.inspectedWindow.eval(expression, (result, exception) => {
        if (exception) resolve({ error: exception.value ?? exception.description ?? 'eval failed' })
        else resolve({ result })
      })
    })
  }

  // Calls hook.method(...args) in the page; args are passed as JSON.
  function hookCall(method, ...args) {
    const list = args.map((a) => JSON.stringify(a)).join(', ')
    return evalInPage(`(function (h) { return h ? h.${method}(${list}) : null })(${HOOK})`)
  }

  // ------------------------------------------------------------- polling

  async function poll() {
    const { result, error } = await evalInPage(`(function (h) { return h ? h.version : -1 })(${HOOK})`)
    if (error) {
      setStatus(`Cannot reach the page: ${error}`, true)
    } else if (result === -1) {
      showNoHook(true)
      lastVersion = -1
    } else {
      showNoHook(false)
      if (result !== lastVersion) {
        lastVersion = result
        await refresh()
      }
    }
    setTimeout(poll, POLL_MS)
  }

  async function refresh() {
    const { result } = await hookCall('snapshot')
    if (!result) return
    snapshot = result
    // snapshot() may itself start watchers and bump the version
    lastVersion = result.version
    renderTree()
    if (selected !== null) await renderDetails()
    const count = snapshot.instances.length
    setStatus(`${count} instance${count === 1 ? '' : 's'} · ${snapshot.capabilities.length} capabilities · ${snapshot.url}`)
  }

  function setStatus(text, isError = false) {
    els.status.textContent = text
    els.status.classList.toggle('error', isError)
  }

  function showNoHook(on) {
    els.nohook.hidden = !on
    if (on) setStatus('No Tylix devtools hook on this page')
  }

  // ---------------------------------------------------------------- tree

  function renderTree() {
    const filter = els.filter.value.trim().toLowerCase()
    const byParent = new Map()
    for (const item of snapshot.instances) {
      const key = item.parentId ?? 'root'
      if (!byParent.has(key)) byParent.set(key, [])
      byParent.get(key).push(item)
    }
    const order = { layout: 0, page: 1, component: 2, loading: 3 }
    const roots = (byParent.get('root') ?? []).sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9))

    const matches = (item) =>
      !filter ||
      item.name.toLowerCase().includes(filter) ||
      (byParent.get(item.id) ?? []).some(matches)

    els.instances.replaceChildren()
    const build = (items, depth, into) => {
      for (const item of items) {
        if (!matches(item)) continue
        into.append(treeRow(item.id, item.name, item.kind === 'component' ? null : item.kind, depth))
        build(byParent.get(item.id) ?? [], depth + 1, into)
      }
    }
    build(roots, 0, els.instances)
    if (!els.instances.children.length) els.instances.append(noneRow(filter ? 'No match' : 'None yet'))

    els.capabilities.replaceChildren()
    for (const cap of snapshot.capabilities) {
      if (filter && !cap.name.toLowerCase().includes(filter)) continue
      els.capabilities.append(treeRow(cap.id, cap.name, null, 0))
    }
    if (!els.capabilities.children.length) els.capabilities.append(noneRow('None used on this page'))
    renderRoutes()
    renderReplay()
    renderNavigations()
  }

  // Progress of hook.replay(): which URL it is on and how each went.
  function renderReplay() {
    const replay = snapshot.replay
    els.routeReplay.disabled = !!(replay && replay.running)
    if (!replay) {
      els.routeReplayStatus.textContent = ''
      return
    }
    const done = replay.steps.length
    const slow = replay.steps.reduce((m, s) => Math.max(m, s.ms), 0)
    const failed = replay.steps.filter((s) => s.status !== 'completed')
    els.routeReplayStatus.textContent = replay.running
      ? `Replaying ${done + 1} of ${replay.total}…`
      : `Replayed ${done} navigation(s), slowest ${slow} ms` +
        (failed.length ? `; ${failed.length} did not complete (${failed.map((s) => `${pathOf(s.url)}: ${s.status}`).join(', ')})` : '')
  }

  // The router's view (snapshot.router): the page on screen with its route
  // ID, path and layout chain, how often a navigation found its page
  // already prefetched, and every route in match order.
  function renderRoutes() {
    const router = snapshot.router
    els.routes.replaceChildren()
    els.routeCurrent.replaceChildren()
    if (!router || (!router.routes.length && !router.current)) {
      els.routes.append(noneRow('No route table: pages without the Tylix router, or an older runtime.'))
      return
    }
    const current = router.current
    const line = (label, value) => {
      const row = document.createElement('div')
      const name = document.createElement('span')
      name.className = 'label'
      name.textContent = label
      const text = document.createElement('span')
      text.className = 'value'
      text.textContent = value
      row.append(name, text)
      els.routeCurrent.append(row)
    }
    if (current) {
      line('Route', `${current.id ?? '(no ID)'}  ${current.path ?? ''}`)
      line('Layouts', current.layouts && current.layouts.length ? current.layouts.join(' › ') : 'none')
    }
    const p = router.prefetch
    if (p && p.navigations) line('Prefetch', `${p.hitRate}% of ${p.navigations} navigation(s) found the page prefetched (${p.hovered} prefetched)`)
    for (const route of router.routes) {
      const li = document.createElement('li')
      li.className = `route${current && current.id === route.id ? ' route-current-row' : ''}`
      const id = document.createElement('span')
      id.className = 'name'
      id.textContent = route.id
      const path = document.createElement('span')
      path.className = 'detail'
      path.textContent = route.path
      li.append(id, path)
      if (route.file) li.title = route.file
      els.routes.append(li)
    }
  }

  // Client navigations (navigation: "client"), newest first: what was
  // prefetched, how long a page change took, and why a link loaded the
  // whole document instead. With ssr: true, a 'hydrate' event says whether
  // the browser kept the server's HTML or had to render the page again, and
  // an 'island' event the same for a lazy component once it was seen. An
  // 'error' event is a {{#try}} block that caught an error and shows its
  // catch content.
  const NAV_LABELS = { navigate: 'swap', prefetch: 'prefetch', reload: 'full load', cancelled: 'cancelled', blocked: 'blocked by a guard', failed: 'failed, page kept', error: 'caught error', redirect: 'redirected' }
  const GUARD_LABELS = { allowed: 'guard: allowed', forbidden: 'guard: forbidden', login: 'guard: sign in first', redirect: 'guard redirect' }
  // "120 ms (fetch 80, prepare 10, show 30), prefetched, posts.show, guard: allowed"
  function navigateNote(e) {
    const parts = [`${e.ms} ms${e.timings ? ` (fetch ${e.timings.fetch}, prepare ${e.timings.prepare}, show ${e.timings.show})` : ''}`]
    if (e.prefetched) parts.push('prefetched')
    if (e.route && e.route.id) parts.push(e.route.id)
    if (e.guard) parts.push(GUARD_LABELS[e.guard] ?? e.guard)
    return parts.join(', ')
  }
  const kindOf = (e) =>
    e.type === 'hydrate' ? (e.adopted ? 'server HTML kept' : 'rendered again')
      : e.type === 'island' ? (e.adopted ? 'lazy, HTML kept' : 'lazy, rendered again')
        : NAV_LABELS[e.type] ?? e.type
  function renderNavigations() {
    els.navigations.replaceChildren()
    const events = (snapshot.navigations ?? []).slice().reverse()
    for (const e of events) {
      const li = document.createElement('li')
      li.className = `nav nav-${e.type}${((e.type === 'hydrate' || e.type === 'island') && !e.adopted) || e.type === 'error' ? ' nav-mismatch' : ''}`
      const kind = document.createElement('span')
      kind.className = 'kind'
      kind.textContent = kindOf(e)
      const where = document.createElement('span')
      where.className = 'name'
      where.textContent = e.type === 'island' ? `<${e.component}>` : e.type === 'error' ? e.where : e.url ? pathOf(e.url) : e.page ?? ''
      li.append(kind, where)
      const note =
        e.type === 'navigate' ? navigateNote(e)
          : e.type === 'redirect' ? `to ${pathOf(e.to)}${e.guard ? ` (${GUARD_LABELS[e.guard] ?? e.guard})` : ''}`
            : e.type === 'error' ? e.message : e.reason
      if (note) {
        const detail = document.createElement('span')
        detail.className = 'detail'
        detail.textContent = note
        li.append(detail)
      }
      li.title = `${new Date(e.at).toLocaleTimeString()}${e.trigger ? ` · ${e.trigger}` : ''}`
      els.navigations.append(li)
    }
    if (!events.length) els.navigations.append(noneRow('None yet. With navigation: "client" or ssr: true, page changes show here.'))
  }

  function pathOf(url) {
    try {
      const u = new URL(url)
      return u.pathname + u.search + u.hash
    } catch {
      return String(url)
    }
  }

  function treeRow(id, name, kind, depth) {
    const li = document.createElement('li')
    li.setAttribute('role', 'treeitem')
    const row = document.createElement('div')
    row.className = 'row' + (id === selected ? ' selected' : '')
    row.style.paddingLeft = `${10 + depth * 14}px`
    row.tabIndex = 0
    const nameEl = document.createElement('span')
    nameEl.className = 'name'
    nameEl.textContent = kind === null && typeof id === 'number' ? `<${name}>` : name
    row.append(nameEl)
    if (kind) {
      const k = document.createElement('span')
      k.className = 'kind'
      k.textContent = kind
      row.append(k)
    }
    row.addEventListener('click', () => select(id))
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') select(id)
    })
    if (typeof id === 'number') {
      row.addEventListener('mouseenter', () => hookCall('highlight', id))
      row.addEventListener('mouseleave', () => hookCall('highlight', null))
    }
    li.append(row)
    return li
  }

  function noneRow(text) {
    const li = document.createElement('li')
    li.className = 'none'
    li.textContent = text
    return li
  }

  async function select(id) {
    selected = id
    editing = null
    renderTree()
    await renderDetails()
  }

  // ------------------------------------------------------------- details

  async function renderDetails() {
    // Don't yank an editor out from under the user.
    if (editing !== null && els.details.contains(document.activeElement)) return
    if (selected === SNAPSHOT) return renderSnapshot()
    const { result } = await hookCall('inspect', selected)
    if (!result) {
      els.details.replaceChildren(para('This instance is gone (it unmounted). Pick another.', 'empty'))
      return
    }
    const header = document.createElement('header')
    const h1 = document.createElement('h1')
    h1.textContent = result.name
    const badge = document.createElement('span')
    badge.className = 'badge'
    badge.textContent = result.kind
    header.append(h1, badge)

    const parts = [header]
    parts.push(...fieldSection('State', result.state))
    if (result.props.length) parts.push(...fieldSection('Props', result.props))
    if (result.computed.length) parts.push(...fieldSection('Computed', result.computed))
    if (result.actions.length) parts.push(...actionSection(result.actions))
    els.details.replaceChildren(...parts)
  }

  function fieldSection(title, fields) {
    const h2 = document.createElement('h2')
    h2.textContent = title
    const ul = document.createElement('ul')
    ul.className = 'fields'
    if (!fields.length) ul.append(para('none', 'empty'))
    for (const f of fields) ul.append(fieldRow(f))
    return [h2, ul]
  }

  function fieldRow(f) {
    const li = document.createElement('li')
    const head = document.createElement('div')
    head.className = 'field-head'
    const key = document.createElement('span')
    key.className = 'key'
    key.textContent = `${f.key}:`
    const value = document.createElement('span')
    value.className = 'value'
    value.append(renderValue(f.preview))
    head.append(key, value)
    if (f.editable) {
      const edit = document.createElement('button')
      edit.className = 'edit'
      edit.type = 'button'
      edit.textContent = 'edit'
      edit.addEventListener('click', () => openEditor(li, f))
      head.append(edit)
    }
    li.append(head)
    return li
  }

  function openEditor(li, f) {
    editing = f.key
    const box = document.createElement('div')
    box.className = 'editor'
    const area = document.createElement('textarea')
    area.value = f.json ?? ''
    area.spellcheck = false
    area.setAttribute('aria-label', `New JSON value for ${f.key}`)
    const actions = document.createElement('div')
    actions.className = 'actions'
    const save = document.createElement('button')
    save.className = 'primary'
    save.type = 'button'
    save.textContent = 'Save'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel'
    const err = document.createElement('span')
    err.className = 'error'
    actions.append(save, cancel, err)
    box.append(area, actions)
    li.append(box)
    area.focus()

    const close = () => {
      editing = null
      box.remove()
      renderDetails()
    }
    save.addEventListener('click', async () => {
      const { result, error } = await hookCall('set', selected, f.key, area.value)
      if (error || !result?.ok) {
        err.textContent = error ?? result?.error ?? 'Could not set the value'
        return
      }
      close()
    })
    cancel.addEventListener('click', close)
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save.click()
      if (e.key === 'Escape') cancel.click()
    })
  }

  function actionSection(actions) {
    const h2 = document.createElement('h2')
    h2.textContent = 'Actions'
    const ul = document.createElement('ul')
    ul.className = 'fields'
    for (const name of actions) {
      const li = document.createElement('li')
      li.className = 'action-row'
      const key = document.createElement('span')
      key.className = 'key'
      key.textContent = `${name}(`
      const args = document.createElement('input')
      args.placeholder = 'args as JSON, e.g. 1, "a"'
      args.setAttribute('aria-label', `Arguments for ${name}`)
      const close = document.createElement('span')
      close.className = 'key'
      close.textContent = ')'
      const run = document.createElement('button')
      run.type = 'button'
      run.textContent = 'Run'
      const out = document.createElement('span')
      out.className = 'result'
      run.addEventListener('click', async () => {
        const { result, error } = await hookCall('call', selected, name, args.value)
        out.className = error || !result?.ok ? 'error' : 'result'
        out.replaceChildren()
        if (error || !result?.ok) out.textContent = error ?? result?.error
        else if (typeof result.result === 'string') out.textContent = result.result
        else out.append('→ ', renderValue(result.result))
      })
      args.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') run.click()
      })
      li.append(key, args, close, run, out)
      ul.append(li)
    }
    return [h2, ul]
  }

  // A route snapshot (hook.routeSnapshot()): the URL, route and the page's
  // state as JSON. Copy keeps it; Restore goes back to it, also after a
  // reload or with a snapshot pasted from someone else.
  let snapshotText = null
  async function renderSnapshot() {
    const area = els.details.querySelector('textarea.snapshot-json')
    if (area && document.activeElement === area) return
    if (snapshotText === null) {
      const { result } = await hookCall('routeSnapshot')
      snapshotText = result ? JSON.stringify(result, null, 2) : ''
    }
    const header = document.createElement('header')
    const h1 = document.createElement('h1')
    h1.textContent = 'Route snapshot'
    header.append(h1)
    const text = document.createElement('textarea')
    text.className = 'snapshot-json'
    text.spellcheck = false
    text.setAttribute('aria-label', 'Snapshot JSON')
    text.value = snapshotText
    text.addEventListener('input', () => (snapshotText = text.value))
    const out = para('', 'snapshot-out')
    out.setAttribute('aria-live', 'polite')
    const button = (label, onClick) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = label
      b.addEventListener('click', onClick)
      return b
    }
    const actions = document.createElement('div')
    actions.className = 'snapshot-actions'
    actions.append(
      button('Take again', async () => {
        snapshotText = null
        await renderSnapshot()
      }),
      button('Copy', () => {
        text.select()
        // The panel can't always use navigator.clipboard.
        const ok = document.execCommand('copy')
        out.textContent = ok ? 'Copied.' : 'Select the text and copy it.'
      }),
      button('Restore', async () => {
        let parsed
        try {
          parsed = JSON.parse(text.value)
        } catch (e) {
          out.textContent = `Not valid JSON: ${e.message}`
          return
        }
        const { result, error } = await hookCall('restore', parsed)
        out.textContent = error ? error : result && result.ok ? `Restoring ${parsed.url}…` : (result && result.error) || 'The page has no hook.'
      }),
    )
    els.details.replaceChildren(header, text, actions, out)
  }

  function para(text, cls) {
    const p = document.createElement('p')
    if (cls) p.className = cls
    p.textContent = text
    return p
  }

  // Renders a hook preview ({ t, v, n, items, entries }) as DOM.
  function renderValue(p) {
    const span = (cls, text) => {
      const s = document.createElement('span')
      s.className = cls
      s.textContent = text
      return s
    }
    switch (p?.t) {
      case 'string': return span('s', JSON.stringify(p.v))
      case 'number': case 'bigint': return span('n', String(p.v) + (p.t === 'bigint' ? 'n' : ''))
      case 'boolean': case 'null': case 'undefined': return span('k', p.t === 'boolean' ? String(p.v) : p.t)
      case 'date': return span('s', `Date(${p.v})`)
      case 'function': return span('m', `ƒ ${p.v}()`)
      case 'node': return span('m', `<${p.v}>`)
      case 'promise': return span('m', 'Promise')
      case 'symbol': return span('m', p.v)
      case 'array': case 'set': case 'map': case 'object': {
        const label = p.t === 'object' ? `{…} ${p.n} key${p.n === 1 ? '' : 's'}` : `${p.t === 'array' ? 'Array' : p.t === 'set' ? 'Set' : 'Map'}(${p.n})`
        if (p.more) return span('m', label)
        if (!p.n) return span('m', p.t === 'object' ? '{}' : p.t === 'array' ? '[]' : label)
        const details = document.createElement('details')
        const summary = document.createElement('summary')
        summary.append(span('m', label))
        const list = document.createElement('ul')
        list.className = 'children'
        const rows = p.items ? p.items.map((v, i) => [p.t === 'set' ? '•' : String(i), v]) : p.entries
        for (const [k, v] of rows) {
          const li = document.createElement('li')
          li.append(span('key', `${k}: `), renderValue(v))
          list.append(li)
        }
        if (p.n > rows.length) list.append(span('m', `… ${p.n - rows.length} more`))
        details.append(summary, list)
        return details
      }
      default: return span('m', '?')
    }
  }

  // ------------------------------------------------------------- startup

  els.filter.addEventListener('input', () => snapshot && renderTree())
  els.routeSnapshot.addEventListener('click', () => {
    snapshotText = null
    select(SNAPSHOT)
  })
  els.routeReplay.addEventListener('click', async () => {
    const { result, error } = await hookCall('replay', null, 300)
    if (error || !result || !result.ok) els.routeReplayStatus.textContent = error || (result && result.error) || 'The page has no hook.'
  })
  els.refresh.addEventListener('click', () => {
    lastVersion = -2
    refresh()
  })
  api.devtools.network?.onNavigated?.addListener(() => {
    selected = null
    lastVersion = -2
    els.details.replaceChildren(para('Select a component or capability to see its state.', 'empty'))
  })
  poll()
})()
