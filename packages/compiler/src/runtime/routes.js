// The app's pages by route ID, for href() and route IDs in navigation:
//
//   href('posts.$id', { id: 7 })                     '/posts/7'
//   href('posts.index', {}, { page: 2 })              '/posts?page=2'
//   navigateTo('posts.$id', ...)  navigateTo({ to: 'posts.$id', params: { id }, search })
//   router.navigate({ to: 'posts.index', search: { page: 2 } })
//
// The table ([{ id, path, search }]) comes from the app file
// (__tylixRoutesSetup, renderSharedAssets' `routes`). A string that isn't
// a route ID in it is a URL, as before. A page's `search` section gives
// it typed `search` values from the query string (__tylixSearchOf), with
// the router's rules (@tylix/router's search.js, in the page's own script
// as __tylixSearch).

var __tylixRoutes = Object.create(null)

function __tylixRoutesSetup(list) {
  for (var i = 0; i < list.length; i++) __tylixRoutes[list[i].id] = list[i]
  // The devtools' route table.
  var hook = typeof __tylixHook === 'function' ? __tylixHook() : undefined
  if (hook && typeof hook.routes === 'function') {
    try {
      hook.routes(list.map(function (r) { return { id: r.id, path: r.path } }))
    } catch (err) {}
  }
}

function __tylixQueryString(query) {
  var search = new URLSearchParams()
  for (var key of Object.keys(query || {})) {
    var value = query[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (var item of value) if (item !== undefined && item !== null) search.append(key, String(item))
    } else search.append(key, String(value))
  }
  var text = search.toString()
  return text ? '?' + text : ''
}

function __tylixParseQuery(text) {
  var query = Object.create(null)
  if (typeof text !== 'string' || text === '' || text === '?') return query
  for (var [key, value] of new URLSearchParams(text.charAt(0) === '?' ? text.slice(1) : text)) {
    var had = query[key]
    if (had === undefined) query[key] = value
    else if (Array.isArray(had)) had.push(value)
    else query[key] = [had, value]
  }
  return query
}

// A route ID (or a path) with params and search -> the URL to go to.
// Throws for a route ID without the params its path needs.
function __tylixHref(to, params, search) {
  var route = typeof to === 'string' ? __tylixRoutes[to] : undefined
  var query = ''
  if (typeof search === 'string') query = search === '' || search.charAt(0) === '?' ? search : '?' + search
  else if (search && typeof search === 'object') {
    var rules = route && route.search
    query = __tylixQueryString(rules && typeof __tylixSearch !== 'undefined' ? __tylixSearch.serializeSearch(search, rules) : search)
  }
  if (!route) return String(to) + query
  var missing = []
  var path = route.path
    .split('/')
    .map(function (segment) {
      if (segment.charAt(0) !== ':') return segment
      var name = segment.slice(1)
      var value = params ? params[name] : undefined
      if (value === undefined || value === null || value === '') {
        missing.push(name)
        return ''
      }
      return encodeURIComponent(String(value))
    })
    .join('/')
  if (missing.length) throw new Error('href("' + to + '") needs ' + missing.map(function (m) { return '"' + m + '"' }).join(', '))
  // i18n.prefix: the page in the current locale (/fr/posts/7).
  if (typeof __tylixLocalizePath === 'function') path = __tylixLocalizePath(path)
  return path + query
}

// What navigateTo() and router.navigate() take: a URL, a route ID, or
// { to, params, search, hash } -> a URL.
function __tylixTarget(to) {
  if (to && typeof to === 'object') {
    var url = __tylixHref(to.to, to.params, to.search)
    return to.hash ? url + (String(to.hash).charAt(0) === '#' ? to.hash : '#' + to.hash) : url
  }
  return typeof to === 'string' && __tylixRoutes[to] ? __tylixHref(to) : to
}

// A property of window, not a declaration, so an app's own `href` still
// works; templates get it through __tylixExpose.
if (typeof window !== 'undefined' && !('href' in window)) window.href = __tylixHref

// A page's typed search values ({ values, errors }), read from the
// address each time it changes.
function __tylixSearchOf(instance, rules) {
  var text = typeof location !== 'undefined' ? location.search : ''
  var cached = instance.__searchCache
  if (cached && cached.text === text) return cached.result
  var result = __tylixSearch.parseSearch(__tylixParseQuery(text), rules)
  Object.defineProperty(instance, '__searchCache', { value: { text: text, result: result }, configurable: true, writable: true })
  return result
}

// setSearch({ page: 2 }): merges into the page's search values (null
// removes a key), leaves defaults out, and goes to the new address.
function __tylixSetSearch(instance, rules, next, options) {
  var current = __tylixSearchOf(instance, rules).values
  var merged = Object.assign({}, current, typeof next === 'function' ? next(current) : next)
  var url = location.pathname + __tylixQueryString(__tylixSearch.serializeSearch(merged, rules)) + location.hash
  return navigateTo(url, options || {})
}
