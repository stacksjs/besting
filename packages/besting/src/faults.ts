/**
 * Deterministic Chaos & Fault Injection (`besting/faults`)
 *
 * Inject latency, jitter, synthetic HTTP errors, and custom failures into
 * `fetch` or any boundary (`db`, `cache`, `queue`, etc.) with seeded PRNG
 * reproducibility and automatic `afterEach` cleanup.
 */
import { afterEach } from 'bun:test'
import { sleep } from './process'

export interface FaultContext {
  target: string
  url?: string
  method?: string
  input?: RequestInfo | URL
  init?: RequestInit
  metadata?: Record<string, unknown>
  attempt: number
}

export type FaultMatcher = string | RegExp | ((ctx: FaultContext) => boolean)

export interface FaultRuleOptions {
  id?: string
  target?: string
  match?: FaultMatcher
  latencyMs?: number
  jitterMs?: number
  errorRate?: number
  status?: number
  body?: string | Record<string, unknown>
  headers?: Record<string, string>
  error?: Error | string | ((ctx: FaultContext) => Error)
  times?: number
  seed?: number
}

export interface FaultHandle {
  readonly id: string
  hits: () => number
  failures: () => number
  remove: () => void
}

export interface FaultRuleSummary {
  id: string
  target: string
  hits: number
  failures: number
  remaining: number | null
}

export interface FluentFaultBuilder {
  delay: (ms: number, options?: { jitter?: number }) => FluentFaultBuilder
  failWith: (status: number, body?: string | Record<string, unknown>, headers?: Record<string, string>) => FluentFaultBuilder
  throwError: (error: Error | string | ((ctx: FaultContext) => Error)) => FluentFaultBuilder
  errorRate: (probability: number) => FluentFaultBuilder
  times: (count: number) => FluentFaultBuilder
  seed: (seed: number) => FluentFaultBuilder
  handle: () => FaultHandle
  remove: () => void
}

export interface FaultsController {
  inject: (options: FaultRuleOptions) => FaultHandle
  onFetch: (match?: FaultMatcher) => FluentFaultBuilder
  onTarget: (target: string, match?: FaultMatcher) => FluentFaultBuilder
  remove: (id: string) => boolean
  clear: () => void
  list: () => readonly FaultRuleSummary[]
  wrapFetch: (fetchFn?: typeof fetch) => typeof fetch
  installOnGlobalFetch: (options?: { autoRestore?: boolean }) => () => void
  restore: () => void
  maybeFail: (target: string, context?: Record<string, unknown>) => Promise<void>
}

interface InternalRule {
  id: string
  target: string
  match?: FaultMatcher
  latencyMs: number
  jitterMs: number
  errorRate: number
  status?: number
  body?: string | Record<string, unknown>
  headers?: Record<string, string>
  error?: Error | string | ((ctx: FaultContext) => Error)
  times?: number
  hits: number
  failures: number
  nextRandom: () => number
}

/** Deterministic 32-bit PRNG (Mulberry32) yielding values in [0, 1). */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function matchesRule(rule: InternalRule, ctx: FaultContext): boolean {
  if (rule.target !== ctx.target)
    return false
  if (rule.times !== undefined && rule.hits >= rule.times)
    return false
  if (!rule.match)
    return true
  if (typeof rule.match === 'function')
    return rule.match(ctx)
  const haystack = ctx.url ?? (typeof ctx.metadata?.key === 'string' ? ctx.metadata.key : JSON.stringify(ctx.metadata ?? ''))
  if (rule.match instanceof RegExp)
    return rule.match.test(haystack)
  if (rule.match.includes('*')) {
    const escaped = rule.match.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
    return new RegExp(`^${escaped}$`).test(haystack) || haystack.includes(rule.match.replaceAll('*', ''))
  }
  return haystack.includes(rule.match)
}

function buildError(err: Error | string | ((ctx: FaultContext) => Error), ctx: FaultContext): Error {
  if (typeof err === 'function')
    return err(ctx)
  if (err instanceof Error)
    return err
  return new Error(err)
}

export function createFaultsController(): FaultsController {
  const rules: InternalRule[] = []
  let seq = 0
  let originalFetch: typeof fetch | null = null

  const remove = (id: string): boolean => {
    const idx = rules.findIndex(r => r.id === id)
    if (idx === -1)
      return false
    rules.splice(idx, 1)
    return true
  }

  const inject = (options: FaultRuleOptions): FaultHandle => {
    const hasFailure = options.status !== undefined || options.error !== undefined
    const rule: InternalRule = {
      id: options.id ?? `fault-${++seq}`,
      target: options.target ?? 'fetch',
      match: options.match,
      latencyMs: options.latencyMs ?? 0,
      jitterMs: options.jitterMs ?? 0,
      errorRate: options.errorRate ?? (hasFailure ? 1 : 0),
      status: options.status,
      body: options.body,
      headers: options.headers,
      error: options.error,
      times: options.times,
      hits: 0,
      failures: 0,
      nextRandom: options.seed !== undefined ? createSeededRandom(options.seed) : Math.random,
    }
    rules.push(rule)
    return {
      id: rule.id,
      hits: () => rule.hits,
      failures: () => rule.failures,
      remove: () => { remove(rule.id) },
    }
  }

  const wrapFetch = (fetchFn: typeof fetch = globalThis.fetch): typeof fetch => {
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

      for (const rule of rules) {
        const ctx: FaultContext = { target: 'fetch', url, method, input, init, attempt: rule.hits + 1 }
        if (!matchesRule(rule, ctx))
          continue

        rule.hits++
        const delay = rule.latencyMs + (rule.jitterMs > 0 ? Math.round(rule.nextRandom() * rule.jitterMs) : 0)
        if (delay > 0)
          await sleep(delay)

        if (rule.errorRate > 0 && rule.nextRandom() < rule.errorRate) {
          rule.failures++
          if (rule.error !== undefined)
            throw buildError(rule.error, ctx)
          if (rule.status !== undefined) {
            const headers = new Headers(rule.headers)
            let body: string
            if (typeof rule.body === 'object' && rule.body !== null) {
              if (!headers.has('Content-Type'))
                headers.set('Content-Type', 'application/json')
              body = JSON.stringify(rule.body)
            }
            else {
              body = rule.body ?? `Synthetic fault HTTP ${rule.status}`
            }
            return new Response(body, { status: rule.status, headers })
          }
          throw new Error(`Injected fetch fault on ${method} ${url}`)
        }
      }

      return fetchFn(input, init)
    }) as typeof fetch
  }

  const restore = (): void => {
    rules.length = 0
    if (originalFetch) {
      globalThis.fetch = originalFetch
      originalFetch = null
    }
  }

  const installOnGlobalFetch = (options: { autoRestore?: boolean } = {}): (() => void) => {
    if (!originalFetch) {
      originalFetch = globalThis.fetch
      globalThis.fetch = wrapFetch(originalFetch)
    }
    if (options.autoRestore !== false) {
      try {
        afterEach(() => restore())
      }
      catch {}
    }
    return restore
  }

  const maybeFail = async (target: string, metadata?: Record<string, unknown>): Promise<void> => {
    for (const rule of rules) {
      const ctx: FaultContext = { target, metadata, attempt: rule.hits + 1 }
      if (!matchesRule(rule, ctx))
        continue

      rule.hits++
      const delay = rule.latencyMs + (rule.jitterMs > 0 ? Math.round(rule.nextRandom() * rule.jitterMs) : 0)
      if (delay > 0)
        await sleep(delay)

      if (rule.errorRate > 0 && rule.nextRandom() < rule.errorRate) {
        rule.failures++
        throw rule.error !== undefined ? buildError(rule.error, ctx) : new Error(`Injected fault on target "${target}"`)
      }
    }
  }

  const createFluent = (target: string, match?: FaultMatcher): FluentFaultBuilder => {
    if (target === 'fetch' && !originalFetch)
      installOnGlobalFetch()

    const rule: InternalRule = {
      id: `fault-${++seq}`,
      target,
      match,
      latencyMs: 0,
      jitterMs: 0,
      errorRate: 0,
      hits: 0,
      failures: 0,
      nextRandom: Math.random,
    }
    rules.push(rule)

    const handleObj: FaultHandle = {
      id: rule.id,
      hits: () => rule.hits,
      failures: () => rule.failures,
      remove: () => { remove(rule.id) },
    }

    const builder: FluentFaultBuilder = {
      delay: (ms: number, opts?: { jitter?: number }) => {
        rule.latencyMs = ms
        rule.jitterMs = opts?.jitter ?? 0
        return builder
      },
      failWith: (status: number, body?: string | Record<string, unknown>, headers?: Record<string, string>) => {
        rule.status = status
        rule.body = body
        rule.headers = headers
        if (rule.errorRate === 0)
          rule.errorRate = 1
        return builder
      },
      throwError: (error: Error | string | ((ctx: FaultContext) => Error)) => {
        rule.error = error
        if (rule.errorRate === 0)
          rule.errorRate = 1
        return builder
      },
      errorRate: (probability: number) => {
        rule.errorRate = Math.max(0, Math.min(1, probability))
        return builder
      },
      times: (count: number) => {
        rule.times = count
        return builder
      },
      seed: (s: number) => {
        rule.nextRandom = createSeededRandom(s)
        return builder
      },
      handle: () => handleObj,
      remove: () => { remove(rule.id) },
    }

    return builder
  }

  return {
    inject,
    onFetch: (match?: FaultMatcher) => createFluent('fetch', match),
    onTarget: (target: string, match?: FaultMatcher) => createFluent(target, match),
    remove,
    clear: () => { rules.length = 0 },
    list: () => rules.map(r => ({
      id: r.id,
      target: r.target,
      hits: r.hits,
      failures: r.failures,
      remaining: r.times === undefined ? null : Math.max(0, r.times - r.hits),
    })),
    wrapFetch,
    installOnGlobalFetch,
    restore,
    maybeFail,
  }
}

export const faults: FaultsController = createFaultsController()
