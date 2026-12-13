/**
 * Stacks & STX Application E2E Testing Module
 *
 * Ergonomic helpers to boot local Stacks/STX HTTP servers on ephemeral ports,
 * assert HTTP/JSON endpoints, drive them with Besting's CDP browser, and verify
 * STX native screen compilation in one readable API.
 */
import type { Subprocess } from 'bun'
import type { BrowserOptions, Page } from './browser'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { browse } from './browser'

export interface StacksServeOptions {
  /** Command to start the app/server (e.g. `['bun', 'scripts/serve.ts']`). Receives `PORT` env var. */
  command?: string[]
  /** Optional inline Bun.serve handler for fast in-process Stacks/STX E2E harnesses. */
  fetch?: (request: Request) => Response | Promise<Response>
  /** Working directory for spawned server commands. */
  cwd?: string
  /** Extra environment variables passed to the server process. */
  env?: Record<string, string | undefined>
  /** Health-check path polled until it responds (default: '/health'). */
  healthPath?: string
  /** Explicit port (defaults to an ephemeral free port). */
  port?: number
  /** Startup timeout in milliseconds (default: 15000). */
  timeout?: number
}

export interface StxCompileOptions {
  /** Directory containing shared `.stx` components. */
  componentsDir?: string
  /** Target native platform (`'macos' | 'ios' | 'android'`). */
  platform?: 'macos' | 'ios' | 'android'
  /** Optional explicit module specifier or path for `@stacksjs/stx/native`. */
  compilerModule?: string
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function allocatePort(): number {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = probe.port ?? 3456
  probe.stop(true)
  return port
}

/**
 * Running Stacks / STX web application server handle with fluent HTTP + real browser helpers.
 */
export class StacksApp {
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

  /** Open a real headless Chrome browser page against this Stacks app with automatic cleanup. */
  async browse(
    callback: (page: Page, appUrl: string) => Promise<void>,
    options?: BrowserOptions,
  ): Promise<void> {
    await browse(async (page) => {
      await callback(page, this.url)
    }, options)
  }

  async close(): Promise<void> {
    if (this.inlineServer) {
      this.inlineServer.stop(true)
      this.inlineServer = null
    }
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM')
        const exited = await Promise.race([
          this.proc.exited.then(() => true),
          sleep(2000).then(() => false),
        ])
        if (!exited)
          this.proc.kill('SIGKILL')
      }
      catch {}
      this.proc = null
    }
  }
}

export class CompiledStxScreen {
  readonly filePath: string
  readonly document: unknown
  readonly diagnostics: Array<{ level?: string, message?: string, file?: string }>
  private readonly serialized: string

  constructor(filePath: string, compiled: { document?: unknown, diagnostics?: Array<{ level?: string, message?: string, file?: string }> }) {
    this.filePath = filePath
    this.document = compiled.document
    this.diagnostics = compiled.diagnostics ?? []
    this.serialized = JSON.stringify(compiled.document ?? {})
  }

  assertNoErrors(): this {
    const errors = this.diagnostics.filter(d => d.level === 'error')
    if (errors.length > 0)
      throw new Error(`STX native compile errors in ${this.filePath}:\n  ${errors.map(e => e.message).join('\n  ')}`)
    return this
  }

  assertHasComponent(componentType: string): this {
    if (!this.serialized.includes(`"type":"${componentType}"`))
      throw new Error(`Expected compiled STX screen ${this.filePath} to contain component "${componentType}".`)
    return this
  }

  assertHasProp(propName: string, propValue?: string | number | boolean): this {
    const expected = propValue === undefined
      ? `"${propName}":`
      : `"${propName}":${JSON.stringify(propValue)}`
    if (!this.serialized.includes(expected))
      throw new Error(`Expected compiled STX screen ${this.filePath} to include ${expected}.`)
    return this
  }
}

export const stacks = {
  /** Start a Stacks/STX HTTP server (inline handler or spawned command) and wait until healthy. */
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
        if (res.status > 0 && res.status < 500) {
          return new StacksApp({ url, port, proc, inlineServer: null })
        }
      }
      catch {}
      await sleep(100)
    }

    proc.kill('SIGKILL')
    throw new Error(`Timed out after ${timeout}ms waiting for Stacks server on ${url}${healthPath}`)
  },

  /** Boot a Stacks app server, run `fn(app)`, and guarantee cleanup in `finally`. */
  async withServer<T>(options: StacksServeOptions, fn: (app: StacksApp) => Promise<T>): Promise<T> {
    const app = await stacks.serve(options)
    try {
      return await fn(app)
    }
    finally {
      await app.close()
    }
  },
}

export const stx = {
  /** Compile a `.stx` native screen using `@stacksjs/stx/native` and return fluent assertions. */
  async compileScreen(screenPath: string, options: StxCompileOptions = {}): Promise<CompiledStxScreen> {
    const abs = path.resolve(screenPath)
    if (!fs.existsSync(abs))
      throw new Error(`STX screen file not found: ${abs}`)
    const nativeSpecifier = options.compilerModule
      ?? (() => {
        try {
          return Bun.resolveSync('@stacksjs/stx/native', process.cwd())
        }
        catch {
          return '@stacksjs/stx/native'
        }
      })()
    const nativeMod = await import(nativeSpecifier) as {
      compileScreenFile: (file: string, opts?: Record<string, unknown>) => Promise<{ document?: unknown, diagnostics?: Array<{ level?: string, message?: string, file?: string }> }>
    }
    const compiled = await nativeMod.compileScreenFile(abs, {
      ...(options.componentsDir ? { componentsDir: path.resolve(options.componentsDir) } : {}),
      platform: options.platform ?? 'macos',
    })
    return new CompiledStxScreen(abs, compiled)
  },
}
