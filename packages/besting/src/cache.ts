/**
 * Cache Testing Utilities (`besting/cache`)
 *
 * In-memory fake cache with TTL synced to `Date.now()` / `clock.travel()`,
 * hit/miss telemetry, and fluent assertions.
 */
import { afterEach } from 'bun:test'

interface CacheEntry {
  value: unknown
  expiresAt: number | null
}

export class FakeCache implements Disposable {
  private readonly store = new Map<string, CacheEntry>()
  private hitCount = 0
  private missCount = 0
  private readonly hitKeys: string[] = []
  private readonly missKeys: string[] = []

  set<T>(key: string, value: T, ttlSeconds?: number): this {
    const expiresAt = ttlSeconds !== undefined ? Date.now() + ttlSeconds * 1000 : null
    this.store.set(key, { value, expiresAt })
    return this
  }

  put<T>(key: string, value: T, ttlSeconds?: number): this {
    return this.set(key, value, ttlSeconds)
  }

  private readRaw(key: string): { found: boolean, value: unknown } {
    const entry = this.store.get(key)
    if (!entry)
      return { found: false, value: undefined }
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key)
      return { found: false, value: undefined }
    }
    return { found: true, value: entry.value }
  }

  get<T = unknown>(key: string, defaultValue?: T): T | undefined {
    const { found, value } = this.readRaw(key)
    if (found) {
      this.hitCount++
      this.hitKeys.push(key)
      return value as T
    }
    this.missCount++
    this.missKeys.push(key)
    return defaultValue
  }

  async remember<T>(key: string, ttlSeconds: number, factory: () => T | Promise<T>): Promise<T> {
    const { found, value } = this.readRaw(key)
    if (found) {
      this.hitCount++
      this.hitKeys.push(key)
      return value as T
    }
    this.missCount++
    this.missKeys.push(key)
    const computed = await factory()
    this.set(key, computed, ttlSeconds)
    return computed
  }

  has(key: string): boolean {
    return this.readRaw(key).found
  }

  forget(key: string): boolean {
    return this.store.delete(key)
  }

  delete(key: string): boolean {
    return this.forget(key)
  }

  flush(): this {
    this.store.clear()
    return this
  }

  resetStats(): this {
    this.hitCount = 0
    this.missCount = 0
    this.hitKeys.length = 0
    this.missKeys.length = 0
    return this
  }

  hits(): number {
    return this.hitCount
  }

  misses(): number {
    return this.missCount
  }

  hitRate(): number {
    const total = this.hitCount + this.missCount
    return total === 0 ? 0 : this.hitCount / total
  }

  // --- Readable Assertions ---

  assertHas(key: string): this {
    if (!this.has(key))
      throw new Error(`Expected cache to contain key "${key}", but it was missing or expired.`)
    return this
  }

  assertMissing(key: string): this {
    if (this.has(key))
      throw new Error(`Expected cache not to contain key "${key}".`)
    return this
  }

  assertValue(key: string, expected: unknown): this {
    const { found, value } = this.readRaw(key)
    if (!found)
      throw new Error(`Expected cache key "${key}" to exist.`)
    if (JSON.stringify(value) !== JSON.stringify(expected))
      throw new Error(`Expected cache key "${key}" to equal ${JSON.stringify(expected)}, got ${JSON.stringify(value)}.`)
    return this
  }

  assertHit(key: string): this {
    if (!this.hitKeys.includes(key))
      throw new Error(`Expected cache key "${key}" to have been hit.`)
    return this
  }

  assertMissed(key: string): this {
    if (!this.missKeys.includes(key))
      throw new Error(`Expected cache key "${key}" to have been missed.`)
    return this
  }

  assertHitCount(expected: number): this {
    if (this.hitCount !== expected)
      throw new Error(`Expected cache hit count ${expected}, got ${this.hitCount}.`)
    return this
  }

  assertMissCount(expected: number): this {
    if (this.missCount !== expected)
      throw new Error(`Expected cache miss count ${expected}, got ${this.missCount}.`)
    return this
  }

  assertHitRateAbove(minRate: number): this {
    const rate = this.hitRate()
    if (rate < minRate)
      throw new Error(`Expected cache hit rate >= ${minRate}, got ${rate.toFixed(3)}.`)
    return this
  }

  [Symbol.dispose](): void {
    this.flush()
    this.resetStats()
  }
}

let activeFakeCache: FakeCache | null = null

export interface CacheHelper {
  fake: () => FakeCache
  current: () => FakeCache
  restore: () => void
}

export const cache: CacheHelper = {
  fake(): FakeCache {
    activeFakeCache = new FakeCache()
    return activeFakeCache
  },
  current(): FakeCache {
    activeFakeCache ??= new FakeCache()
    return activeFakeCache
  },
  restore(): void {
    activeFakeCache = null
  },
}

try {
  afterEach(() => {
    activeFakeCache = null
  })
}
catch {}
