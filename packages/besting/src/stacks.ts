/**
 * First-Class Stacks Full-Stack Testing Suite (`besting/stacks`)
 *
 * Provides isolated `stacks.boot()` (`STACKS_HOME` + disposable SQLite DB),
 * in-process feature testing (`stacks.app()`), multi-subsystem `stacks.fake()`,
 * Action testing, WebSocket/realtime channel assertions, cron scheduler tests,
 * Buddy CLI testing, and live HTTP + headless Chrome E2E servers.
 */
import type { Subprocess } from 'bun'
import type { ApiTarget, HttpFakeHandle, HttpTestClient } from './api'
import type { AuthUser } from './auth'
import type { BrowserOptions, Page } from './browser'
import type { FakeCache } from './cache'
import type { CommandTestBuilder } from './command'
import type { TestDatabase } from './database'
import type { EventBusFake } from './event'
import type { FakeMailer, FakeNotifications, FakeQueue, FakeStorageDisk } from './fakes'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { http } from './api'
import { browse } from './browser'
import { cache } from './cache'
import { command } from './command'
import { db } from './database'
import { events } from './event'
import { mail, notifications, queue, storage } from './fakes'
import { allocatePort, sleep, terminateSubprocess } from './process'
import { clock } from './time'

export { CompiledStxScreen, stx, type StxCompileOptions } from './stx'

export interface StacksServeOptions {
  command?: string[]
  fetch?: (request: Request) => Response | Promise<Response>
  cwd?: string
  env?: Record<string, string | undefined>
  healthPath?: string
  port?: number
  timeout?: number
}

export interface StacksBootOptions {
  isolateHome?: boolean
  disposableDb?: boolean
  env?: Record<string, string | undefined>
}

export interface StacksBootHandle extends Disposable, AsyncDisposable {
  readonly stacksHome: string | null
  readonly db: TestDatabase | null
  cleanup: () => void
}

export type StacksFakeKind = 'mail' | 'queue' | 'events' | 'notifications' | 'storage' | 'cache' | 'http'

export interface StacksFakeBundle extends Disposable {
  mail?: FakeMailer
  queue?: FakeQueue
  events?: EventBusFake
  notifications?: FakeNotifications
  storage?: FakeStorageDisk
  cache?: FakeCache
  http?: HttpFakeHandle
  restore: () => void
}

// =============================================================================
// Live Stacks Server Handle (`StacksApp`)
// =============================================================================

export class StacksApp implements AsyncDisposable {
  readonly url: string
  readonly port: number
  private proc: Subprocess | null
  private inlineServer: ReturnType<typeof Bun.serve> | null
  private stdoutBuf = ''
  private stderrBuf = ''

  constructor(options: {
    url: string
    port: number
    proc: Subprocess | null
    inlineServer: ReturnType<typeof Bun.serve> | null
  }) {
    this.url = options.url
    this.port = options.port
    this.proc = options.proc
    this.inlineServer = options.inlineServer

    if (options.proc?.stdout && typeof options.proc.stdout !== 'number') {
      void new Response(options.proc.stdout).text().then((t) => {
        this.stdoutBuf += t
      }).catch(() => {})
    }
    if (options.proc?.stderr && typeof options.proc.stderr !== 'number') {
      void new Response(options.proc.stderr).text().then((t) => {
        this.stderrBuf += t
      }).catch(() => {})
    }
  }

  logs(): { stdout: string, stderr: string } {
    return { stdout: this.stdoutBuf, stderr: this.stderrBuf }
  }

  resolveUrl(pathname: string): string {
    if (/^https?:\/\//i.test(pathname))
      return pathname
    return `${this.url}${pathname.startsWith('/') ? pathname : `/${pathname}`}`
  }

  http(): HttpTestClient {
    return http(this.url)
  }

  session(): HttpTestClient {
    return http.session(this.url)
  }

  async get(pathname: string, init?: RequestInit): Promise<Response> {
    return fetch(this.resolveUrl(pathname), { method: 'GET', ...init })
  }

  async post(pathname: string, body?: unknown, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers)
    if (body !== undefined && !headers.has('Content-Type'))
      headers.set('Content-Type', 'application/json')
    return fetch(this.resolveUrl(pathname), {
      method: 'POST',
      ...init,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    })
  }

  async json<T = any>(pathname: string, init?: RequestInit): Promise<{ status: number, body: T, response: Response }> {
    const response = await fetch(this.resolveUrl(pathname), {
      ...init,
      headers: { Accept: 'application/json', ...(init?.headers ?? {}) },
    })
    const body = await response.json().catch(() => null) as T
    return { status: response.status, body, response }
  }

  async assertOk(pathname: string): Promise<this> {
    const res = await this.get(pathname)
    if (!res.ok)
      throw new Error(`Expected GET ${pathname} to succeed (2xx), got HTTP ${res.status}.`)
    return this
  }

  async assertStatus(pathname: string, status: number): Promise<this> {
    const res = await this.get(pathname)
    if (res.status !== status)
      throw new Error(`Expected GET ${pathname} to return HTTP ${status}, got ${res.status}.`)
    return this
  }

  async assertText(pathname: string, expectedSubstring: string): Promise<this> {
    const res = await this.get(pathname)
    const text = await res.text()
    if (!text.includes(expectedSubstring))
      throw new Error(`Expected GET ${pathname} response to include "${expectedSubstring}".`)
    return this
  }

  async browse(
    callback: (page: Page, appUrl: string) => Promise<void>,
    options?: BrowserOptions,
  ): Promise<void> {
    await browse(async (page) => {
      await callback(page, this.url)
    }, options)
  }

  async ws(pathname: string = '/ws'): Promise<StacksWsClient> {
    const wsUrl = this.resolveUrl(pathname).replace(/^http/i, 'ws')
    return connectWs(wsUrl)
  }

  async close(): Promise<void> {
    if (this.inlineServer) {
      this.inlineServer.stop(true)
      this.inlineServer = null
    }
    if (this.proc) {
      await terminateSubprocess(this.proc, 1500)
      this.proc = null
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

// =============================================================================
// Stacks WebSocket / Realtime Client
// =============================================================================

export class StacksWsClient implements AsyncDisposable {
  private readonly socket: WebSocket
  private readonly received: unknown[] = []
  private readonly waiters: Array<(msg: unknown) => void> = []

  constructor(socket: WebSocket) {
    this.socket = socket
    this.socket.onmessage = (evt) => {
      let parsed: unknown = evt.data
      if (typeof evt.data === 'string') {
        try {
          parsed = JSON.parse(evt.data)
        }
        catch {}
      }
      this.received.push(parsed)
      for (const w of [...this.waiters])
        w(parsed)
    }
  }

  send(payload: unknown): this {
    this.socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload))
    return this
  }

  subscribe(channel: string): this {
    return this.send({ event: 'subscribe', channel })
  }

  messages(): unknown[] {
    return [...this.received]
  }

  async waitForMessage(
    predicate: (msg: any) => boolean = () => true,
    timeoutMs: number = 5000,
  ): Promise<any> {
    const existing = this.received.find(predicate)
    if (existing !== undefined)
      return existing

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg)
        if (idx >= 0)
          this.waiters.splice(idx, 1)
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for matching WebSocket message.`))
      }, timeoutMs)

      const onMsg = (msg: unknown): void => {
        if (predicate(msg)) {
          clearTimeout(timer)
          const idx = this.waiters.indexOf(onMsg)
          if (idx >= 0)
            this.waiters.splice(idx, 1)
          resolve(msg)
        }
      }
      this.waiters.push(onMsg)
    })
  }

  async assertReceives(
    eventOrPredicate: string | ((msg: any) => boolean),
    predicate?: (msg: any) => boolean,
    timeoutMs: number = 5000,
  ): Promise<any> {
    const matcher = typeof eventOrPredicate === 'string'
      ? (msg: any) => msg && typeof msg === 'object' && msg.event === eventOrPredicate && (!predicate || predicate(msg))
      : eventOrPredicate
    return this.waitForMessage(matcher, timeoutMs)
  }

  async close(): Promise<void> {
    try {
      this.socket.close()
    }
    catch {}
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

async function connectWs(wsUrl: string, timeoutMs: number = 5000): Promise<StacksWsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => reject(new Error(`Timed out connecting to WebSocket ${wsUrl}`)), timeoutMs)
    ws.onopen = () => {
      clearTimeout(timer)
      resolve(new StacksWsClient(ws))
    }
    ws.onerror = (err) => {
      clearTimeout(timer)
      reject(new Error(`WebSocket connection failed (${wsUrl}): ${String(err)}`))
    }
  })
}

// =============================================================================
// Stacks Action Tester
// =============================================================================

export interface StacksActionContext {
  user: AuthUser | null
  input: Record<string, unknown>
}

export class StacksActionTester<Result = unknown> {
  private readonly fn: (ctx: StacksActionContext) => Result | Promise<Result>
  private currentUser: AuthUser | null = null
  private payload: Record<string, unknown> = {}

  constructor(fn: (ctx: StacksActionContext) => Result | Promise<Result>) {
    this.fn = fn
  }

  as(user: AuthUser): this {
    this.currentUser = user
    return this
  }

  with(input: Record<string, unknown>): this {
    this.payload = { ...this.payload, ...input }
    return this
  }

  async run(): Promise<Result> {
    return await this.fn({ user: this.currentUser, input: this.payload })
  }

  async assertSucceeded(check?: (result: Result) => void): Promise<Result> {
    const res = await this.run()
    if (check)
      check(res)
    return res
  }

  async assertFailed(expectedMessage?: string | RegExp): Promise<Error> {
    try {
      await this.run()
    }
    catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      if (expectedMessage !== undefined) {
        const ok = expectedMessage instanceof RegExp
          ? expectedMessage.test(error.message)
          : error.message.includes(expectedMessage)
        if (!ok)
          throw new Error(`Expected Stacks action error "${error.message}" to match ${String(expectedMessage)}.`)
      }
      return error
    }
    throw new Error('Expected Stacks action to fail, but it succeeded.')
  }
}

// =============================================================================
// Stacks Cron Scheduler Testing Harness
// =============================================================================

interface ScheduledTask {
  name: string
  cron: string
  handler?: () => void | Promise<void>
}

function cronFieldMatches(field: string, value: number): boolean {
  if (field === '*')
    return true
  if (field.startsWith('*/')) {
    const step = Number.parseInt(field.slice(2), 10)
    return step > 0 && value % step === 0
  }
  return field.split(',').some((part) => {
    if (part.includes('-')) {
      const [lo, hi] = part.split('-').map(n => Number.parseInt(n, 10))
      return value >= lo && value <= hi
    }
    return Number.parseInt(part, 10) === value
  })
}

export function cronMatchesDate(cronExpr: string, date: Date): boolean {
  const parts = cronExpr.trim().split(/\s+/)
  if (parts.length !== 5)
    throw new Error(`Expected 5-field cron expression, got "${cronExpr}".`)
  const [min, hour, dom, month, dow] = parts
  return cronFieldMatches(min, date.getUTCMinutes())
    && cronFieldMatches(hour, date.getUTCHours())
    && cronFieldMatches(dom, date.getUTCDate())
    && cronFieldMatches(month, date.getUTCMonth() + 1)
    && cronFieldMatches(dow, date.getUTCDay())
}

export class StacksSchedulerTester {
  private readonly tasks: ScheduledTask[] = []

  register(name: string, cron: string, handler?: () => void | Promise<void>): this {
    this.tasks.push({ name, cron, handler })
    return this
  }

  clear(): this {
    this.tasks.length = 0
    return this
  }

  at(timeOrClock: string | Date): {
    due: () => string[]
    assertRuns: (taskName: string) => ReturnType<StacksSchedulerTester['at']>
    assertDoesNotRun: (taskName: string) => ReturnType<StacksSchedulerTester['at']>
  } {
    const targetDate = timeOrClock instanceof Date
      ? timeOrClock
      : /^\d{2}:\d{2}$/.test(timeOrClock)
        ? new Date(`2026-06-01T${timeOrClock}:00Z`)
        : new Date(timeOrClock)

    const dueNames = (): string[] => this.tasks.filter(t => cronMatchesDate(t.cron, targetDate)).map(t => t.name)

    const api = {
      due: dueNames,
      assertRuns(taskName: string) {
        if (!dueNames().includes(taskName))
          throw new Error(`Expected scheduled task "${taskName}" to run at ${targetDate.toISOString()}. Due: [${dueNames().join(', ')}]`)
        return api
      },
      assertDoesNotRun(taskName: string) {
        if (dueNames().includes(taskName))
          throw new Error(`Expected scheduled task "${taskName}" NOT to run at ${targetDate.toISOString()}.`)
        return api
      },
    }

    return api
  }
}

// =============================================================================
// Public `stacks` Testing Driver Facade (Explicit Interface for `isolatedDeclarations`)
// =============================================================================

export interface StacksDriver {
  boot: (options?: StacksBootOptions) => StacksBootHandle
  app: (target: ApiTarget) => HttpTestClient
  fake: (subsystems?: readonly StacksFakeKind[]) => StacksFakeBundle
  action: <R = unknown>(fn: (ctx: StacksActionContext) => R | Promise<R>) => StacksActionTester<R>
  ws: (url: string) => Promise<StacksWsClient>
  scheduler: StacksSchedulerTester
  buddy: (args: string | string[], options?: { cwd?: string, buddyPath?: string }) => CommandTestBuilder
  clock: typeof clock
  serve: (options: StacksServeOptions) => Promise<StacksApp>
  withServer: <T>(options: StacksServeOptions, fn: (app: StacksApp) => Promise<T>) => Promise<T>
}

export const stacks: StacksDriver = {
  boot(options: StacksBootOptions = {}): StacksBootHandle {
    const prevNodeEnv = process.env.NODE_ENV
    const prevAppEnv = process.env.APP_ENV
    const prevHome = process.env.STACKS_HOME
    const prevDbPath = process.env.STACKS_TEST_DATABASE_PATH

    process.env.NODE_ENV = 'test'
    process.env.APP_ENV = 'test'

    for (const [k, v] of Object.entries(options.env ?? {})) {
      if (v === undefined)
        delete process.env[k]
      else
        process.env[k] = v
    }

    let createdHome: string | null = null
    if (options.isolateHome !== false && !process.env.STACKS_HOME) {
      createdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stacks-home-'))
      process.env.STACKS_HOME = createdHome
    }

    let createdDb: TestDatabase | null = null
    if (options.disposableDb) {
      createdDb = db.disposable('stacks-test-db-')
      process.env.STACKS_TEST_DATABASE_PATH = createdDb.filePath
    }

    let cleaned = false
    const cleanup = (): void => {
      if (cleaned)
        return
      cleaned = true
      if (createdDb)
        createdDb.close()
      if (createdHome) {
        try {
          fs.rmSync(createdHome, { recursive: true, force: true })
        }
        catch {}
      }
      if (prevNodeEnv === undefined)
        delete process.env.NODE_ENV
      else
        process.env.NODE_ENV = prevNodeEnv
      if (prevAppEnv === undefined)
        delete process.env.APP_ENV
      else
        process.env.APP_ENV = prevAppEnv
      if (prevHome === undefined)
        delete process.env.STACKS_HOME
      else
        process.env.STACKS_HOME = prevHome
      if (prevDbPath === undefined)
        delete process.env.STACKS_TEST_DATABASE_PATH
      else
        process.env.STACKS_TEST_DATABASE_PATH = prevDbPath
    }

    return {
      stacksHome: createdHome ?? process.env.STACKS_HOME ?? null,
      db: createdDb,
      cleanup,
      [Symbol.dispose]: cleanup,
      async [Symbol.asyncDispose]() {
        cleanup()
      },
    }
  },

  app(target: ApiTarget): HttpTestClient {
    return http(target)
  },

  fake(subsystems: readonly StacksFakeKind[] = ['mail', 'queue', 'events', 'notifications', 'storage', 'cache']): StacksFakeBundle {
    const bundle: StacksFakeBundle = {
      restore() {
        bundle.mail?.clear()
        bundle.queue?.clear()
        bundle.events?.restore()
        bundle.notifications?.clear()
        bundle.storage?.clear()
        bundle.cache?.flush()
        bundle.http?.restore()
      },
      [Symbol.dispose]() {
        bundle.restore()
      },
    }

    for (const kind of subsystems) {
      if (kind === 'mail')
        bundle.mail = mail.fake()
      else if (kind === 'queue')
        bundle.queue = queue.fake()
      else if (kind === 'events')
        bundle.events = events.fake()
      else if (kind === 'notifications')
        bundle.notifications = notifications.fake()
      else if (kind === 'storage')
        bundle.storage = storage.fake()
      else if (kind === 'cache')
        bundle.cache = cache.fake()
      else if (kind === 'http')
        bundle.http = http.fake()
    }

    return bundle
  },

  action<R = unknown>(fn: (ctx: StacksActionContext) => R | Promise<R>): StacksActionTester<R> {
    return new StacksActionTester(fn)
  },

  ws: connectWs,

  scheduler: new StacksSchedulerTester(),

  buddy(args: string | string[], options: { cwd?: string, buddyPath?: string } = {}): CommandTestBuilder {
    const argList = Array.isArray(args) ? args : args.split(/\s+/).filter(Boolean)
    const bin = options.buddyPath ?? './buddy'
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stacks-buddy-home-'))
    const builder = command(bin, argList).withEnv({
      APP_ENV: 'test',
      STACKS_HOME: isolatedHome,
    })
    if (options.cwd)
      builder.in(options.cwd)
    return builder
  },

  clock,

  async serve(options: StacksServeOptions): Promise<StacksApp> {
    if (options.fetch) {
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: options.port ?? 0,
        fetch: options.fetch,
      })
      const port = server.port ?? options.port ?? 0
      return new StacksApp({
        url: `http://127.0.0.1:${port}`,
        port,
        proc: null,
        inlineServer: server,
      })
    }

    if (!options.command || options.command.length === 0)
      throw new Error('stacks.serve() requires either `fetch` or `command`.')

    const port = options.port ?? allocatePort()
    const url = `http://127.0.0.1:${port}`
    const proc = Bun.spawn(options.command, {
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        PORT: String(port),
        APP_URL: url,
        ...(options.env ?? {}),
      },
    })

    const healthPath = options.healthPath ?? '/health'
    const timeout = options.timeout ?? 15_000
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${url}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`)
        if (res.status > 0 && res.status < 500)
          return new StacksApp({ url, port, proc, inlineServer: null })
      }
      catch {}
      await sleep(80)
    }

    await terminateSubprocess(proc, 500)
    throw new Error(`Timed out after ${timeout}ms waiting for Stacks server on ${url}${healthPath}`)
  },

  async withServer<T>(options: StacksServeOptions, fn: (app: StacksApp) => Promise<T>): Promise<T> {
    await using app = await stacks.serve(options)
    return await fn(app)
  },
}
