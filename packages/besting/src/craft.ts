/**
 * Craft Native Desktop E2E Testing Module
 *
 * Drives real compiled Craft AppKit hosts (`CRAFT_TEST_DRIVER` / `--test-dir`)
 * and packaged Home/Stacks local agents with readable, chainable assertions.
 */
import type { Subprocess } from 'bun'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'

export interface CraftNodeSnapshot {
  id: string
  type: string
  nativeClass: string
  visible: boolean
  frame: [number, number, number, number]
  windowFrame?: [number, number, number, number]
  value?: string
  label?: string
  enabled?: boolean
  hiddenAncestor?: boolean
  paneSizes?: number[]
  paneCollapsed?: boolean[]
  orientation?: 'horizontal' | 'vertical'
  style?: Record<string, unknown>
}

export interface CraftWindowSnapshot {
  name: string
  title: string
  route: string
  contextClass?: string
  nodes: CraftNodeSnapshot[]
  viewClasses: string[]
  viewportWidth?: number
  errors: string[]
  shown: boolean
  panel?: boolean
}

export interface CraftAppSnapshot {
  renderer: string
  scriptEngine: string
  appearance: 'dark' | 'light' | string
  windows: CraftWindowSnapshot[]
  webViews: number
  sessionAuthorized?: boolean
  sessionFailure?: string | null
  menu?: unknown[]
  updater?: unknown
  statusItems?: unknown[]
  shortcuts?: unknown[]
  activationPolicy?: string
}

export interface CraftActionResult {
  ok: boolean
  error?: string
  path?: string
  paneSizes?: number[]
  value?: unknown
}

export interface CraftLaunchOptions {
  /** Path to a `.app` bundle (launches `Contents/MacOS/<AppName>`) OR direct executable path. */
  appPath: string
  /** Optional explicit executable inside `.app` (defaults to Info.plist CFBundleExecutable or bundle basename). */
  executable?: string
  /** Extra CLI arguments forwarded to the executable. */
  args?: string[]
  /** Extra environment variables passed to the app process. */
  env?: Record<string, string | undefined>
  /** Working directory for the launched process. */
  cwd?: string
  /** Default timeout in milliseconds for wait helpers and actions (default: 15000). */
  timeout?: number
  /** Custom test driver directory (defaults to a fresh temp directory cleaned up on close). */
  testDir?: string
  /** Whether to wait for the native session to authorize during `waitForReady()` (default: true). */
  requireSession?: boolean
}

export interface CraftAgentProbeOptions {
  /** Path to the `.app` bundle or agent executable (e.g. `BugHQ.app` using `home-app`). */
  appPath: string
  /** Optional explicit agent executable path. */
  executable?: string
  /** Optional port override for the agent loopback HTTP server. */
  port?: number
  /** Extra environment variables passed to the agent process. */
  env?: Record<string, string | undefined>
  /** Timeout in milliseconds waiting for the agent to start and mint a launch token (default: 15000). */
  timeout?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function resolveExecutable(appPath: string, explicit?: string): string {
  const resolved = path.resolve(appPath)
  if (explicit)
    return path.resolve(explicit)
  if (resolved.endsWith('.app') && fs.existsSync(path.join(resolved, 'Contents/MacOS'))) {
    const plistPath = path.join(resolved, 'Contents/Info.plist')
    if (fs.existsSync(plistPath)) {
      const plist = fs.readFileSync(plistPath, 'utf8')
      const match = plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/)
      if (match?.[1]) {
        const candidate = path.join(resolved, 'Contents/MacOS', match[1].trim())
        if (fs.existsSync(candidate))
          return candidate
      }
    }
    const baseName = path.basename(resolved, '.app')
    const fallback = path.join(resolved, 'Contents/MacOS', baseName)
    if (fs.existsSync(fallback))
      return fallback
  }
  return resolved
}

function killProcessTree(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  }
  catch {
    try {
      process.kill(pid, signal)
    }
    catch {}
  }
}

/**
 * Fluent controller for a live Craft native macOS application driven through
 * Craft's `CRAFT_TEST_DRIVER` (`--test-dir` / `CRAFT_TEST_DIR`).
 */
export class CraftApp {
  private proc: Subprocess | null
  private readonly dir: string
  private readonly ownsDir: boolean
  private readonly defaultTimeout: number
  private readonly requireSession: boolean
  private actionSeq = 0
  private closed = false
  private stderrChunks: string[] = []
  private stdoutChunks: string[] = []

  constructor(options: {
    proc: Subprocess
    dir: string
    ownsDir: boolean
    timeout: number
    requireSession: boolean
  }) {
    this.proc = options.proc
    this.dir = options.dir
    this.ownsDir = options.ownsDir
    this.defaultTimeout = options.timeout
    this.requireSession = options.requireSession

    if (options.proc.stderr && typeof options.proc.stderr !== 'number') {
      void new Response(options.proc.stderr).text().then((text) => {
        if (text)
          this.stderrChunks.push(text)
      }).catch(() => {})
    }
    if (options.proc.stdout && typeof options.proc.stdout !== 'number') {
      void new Response(options.proc.stdout).text().then((text) => {
        if (text)
          this.stdoutChunks.push(text)
      }).catch(() => {})
    }
  }

  /** Directory used to exchange state snapshots and actions with Craft's test driver. */
  get testDir(): string {
    return this.dir
  }

  /** Collected stdout and stderr from the app process for failure diagnostics. */
  logs(): { stdout: string, stderr: string } {
    return {
      stdout: this.stdoutChunks.join(''),
      stderr: this.stderrChunks.join(''),
    }
  }

  /** Read the latest `state.json` snapshot emitted by Craft's AppKit host, or null if not yet written. */
  snapshot(): CraftAppSnapshot | null {
    const stateFile = path.join(this.dir, 'state.json')
    if (!fs.existsSync(stateFile))
      return null
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')) as CraftAppSnapshot
    }
    catch {
      return null
    }
  }

  /** Return all windows in the current snapshot. */
  windows(): CraftWindowSnapshot[] {
    return this.snapshot()?.windows ?? []
  }

  /** Return a specific window by name (defaults to `'main'`). */
  window(name = 'main'): CraftWindowSnapshot | null {
    const list = this.windows()
    return list.find(w => w.name === name) ?? list[0] ?? null
  }

  /** Return all native nodes in the given window (defaults to `'main'`). */
  nodes(windowName = 'main'): CraftNodeSnapshot[] {
    return this.window(windowName)?.nodes ?? []
  }

  /** Find a single node by its `testID` (or internal Craft node id). */
  node(testId: string, windowName = 'main'): CraftNodeSnapshot | null {
    return this.nodes(windowName).find(n => n.id === testId) ?? null
  }

  /** Collect all visible text strings rendered inside a window. */
  visibleTexts(windowName = 'main'): string[] {
    const out: string[] = []
    for (const n of this.nodes(windowName)) {
      if (!n.visible)
        continue
      if (typeof n.value === 'string' && n.value.trim())
        out.push(n.value.trim())
      if (typeof n.label === 'string' && n.label.trim())
        out.push(n.label.trim())
    }
    return out
  }

  /** Poll until `predicate(snapshot)` returns true or throw a rich diagnostic timeout error. */
  async waitUntil(
    predicate: (snap: CraftAppSnapshot) => boolean,
    description: string,
    timeoutMs: number = this.defaultTimeout,
  ): Promise<CraftAppSnapshot> {
    const deadline = Date.now() + timeoutMs
    let lastSnap: CraftAppSnapshot | null = null
    while (Date.now() < deadline) {
      lastSnap = this.snapshot()
      if (lastSnap && predicate(lastSnap))
        return lastSnap
      await sleep(60)
    }
    const summary = lastSnap
      ? JSON.stringify({
          renderer: lastSnap.renderer,
          sessionAuthorized: lastSnap.sessionAuthorized,
          sessionFailure: lastSnap.sessionFailure,
          windows: lastSnap.windows.map(w => ({
            name: w.name,
            route: w.route,
            shown: w.shown,
            errors: w.errors,
            nodeCount: w.nodes.length,
          })),
          visibleTexts: this.visibleTexts().slice(0, 20),
        }, null, 2)
      : 'no state.json written by Craft test driver (ensure host was compiled with testDriver: true)'
    const logInfo = this.logs()
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for Craft app: ${description}\nSnapshot: ${summary}${logInfo.stderr ? `\nStderr: ${logInfo.stderr.slice(-1000)}` : ''}`,
    )
  }

  /** Wait until Craft's main window is shown, hydrated, and (when required) session-authorized. */
  async waitForReady(timeoutMs: number = this.defaultTimeout): Promise<this> {
    const snap = await this.waitUntil((s) => {
      if (s.sessionFailure)
        return true
      const main = s.windows.find(w => w.name === 'main') ?? s.windows[0]
      if (!main || !main.shown || main.nodes.length === 0)
        return false
      if (this.requireSession && s.sessionAuthorized === false)
        return false
      return true
    }, 'main window ready and native session authorized', timeoutMs)

    if (snap.sessionFailure) {
      throw new Error(`Craft native session failed on startup: ${snap.sessionFailure}`)
    }
    return this
  }

  /** Send an atomic test-driver action JSON and wait for Craft's matching `result-<n>.json`. */
  async sendAction(payload: Record<string, unknown>, timeoutMs: number = this.defaultTimeout): Promise<CraftActionResult> {
    const seq = ++this.actionSeq
    const actionFile = path.join(this.dir, `action-${String(seq).padStart(4, '0')}.json`)
    const resultFile = path.join(this.dir, `result-${String(seq).padStart(4, '0')}.json`)
    fs.writeFileSync(actionFile, JSON.stringify(payload))

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (fs.existsSync(resultFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as CraftActionResult
          return parsed
        }
        catch {
          // Wait one tick for atomic write to settle
        }
      }
      await sleep(40)
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for Craft action result (${JSON.stringify(payload)})`)
  }

  private async runAction(payload: Record<string, unknown>, label: string): Promise<CraftActionResult> {
    const res = await this.sendAction(payload)
    if (!res.ok) {
      throw new Error(`Craft action "${label}" failed: ${res.error || 'unknown error'}`)
    }
    return res
  }

  async press(target: string, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'press', target, window: windowName }, `press(${target})`)
    return this
  }

  async click(target: string, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'click', target, window: windowName }, `click(${target})`)
    return this
  }

  async fill(target: string, value: string, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'fill', target, value, window: windowName }, `fill(${target})`)
    return this
  }

  async type(target: string, text: string, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'type', target, text, window: windowName }, `type(${target})`)
    return this
  }

  async submit(target: string, text = '', windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'submit', target, text, window: windowName }, `submit(${target})`)
    return this
  }

  async key(target: string, keyName: string, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'key', target, value: keyName, window: windowName }, `key(${target}, ${keyName})`)
    return this
  }

  async pick(target: string, value: string, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'pick', target, value, window: windowName }, `pick(${target}, ${value})`)
    return this
  }

  async hover(target: string, hovered = true, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'hover', target, value: hovered, window: windowName }, `hover(${target})`)
    return this
  }

  /** Programmatically drag a `SplitView` divider to `position` (points) and return updated pane sizes. */
  async dragSplit(target: string, position: number, divider = 0, windowName = 'main'): Promise<number[]> {
    const res = await this.runAction(
      { action: 'split', target, position, divider, window: windowName },
      `dragSplit(${target}, ${position})`,
    )
    return Array.isArray(res.paneSizes) ? res.paneSizes : []
  }

  async command(id: string, windowName?: string): Promise<this> {
    await this.runAction({ action: 'command', id, ...(windowName ? { window: windowName } : {}) }, `command(${id})`)
    return this
  }

  async resize(width: number, height: number, windowName = 'main'): Promise<this> {
    await this.runAction({ action: 'resize', width, height, window: windowName }, `resize(${width}x${height})`)
    return this
  }

  async setAppearance(mode: 'dark' | 'light'): Promise<this> {
    await this.runAction({ action: 'appearance', value: mode }, `setAppearance(${mode})`)
    return this
  }

  async openUrl(url: string): Promise<this> {
    await this.runAction({ action: 'openURL', url }, `openUrl(${url})`)
    return this
  }

  async screenshot(destPath?: string, windowName = 'main'): Promise<string> {
    const res = await this.runAction({ action: 'screenshot', window: windowName }, 'screenshot')
    const captured = res.path || ''
    if (!captured || !fs.existsSync(captured))
      throw new Error('Craft screenshot action succeeded without producing an image file.')
    if (destPath) {
      fs.mkdirSync(path.dirname(path.resolve(destPath)), { recursive: true })
      fs.copyFileSync(captured, path.resolve(destPath))
      return path.resolve(destPath)
    }
    return captured
  }

  async waitForNode(testId: string, options: { windowName?: string, timeout?: number } = {}): Promise<CraftNodeSnapshot> {
    const win = options.windowName ?? 'main'
    await this.waitUntil((s) => {
      const w = s.windows.find(item => item.name === win) ?? s.windows[0]
      return Boolean(w?.nodes.some(n => n.id === testId && n.visible))
    }, `node "${testId}" to become visible`, options.timeout ?? this.defaultTimeout)
    return this.node(testId, win)!
  }

  async waitForText(text: string, options: { windowName?: string, timeout?: number } = {}): Promise<this> {
    const win = options.windowName ?? 'main'
    const needle = text.toLowerCase()
    await this.waitUntil((s) => {
      const w = s.windows.find(item => item.name === win) ?? s.windows[0]
      if (!w)
        return false
      return w.nodes.some((n) => {
        if (!n.visible)
          return false
        const val = `${n.value ?? ''} ${n.label ?? ''}`.toLowerCase()
        return val.includes(needle)
      })
    }, `visible text containing "${text}"`, options.timeout ?? this.defaultTimeout)
    return this
  }

  async waitForWindow(windowName: string, timeoutMs: number = this.defaultTimeout): Promise<CraftWindowSnapshot> {
    await this.waitUntil(
      s => s.windows.some(w => w.name === windowName && w.shown),
      `window "${windowName}" to open`,
      timeoutMs,
    )
    return this.window(windowName)!
  }

  // --- Readable Assertions ---

  assertPureNative(): this {
    const snap = this.snapshot()
    if (!snap)
      throw new Error('Expected Craft snapshot, got null.')
    if (snap.renderer !== 'appkit')
      throw new Error(`Expected Craft renderer "appkit", got "${snap.renderer}".`)
    if (snap.scriptEngine !== 'zig-js')
      throw new Error(`Expected Craft scriptEngine "zig-js", got "${snap.scriptEngine}".`)
    if (snap.webViews !== 0)
      throw new Error(`Expected 0 WebViews in pure native app, found ${snap.webViews}.`)
    return this
  }

  assertNoSessionError(): this {
    const snap = this.snapshot()
    if (!snap)
      throw new Error('Expected Craft snapshot, got null.')
    if (snap.sessionFailure)
      throw new Error(`Unexpected native session failure: ${snap.sessionFailure}`)
    if (this.requireSession && snap.sessionAuthorized === false)
      throw new Error('Expected native session to be authorized, but sessionAuthorized is false.')
    return this
  }

  assertNoErrors(): this {
    const snap = this.snapshot()
    if (!snap)
      throw new Error('Expected Craft snapshot, got null.')
    const allErrors = snap.windows.flatMap(w => w.errors.map(err => `[${w.name}:${w.route}] ${err}`))
    if (allErrors.length > 0)
      throw new Error(`Craft native screens reported JS runtime errors:\n  ${allErrors.join('\n  ')}`)
    return this
  }

  assertVisible(testId: string, windowName = 'main'): this {
    const n = this.node(testId, windowName)
    if (!n || !n.visible)
      throw new Error(`Expected node "${testId}" to be visible in window "${windowName}".`)
    return this
  }

  assertSee(text: string, windowName = 'main'): this {
    const needle = text.toLowerCase()
    const texts = this.visibleTexts(windowName)
    if (!texts.some(t => t.toLowerCase().includes(needle))) {
      throw new Error(`Expected to see "${text}" in window "${windowName}". Visible texts: ${texts.slice(0, 20).join(' | ')}`)
    }
    return this
  }

  assertDontSee(text: string, windowName = 'main'): this {
    const needle = text.toLowerCase()
    const texts = this.visibleTexts(windowName)
    if (texts.some(t => t.toLowerCase().includes(needle))) {
      throw new Error(`Did not expect to see "${text}" in window "${windowName}".`)
    }
    return this
  }

  assertAppearance(expected: 'dark' | 'light'): this {
    const actual = this.snapshot()?.appearance
    if (actual !== expected)
      throw new Error(`Expected Craft appearance "${expected}", got "${actual}".`)
    return this
  }

  async quit(): Promise<void> {
    try {
      await this.sendAction({ action: 'quit' }, 800)
    }
    catch {}
  }

  async close(): Promise<void> {
    if (this.closed)
      return
    this.closed = true
    if (this.proc) {
      await this.quit()
      const exited = await Promise.race([
        this.proc.exited.then(() => true),
        sleep(800).then(() => false),
      ])
      if (!exited) {
        killProcessTree(this.proc.pid, 'SIGTERM')
        const exitedTerm = await Promise.race([
          this.proc.exited.then(() => true),
          sleep(600).then(() => false),
        ])
        if (!exitedTerm)
          killProcessTree(this.proc.pid, 'SIGKILL')
      }
      this.proc = null
    }
    if (this.ownsDir) {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true })
      }
      catch {}
    }
  }
}

/**
 * Authenticated HTTP client for testing a packaged Craft/Home local desktop agent
 * (including its `/native/session` launch-token handshake and `/__desktop/*` routes).
 */
export class CraftAgentSession {
  readonly baseUrl: string
  readonly launchToken: string
  readonly cookie: string
  private proc: Subprocess | null
  private readonly cleanupDir: string

  constructor(options: {
    baseUrl: string
    launchToken: string
    cookie: string
    proc: Subprocess
    cleanupDir: string
  }) {
    this.baseUrl = options.baseUrl
    this.launchToken = options.launchToken
    this.cookie = options.cookie
    this.proc = options.proc
    this.cleanupDir = options.cleanupDir
  }

  async fetch(pathname: string, init: RequestInit = {}, opts: { authenticated?: boolean } = {}): Promise<Response> {
    const headers = new Headers(init.headers)
    if (opts.authenticated !== false && this.cookie)
      headers.set('Cookie', this.cookie)
    if (!headers.has('Accept'))
      headers.set('Accept', 'application/json')
    return fetch(`${this.baseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`, {
      ...init,
      headers,
    })
  }

  async get<T = any>(pathname: string): Promise<{ status: number, body: T, response: Response }> {
    const response = await this.fetch(pathname, { method: 'GET' })
    const body = await response.json().catch(() => null) as T
    return { status: response.status, body, response }
  }

  async post<T = any>(pathname: string, payload: unknown): Promise<{ status: number, body: T, response: Response }> {
    const response = await this.fetch(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await response.json().catch(() => null) as T
    return { status: response.status, body, response }
  }

  async assertStatus(pathname: string, expectedStatus = 200): Promise<this> {
    const res = await this.fetch(pathname)
    if (res.status !== expectedStatus)
      throw new Error(`Expected GET ${pathname} to return HTTP ${expectedStatus}, got ${res.status}.`)
    return this
  }

  async assertRejectsUnauthenticated(pathname: string): Promise<this> {
    const res = await this.fetch(pathname, { method: 'GET' }, { authenticated: false })
    if (res.status !== 403 && res.status !== 401)
      throw new Error(`Expected unauthenticated GET ${pathname} to return 401/403, got ${res.status}.`)
    return this
  }

  async close(): Promise<void> {
    if (this.proc) {
      killProcessTree(this.proc.pid, 'SIGTERM')
      const exited = await Promise.race([
        this.proc.exited.then(() => true),
        sleep(1500).then(() => false),
      ])
      if (!exited)
        killProcessTree(this.proc.pid, 'SIGKILL')
      this.proc = null
    }
    try {
      fs.rmSync(this.cleanupDir, { recursive: true, force: true })
    }
    catch {}
  }
}

export const craft = {
  /** Launch a real Craft native macOS app with `CRAFT_TEST_DRIVER` enabled. */
  async launch(options: CraftLaunchOptions): Promise<CraftApp> {
    const exe = resolveExecutable(options.appPath, options.executable)
    if (!fs.existsSync(exe))
      throw new Error(`Craft executable not found: ${exe}`)

    const ownsDir = !options.testDir
    const dir = options.testDir ? path.resolve(options.testDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft-'))
    fs.mkdirSync(dir, { recursive: true })

    const proc = Bun.spawn([exe, ...(options.args ?? [])], {
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        CRAFT_TEST_DIR: dir,
        ...(options.env ?? {}),
      },
    })

    return new CraftApp({
      proc,
      dir,
      ownsDir,
      timeout: options.timeout ?? 15_000,
      requireSession: options.requireSession !== false,
    })
  },

  /** Launch a Craft app, run `fn(app)`, and guarantee full process cleanup in `finally`. */
  async withApp<T>(options: CraftLaunchOptions, fn: (app: CraftApp) => Promise<T>): Promise<T> {
    const app = await craft.launch(options)
    try {
      await app.waitForReady()
      return await fn(app)
    }
    finally {
      await app.close()
    }
  },

  /**
   * Boot a packaged `.app`'s local Home/Stacks desktop agent with a lightweight
   * probe host, verify the `/native/session` launch-token handshake (403 without
   * token, 200 + HttpOnly Set-Cookie with token), and return an authenticated
   * `CraftAgentSession` for testing `/__desktop/*` endpoints.
   */
  async probeAgent(options: CraftAgentProbeOptions): Promise<CraftAgentSession> {
    const exe = resolveExecutable(options.appPath, options.executable)
    if (!fs.existsSync(exe))
      throw new Error(`Craft agent executable not found: ${exe}`)

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft-agent-'))
    const readyFile = path.join(tempDir, 'ready.json')
    const dataDir = path.join(tempDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })

    const probeHost = path.join(tempDir, 'probe-host.sh')
    fs.writeFileSync(probeHost, [
      '#!/bin/sh',
      'API_URL=""',
      'PREV=""',
      'for a in "$@"; do',
      '  if [ "$PREV" = "--api-url" ]; then API_URL="$a"; fi',
      '  PREV="$a"',
      'done',
      `printf '{"apiUrl":"%s","launchToken":"%s"}\n' "$API_URL" "$STACKS_DESKTOP_LAUNCH_TOKEN" > "${readyFile}"`,
      'while true; do sleep 1; done',
      '',
    ].join('\n'), { mode: 0o755 })

    const bundleRes = options.appPath.endsWith('.app')
      ? path.join(path.resolve(options.appPath), 'Contents/Resources/native-screen.js')
      : path.join(tempDir, 'dummy-screen.js')
    if (!fs.existsSync(bundleRes))
      fs.writeFileSync(bundleRes, '// stub\n')

    const portProbe = Bun.serve({ hostname: '127.0.0.1', port: options.port ?? 0, fetch: () => new Response('') })
    const port = portProbe.port ?? 47931
    portProbe.stop(true)

    const manifestPath = path.join(tempDir, 'desktop-agent.json')
    fs.writeFileSync(manifestPath, JSON.stringify({
      appName: `BestingProbe-${process.pid}-${Date.now().toString(36)}`,
      bundleId: 'org.besting.probe',
      version: '1.0.0',
      host: probeHost,
      nativeBundle: bundleRes,
      hostArguments: ['--title', 'BestingProbe'],
      port,
      appRoutes: false,
    }, null, 2))

    const proc = Bun.spawn([exe], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        STACKS_DESKTOP_AGENT_MANIFEST: manifestPath,
        STACKS_DESKTOP_DATA_DIR: dataDir,
        ...(options.env ?? {}),
      },
    })

    const timeout = options.timeout ?? 15_000
    const deadline = Date.now() + timeout
    let ready: { apiUrl?: string, launchToken?: string } | null = null
    while (Date.now() < deadline) {
      if (fs.existsSync(readyFile)) {
        try {
          ready = JSON.parse(fs.readFileSync(readyFile, 'utf8'))
          if (ready?.apiUrl && ready?.launchToken)
            break
        }
        catch {}
      }
      await sleep(50)
    }

    if (!ready?.apiUrl || !ready?.launchToken) {
      killProcessTree(proc.pid, 'SIGKILL')
      fs.rmSync(tempDir, { recursive: true, force: true })
      throw new Error(`Timed out after ${timeout}ms waiting for Craft agent to launch probe host.`)
    }

    // 1. Verify unauthenticated /native/session is strictly rejected (403)
    const unauth = await fetch(`${ready.apiUrl}/native/session`)
    if (unauth.status !== 403) {
      killProcessTree(proc.pid, 'SIGKILL')
      fs.rmSync(tempDir, { recursive: true, force: true })
      throw new Error(`Expected unauthenticated GET /native/session to return 403, got ${unauth.status}.`)
    }

    // 2. Exchange the one-time launch token for the HttpOnly session cookie
    const authRes = await fetch(`${ready.apiUrl}/native/session`, {
      headers: { 'x-stacks-launch-token': ready.launchToken },
    })
    if (authRes.status !== 200) {
      killProcessTree(proc.pid, 'SIGKILL')
      fs.rmSync(tempDir, { recursive: true, force: true })
      throw new Error(`Expected authenticated GET /native/session to return 200, got ${authRes.status}.`)
    }
    const rawCookie = authRes.headers.get('set-cookie') || ''
    const cookie = rawCookie.split(';')[0]?.trim() || ''
    if (!cookie) {
      killProcessTree(proc.pid, 'SIGKILL')
      fs.rmSync(tempDir, { recursive: true, force: true })
      throw new Error('GET /native/session returned 200 without a Set-Cookie header.')
    }

    return new CraftAgentSession({
      baseUrl: ready.apiUrl,
      launchToken: ready.launchToken,
      cookie,
      proc,
      cleanupDir: tempDir,
    })
  },
}
