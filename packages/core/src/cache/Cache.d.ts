export declare const cache: {
  set<T>(key: string, value: T, ttlSeconds?: number | null): Promise<T>
  get<T = unknown>(key: string): Promise<T | null>
  has(key: string): Promise<boolean>
  forget(key: string): Promise<boolean>
  clear(prefix?: string | null): Promise<number>
  /**
   * The cached value, or compute() it, cache it for ttlSeconds and return
   * it. One process computes a missing value at a time; the others
   * (workers and servers sharing the store) wait for its result.
   * `stale`: seconds the value is still answered after ttlSeconds while it
   * is computed again in the background (stale-while-revalidate).
   */
  remember<T>(key: string, ttlSeconds: number | null, compute: () => T | Promise<T>, options?: { stale?: number }): Promise<T>
}
