/**
 * Craft Native Desktop, Mobile & Bridge Testing Suite (`besting/craft`)
 *
 * Drives real compiled Craft AppKit/GTK/Win32 hosts (`CRAFT_TEST_DRIVER`),
 * packaged Home/Stacks local agents, in-memory `window.craft.*` bridge mocks
 * for fast SDK tests, packaging/tree-hash verification, and mobile E2E reports.
 */
import type { Subprocess } from 'bun'
import type { VisualSnapshotOptions, VisualSnapshotResult } from './snapshots'
import { createHash, verify as cryptoVerify } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { parseByteSize } from './bench'
import { command } from './command'
import { allocatePort, killProcessTree, sleep, terminateSubprocess } from './process'
import { assertNonBlankImage, assertVisualSnapshot } from './snapshots'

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
  scrollOffset?: [number, number]
  contentSize?: [number, number]
  viewportSize?: [number, number]
  horizontal?: boolean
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
  frameTimesMs?: number[]
  webViewDebugUrl?: string
}

export interface CraftActionResult {
  ok: boolean
  error?: string
  path?: string
  paneSizes?: number[]
  x?: number
  y?: number
  contentWidth?: number
  contentHeight?: number
  viewportWidth?: number
  viewportHeight?: number
  value?: unknown
}

export interface CraftLaunchOptions {
  appPath: string
  executable?: string
  args?: string[]
  env?: Record<string, string | undefined>
  cwd?: string
  timeout?: number
  testDir?: string
  requireSession?: boolean
}

export interface CraftAgentProbeOptions {
  appPath: string
  executable?: string
  port?: number
  env?: Record<string, string | undefined>
  timeout?: number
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

function rectsOverlap(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  const [ax, ay, aw, ah] = a
  const [bx, by, bw, bh] = b
  if (aw <= 0 || ah <= 0 || bw <= 0 || bh <= 0)
    return false
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by
}

// =============================================================================
// Fluent Scoped Native Node & Window Handles
// =============================================================================

export class CraftNodeHandle {
  private readonly app: CraftApp
  readonly testId: string
  readonly windowName: string

  constructor(app: CraftApp, testId: string, windowName: string = 'main') {
    this.app = app
    this.testId = testId
    this.windowName = windowName
  }

  snapshot(): CraftNodeSnapshot | null {
    return this.app.node(this.testId, this.windowName)
  }

  private requireSnapshot(): CraftNodeSnapshot {
    const snap = this.snapshot()
    if (!snap)
      throw new Error(`Craft node "${this.testId}" not found in window "${this.windowName}".`)
    return snap
  }

  async press(): Promise<this> {
    await this.app.press(this.testId, this.windowName)
    return this
  }

  async click(): Promise<this> {
    await this.app.click(this.testId, this.windowName)
    return this
  }

  async fill(value: string): Promise<this> {
    await this.app.fill(this.testId, value, this.windowName)
    return this
  }

  async type(text: string): Promise<this> {
    await this.app.type(this.testId, text, this.windowName)
    return this
  }

  async submit(text: string = ''): Promise<this> {
    await this.app.submit(this.testId, text, this.windowName)
    return this
  }

  async key(keyName: string): Promise<this> {
    await this.app.key(this.testId, keyName, this.windowName)
    return this
  }

  async pick(value: string): Promise<this> {
    await this.app.pick(this.testId, value, this.windowName)
    return this
  }

  async hover(hovered: boolean = true): Promise<this> {
    await this.app.hover(this.testId, hovered, this.windowName)
    return this
  }

  async rightClick(): Promise<this> {
    await this.app.rightClick(this.testId, this.windowName)
    return this
  }

  async dragDivider(position: number, divider: number = 0): Promise<number[]> {
    return this.app.dragSplit(this.testId, position, divider, this.windowName)
  }

  assertVisible(): this {
    const n = this.requireSnapshot()
    if (!n.visible)
      throw new Error(`Expected Craft node "${this.testId}" to be visible in window "${this.windowName}".`)
    return this
  }

  assertHidden(): this {
    const n = this.snapshot()
    if (n && n.visible)
      throw new Error(`Expected Craft node "${this.testId}" to be hidden in window "${this.windowName}".`)
    return this
  }

  assertEnabled(): this {
    const n = this.requireSnapshot()
    if (n.enabled === false)
      throw new Error(`Expected Craft node "${this.testId}" to be enabled.`)
    return this
  }

  assertDisabled(): this {
    const n = this.requireSnapshot()
    if (n.enabled !== false)
      throw new Error(`Expected Craft node "${this.testId}" to be disabled.`)
    return this
  }

  assertValue(expected: string): this {
    const n = this.requireSnapshot()
    if (n.value !== expected)
      throw new Error(`Expected Craft node "${this.testId}" value "${expected}", got "${n.value ?? ''}".`)
    return this
  }

  assertLabel(expected: string): this {
    const n = this.requireSnapshot()
    if (n.label !== expected)
      throw new Error(`Expected Craft node "${this.testId}" label "${expected}", got "${n.label ?? ''}".`)
    return this
  }

  assertPaneSizes(expected: number[], tolerance: number = 2): this {
    const n = this.requireSnapshot()
    const actual = n.paneSizes ?? []
    if (actual.length !== expected.length)
      throw new Error(`Expected SplitView "${this.testId}" to have ${expected.length} panes, got ${actual.length}.`)
    for (let i = 0; i < expected.length; i++) {
      if (Math.abs(actual[i] - expected[i]) > tolerance)
        throw new Error(`Expected SplitView "${this.testId}" pane[${i}] ≈ ${expected[i]} (±${tolerance}), got ${actual[i]}.`)
    }
    return this
  }

  assertNoOverlapWith(other: string | CraftNodeHandle): this {
    const a = this.requireSnapshot()
    const otherId = typeof other === 'string' ? other : other.testId
    const b = this.app.node(otherId, this.windowName)
    if (!b)
      throw new Error(`Cannot check overlap: node "${otherId}" not found in window "${this.windowName}".`)
    if (rectsOverlap(a.frame, b.frame))
      throw new Error(`Craft node "${this.testId}" (${JSON.stringify(a.frame)}) overlaps with "${otherId}" (${JSON.stringify(b.frame)}).`)
    return this
  }

  assertWithinWindowBounds(maxWidth?: number): this {
    const n = this.requireSnapshot()
    const win = this.app.window(this.windowName)
    const widthLimit = maxWidth ?? win?.viewportWidth
    if (widthLimit !== undefined && n.frame[0] + n.frame[2] > widthLimit + 1)
      throw new Error(`Craft node "${this.testId}" right edge (${n.frame[0] + n.frame[2]}) exceeds viewport width (${widthLimit}).`)
    return this
  }
}

export class CraftWindowHandle {
  private readonly app: CraftApp
  readonly name: string

  constructor(app: CraftApp, name: string = 'main') {
    this.app = app
    this.name = name
  }

  snapshot(): CraftWindowSnapshot | null {
    return this.app.window(this.name)
  }

  node(testId: string): CraftNodeHandle {
    return new CraftNodeHandle(this.app, testId, this.name)
  }

  nodesByType(type: string): CraftNodeHandle[] {
    return this.app.nodes(this.name).filter(n => n.type === type).map(n => new CraftNodeHandle(this.app, n.id, this.name))
  }

  getByText(text: string): CraftNodeHandle {
    const needle = text.toLowerCase()
    const hit = this.app.nodes(this.name).find((n) => {
      const combined = `${n.value ?? ''} ${n.label ?? ''}`.toLowerCase()
      return combined.includes(needle)
    })
    if (!hit)
      throw new Error(`No Craft node with text "${text}" found in window "${this.name}".`)
    return new CraftNodeHandle(this.app, hit.id, this.name)
  }

  assertSee(text: string): this {
    this.app.assertSee(text, this.name)
    return this
  }

  assertDontSee(text: string): this {
    this.app.assertDontSee(text, this.name)
    return this
  }

  assertNoErrors(): this {
    const win = this.snapshot()
    if (!win)
      throw new Error(`Craft window "${this.name}" not found.`)
    if (win.errors.length > 0)
      throw new Error(`Craft window "${this.name}" reported errors:\n  ${win.errors.join('\n  ')}`)
    return this
  }

  async resize(width: number, height: number): Promise<this> {
    await this.app.resize(width, height, this.name)
    return this
  }

  async screenshot(destPath?: string): Promise<string> {
    return this.app.screenshot(destPath, this.name)
  }

  async assertScreenshot(name: string, options: VisualSnapshotOptions = {}): Promise<VisualSnapshotResult> {
    const capturedPath = await this.screenshot()
    const bytes = new Uint8Array(fs.readFileSync(capturedPath))
    return assertVisualSnapshot(bytes, name, options)
  }

  assertNativeAccessible(): this {
    const win = this.snapshot()
    if (!win)
      throw new Error(`Craft window "${this.name}" not found.`)
    const interactiveTypes = new Set(['button', 'input', 'textfield', 'checkbox', 'switch', 'picker', 'slider', 'link', 'toggle'])
    const violations: string[] = []
    for (const node of win.nodes) {
      if (!node.visible || node.hiddenAncestor)
        continue
      const t = node.type.toLowerCase()
      if (!interactiveTypes.has(t))
        continue
      const hasLabel = Boolean((node.label && node.label.trim()) || (node.value && node.value.trim()))
      if (!hasLabel)
        violations.push(`Interactive ${node.type} "${node.id}" has no accessible label or value`)
      if (node.frame[2] <= 0 || node.frame[3] <= 0)
        violations.push(`Interactive ${node.type} "${node.id}" has zero-area frame ${JSON.stringify(node.frame)}`)
    }
    if (violations.length > 0)
      throw new Error(`Native accessibility violations in window "${this.name}":\n  - ${violations.join('\n  - ')}`)
    return this
  }
}

// =============================================================================
// CraftApp Controller (Instant Crash Detection + AsyncDisposable)
// =============================================================================

export interface CraftTrayHandle {
  assertVisible: () => CraftTrayHandle
  assertTitle: (expected: string) => CraftTrayHandle
  click: () => Promise<CraftTrayHandle>
}

export class CraftApp implements AsyncDisposable {
  private proc: Subprocess | null
  private readonly dir: string
  private readonly ownsDir: boolean
  private readonly defaultTimeout: number
  private readonly requireSession: boolean
  private readonly launchedAt: number
  private readyDurationMs: number | null = null
  private actionSeq = 0
  private closed = false
  private exitedCode: number | null = null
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
    this.launchedAt = performance.now()

    void options.proc.exited.then((code) => {
      this.exitedCode = code
    }).catch(() => {})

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

  get testDir(): string {
    return this.dir
  }

  get coldStartMs(): number | null {
    return this.readyDurationMs
  }

  logs(): { stdout: string, stderr: string } {
    return {
      stdout: this.stdoutChunks.join(''),
      stderr: this.stderrChunks.join(''),
    }
  }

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

  windows(): CraftWindowSnapshot[] {
    return this.snapshot()?.windows ?? []
  }

  window(name: string = 'main'): CraftWindowSnapshot | null {
    const list = this.windows()
    return list.find(w => w.name === name) ?? list[0] ?? null
  }

  /** Return a fluent `CraftWindowHandle` for scoped node locators and actions. */
  win(name: string = 'main'): CraftWindowHandle {
    return new CraftWindowHandle(this, name)
  }

  nodes(windowName: string = 'main'): CraftNodeSnapshot[] {
    return this.window(windowName)?.nodes ?? []
  }

  node(testId: string, windowName: string = 'main'): CraftNodeSnapshot | null {
    return this.nodes(windowName).find(n => n.id === testId) ?? null
  }

  visibleTexts(windowName: string = 'main'): string[] {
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

  async waitUntil(
    predicate: (snap: CraftAppSnapshot) => boolean,
    description: string,
    timeoutMs: number = this.defaultTimeout,
  ): Promise<CraftAppSnapshot> {
    const deadline = Date.now() + timeoutMs
    let lastSnap: CraftAppSnapshot | null = null
    while (Date.now() < deadline) {
      if (this.exitedCode !== null && !this.closed) {
        const logs = this.logs()
        throw new Error(
          `Craft app exited prematurely with code ${this.exitedCode} while waiting for: ${description}${logs.stderr ? `\nStderr: ${logs.stderr.slice(-1000)}` : ''}`,
        )
      }
      lastSnap = this.snapshot()
      if (lastSnap && predicate(lastSnap))
        return lastSnap
      await sleep(40)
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

  async waitForReady(timeoutMs: number = this.defaultTimeout): Promise<this> {
    const snap = await this.waitUntil((s) => {
      if (s.sessionFailure)
        return true
      const main = s.windows.find(w => w.name === 'main') ?? s.windows[0]
      if (!main || main.shown === false || main.nodes.length === 0)
        return false
      if (this.requireSession && s.sessionAuthorized === false)
        return false
      return true
    }, 'main window ready and native session authorized', timeoutMs)

    if (snap.sessionFailure)
      throw new Error(`Craft native session failed on startup: ${snap.sessionFailure}`)
    this.readyDurationMs = performance.now() - this.launchedAt
    return this
  }

  async sendAction(payload: Record<string, unknown>, timeoutMs: number = this.defaultTimeout): Promise<CraftActionResult> {
    const seq = ++this.actionSeq
    const actionFile = path.join(this.dir, `action-${String(seq).padStart(4, '0')}.json`)
    const resultFile = path.join(this.dir, `result-${String(seq).padStart(4, '0')}.json`)
    fs.writeFileSync(actionFile, JSON.stringify(payload))

    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.exitedCode !== null && payload.action !== 'quit')
        throw new Error(`Craft app exited (code ${this.exitedCode}) before answering action ${JSON.stringify(payload)}`)
      if (fs.existsSync(resultFile)) {
        try {
          return JSON.parse(fs.readFileSync(resultFile, 'utf8')) as CraftActionResult
        }
        catch {}
      }
      await sleep(30)
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for Craft action result (${JSON.stringify(payload)})`)
  }

  private async runAction(payload: Record<string, unknown>, label: string): Promise<CraftActionResult> {
    const res = await this.sendAction(payload)
    if (!res.ok)
      throw new Error(`Craft action "${label}" failed: ${res.error || 'unknown error'}`)
    return res
  }

  async press(target: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'press', target, window: windowName }, `press(${target})`)
    return this
  }

  async click(target: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'click', target, window: windowName }, `click(${target})`)
    return this
  }

  async fill(target: string, value: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'fill', target, value, window: windowName }, `fill(${target})`)
    return this
  }

  async type(target: string, text: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'type', target, text, window: windowName }, `type(${target})`)
    return this
  }

  async submit(target: string, text: string = '', windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'submit', target, text, window: windowName }, `submit(${target})`)
    return this
  }

  async key(target: string, keyName: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'key', target, value: keyName, window: windowName }, `key(${target}, ${keyName})`)
    return this
  }

  async pick(target: string, value: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'pick', target, value, window: windowName }, `pick(${target}, ${value})`)
    return this
  }

  async hover(target: string, hovered: boolean = true, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'hover', target, value: hovered, window: windowName }, `hover(${target})`)
    return this
  }

  async rightClick(target: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'rightClick', target, window: windowName }, `rightClick(${target})`)
    return this
  }

  readonly menu: {
    trigger: (idOrPath: string) => Promise<CraftApp>
    assertHas: (titleOrId: string) => CraftApp
  } = {
    trigger: async (idOrPath: string): Promise<CraftApp> => {
      await this.runAction({ action: 'menu', id: idOrPath }, `menu.trigger(${idOrPath})`)
      return this
    },
    assertHas: (titleOrId: string): CraftApp => {
      const items = JSON.stringify(this.snapshot()?.menu ?? [])
      if (!items.toLowerCase().includes(titleOrId.toLowerCase()))
        throw new Error(`Expected Craft application menu to include "${titleOrId}".`)
      return this
    },
  }

  readonly contextMenu: {
    pick: (item: string) => Promise<CraftApp>
  } = {
    pick: async (item: string): Promise<CraftApp> => {
      await this.runAction({ action: 'contextMenuPick', value: item }, `contextMenu.pick(${item})`)
      return this
    },
  }

  tray(): CraftTrayHandle {
    const handle: CraftTrayHandle = {
      assertVisible: (): CraftTrayHandle => {
        const items = this.snapshot()?.statusItems ?? []
        if (items.length === 0)
          throw new Error('Expected Craft menubar/tray status item to be visible, found none.')
        return handle
      },
      assertTitle: (expected: string): CraftTrayHandle => {
        const items = JSON.stringify(this.snapshot()?.statusItems ?? [])
        if (!items.includes(expected))
          throw new Error(`Expected Craft tray title "${expected}", got ${items}.`)
        return handle
      },
      click: async (): Promise<CraftTrayHandle> => {
        await this.runAction({ action: 'trayClick' }, 'tray.click()')
        return handle
      },
    }
    return handle
  }

  async dropFiles(filePaths: string[], target?: string, windowName: string = 'main'): Promise<this> {
    const resolved = filePaths.map(f => path.resolve(f))
    await this.runAction({ action: 'dropFiles', files: resolved, target, window: windowName }, `dropFiles(${resolved.length})`)
    return this
  }

  async spawnSecondInstance(args: string[] = []): Promise<this> {
    await this.runAction({ action: 'secondInstance', args }, `spawnSecondInstance(${args.join(' ')})`)
    return this
  }

  async setFontScale(scale: number): Promise<this> {
    await this.runAction({ action: 'fontScale', value: scale }, `setFontScale(${scale})`)
    return this
  }

  async setHighContrast(enabled: boolean): Promise<this> {
    await this.runAction({ action: 'highContrast', value: enabled }, `setHighContrast(${enabled})`)
    return this
  }

  async assertResponsive(maxMs: number = 500): Promise<number> {
    const start = performance.now()
    await this.runAction({ action: 'ping' }, 'ping')
    const elapsed = performance.now() - start
    if (elapsed > maxMs)
      throw new Error(`Craft main thread hang/slowness detected: ping took ${elapsed.toFixed(1)}ms (budget: ${maxMs}ms).`)
    return elapsed
  }

  async assertWindowEventIsolation(
    isolatedWindow: string,
    driveOtherWindow: () => Promise<void>,
  ): Promise<this> {
    const before = JSON.stringify(this.window(isolatedWindow)?.nodes ?? [])
    await driveOtherWindow()
    const after = JSON.stringify(this.window(isolatedWindow)?.nodes ?? [])
    if (before !== after)
      throw new Error(`Multi-window event isolation violation: window "${isolatedWindow}" mutated while driving another window.`)
    return this
  }

  async dragSplit(target: string, position: number, divider: number = 0, windowName: string = 'main'): Promise<number[]> {
    const res = await this.runAction(
      { action: 'split', target, position, divider, window: windowName },
      `dragSplit(${target}, ${position})`,
    )
    return Array.isArray(res.paneSizes) ? res.paneSizes : []
  }

  async scroll(
    target: string,
    offset: { x?: number, y?: number },
    windowName: string = 'main',
  ): Promise<{ x: number, y: number, contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number }> {
    const res = await this.runAction(
      {
        action: 'scroll',
        target,
        ...(offset.x !== undefined ? { x: offset.x } : {}),
        ...(offset.y !== undefined ? { y: offset.y } : {}),
        window: windowName,
      },
      `scroll(${target}, ${JSON.stringify(offset)})`,
    )
    return {
      x: Number(res.x ?? 0),
      y: Number(res.y ?? 0),
      contentWidth: Number(res.contentWidth ?? 0),
      contentHeight: Number(res.contentHeight ?? 0),
      viewportWidth: Number(res.viewportWidth ?? 0),
      viewportHeight: Number(res.viewportHeight ?? 0),
    }
  }

  async command(id: string, windowName?: string): Promise<this> {
    await this.runAction({ action: 'command', id, ...(windowName ? { window: windowName } : {}) }, `command(${id})`)
    return this
  }

  async pressShortcut(accelerator: string, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'shortcut', value: accelerator, window: windowName }, `pressShortcut(${accelerator})`)
    return this
  }

  async resize(width: number, height: number, windowName: string = 'main'): Promise<this> {
    await this.runAction({ action: 'resize', width, height, window: windowName }, `resize(${width}x${height})`)
    return this
  }

  async setAppearance(mode: 'dark' | 'light'): Promise<this> {
    await this.runAction({ action: 'appearance', value: mode }, `setAppearance(${mode})`)
    await this.waitUntil(() => this.snapshot()?.appearance === mode, `appearance "${mode}"`, 5000)
    return this
  }

  async openUrl(url: string): Promise<this> {
    await this.runAction({ action: 'openURL', url }, `openUrl(${url})`)
    return this
  }

  async screenshot(destPath?: string, windowName: string = 'main'): Promise<string> {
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

  async saveEvidence(outputDir: string): Promise<string> {
    const dir = path.resolve(outputDir)
    fs.mkdirSync(dir, { recursive: true })
    const snap = this.snapshot()
    if (snap)
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(snap, null, 2))
    const logs = this.logs()
    fs.writeFileSync(path.join(dir, 'stdout.log'), logs.stdout)
    fs.writeFileSync(path.join(dir, 'stderr.log'), logs.stderr)
    await this.screenshot(path.join(dir, 'screenshot.png')).catch(() => {})
    return dir
  }

  async waitForNode(testId: string, options: { windowName?: string, timeout?: number, includeOffscreen?: boolean } = {}): Promise<CraftNodeSnapshot> {
    const win = options.windowName ?? 'main'
    const includeOffscreen = Boolean(options.includeOffscreen)
    await this.waitUntil((s) => {
      const w = s.windows.find(item => item.name === win) ?? s.windows[0]
      return Boolean(w?.nodes.some(n => n.id === testId && (includeOffscreen || n.visible)))
    }, `node "${testId}" to become ${includeOffscreen ? 'mounted' : 'visible'}`, options.timeout ?? this.defaultTimeout)
    return this.node(testId, win)!
  }

  async waitForText(text: string, options: { windowName?: string, timeout?: number, includeOffscreen?: boolean } = {}): Promise<this> {
    const win = options.windowName ?? 'main'
    const includeOffscreen = Boolean(options.includeOffscreen)
    const needle = text.toLowerCase()
    await this.waitUntil((s) => {
      const w = s.windows.find(item => item.name === win) ?? s.windows[0]
      if (!w)
        return false
      return w.nodes.some((n) => {
        if (!includeOffscreen && !n.visible)
          return false
        return `${n.value ?? ''} ${n.label ?? ''}`.toLowerCase().includes(needle)
      })
    }, `${includeOffscreen ? 'mounted' : 'visible'} text containing "${text}"`, options.timeout ?? this.defaultTimeout)
    return this
  }

  async waitForWindow(windowName: string, timeoutMs: number = this.defaultTimeout): Promise<CraftWindowSnapshot> {
    await this.waitUntil(
      s => s.windows.some(w => w.name === windowName && w.shown !== false),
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

  assertVisible(testId: string, windowName: string = 'main'): this {
    const n = this.node(testId, windowName)
    if (!n || !n.visible)
      throw new Error(`Expected node "${testId}" to be visible in window "${windowName}".`)
    return this
  }

  assertSee(text: string, windowName: string = 'main'): this {
    const needle = text.toLowerCase()
    const texts = this.visibleTexts(windowName)
    if (!texts.some(t => t.toLowerCase().includes(needle)))
      throw new Error(`Expected to see "${text}" in window "${windowName}". Visible texts: ${texts.slice(0, 20).join(' | ')}`)
    return this
  }

  assertDontSee(text: string, windowName: string = 'main'): this {
    const needle = text.toLowerCase()
    const texts = this.visibleTexts(windowName)
    if (texts.some(t => t.toLowerCase().includes(needle)))
      throw new Error(`Did not expect to see "${text}" in window "${windowName}".`)
    return this
  }

  assertAppearance(expected: 'dark' | 'light'): this {
    const actual = this.snapshot()?.appearance
    if (actual !== expected)
      throw new Error(`Expected Craft appearance "${expected}", got "${actual}".`)
    return this
  }

  assertActivationPolicy(expected: string): this {
    const actual = this.snapshot()?.activationPolicy
    if (actual !== expected)
      throw new Error(`Expected Craft activationPolicy "${expected}", got "${actual ?? 'unset'}".`)
    return this
  }

  assertColdStartUnder(maxMs: number): this {
    if (this.readyDurationMs === null)
      throw new Error('Call waitForReady() before assertColdStartUnder().')
    if (this.readyDurationMs > maxMs)
      throw new Error(`Craft cold start took ${this.readyDurationMs.toFixed(1)}ms (budget: ${maxMs}ms).`)
    return this
  }

  async assertNonBlankScreenshot(windowName: string = 'main', destPath?: string): Promise<this> {
    const shotPath = await this.screenshot(destPath, windowName)
    assertNonBlankImage(new Uint8Array(fs.readFileSync(shotPath)))
    return this
  }

  assertFrameTimeP95Under(maxMs: number, samples?: readonly number[]): this {
    const data = samples ?? this.snapshot()?.frameTimesMs ?? []
    if (data.length === 0)
      throw new Error('No frame time samples available on Craft snapshot.')
    craftGpu.assertFrameBudget(data, { maxP95Ms: maxMs })
    return this
  }

  async assertMemoryRssUnder(maxBudget: number | string): Promise<number> {
    if (!this.proc)
      throw new Error('Cannot measure RSS: Craft process is not running.')
    const limit = parseByteSize(maxBudget)
    const res = await command('ps', ['-o', 'rss=', '-p', String(this.proc.pid)]).run()
    const kb = Number.parseInt(res.stdout.trim(), 10)
    if (!Number.isFinite(kb))
      throw new Error(`Unable to read RSS for Craft PID ${this.proc.pid}.`)
    const bytes = kb * 1024
    if (bytes > limit)
      throw new Error(`Craft process RSS (${bytes} bytes) exceeded budget (${limit} bytes).`)
    return bytes
  }

  async quit(): Promise<void> {
    try {
      await this.sendAction({ action: 'quit' }, 600)
    }
    catch {}
  }

  async close(): Promise<void> {
    if (this.closed)
      return
    this.closed = true
    if (this.proc) {
      await this.quit()
      await terminateSubprocess(this.proc, 800)
      this.proc = null
    }
    if (this.ownsDir) {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true })
      }
      catch {}
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

// =============================================================================
// CraftAgentSession (Packaged Local Desktop Agent)
// =============================================================================

export class CraftAgentSession implements AsyncDisposable {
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
    return fetch(`${this.baseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`, { ...init, headers })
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

  async assertStatus(pathname: string, expectedStatus: number = 200): Promise<this> {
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
      await terminateSubprocess(this.proc, 1200)
      this.proc = null
    }
    try {
      fs.rmSync(this.cleanupDir, { recursive: true, force: true })
    }
    catch {}
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

// =============================================================================
// In-Memory `window.craft.*` Bridge Mock (Fast SDK & Hybrid Unit Tests)
// =============================================================================

export interface CraftBridgeCall {
  method: string
  args: unknown[]
  timestamp: number
}

export interface CraftBridgeMock extends Disposable {
  readonly platform: 'macos' | 'linux' | 'windows' | 'ios' | 'android'
  readonly bridge: Record<string, any>
  readonly calls: CraftBridgeCall[]
  dialogs: {
    onOpen: (fn: (opts?: unknown) => string[] | null) => void
    onSave: (fn: (opts?: unknown) => string | null) => void
    onConfirm: (fn: (msg: string) => boolean) => void
  }
  clipboard: {
    read: () => string
    write: (text: string) => void
  }
  emit: (event: string, payload?: unknown) => void
  assertCalled: (method: string, predicate?: (args: unknown[]) => boolean) => CraftBridgeMock
  assertNotCalled: (method: string) => CraftBridgeMock
  installOnGlobal: () => () => void
  reset: () => void
}

export function createCraftBridgeMock(options: { platform?: 'macos' | 'linux' | 'windows' | 'ios' | 'android' } = {}): CraftBridgeMock {
  const platform = options.platform ?? 'macos'
  const calls: CraftBridgeCall[] = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  let clipboardText = ''
  let openHandler: (opts?: unknown) => string[] | null = () => []
  let saveHandler: (opts?: unknown) => string | null = () => null
  let confirmHandler: (msg: string) => boolean = () => true
  let currentMenu: unknown[] = []
  let uninstallGlobal: (() => void) | null = null

  const record = (method: string, args: unknown[]): void => {
    calls.push({ method, args, timestamp: Date.now() })
  }

  const on = (event: string, cb: (payload: unknown) => void): (() => void) => {
    if (!listeners.has(event))
      listeners.set(event, new Set())
    listeners.get(event)!.add(cb)
    return () => listeners.get(event)?.delete(cb)
  }

  const emit = (event: string, payload?: unknown): void => {
    for (const cb of listeners.get(event) ?? [])
      cb(payload)
  }

  const bridge: Record<string, any> = {
    platform,
    menu: {
      set: async (items: unknown[]) => {
        record('menu.set', [items])
        currentMenu = items
      },
      get: () => currentMenu,
      onAction: (cb: (detail: unknown) => void) => on('menu:action', cb),
    },
    tray: {
      setTitle: async (title: string) => { record('tray.setTitle', [title]) },
      setTooltip: async (tooltip: string) => { record('tray.setTooltip', [tooltip]) },
      setMenu: async (items: unknown[]) => { record('tray.setMenu', [items]) },
      onClick: (cb: () => void) => on('tray:click', cb),
    },
    dialog: {
      showOpenDialog: async (opts?: unknown) => {
        record('dialog.showOpenDialog', [opts])
        return openHandler(opts)
      },
      showSaveDialog: async (opts?: unknown) => {
        record('dialog.showSaveDialog', [opts])
        return saveHandler(opts)
      },
      showAlert: async (msg: string) => { record('dialog.showAlert', [msg]) },
      showConfirm: async (msg: string) => {
        record('dialog.showConfirm', [msg])
        return confirmHandler(msg)
      },
    },
    clipboard: {
      readText: async () => {
        record('clipboard.readText', [])
        return clipboardText
      },
      writeText: async (text: string) => {
        record('clipboard.writeText', [text])
        clipboardText = text
      },
    },
    nativeUI: {
      showContextMenu: async (items: unknown[]) => { record('nativeUI.showContextMenu', [items]) },
      onContextMenuAction: (cb: (detail: unknown) => void) => on('contextMenu:action', cb),
    },
    deepLink: {
      onUrl: (cb: (url: string) => void) => on('deepLink:url', cb as (p: unknown) => void),
    },
    shortcuts: {
      register: async (accel: string, cb: () => void) => {
        record('shortcuts.register', [accel])
        return on(`shortcut:${accel}`, cb)
      },
    },
    haptics: {
      impact: async (style: string = 'medium') => { record('haptics.impact', [style]) },
      notification: async (type: string = 'success') => { record('haptics.notification', [type]) },
    },
    notifications: {
      send: async (payload: unknown) => { record('notifications.send', [payload]) },
    },
    app: {
      relaunch: async () => { record('app.relaunch', []) },
      quit: async () => { record('app.quit', []) },
      onSecondInstance: (cb: (args: string[]) => void) => on('app:secondInstance', cb as (p: unknown) => void),
    },
    onFileDrop: (cb: (files: string[]) => void) => on('fileDrop', cb as (p: unknown) => void),
  }

  const mockObj: CraftBridgeMock = {
    platform,
    bridge,
    calls,
    dialogs: {
      onOpen: (fn) => { openHandler = fn },
      onSave: (fn) => { saveHandler = fn },
      onConfirm: (fn) => { confirmHandler = fn },
    },
    clipboard: {
      read: () => clipboardText,
      write: (t: string) => { clipboardText = t },
    },
    emit,
    assertCalled(method: string, predicate?: (args: unknown[]) => boolean) {
      const matching = calls.filter(c => c.method === method)
      const ok = predicate ? matching.some(c => predicate(c.args)) : matching.length > 0
      if (!ok)
        throw new Error(`Expected Craft bridge method "${method}" to be called. Recorded: [${calls.map(c => c.method).join(', ')}]`)
      return mockObj
    },
    assertNotCalled(method: string) {
      if (calls.some(c => c.method === method))
        throw new Error(`Expected Craft bridge method "${method}" NOT to be called.`)
      return mockObj
    },
    installOnGlobal() {
      const g = globalThis as Record<string, any>
      const hadWindow = 'window' in g
      const prevWindow = g.window
      const prevCraft = g.window?.craft
      if (!g.window)
        g.window = {}
      g.window.craft = bridge
      uninstallGlobal = () => {
        if (!hadWindow)
          delete g.window
        else if (prevCraft === undefined)
          delete prevWindow.craft
        else
          prevWindow.craft = prevCraft
      }
      return uninstallGlobal
    },
    reset() {
      calls.length = 0
      listeners.clear()
      clipboardText = ''
      currentMenu = []
    },
    [Symbol.dispose]() {
      uninstallGlobal?.()
      mockObj.reset()
    },
  }

  return mockObj
}

// =============================================================================
// Packaging & Mobile Evidence Helpers (Symlink-Safe Bundle Hashing + No Silent Skips)
// =============================================================================

function* walkBundleEntries(dir: string, prefix: string = ''): Generator<{ relativePath: string, absolutePath: string }> {
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    if (fs.lstatSync(abs).isDirectory())
      yield* walkBundleEntries(abs, rel)
    else
      yield { relativePath: rel, absolutePath: abs }
  }
}

export interface CraftMobileLegOutcome {
  name: string
  status: 'passed' | 'failed'
  failures: string[]
  durationMs?: number
  screenshotPath?: string
  logPath?: string
}

export interface CraftMobileEvidenceReport {
  schemaVersion: 1
  generatedAt: string
  platform: 'ios' | 'android'
  status: 'passed' | 'failed'
  legs: CraftMobileLegOutcome[]
  error?: string
}

export interface CraftUpdateLifecycleOptions {
  v1: string
  v2: string
  installDir?: string
  verifyRollback?: boolean
  verifyRun?: (stagedPath: string, phase: 'v1' | 'v2' | 'rollback') => void | Promise<void>
}

export interface CraftUpdateLifecycleResult {
  v1Hash: string
  v2Hash: string
  rollbackHash?: string
  stagedPath: string
}

export interface CraftUpdateFeed {
  version: string
  url: string
  sha256: string
  signature?: string
  notes?: string
}

export interface CraftPackagingHelpers {
  hashArtifact: (artifactPath: string) => { sha256: string, kind: 'file' | 'tree' }
  assertBinarySizeUnder: (artifactPath: string, budget: number | string) => number
  assertMacBundleValid: (appBundlePath: string) => { executable: string, bundleId?: string }
  assertCodeSigned: (artifactPath: string) => Promise<void>
  verifyUpdateLifecycle: (options: CraftUpdateLifecycleOptions) => Promise<CraftUpdateLifecycleResult>
  assertEntitlements: (artifactOrPlistPath: string, options: { required?: readonly string[], forbidden?: readonly string[] }) => Promise<string[]>
  assertPrivacyUsageDescriptions: (appBundlePath: string, requiredKeys: readonly string[]) => void
  assertNoForbiddenDylibs: (binaryPath: string, options?: { forbiddenPatterns?: readonly RegExp[] }) => Promise<string[]>
  assertUpdateFeedValid: (feedOrPath: string | CraftUpdateFeed, options?: { publicKeyPem?: string, previousVersion?: string }) => CraftUpdateFeed
}

export interface CraftRendererContractDriver {
  createWidget: (type: string, props: Record<string, unknown>) => Promise<{ id: string, frame: [number, number, number, number], props: Record<string, unknown> }>
  updateWidget: (id: string, props: Record<string, unknown>) => Promise<Record<string, unknown>>
  dispatchEvent: (id: string, event: string) => Promise<boolean>
}

export interface CraftContractHelpers {
  verifyRenderer: (
    rendererName: string,
    driver: CraftRendererContractDriver,
    widgets?: ReadonlyArray<{ type: string, props: Record<string, unknown>, update?: Record<string, unknown>, event?: string }>,
  ) => Promise<{ renderer: string, passedWidgets: number }>
}

export interface CraftLinuxHelpers {
  withDisplay: <T>(fn: (ctx: { display: string, env: Record<string, string> }) => Promise<T>, options?: { displayNumber?: number, screen?: string }) => Promise<T>
}

export interface CraftMobileHelpers {
  buildEvidenceReport: (platform: 'ios' | 'android', legs: CraftMobileLegOutcome[], writePath?: string) => CraftMobileEvidenceReport
}

export interface CraftIosSimulator {
  udid: string
  name: string
  state: string
  runtime: string
}

export interface CraftTapSample {
  id?: string
  sentAt: number
  handledAt?: number
}

export interface CraftIosHelpers {
  isAvailable: () => Promise<boolean>
  listSimulators: () => Promise<CraftIosSimulator[]>
  boot: (udid: string) => Promise<void>
  install: (udid: string, appPath: string) => Promise<void>
  launch: (udid: string, bundleId: string, args?: string[]) => Promise<void>
  openUrl: (udid: string, url: string) => Promise<void>
  screenshot: (udid: string, destPath: string) => Promise<string>
  assertNoDroppedTaps: (taps: readonly CraftTapSample[], options?: { maxLatencyMs?: number }) => void
}

export interface CraftAndroidHelpers {
  isAvailable: () => Promise<boolean>
  listDevices: () => Promise<Array<{ serial: string, state: string }>>
  install: (serial: string, apkPath: string) => Promise<void>
  launch: (serial: string, component: string) => Promise<void>
  tap: (serial: string, x: number, y: number) => Promise<void>
  inputText: (serial: string, text: string) => Promise<void>
  screenshot: (serial: string, destPath: string) => Promise<string>
  logcat: (serial: string, lines?: number) => Promise<string>
}

export interface CraftGpuBudgetOptions {
  maxP95Ms?: number
  maxP99Ms?: number
  maxDroppedFrames?: number
  targetFps?: number
}

export interface CraftGpuBudgetResult {
  samples: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  droppedFrames: number
}

export interface CraftGpuHelpers {
  assertNonBlankPng: (pngPathOrBytes: string | Uint8Array) => void
  assertFrameBudget: (frameTimesMs: readonly number[], options?: CraftGpuBudgetOptions) => CraftGpuBudgetResult
}

export const craftPackaging: CraftPackagingHelpers = {
  hashArtifact(artifactPath: string): { sha256: string, kind: 'file' | 'tree' } {
    const resolved = path.resolve(artifactPath)
    if (!fs.existsSync(resolved))
      throw new Error(`Craft artifact not found: ${resolved}`)
    if (!fs.lstatSync(resolved).isDirectory())
      return { sha256: createHash('sha256').update(fs.readFileSync(resolved)).digest('hex'), kind: 'file' }

    const hash = createHash('sha256')
    for (const { relativePath, absolutePath } of walkBundleEntries(resolved)) {
      const stats = fs.lstatSync(absolutePath)
      hash.update(relativePath)
      if (stats.isSymbolicLink()) {
        hash.update('\u0002')
        hash.update(fs.readlinkSync(absolutePath))
      }
      else {
        hash.update(stats.mode & 0o111 ? '\u0001' : '\u0000')
        hash.update(fs.readFileSync(absolutePath))
      }
    }
    return { sha256: hash.digest('hex'), kind: 'tree' }
  },

  assertBinarySizeUnder(artifactPath: string, budget: number | string): number {
    const resolved = path.resolve(artifactPath)
    const maxBytes = parseByteSize(budget)
    let total = 0
    if (fs.lstatSync(resolved).isDirectory()) {
      for (const { absolutePath } of walkBundleEntries(resolved)) {
        const st = fs.lstatSync(absolutePath)
        if (!st.isSymbolicLink())
          total += st.size
      }
    }
    else {
      total = fs.lstatSync(resolved).size
    }
    if (total > maxBytes)
      throw new Error(`Craft artifact "${resolved}" size (${total} bytes) exceeded budget (${maxBytes} bytes).`)
    return total
  },

  assertMacBundleValid(appBundlePath: string): { executable: string, bundleId?: string } {
    const resolved = path.resolve(appBundlePath)
    const plistPath = path.join(resolved, 'Contents/Info.plist')
    if (!fs.existsSync(plistPath))
      throw new Error(`Invalid macOS .app bundle (missing Info.plist): ${resolved}`)
    const plist = fs.readFileSync(plistPath, 'utf8')
    const exeName = plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/)?.[1]?.trim()
    const bundleId = plist.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/)?.[1]?.trim()
    if (!exeName)
      throw new Error(`Info.plist missing CFBundleExecutable in ${resolved}`)
    const exePath = path.join(resolved, 'Contents/MacOS', exeName)
    if (!fs.existsSync(exePath))
      throw new Error(`macOS .app executable missing: ${exePath}`)
    return { executable: exePath, bundleId }
  },

  async assertCodeSigned(artifactPath: string): Promise<void> {
    const resolved = path.resolve(artifactPath)
    if (!fs.existsSync(resolved))
      throw new Error(`Artifact not found for codesign verification: ${resolved}`)
    if (process.platform !== 'darwin')
      return
    const res = await command('codesign', ['--verify', '--deep', '--strict', resolved]).run()
    if (res.exitCode !== 0)
      throw new Error(`codesign verification failed for ${resolved}:\n${res.stderr || res.stdout}`)
  },

  async verifyUpdateLifecycle(options: CraftUpdateLifecycleOptions): Promise<CraftUpdateLifecycleResult> {
    const v1Src = path.resolve(options.v1)
    const v2Src = path.resolve(options.v2)
    if (!fs.existsSync(v1Src))
      throw new Error(`Update lifecycle v1 artifact not found: ${v1Src}`)
    if (!fs.existsSync(v2Src))
      throw new Error(`Update lifecycle v2 artifact not found: ${v2Src}`)

    const v1Expected = craftPackaging.hashArtifact(v1Src).sha256
    const v2Expected = craftPackaging.hashArtifact(v2Src).sha256
    if (v1Expected === v2Expected)
      throw new Error('Update lifecycle requires distinct v1 and v2 artifacts, but their SHA-256 hashes are identical.')

    const ownsDir = !options.installDir
    const workDir = options.installDir ? path.resolve(options.installDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft-update-'))
    const targetName = path.basename(v1Src)
    const stagedPath = path.join(workDir, targetName)
    const backupPath = path.join(workDir, `${targetName}.backup`)

    const copyArtifact = (src: string, dst: string): void => {
      fs.rmSync(dst, { recursive: true, force: true })
      fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true })
    }

    try {
      // Phase 1: Install v1
      copyArtifact(v1Src, stagedPath)
      const v1StagedHash = craftPackaging.hashArtifact(stagedPath).sha256
      if (v1StagedHash !== v1Expected)
        throw new Error(`v1 staged hash mismatch (${v1StagedHash} !== ${v1Expected})`)
      await options.verifyRun?.(stagedPath, 'v1')

      // Phase 2: Backup v1 and upgrade to v2
      copyArtifact(stagedPath, backupPath)
      copyArtifact(v2Src, stagedPath)
      const v2StagedHash = craftPackaging.hashArtifact(stagedPath).sha256
      if (v2StagedHash !== v2Expected)
        throw new Error(`v2 staged hash mismatch (${v2StagedHash} !== ${v2Expected})`)
      await options.verifyRun?.(stagedPath, 'v2')

      // Phase 3: Optional rollback to v1
      let rollbackHash: string | undefined
      if (options.verifyRollback !== false) {
        copyArtifact(backupPath, stagedPath)
        rollbackHash = craftPackaging.hashArtifact(stagedPath).sha256
        if (rollbackHash !== v1Expected)
          throw new Error(`Rollback hash mismatch: expected v1 hash ${v1Expected}, got ${rollbackHash}`)
        await options.verifyRun?.(stagedPath, 'rollback')
      }

      return { v1Hash: v1StagedHash, v2Hash: v2StagedHash, rollbackHash, stagedPath }
    }
    finally {
      if (ownsDir)
        fs.rmSync(workDir, { recursive: true, force: true })
    }
  },

  async assertEntitlements(
    artifactOrPlistPath: string,
    options: { required?: readonly string[], forbidden?: readonly string[] },
  ): Promise<string[]> {
    const resolved = path.resolve(artifactOrPlistPath)
    if (!fs.existsSync(resolved))
      throw new Error(`Entitlements source not found: ${resolved}`)
    let xml = ''
    if (resolved.endsWith('.plist') || resolved.endsWith('.xml')) {
      xml = fs.readFileSync(resolved, 'utf8')
    }
    else if (process.platform === 'darwin') {
      const res = await command('codesign', ['-d', '--entitlements', ':-', resolved]).run()
      xml = `${res.stdout}\n${res.stderr}`
    }
    const keys = Array.from(xml.matchAll(/<key>([^<]+)<\/key>\s*<(true|string|array)/g)).map(m => m[1])
    const keySet = new Set(keys)

    for (const req of options.required ?? []) {
      if (!keySet.has(req))
        throw new Error(`Missing required entitlement "${req}" in ${resolved}. Found: [${keys.join(', ')}]`)
    }
    for (const bad of options.forbidden ?? []) {
      if (keySet.has(bad))
        throw new Error(`Forbidden entitlement "${bad}" present in ${resolved}!`)
    }
    return keys
  },

  assertPrivacyUsageDescriptions(appBundlePath: string, requiredKeys: readonly string[]): void {
    const resolved = path.resolve(appBundlePath)
    const plistPath = resolved.endsWith('Info.plist') ? resolved : path.join(resolved, 'Contents/Info.plist')
    if (!fs.existsSync(plistPath))
      throw new Error(`Info.plist not found at ${plistPath}`)
    const xml = fs.readFileSync(plistPath, 'utf8')
    for (const key of requiredKeys) {
      const re = new RegExp(`<key>${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</key>\\s*<string>([^<]+)</string>`)
      const m = re.exec(xml)
      if (!m || !m[1].trim())
        throw new Error(`Info.plist at ${plistPath} is missing a non-empty "${key}" privacy usage description.`)
    }
  },

  async assertNoForbiddenDylibs(
    binaryPath: string,
    options: { forbiddenPatterns?: readonly RegExp[] } = {},
  ): Promise<string[]> {
    const resolved = path.resolve(binaryPath)
    if (!fs.existsSync(resolved))
      throw new Error(`Binary not found for dylib linkage audit: ${resolved}`)
    const forbidden = options.forbiddenPatterns ?? [/\/opt\/homebrew\//, /\/usr\/local\/Cellar\//, /\/Users\//]

    let lines: string[] = []
    if (process.platform === 'darwin') {
      const res = await command('otool', ['-L', resolved]).run()
      res.assertSucceeded()
      lines = res.stdout.split(/\r?\n/).slice(1).map(l => l.trim().split(/\s+/)[0]).filter(Boolean)
    }
    else if (process.platform === 'linux') {
      const res = await command('ldd', [resolved]).run()
      if (res.exitCode === 0)
        lines = res.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    }

    const violations: string[] = []
    for (const lib of lines) {
      for (const re of forbidden) {
        if (re.test(lib))
          violations.push(`${lib} (matched ${re})`)
      }
    }
    if (violations.length > 0)
      throw new Error(`Forbidden dynamic library linkage in ${resolved}:\n  - ${violations.join('\n  - ')}`)

    return lines
  },

  assertUpdateFeedValid(
    feedOrPath: string | CraftUpdateFeed,
    options: { publicKeyPem?: string, previousVersion?: string } = {},
  ): CraftUpdateFeed {
    const feed: CraftUpdateFeed = typeof feedOrPath === 'string'
      ? JSON.parse(fs.readFileSync(path.resolve(feedOrPath), 'utf8')) as CraftUpdateFeed
      : feedOrPath

    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(feed.version ?? ''))
      throw new Error(`Invalid semver version in update feed: "${String(feed.version)}"`)
    if (!/^https?:\/\//.test(feed.url ?? ''))
      throw new Error(`Invalid update feed download URL: "${String(feed.url)}"`)
    if (!/^[a-f0-9]{64}$/i.test(feed.sha256 ?? ''))
      throw new Error(`Invalid SHA-256 checksum in update feed: "${String(feed.sha256)}"`)

    if (options.previousVersion) {
      const toTuple = (v: string): number[] => v.split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0)
      const [a1, a2, a3] = toTuple(feed.version)
      const [b1, b2, b3] = toTuple(options.previousVersion)
      const newer = a1 > b1 || (a1 === b1 && a2 > b2) || (a1 === b1 && a2 === b2 && a3 > b3)
      if (!newer)
        throw new Error(`Update feed version ${feed.version} is not strictly newer than previous version ${options.previousVersion}.`)
    }

    if (options.publicKeyPem) {
      if (!feed.signature)
        throw new Error('Update feed is missing required cryptographic signature.')
      const canonical = `${feed.version}:${feed.url}:${feed.sha256}`
      const ok = cryptoVerify(
        null,
        Buffer.from(canonical, 'utf8'),
        options.publicKeyPem,
        Buffer.from(feed.signature, 'base64'),
      )
      if (!ok)
        throw new Error('Update feed Ed25519 signature verification failed!')
    }

    return feed
  },
}

export const craftContract: CraftContractHelpers = {
  async verifyRenderer(
    rendererName: string,
    driver: CraftRendererContractDriver,
    widgets: ReadonlyArray<{ type: string, props: Record<string, unknown>, update?: Record<string, unknown>, event?: string }> = [
      { type: 'Button', props: { label: 'Click' }, update: { label: 'Clicked' }, event: 'press' },
      { type: 'TextField', props: { value: 'hello' }, update: { value: 'world' }, event: 'change' },
    ],
  ): Promise<{ renderer: string, passedWidgets: number }> {
    let passedWidgets = 0
    for (const spec of widgets) {
      const created = await driver.createWidget(spec.type, spec.props)
      if (!created.id)
        throw new Error(`[${rendererName}] createWidget(${spec.type}) returned empty id.`)
      if (created.frame[2] <= 0 || created.frame[3] <= 0)
        throw new Error(`[${rendererName}] widget ${spec.type}#${created.id} has non-positive frame ${JSON.stringify(created.frame)}.`)
      if (spec.update) {
        const nextProps = await driver.updateWidget(created.id, spec.update)
        for (const [k, v] of Object.entries(spec.update)) {
          if (JSON.stringify(nextProps[k]) !== JSON.stringify(v))
            throw new Error(`[${rendererName}] updateWidget(${spec.type}) did not apply prop "${k}"=${JSON.stringify(v)}.`)
        }
      }
      if (spec.event) {
        const handled = await driver.dispatchEvent(created.id, spec.event)
        if (!handled)
          throw new Error(`[${rendererName}] widget ${spec.type} did not handle event "${spec.event}".`)
      }
      passedWidgets++
    }
    return { renderer: rendererName, passedWidgets }
  },
}

export const craftLinux: CraftLinuxHelpers = {
  async withDisplay<T>(
    fn: (ctx: { display: string, env: Record<string, string> }) => Promise<T>,
    options: { displayNumber?: number, screen?: string } = {},
  ): Promise<T> {
    if (process.platform !== 'linux') {
      const display = process.env.DISPLAY ?? ':0'
      return await fn({ display, env: { DISPLAY: display } })
    }
    const displayNum = options.displayNumber ?? (90 + Math.floor(Math.random() * 50))
    const display = `:${displayNum}`
    const xvfb = Bun.spawn(['Xvfb', display, '-screen', '0', options.screen ?? '1280x800x24'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    await sleep(200)
    try {
      return await fn({ display, env: { DISPLAY: display } })
    }
    finally {
      await terminateSubprocess(xvfb, 800)
    }
  },
}

export const craftIos: CraftIosHelpers = {
  async isAvailable(): Promise<boolean> {
    if (process.platform !== 'darwin')
      return false
    const res = await command('xcrun', ['simctl', 'help']).run()
    return res.exitCode === 0
  },

  async listSimulators(): Promise<CraftIosSimulator[]> {
    const res = await command('xcrun', ['simctl', 'list', 'devices', '-j']).run()
    res.assertSucceeded()
    const parsed = JSON.parse(res.stdout) as { devices?: Record<string, Array<{ udid: string, name: string, state: string }>> }
    const out: CraftIosSimulator[] = []
    for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
      for (const dev of list)
        out.push({ udid: dev.udid, name: dev.name, state: dev.state, runtime })
    }
    return out
  },

  async boot(udid: string): Promise<void> {
    const res = await command('xcrun', ['simctl', 'boot', udid]).run()
    if (res.exitCode !== 0 && !res.stderr.includes('Unable to boot device in current state: Booted'))
      res.assertSucceeded()
  },

  async install(udid: string, appPath: string): Promise<void> {
    const res = await command('xcrun', ['simctl', 'install', udid, path.resolve(appPath)]).run()
    res.assertSucceeded()
  },

  async launch(udid: string, bundleId: string, args: string[] = []): Promise<void> {
    const res = await command('xcrun', ['simctl', 'launch', udid, bundleId, ...args]).run()
    res.assertSucceeded()
  },

  async openUrl(udid: string, url: string): Promise<void> {
    const res = await command('xcrun', ['simctl', 'openurl', udid, url]).run()
    res.assertSucceeded()
  },

  async screenshot(udid: string, destPath: string): Promise<string> {
    const abs = path.resolve(destPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const res = await command('xcrun', ['simctl', 'io', udid, 'screenshot', abs]).run()
    res.assertSucceeded()
    return abs
  },

  assertNoDroppedTaps(taps: readonly CraftTapSample[], options: { maxLatencyMs?: number } = {}): void {
    const maxLatency = options.maxLatencyMs ?? 300
    const dropped = taps.filter(t => t.handledAt === undefined)
    if (dropped.length > 0)
      throw new Error(`Detected ${dropped.length} dropped tap(s) out of ${taps.length} (${dropped.map(d => d.id ?? d.sentAt).join(', ')}).`)
    const slow = taps.filter(t => (t.handledAt! - t.sentAt) > maxLatency)
    if (slow.length > 0) {
      const worst = Math.max(...slow.map(t => t.handledAt! - t.sentAt))
      throw new Error(`Detected ${slow.length} delayed tap(s) exceeding ${maxLatency}ms budget (worst: ${worst.toFixed(1)}ms).`)
    }
  },
}

export const craftAndroid: CraftAndroidHelpers = {
  async isAvailable(): Promise<boolean> {
    const res = await command('adb', ['version']).run().catch(() => null)
    return Boolean(res && res.exitCode === 0)
  },

  async listDevices(): Promise<Array<{ serial: string, state: string }>> {
    const res = await command('adb', ['devices']).run()
    res.assertSucceeded()
    const lines = res.stdout.split(/\r?\n/).slice(1).map(l => l.trim()).filter(Boolean)
    return lines.map((line) => {
      const [serial, state = 'unknown'] = line.split(/\s+/)
      return { serial, state }
    })
  },

  async install(serial: string, apkPath: string): Promise<void> {
    const res = await command('adb', ['-s', serial, 'install', '-r', path.resolve(apkPath)]).run()
    res.assertSucceeded()
  },

  async launch(serial: string, component: string): Promise<void> {
    const res = await command('adb', ['-s', serial, 'shell', 'am', 'start', '-n', component]).run()
    res.assertSucceeded()
  },

  async tap(serial: string, x: number, y: number): Promise<void> {
    const res = await command('adb', ['-s', serial, 'shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]).run()
    res.assertSucceeded()
  },

  async inputText(serial: string, text: string): Promise<void> {
    const escaped = text.replace(/\s+/g, '%s')
    const res = await command('adb', ['-s', serial, 'shell', 'input', 'text', escaped]).run()
    res.assertSucceeded()
  },

  async screenshot(serial: string, destPath: string): Promise<string> {
    const abs = path.resolve(destPath)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const remote = `/sdcard/besting-shot-${Date.now()}.png`
    const cap = await command('adb', ['-s', serial, 'shell', 'screencap', '-p', remote]).run()
    cap.assertSucceeded()
    const pull = await command('adb', ['-s', serial, 'pull', remote, abs]).run()
    pull.assertSucceeded()
    await command('adb', ['-s', serial, 'shell', 'rm', '-f', remote]).run().catch(() => {})
    return abs
  },

  async logcat(serial: string, lines: number = 200): Promise<string> {
    const res = await command('adb', ['-s', serial, 'logcat', '-d', '-t', String(lines)]).run()
    res.assertSucceeded()
    return res.stdout
  },
}

export const craftGpu: CraftGpuHelpers = {
  assertNonBlankPng(pngPathOrBytes: string | Uint8Array): void {
    const bytes = typeof pngPathOrBytes === 'string'
      ? new Uint8Array(fs.readFileSync(path.resolve(pngPathOrBytes)))
      : pngPathOrBytes
    assertNonBlankImage(bytes)
  },

  assertFrameBudget(frameTimesMs: readonly number[], options: CraftGpuBudgetOptions = {}): CraftGpuBudgetResult {
    if (frameTimesMs.length === 0)
      throw new Error('Cannot evaluate GPU frame budget with 0 frame samples.')
    const sorted = [...frameTimesMs].sort((a, b) => a - b)
    const pct = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
    const p50Ms = pct(50)
    const p95Ms = pct(95)
    const p99Ms = pct(99)
    const targetBudgetMs = 1000 / (options.targetFps ?? 60)
    const droppedFrames = frameTimesMs.filter(ms => ms > targetBudgetMs * 1.25).length

    if (options.maxP95Ms !== undefined && p95Ms > options.maxP95Ms)
      throw new Error(`GPU frame time p95 (${p95Ms.toFixed(2)}ms) exceeded budget (${options.maxP95Ms}ms).`)
    if (options.maxP99Ms !== undefined && p99Ms > options.maxP99Ms)
      throw new Error(`GPU frame time p99 (${p99Ms.toFixed(2)}ms) exceeded budget (${options.maxP99Ms}ms).`)
    if (options.maxDroppedFrames !== undefined && droppedFrames > options.maxDroppedFrames)
      throw new Error(`GPU dropped ${droppedFrames} frame(s) (> ${(targetBudgetMs * 1.25).toFixed(1)}ms), budget is ${options.maxDroppedFrames}.`)

    return { samples: frameTimesMs.length, p50Ms, p95Ms, p99Ms, droppedFrames }
  },
}

export const craftMobile: CraftMobileHelpers = {
  buildEvidenceReport(platform: 'ios' | 'android', legs: CraftMobileLegOutcome[], writePath?: string): CraftMobileEvidenceReport {
    let error: string | undefined
    if (legs.length === 0)
      error = 'No mobile E2E legs executed (empty runs are treated as failures).'
    const failed = legs.filter(l => l.status === 'failed')
    if (!error && failed.length > 0)
      error = failed.map(l => `${l.name}: ${l.failures.join('; ')}`).join('\n')

    const report: CraftMobileEvidenceReport = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      platform,
      status: error ? 'failed' : 'passed',
      legs,
      ...(error ? { error } : {}),
    }

    if (writePath) {
      fs.mkdirSync(path.dirname(path.resolve(writePath)), { recursive: true })
      fs.writeFileSync(path.resolve(writePath), `${JSON.stringify(report, null, 2)}\n`)
    }

    if (error)
      throw new Error(`Craft ${platform} E2E failed:\n${error}`)

    return report
  },
}

// =============================================================================
// Public `craft` Driver Facade (Explicit Interface for `isolatedDeclarations`)
// =============================================================================

export interface CraftDriver {
  launch: (options: CraftLaunchOptions) => Promise<CraftApp>
  withApp: <T>(options: CraftLaunchOptions, fn: (app: CraftApp) => Promise<T>) => Promise<T>
  probeAgent: (options: CraftAgentProbeOptions) => Promise<CraftAgentSession>
  mockBridge: (options?: { platform?: 'macos' | 'linux' | 'windows' | 'ios' | 'android' }) => CraftBridgeMock
  packaging: CraftPackagingHelpers
  mobile: CraftMobileHelpers
  ios: CraftIosHelpers
  android: CraftAndroidHelpers
  gpu: CraftGpuHelpers
  contract: CraftContractHelpers
  linux: CraftLinuxHelpers
}

export const craft: CraftDriver = {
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

  async withApp<T>(options: CraftLaunchOptions, fn: (app: CraftApp) => Promise<T>): Promise<T> {
    await using app = await craft.launch(options)
    await app.waitForReady()
    return await fn(app)
  },

  async probeAgent(options: CraftAgentProbeOptions): Promise<CraftAgentSession> {
    const exe = resolveExecutable(options.appPath, options.executable)
    if (!fs.existsSync(exe))
      throw new Error(`Craft agent executable not found: ${exe}`)

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-craft-agent-'))
    let proc: Subprocess | null = null

    try {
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
        `printf '{"apiUrl":"%s","launchToken":"%s"}\\n' "$API_URL" "$STACKS_DESKTOP_LAUNCH_TOKEN" > "${readyFile}"`,
        'while true; do sleep 1; done',
        '',
      ].join('\n'), { mode: 0o755 })

      const bundleRes = options.appPath.endsWith('.app')
        ? path.join(path.resolve(options.appPath), 'Contents/Resources/native-screen.js')
        : path.join(tempDir, 'dummy-screen.js')
      if (!fs.existsSync(bundleRes))
        fs.writeFileSync(bundleRes, '// stub\n')

      const port = options.port ?? allocatePort()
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

      proc = Bun.spawn([exe], {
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

      if (!ready?.apiUrl || !ready?.launchToken)
        throw new Error(`Timed out after ${timeout}ms waiting for Craft agent to launch probe host.`)

      const unauth = await fetch(`${ready.apiUrl}/native/session`)
      if (unauth.status !== 403)
        throw new Error(`Expected unauthenticated GET /native/session to return 403, got ${unauth.status}.`)

      const authRes = await fetch(`${ready.apiUrl}/native/session`, {
        headers: { 'x-stacks-launch-token': ready.launchToken },
      })
      if (authRes.status !== 200)
        throw new Error(`Expected authenticated GET /native/session to return 200, got ${authRes.status}.`)

      const rawCookie = authRes.headers.get('set-cookie') || ''
      const cookie = rawCookie.split(';')[0]?.trim() || ''
      if (!cookie)
        throw new Error('GET /native/session returned 200 without a Set-Cookie header.')

      return new CraftAgentSession({
        baseUrl: ready.apiUrl,
        launchToken: ready.launchToken,
        cookie,
        proc,
        cleanupDir: tempDir,
      })
    }
    catch (err) {
      if (proc)
        killProcessTree(proc.pid, 'SIGKILL')
      try {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
      catch {}
      throw err
    }
  },

  mockBridge: createCraftBridgeMock,
  packaging: craftPackaging,
  mobile: craftMobile,
  ios: craftIos,
  android: craftAndroid,
  gpu: craftGpu,
  contract: craftContract,
  linux: craftLinux,
}
