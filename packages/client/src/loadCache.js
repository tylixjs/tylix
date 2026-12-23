import { resultFromResponse } from './createApi.js'

// The results a server render has, by URL. The Tylix host may start loads
// before the page asks for them (load.started() and load.peek(), in
// @tylix/cli's serverRender.js): their results wait here, so the first
// render finds them. One the page never asks for never becomes part of the
// cache, or of the data sent to the browser.
class LoadCache extends Map {
  #load
  #early = new Map()

  constructor(load) {
    super()
    this.#load = load
  }

  async wait() {
    await Promise.all(
      (this.#load?.started?.() ?? []).map(async (url) => {
        try {
          const { status, data } = await this.#load.peek(url)
          this.#early.set(url, resultFromResponse(status, data))
        } catch {
          // The page loads it itself, and sees the error, if it needs it.
        }
      }),
    )
    return this
  }

  has(url) {
    if (super.has(url)) return true
    if (!this.#early.has(url)) return false
    super.set(url, this.#early.get(url))
    this.#early.delete(url)
    // Tells the host that the page did ask for it.
    this.#load(url).catch(() => {})
    return true
  }

  get(url) {
    return this.has(url) ? super.get(url) : undefined
  }
}

export function createLoadCache(load) {
  return new LoadCache(load).wait()
}
