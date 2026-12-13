/**
 * Browser Testing Module (`besting/browser`)
 *
 * Zero-dependency Playwright + Laravel Dusk-inspired browser testing powered by
 * Chrome DevTools Protocol (CDP), auto-waiting strict locators, Fetch route
 * interception, WCAG accessibility audits, visual snapshot diffing, and
 * process-group-safe cleanup.
 */
import type { Subprocess } from 'bun'
import type { A11yAuditOptions, A11yAuditResult } from './a11y'
import type { VisualSnapshotOptions, VisualSnapshotResult } from './snapshots'
import { expect } from 'bun:test'
import { Buffer } from 'node:buffer'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { buildBrowserA11yScript, formatA11yViolations } from './a11y'
import { prepareMacChrome } from './chrome'
import { allocatePort, sleep, terminateSubprocess } from './process'
import { assertNonBlankImage, assertVisualSnapshot } from './snapshots'

export type BrowserType = 'chromium' | 'firefox'

export interface BrowserOptions {
  browser?: BrowserType
  headless?: boolean
  width?: number
  height?: number
  timeout?: number
  slowMo?: number
  devtools?: boolean
  executablePath?: string
  /** On macOS, clone Chrome without GoogleUpdater keys to prevent mid-run SIGTERM. */
  isolateMacUpdater?: boolean
  /** Path to an unpacked Chrome extension directory to load on startup. */
  extensionPath?: string
}

export interface HarEntry {
  startedDateTime: string
  time: number
  request: {
    method: string
    url: string
    headers: Array<{ name: string, value: string }>
  }
  response: {
    status: number
    statusText: string
    headers: Array<{ name: string, value: string }>
    content: { size: number, mimeType: string, text: string }
  }
}

export interface HarArchive {
  log: {
    version: '1.2'
    creator: { name: 'besting', version: string }
    entries: HarEntry[]
  }
}

export interface PageDownload {
  filename: string
  path: string
  bytes: () => Uint8Array
  text: () => string
  assertFilename: (expected: string | RegExp) => PageDownload
}

export interface FrameLocatorHandle {
  text: (selector: string) => Promise<string>
  click: (selector: string) => Promise<void>
  fill: (selector: string, value: string) => Promise<void>
  assertSee: (text: string) => Promise<void>
}

export type ViewportPreset = 'mobile' | 'tablet' | 'desktop' | { name: string, width: number, height: number }

export interface ElementHandle {
  click: () => Promise<void>
  type: (text: string) => Promise<void>
  clear: () => Promise<void>
  value: () => Promise<string>
  text: () => Promise<string>
  getAttribute: (name: string) => Promise<string | null>
  isVisible: () => Promise<boolean>
  isEnabled: () => Promise<boolean>
  screenshot: () => Promise<Buffer>
}

export interface PageScreenshotOptions {
  path?: string
  fullPage?: boolean
  type?: 'png' | 'jpeg'
  quality?: number
}

export interface RouteFulfillOptions {
  status?: number
  headers?: Record<string, string>
  body?: string
  json?: unknown
  contentType?: string
}

export interface InterceptedRoute {
  url: string
  method: string
  headers: Record<string, string>
  fulfill: (options: RouteFulfillOptions) => Promise<void>
  continue: () => Promise<void>
  abort: (reason?: string) => Promise<void>
}

export interface NetworkRecord {
  requestId: string
  url: string
  method: string
  status?: number
  failed?: boolean
  errorText?: string
  timestamp: number
}

export interface PageLocator {
  count: () => Promise<number>
  first: () => PageLocator
  last: () => PageLocator
  nth: (index: number) => PageLocator
  filter: (options: { hasText?: string | RegExp }) => PageLocator
  click: (options?: { timeout?: number }) => Promise<void>
  fill: (text: string, options?: { timeout?: number }) => Promise<void>
  type: (text: string, options?: { timeout?: number }) => Promise<void>
  text: (options?: { timeout?: number }) => Promise<string>
  value: (options?: { timeout?: number }) => Promise<string>
  getAttribute: (name: string, options?: { timeout?: number }) => Promise<string | null>
  isVisible: () => Promise<boolean>
  isEnabled: () => Promise<boolean>
  assertVisible: (options?: { timeout?: number }) => Promise<PageLocator>
  assertHidden: (options?: { timeout?: number }) => Promise<PageLocator>
  assertText: (expected: string | RegExp, options?: { timeout?: number }) => Promise<PageLocator>
  assertCount: (expected: number, options?: { timeout?: number }) => Promise<PageLocator>
}

/** Compute the center point of a 4-vertex CDP quad `[x1, y1, x2, y2, x3, y3, x4, y4]`. */
function quadCenter(quad: number[]): [number, number] {
  if (quad.length >= 8) {
    const cx = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
    const cy = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
    return [cx, cy]
  }
  return [quad[0] ?? 0, quad[1] ?? 0]
}

export function getBundledChromiumPath(): string {
  const homeDir = os.homedir()
  const bestingDir = path.join(homeDir, '.besting')
  const platform = process.platform
  const arch = process.arch

  if (platform === 'darwin') {
    if (arch === 'arm64')
      return path.join(bestingDir, 'chromium-mac-arm64', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
    return path.join(bestingDir, 'chromium-mac-x64', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')
  }
  if (platform === 'linux')
    return path.join(bestingDir, 'chromium-linux', 'chrome-linux', 'chrome')
  if (platform === 'win32')
    return path.join(bestingDir, 'chromium-win64', 'chrome-win', 'chrome.exe')
  return ''
}

export function findChrome(): string | null {
  const envPath = process.env.BESTING_CHROME_PATH || process.env.CHROME_PATH
  if (envPath && fs.existsSync(envPath))
    return envPath

  const bundledPath = getBundledChromiumPath()
  if (bundledPath && fs.existsSync(bundledPath))
    return bundledPath

  const chromePaths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Arc.app/Contents/MacOS/Arc',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]

  for (const chromePath of chromePaths) {
    if (fs.existsSync(chromePath))
      return chromePath
  }
  return null
}

export function findFirefox(): string | null {
  const firefoxPaths = [
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/usr/bin/firefox',
    '/usr/bin/firefox-esr',
    '/snap/bin/firefox',
    'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
  ]
  for (const firefoxPath of firefoxPaths) {
    if (fs.existsSync(firefoxPath))
      return firefoxPath
  }
  return null
}

// =============================================================================
// Chrome DevTools Protocol Client (with `.once`, `.off`, and close safety)
// =============================================================================

class CDPClient {
  private ws: WebSocket | null = null
  private messageId = 0
  private callbacks = new Map<number, { resolve: (val: any) => void, reject: (err: Error) => void }>()
  private eventHandlers = new Map<string, Set<(params: any) => void>>()
  closed = false

  constructor(private wsUrl: string) {}

  async connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl)

      this.ws.onopen = () => resolve()
      this.ws.onerror = (error) => reject(new Error(`CDP WebSocket error: ${String(error)}`))
      this.ws.onclose = () => {
        this.closed = true
        for (const cb of this.callbacks.values())
          cb.reject(new Error('CDP WebSocket closed before response arrived'))
        this.callbacks.clear()
      }

      this.ws.onmessage = (event) => {
        const message = JSON.parse(event.data as string)
        if (message.id !== undefined) {
          const cb = this.callbacks.get(message.id)
          if (cb) {
            this.callbacks.delete(message.id)
            if (message.error)
              cb.reject(new Error(message.error.message || JSON.stringify(message.error)))
            else
              cb.resolve(message.result)
          }
        }
        else if (message.method) {
          const handlers = this.eventHandlers.get(message.method)
          if (handlers) {
            for (const handler of [...handlers])
              handler(message.params)
          }
        }
      }
    })
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.ws || this.closed)
      throw new Error(`CDP WebSocket not connected while calling ${method}`)
    return new Promise((resolve, reject) => {
      const id = ++this.messageId
      this.callbacks.set(id, { resolve, reject })
      this.ws!.send(JSON.stringify({ id, method, params }))
    })
  }

  on(event: string, handler: (params: any) => void): () => void {
    if (!this.eventHandlers.has(event))
      this.eventHandlers.set(event, new Set())
    const set = this.eventHandlers.get(event)!
    set.add(handler)
    return () => set.delete(handler)
  }

  once(event: string, handler: (params: any) => void): () => void {
    const off = this.on(event, (params) => {
      off()
      handler(params)
    })
    return off
  }

  off(event: string, handler: (params: any) => void): void {
    this.eventHandlers.get(event)?.delete(handler)
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.ws) {
      try {
        this.ws.close()
      }
      catch {}
      this.ws = null
    }
    this.callbacks.clear()
    this.eventHandlers.clear()
  }
}

// =============================================================================
// Browser Page (CDP)
// =============================================================================

export class Page implements AsyncDisposable {
  private client: CDPClient
  private timeout: number
  private enabledDomains = new Set<string>()
  private consoleLogs: Array<{ type: string, message: string, timestamp: number }> = []
  private pageErrors: string[] = []
  private networkRequests = new Map<string, NetworkRecord>()
  private routeHandlers: Array<{ pattern: string, handler: (route: InterceptedRoute) => void | Promise<void> }> = []
  private fetchListening = false
  // eslint-disable-next-line pickier/no-unused-vars
  private dialogHandler: ((message: string) => boolean | string | Promise<boolean | string>) | null = null
  private dialogListening = false
  private auditingInitialized = false

  constructor(client: CDPClient, timeout: number = 30_000) {
    this.client = client
    this.timeout = timeout
  }

  private async ensureDomain(domain: 'Page' | 'DOM' | 'Runtime' | 'Network' | 'Log' | 'Fetch'): Promise<void> {
    if (this.enabledDomains.has(domain))
      return
    await this.client.send(`${domain}.enable`)
    this.enabledDomains.add(domain)
  }

  async initAuditing(): Promise<void> {
    if (this.auditingInitialized)
      return
    this.auditingInitialized = true
    await this.ensureDomain('Runtime')
    await this.ensureDomain('Log')
    await this.ensureDomain('Network')

    this.client.on('Runtime.consoleAPICalled', (params: any) => {
      const message = (params.args ?? []).map((arg: any) => arg.value ?? arg.description ?? '').join(' ')
      this.consoleLogs.push({ type: params.type, message, timestamp: Date.now() })
    })

    this.client.on('Runtime.exceptionThrown', (params: any) => {
      const text = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Uncaught page error'
      this.pageErrors.push(text)
    })

    this.client.on('Log.entryAdded', (params: any) => {
      this.consoleLogs.push({
        type: params.entry?.level ?? 'log',
        message: params.entry?.text ?? '',
        timestamp: Date.now(),
      })
    })

    this.client.on('Network.requestWillBeSent', (params: any) => {
      this.networkRequests.set(params.requestId, {
        requestId: params.requestId,
        url: params.request?.url ?? '',
        method: params.request?.method ?? 'GET',
        timestamp: Date.now(),
      })
    })

    this.client.on('Network.responseReceived', (params: any) => {
      const rec = this.networkRequests.get(params.requestId)
      if (rec)
        rec.status = params.response?.status
    })

    this.client.on('Network.loadingFailed', (params: any) => {
      const rec = this.networkRequests.get(params.requestId)
      if (rec) {
        rec.failed = true
        rec.errorText = params.errorText
      }
    })
  }

  async navigate(url: string): Promise<void> {
    await this.initAuditing()
    await this.ensureDomain('Page')
    const waitLoad = this.waitForNavigation()
    await this.client.send('Page.navigate', { url })
    await waitLoad
  }

  async goto(url: string): Promise<void> {
    return this.navigate(url)
  }

  async visit(url: string): Promise<void> {
    return this.navigate(url)
  }

  async setContent(html: string): Promise<void> {
    await this.initAuditing()
    await this.ensureDomain('Page')
    const { frameTree } = await this.client.send('Page.getFrameTree')
    await this.client.send('Page.setDocumentContent', {
      frameId: frameTree.frame.id,
      html,
    })
  }

  async waitForNavigation(options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? this.timeout
    return new Promise((resolve, reject) => {
      let off: (() => void) | undefined
      const timer = setTimeout(() => {
        off?.()
        reject(new Error(`Navigation timeout after ${timeout}ms`))
      }, timeout)

      off = this.client.once('Page.loadEventFired', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  async waitForUrl(pattern: string | RegExp, options?: { timeout?: number }): Promise<string> {
    const timeout = options?.timeout ?? this.timeout
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const current = await this.url()
      const matched = pattern instanceof RegExp ? pattern.test(current) : current.includes(pattern)
      if (matched)
        return current
      await sleep(50)
    }
    throw new Error(`Timed out after ${timeout}ms waiting for URL matching ${String(pattern)}`)
  }

  async waitForFunction<T>(fn: (...args: any[]) => T, options: { timeout?: number, args?: any[] } = {}): Promise<NonNullable<T>> {
    const timeout = options.timeout ?? this.timeout
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const result = await this.evaluate(fn, ...(options.args ?? []))
      if (result)
        return result as NonNullable<T>
      await sleep(50)
    }
    throw new Error(`Timed out after ${timeout}ms waiting for page function predicate`)
  }

  async waitForSelector(selector: string, options?: { timeout?: number, visible?: boolean }): Promise<ElementHandle> {
    const timeout = options?.timeout ?? this.timeout
    const startTime = Date.now()

    while (Date.now() - startTime < timeout) {
      const element = await this.querySelector(selector)
      if (element) {
        if (!options?.visible || (await element.isVisible()))
          return element
      }
      await sleep(50)
    }
    throw new Error(`Timeout waiting for selector: ${selector}`)
  }

  async querySelector(selector: string): Promise<ElementHandle | null> {
    await this.ensureDomain('Runtime')
    await this.ensureDomain('DOM')
    const { root } = await this.client.send('DOM.getDocument')
    const { nodeId } = await this.client.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    })
    if (nodeId === 0)
      return null
    return new ElementHandleImpl(this.client, nodeId)
  }

  async querySelectorAll(selector: string): Promise<ElementHandle[]> {
    await this.ensureDomain('Runtime')
    await this.ensureDomain('DOM')
    const { root } = await this.client.send('DOM.getDocument')
    const { nodeIds } = await this.client.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector,
    })
    return nodeIds.map((nodeId: number) => new ElementHandleImpl(this.client, nodeId))
  }

  // --- Playwright-Style Auto-Waiting Strict Locators ---

  private createLocator(spec: {
    mode: 'css' | 'role' | 'text' | 'label' | 'placeholder'
    value: string
    roleName?: string
    hasText?: string
    index?: number | 'first' | 'last'
  }): PageLocator {
    const describe = (): string => `${spec.mode}(${JSON.stringify(spec.value)}${spec.roleName ? `, name=${JSON.stringify(spec.roleName)}` : ''})`

    const resolveScript = `(() => {
      const spec = ${JSON.stringify(spec)};
      const roleMap = {
        button: 'button, input[type="button"], input[type="submit"], [role="button"]',
        link: 'a[href], [role="link"]',
        heading: 'h1, h2, h3, h4, h5, h6, [role="heading"]',
        textbox: 'input:not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), textarea, [role="textbox"]',
        checkbox: 'input[type="checkbox"], [role="checkbox"]',
        radio: 'input[type="radio"], [role="radio"]',
        combobox: 'select, [role="combobox"]',
        img: 'img, [role="img"]',
        main: 'main, [role="main"]',
        navigation: 'nav, [role="navigation"]',
      };
      let nodes = [];
      if (spec.mode === 'css') {
        nodes = Array.from(document.querySelectorAll(spec.value));
      }
      else if (spec.mode === 'role') {
        const sel = roleMap[spec.value] || '[role="' + spec.value + '"]';
        nodes = Array.from(document.querySelectorAll(sel));
        if (spec.roleName) {
          const needle = spec.roleName.toLowerCase();
          nodes = nodes.filter(el => {
            const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('alt') || '').trim().toLowerCase();
            return label.includes(needle);
          });
        }
      }
      else if (spec.mode === 'text') {
        const needle = spec.value;
        const all = Array.from(document.querySelectorAll('*'));
        nodes = all.filter(el => {
          const txt = (el.textContent || '').trim();
          if (!txt.includes(needle)) return false;
          return !Array.from(el.children).some(c => (c.textContent || '').trim().includes(needle));
        });
      }
      else if (spec.mode === 'label') {
        const needle = spec.value.toLowerCase();
        for (const lbl of Array.from(document.querySelectorAll('label'))) {
          if (!(lbl.textContent || '').toLowerCase().includes(needle)) continue;
          const forId = lbl.getAttribute('for');
          const ctrl = forId ? document.getElementById(forId) : lbl.querySelector('input,select,textarea');
          if (ctrl) nodes.push(ctrl);
        }
        for (const el of Array.from(document.querySelectorAll('[aria-label]'))) {
          if ((el.getAttribute('aria-label') || '').toLowerCase().includes(needle)) nodes.push(el);
        }
      }
      else if (spec.mode === 'placeholder') {
        nodes = Array.from(document.querySelectorAll('[placeholder]')).filter(el => (el.getAttribute('placeholder') || '').includes(spec.value));
      }
      if (spec.hasText) {
        nodes = nodes.filter(el => (el.textContent || '').includes(spec.hasText));
      }
      if (spec.index === 'first') nodes = nodes.slice(0, 1);
      else if (spec.index === 'last') nodes = nodes.length ? [nodes[nodes.length - 1]] : [];
      else if (typeof spec.index === 'number') nodes = nodes[spec.index] ? [nodes[spec.index]] : [];
      return nodes;
    })()`

    const waitAndRun = async <T>(actionScript: string, timeoutMs?: number): Promise<T> => {
      const deadline = Date.now() + (timeoutMs ?? this.timeout)
      let lastErr = ''
      while (Date.now() < deadline) {
        const res = await this.client.send('Runtime.evaluate', {
          expression: `(() => {
            const nodes = ${resolveScript};
            if (nodes.length === 0) return { __missing: true };
            if (nodes.length > 1) return { __ambiguous: nodes.length };
            const el = nodes[0];
            return { __ok: true, value: (${actionScript})(el) };
          })()`,
          returnByValue: true,
          awaitPromise: true,
        })
        const out = res.result?.value
        if (out?.__ok)
          return out.value as T
        if (out?.__ambiguous)
          throw new Error(`Strict locator ${describe()} matched ${out.__ambiguous} elements. Use .first(), .nth(), or narrow the locator.`)
        lastErr = `Element not found for locator ${describe()}`
        await sleep(50)
      }
      throw new Error(`Timed out waiting for locator ${describe()}: ${lastErr}`)
    }

    const loc: PageLocator = {
      count: async () => {
        const res = await this.client.send('Runtime.evaluate', {
          expression: `(${resolveScript}).length`,
          returnByValue: true,
        })
        return Number(res.result?.value ?? 0)
      },
      first: () => this.createLocator({ ...spec, index: 'first' }),
      last: () => this.createLocator({ ...spec, index: 'last' }),
      nth: (index: number) => this.createLocator({ ...spec, index }),
      filter: (options: { hasText?: string | RegExp }) => this.createLocator({
        ...spec,
        hasText: options.hasText instanceof RegExp ? options.hasText.source : options.hasText,
      }),
      click: async (options?: { timeout?: number }) => {
        const pt = await waitAndRun<{ x: number, y: number }>(`(el) => {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const rect = el.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }`, options?.timeout)
        await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
        await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
      },
      fill: async (text: string, options?: { timeout?: number }) => {
        await waitAndRun(`(el) => {
          el.focus();
          el.value = ${JSON.stringify(text)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }`, options?.timeout)
      },
      type: async (text: string, options?: { timeout?: number }) => {
        await waitAndRun(`(el) => {
          el.focus();
          el.value = (el.value || '') + ${JSON.stringify(text)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }`, options?.timeout)
      },
      text: async (options?: { timeout?: number }) => waitAndRun<string>(`(el) => el.textContent || ''`, options?.timeout),
      value: async (options?: { timeout?: number }) => waitAndRun<string>(`(el) => el.value || ''`, options?.timeout),
      getAttribute: async (name: string, options?: { timeout?: number }) =>
        waitAndRun<string | null>(`(el) => el.getAttribute(${JSON.stringify(name)})`, options?.timeout),
      isVisible: async () => {
        const res = await this.client.send('Runtime.evaluate', {
          expression: `(() => {
            const nodes = ${resolveScript};
            if (!nodes.length) return false;
            const el = nodes[0];
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
          })()`,
          returnByValue: true,
        })
        return Boolean(res.result?.value)
      },
      isEnabled: async () => waitAndRun<boolean>(`(el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true'`),
      assertVisible: async (options?: { timeout?: number }) => {
        const deadline = Date.now() + (options?.timeout ?? this.timeout)
        while (Date.now() < deadline) {
          if (await loc.isVisible())
            return loc
          await sleep(50)
        }
        throw new Error(`Expected locator ${describe()} to be visible.`)
      },
      assertHidden: async (options?: { timeout?: number }) => {
        const deadline = Date.now() + (options?.timeout ?? this.timeout)
        while (Date.now() < deadline) {
          if (!(await loc.isVisible()))
            return loc
          await sleep(50)
        }
        throw new Error(`Expected locator ${describe()} to be hidden.`)
      },
      assertText: async (expected: string | RegExp, options?: { timeout?: number }) => {
        const txt = await loc.text(options)
        const ok = expected instanceof RegExp ? expected.test(txt) : txt.includes(expected)
        if (!ok)
          throw new Error(`Expected locator ${describe()} text "${txt}" to match ${String(expected)}.`)
        return loc
      },
      assertCount: async (expected: number, options?: { timeout?: number }) => {
        const deadline = Date.now() + (options?.timeout ?? this.timeout)
        let actual = 0
        while (Date.now() < deadline) {
          actual = await loc.count()
          if (actual === expected)
            return loc
          await sleep(50)
        }
        throw new Error(`Expected locator ${describe()} count ${expected}, got ${actual}.`)
      },
    }

    return loc
  }

  locator(selector: string): PageLocator {
    return this.createLocator({ mode: 'css', value: selector })
  }

  getByRole(role: string, options: { name?: string } = {}): PageLocator {
    return this.createLocator({ mode: 'role', value: role, roleName: options.name })
  }

  getByText(text: string): PageLocator {
    return this.createLocator({ mode: 'text', value: text })
  }

  getByLabel(label: string): PageLocator {
    return this.createLocator({ mode: 'label', value: label })
  }

  getByPlaceholder(placeholder: string): PageLocator {
    return this.createLocator({ mode: 'placeholder', value: placeholder })
  }

  getByTestId(testId: string): PageLocator {
    return this.locator(`[data-testid="${testId}"], [data-test-id="${testId}"]`)
  }

  // --- Classic Selector Interactions ---

  async click(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    await element.click()
  }

  async type(selector: string, text: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    await element.type(text)
  }

  async fill(selector: string, text: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    await element.clear()
    await element.type(text)
  }

  async select(selector: string, value: string): Promise<void> {
    await this.evaluate((sel: string, val: string) => {
      const element = document.querySelector(sel) as HTMLSelectElement
      if (element) {
        element.value = val
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }, selector, value)
  }

  async check(selector: string): Promise<void> {
    await this.evaluate((sel: string) => {
      const element = document.querySelector(sel) as HTMLInputElement
      if (element && !element.checked) {
        element.checked = true
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }, selector)
  }

  async uncheck(selector: string): Promise<void> {
    await this.evaluate((sel: string) => {
      const element = document.querySelector(sel) as HTMLInputElement
      if (element && element.checked) {
        element.checked = false
        element.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }, selector)
  }

  async text(selector: string): Promise<string> {
    const element = await this.waitForSelector(selector)
    return element.text()
  }

  async value(selector: string): Promise<string> {
    const element = await this.waitForSelector(selector)
    return element.value()
  }

  async getAttribute(selector: string, name: string): Promise<string | null> {
    const element = await this.waitForSelector(selector)
    return element.getAttribute(name)
  }

  async title(): Promise<string> {
    return this.evaluate(() => document.title)
  }

  async url(): Promise<string> {
    return this.evaluate(() => window.location.href)
  }

  async content(): Promise<string> {
    return this.evaluate(() => document.documentElement.outerHTML)
  }

  async evaluate<T = any>(fn: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T> {
    const fnString = fn.toString()
    const expression = `(${fnString})(${args.map(arg => JSON.stringify(arg)).join(',')})`

    const result = await this.client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })

    if (result.exceptionDetails) {
      const msg = result.exceptionDetails.exception?.description || result.exceptionDetails.text
      throw new Error(`Evaluation error: ${msg}`)
    }

    return result.result?.value as T
  }

  async screenshot(options?: PageScreenshotOptions): Promise<Buffer> {
    const { data } = await this.client.send('Page.captureScreenshot', {
      format: options?.type || 'png',
      quality: options?.quality,
      captureBeyondViewport: options?.fullPage,
    })
    const buffer = Buffer.from(data, 'base64')
    if (options?.path) {
      fs.mkdirSync(path.dirname(path.resolve(options.path)), { recursive: true })
      await Bun.write(options.path, buffer)
    }
    return buffer
  }

  async waitFor(ms: number): Promise<void> {
    return sleep(ms)
  }

  async sleep(ms: number): Promise<void> {
    return sleep(ms)
  }

  async waitForText(text: string, options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? this.timeout
    const startTime = Date.now()
    while (Date.now() - startTime < timeout) {
      const content = await this.content()
      if (content.includes(text))
        return
      await sleep(50)
    }
    throw new Error(`Timeout waiting for text: ${text}`)
  }

  async press(key: string): Promise<void> {
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', key })
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', key })
  }

  async focus(selector: string): Promise<void> {
    await this.evaluate((sel: string) => {
      const element = document.querySelector(sel) as HTMLElement
      element?.focus()
    }, selector)
  }

  async blur(selector: string): Promise<void> {
    await this.evaluate((sel: string) => {
      const element = document.querySelector(sel) as HTMLElement
      element?.blur()
    }, selector)
  }

  async isVisible(selector: string): Promise<boolean> {
    const element = await this.querySelector(selector)
    if (!element)
      return false
    return element.isVisible()
  }

  async isEnabled(selector: string): Promise<boolean> {
    const element = await this.querySelector(selector)
    if (!element)
      return false
    return element.isEnabled()
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.client.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    })
  }

  async emulateColorScheme(scheme: 'dark' | 'light'): Promise<void> {
    await this.client.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    })
  }

  async emulateReducedMotion(mode: 'reduce' | 'no-preference' = 'reduce'): Promise<void> {
    await this.client.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: mode }],
    })
  }

  async setTimezone(timezoneId: string): Promise<void> {
    await this.client.send('Emulation.setTimezoneOverride', { timezoneId })
  }

  async setLocale(locale: string): Promise<void> {
    await this.client.send('Emulation.setLocaleOverride', { locale })
  }

  async grantPermissions(permissions: string[], origin?: string): Promise<void> {
    await this.client.send('Browser.grantPermissions', {
      permissions,
      ...(origin ? { origin } : {}),
    })
  }

  async keyboardShortcut(shortcut: string): Promise<void> {
    const parts = shortcut.split('+').map(p => p.trim())
    const key = parts.pop() ?? ''
    let modifiers = 0
    for (const mod of parts) {
      const lower = mod.toLowerCase()
      if (lower === 'alt' || lower === 'option')
        modifiers |= 1
      else if (lower === 'ctrl' || lower === 'control')
        modifiers |= 2
      else if (lower === 'meta' || lower === 'cmd' || lower === 'command')
        modifiers |= 4
      else if (lower === 'shift')
        modifiers |= 8
    }
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', key, modifiers })
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers })
  }

  async waitForLoadState(state: 'load' | 'domcontentloaded' | 'networkidle' = 'networkidle', options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? this.timeout
    const deadline = Date.now() + timeout
    if (state === 'domcontentloaded' || state === 'load') {
      const targetStates = state === 'domcontentloaded' ? ['interactive', 'complete'] : ['complete']
      while (Date.now() < deadline) {
        const rs = await this.evaluate(() => document.readyState)
        if (targetStates.includes(rs))
          return
        await sleep(30)
      }
      throw new Error(`Timed out waiting for load state "${state}"`)
    }

    // networkidle: wait until no new network activity for 250ms
    await this.initAuditing()
    let lastCount = this.networkRequests.size
    let stableSince = Date.now()
    while (Date.now() < deadline) {
      const cur = this.networkRequests.size
      if (cur !== lastCount) {
        lastCount = cur
        stableSince = Date.now()
      }
      else if (Date.now() - stableSince >= 250) {
        return
      }
      await sleep(50)
    }
  }

  async waitForResponse(pattern: string | RegExp, options?: { timeout?: number }): Promise<NetworkRecord> {
    await this.initAuditing()
    const timeout = options?.timeout ?? this.timeout
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      for (const rec of this.networkRequests.values()) {
        if (rec.status === undefined)
          continue
        const ok = pattern instanceof RegExp ? pattern.test(rec.url) : rec.url.includes(pattern)
        if (ok)
          return rec
      }
      await sleep(40)
    }
    throw new Error(`Timed out waiting for network response matching ${String(pattern)}`)
  }

  async assertNonBlankScreenshot(): Promise<Buffer> {
    const buf = await this.screenshot()
    assertNonBlankImage(new Uint8Array(buf), 'page screenshot')
    return buf
  }

  /** Return a Dusk-style single-`await` thenable fluent action chain on this page. */
  chain(): PageChain {
    return new PageChain(this)
  }

  // --- HAR 1.2 Record & Replay ---

  async recordHar(outPath?: string): Promise<{ stop: () => Promise<HarArchive> }> {
    await this.ensureDomain('Network')
    const entries: HarEntry[] = []
    const reqMeta = new Map<string, { method: string, url: string, startedAt: number, headers: Array<{ name: string, value: string }> }>()

    const onReq = (params: any): void => {
      const headers = Object.entries(params.request?.headers ?? {}).map(([name, value]) => ({ name, value: String(value) }))
      reqMeta.set(params.requestId, {
        method: params.request?.method ?? 'GET',
        url: params.request?.url ?? '',
        startedAt: Date.now(),
        headers,
      })
    }

    const onRes = (params: any): void => {
      const meta = reqMeta.get(params.requestId)
      if (!meta)
        return
      const resHeaders = Object.entries(params.response?.headers ?? {}).map(([name, value]) => ({ name, value: String(value) }))
      const mimeType = String(params.response?.mimeType ?? 'application/octet-stream')
      const status = Number(params.response?.status ?? 200)
      const statusText = String(params.response?.statusText ?? '')
      const elapsed = Date.now() - meta.startedAt
      void this.client.send('Network.getResponseBody', { requestId: params.requestId })
        .then((bodyRes: any) => {
          const text = String(bodyRes?.body ?? '')
          entries.push({
            startedDateTime: new Date(meta.startedAt).toISOString(),
            time: elapsed,
            request: { method: meta.method, url: meta.url, headers: meta.headers },
            response: {
              status,
              statusText,
              headers: resHeaders,
              content: { size: text.length, mimeType, text },
            },
          })
        })
        .catch(() => {
          entries.push({
            startedDateTime: new Date(meta.startedAt).toISOString(),
            time: elapsed,
            request: { method: meta.method, url: meta.url, headers: meta.headers },
            response: {
              status,
              statusText,
              headers: resHeaders,
              content: { size: 0, mimeType, text: '' },
            },
          })
        })
    }

    this.client.on('Network.requestWillBeSent', onReq)
    this.client.on('Network.responseReceived', onRes)

    return {
      stop: async (): Promise<HarArchive> => {
        await sleep(60)
        this.client.off('Network.requestWillBeSent', onReq)
        this.client.off('Network.responseReceived', onRes)
        const har: HarArchive = {
          log: {
            version: '1.2',
            creator: { name: 'besting', version: '0.1.0' },
            entries,
          },
        }
        if (outPath) {
          const abs = path.resolve(outPath)
          fs.mkdirSync(path.dirname(abs), { recursive: true })
          fs.writeFileSync(abs, `${JSON.stringify(har, null, 2)}\n`, 'utf8')
        }
        return har
      },
    }
  }

  async replayHar(harOrPath: string | HarArchive): Promise<void> {
    const har: HarArchive = typeof harOrPath === 'string'
      ? JSON.parse(fs.readFileSync(path.resolve(harOrPath), 'utf8')) as HarArchive
      : harOrPath

    const byUrl = new Map<string, HarEntry>()
    for (const entry of har.log?.entries ?? [])
      byUrl.set(entry.request.url, entry)

    await this.route('**/*', async (route) => {
      const hit = byUrl.get(route.url)
      if (!hit) {
        await route.continue()
        return
      }
      const headers: Record<string, string> = {}
      for (const h of hit.response.headers)
        headers[h.name] = h.value
      await route.fulfill({
        status: hit.response.status,
        contentType: hit.response.content.mimeType || 'text/plain',
        headers,
        body: hit.response.content.text ?? '',
      })
    })
  }

  // --- CDP Screencast Failure Filmstrip ---

  async startScreencast(options: { maxFrames?: number, quality?: number } = {}): Promise<{ stop: (saveDir?: string) => Promise<string[]> }> {
    await this.ensureDomain('Page')
    const maxFrames = options.maxFrames ?? 30
    const frames: string[] = []
    const onFrame = (params: any): void => {
      if (params?.data) {
        frames.push(String(params.data))
        if (frames.length > maxFrames)
          frames.shift()
      }
      if (params?.sessionId !== undefined)
        void this.client.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    }

    this.client.on('Page.screencastFrame', onFrame)
    await this.client.send('Page.startScreencast', {
      format: 'jpeg',
      quality: options.quality ?? 65,
      everyNthFrame: 1,
    })

    return {
      stop: async (saveDir?: string): Promise<string[]> => {
        this.client.off('Page.screencastFrame', onFrame)
        await this.client.send('Page.stopScreencast').catch(() => {})
        if (saveDir) {
          const abs = path.resolve(saveDir)
          fs.mkdirSync(abs, { recursive: true })
          return frames.map((b64, i) => {
            const out = path.join(abs, `frame-${String(i + 1).padStart(3, '0')}.jpg`)
            fs.writeFileSync(out, Buffer.from(b64, 'base64'))
            return out
          })
        }
        return frames.map(b64 => `data:image/jpeg;base64,${b64}`)
      },
    }
  }

  // --- Iframe & Shadow DOM Locators ---

  frameLocator(iframeSelector: string): FrameLocatorHandle {
    const execInFrame = async <T>(fnBody: string, arg?: unknown): Promise<T> => {
      return await this.evaluate((frameSel: string, code: string, extra: unknown) => {
        const iframe = document.querySelector(frameSel) as HTMLIFrameElement | null
        if (!iframe || !iframe.contentDocument)
          throw new Error(`Iframe "${frameSel}" not found or cross-origin inaccessible.`)
        // eslint-disable-next-line no-new-func
        const runner = new Function('doc', 'arg', code)
        return runner(iframe.contentDocument, extra)
      }, iframeSelector, fnBody, arg)
    }

    return {
      text: async (selector: string) => execInFrame<string>(
        'const el = doc.querySelector(arg); if (!el) throw new Error("Frame selector not found: " + arg); return (el.textContent || "").trim()',
        selector,
      ),
      click: async (selector: string) => {
        await execInFrame<void>(
          'const el = doc.querySelector(arg); if (!el) throw new Error("Frame selector not found: " + arg); el.click()',
          selector,
        )
      },
      fill: async (selector: string, value: string) => {
        await execInFrame<void>(
          'const el = doc.querySelector(arg.selector); if (!el) throw new Error("Frame selector not found: " + arg.selector); el.value = arg.value; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }))',
          { selector, value },
        )
      },
      assertSee: async (expectedText: string) => {
        const body = await execInFrame<string>('return doc.body ? (doc.body.textContent || "") : ""')
        if (!body.includes(expectedText))
          throw new Error(`Expected iframe "${iframeSelector}" to contain "${expectedText}".`)
      },
    }
  }

  async shadowText(hostSelector: string, innerSelector: string): Promise<string> {
    return await this.evaluate((hostSel: string, innerSel: string) => {
      const host = document.querySelector(hostSel) as HTMLElement | null
      if (!host?.shadowRoot)
        throw new Error(`Shadow host "${hostSel}" not found or has no open shadowRoot.`)
      const target = host.shadowRoot.querySelector(innerSel)
      if (!target)
        throw new Error(`Shadow inner selector "${innerSel}" not found inside "${hostSel}".`)
      return (target.textContent || '').trim()
    }, hostSelector, innerSelector)
  }

  // --- Downloads ---

  async waitForDownload(trigger: () => Promise<void>, options: { timeout?: number } = {}): Promise<PageDownload> {
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-dl-'))
    await this.client.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: dlDir,
    }).catch(async () => {
      await this.client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir })
    })

    const before = new Set(fs.readdirSync(dlDir))
    await trigger()

    const deadline = Date.now() + (options.timeout ?? this.timeout)
    while (Date.now() < deadline) {
      const files = fs.readdirSync(dlDir).filter(f => !before.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp'))
      if (files.length > 0) {
        const filename = files[0]
        const fullPath = path.join(dlDir, filename)
        const dl: PageDownload = {
          filename,
          path: fullPath,
          bytes: () => new Uint8Array(fs.readFileSync(fullPath)),
          text: () => fs.readFileSync(fullPath, 'utf8'),
          assertFilename(expected: string | RegExp) {
            const ok = expected instanceof RegExp ? expected.test(filename) : filename === expected || filename.includes(expected)
            if (!ok)
              throw new Error(`Expected downloaded filename matching ${String(expected)}, got "${filename}".`)
            return dl
          },
        }
        return dl
      }
      await sleep(50)
    }
    throw new Error(`Timed out waiting for browser download into ${dlDir}`)
  }

  // --- Responsive Viewport Matrices & Layout Guards ---

  async assertNoHorizontalOverflow(): Promise<this> {
    const info = await this.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }))
    if (info.scrollWidth > info.clientWidth + 1)
      throw new Error(`Horizontal overflow detected: scrollWidth=${info.scrollWidth}px > clientWidth=${info.clientWidth}px.`)
    return this
  }

  async assertNoBrokenImages(): Promise<this> {
    const broken = await this.evaluate(() => {
      return Array.from(document.querySelectorAll('img'))
        .filter(img => !img.complete || img.naturalWidth === 0)
        .map(img => img.getAttribute('src') || '<no-src>')
    })
    if (broken.length > 0)
      throw new Error(`Detected ${broken.length} broken image(s): ${broken.join(', ')}`)
    return this
  }

  async testViewports(
    viewports: readonly ViewportPreset[],
    fn: (viewport: { name: string, width: number, height: number }) => Promise<void>,
  ): Promise<void> {
    const presetDims: Record<'mobile' | 'tablet' | 'desktop', { name: string, width: number, height: number }> = {
      mobile: { name: 'mobile', width: 390, height: 844 },
      tablet: { name: 'tablet', width: 768, height: 1024 },
      desktop: { name: 'desktop', width: 1440, height: 900 },
    }
    for (const vp of viewports) {
      const dims = typeof vp === 'string' ? presetDims[vp] : vp
      await this.setViewport(dims.width, dims.height)
      await fn(dims)
    }
  }

  // --- Advanced Mouse Interactions (Center-Point) ---

  async hover(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    const { model } = await this.client.send('DOM.getBoxModel', { nodeId: (element as any).nodeId })
    const [x, y] = quadCenter(model.content)
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  }

  async doubleClick(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    const { model } = await this.client.send('DOM.getBoxModel', { nodeId: (element as any).nodeId })
    const [x, y] = quadCenter(model.content)
    await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 2 })
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 2 })
  }

  async rightClick(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    const { model } = await this.client.send('DOM.getBoxModel', { nodeId: (element as any).nodeId })
    const [x, y] = quadCenter(model.content)
    await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', clickCount: 1 })
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', clickCount: 1 })
  }

  async drag(sourceSelector: string, targetSelector: string): Promise<void> {
    const source = await this.waitForSelector(sourceSelector)
    const target = await this.waitForSelector(targetSelector)
    const { model: sourceModel } = await this.client.send('DOM.getBoxModel', { nodeId: (source as any).nodeId })
    const { model: targetModel } = await this.client.send('DOM.getBoxModel', { nodeId: (target as any).nodeId })
    const [sx, sy] = quadCenter(sourceModel.content)
    const [tx, ty] = quadCenter(targetModel.content)
    await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left' })
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tx, y: ty })
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button: 'left' })
  }

  // --- Cookies & Storage ---

  async getCookies(): Promise<Array<{ name: string, value: string, domain: string, path: string }>> {
    await this.ensureDomain('Network')
    const { cookies } = await this.client.send('Network.getAllCookies')
    return cookies
  }

  async getCookie(name: string): Promise<{ name: string, value: string } | null> {
    const cookies = await this.getCookies()
    return cookies.find(c => c.name === name) || null
  }

  async setCookie(name: string, value: string, options?: {
    domain?: string
    path?: string
    secure?: boolean
    httpOnly?: boolean
    sameSite?: 'Strict' | 'Lax' | 'None'
  }): Promise<void> {
    await this.ensureDomain('Network')
    await this.client.send('Network.setCookie', {
      name,
      value,
      domain: options?.domain,
      path: options?.path || '/',
      secure: options?.secure,
      httpOnly: options?.httpOnly,
      sameSite: options?.sameSite,
    })
  }

  async deleteCookie(name: string): Promise<void> {
    const currentUrl = await this.url()
    const urlObj = new URL(currentUrl)
    await this.ensureDomain('Network')
    await this.client.send('Network.deleteCookies', { name, domain: urlObj.hostname })
  }

  async clearCookies(): Promise<void> {
    await this.ensureDomain('Network')
    await this.client.send('Network.clearBrowserCookies')
  }

  async getLocalStorage(key: string): Promise<string | null> {
    return this.evaluate((k: string) => localStorage.getItem(k), key)
  }

  async setLocalStorage(key: string, value: string): Promise<void> {
    await this.evaluate((k: string, v: string) => localStorage.setItem(k, v), key, value)
  }

  async removeLocalStorage(key: string): Promise<void> {
    await this.evaluate((k: string) => localStorage.removeItem(k), key)
  }

  async clearLocalStorage(): Promise<void> {
    await this.evaluate(() => localStorage.clear())
  }

  async getSessionStorage(key: string): Promise<string | null> {
    return this.evaluate((k: string) => sessionStorage.getItem(k), key)
  }

  async setSessionStorage(key: string, value: string): Promise<void> {
    await this.evaluate((k: string, v: string) => sessionStorage.setItem(k, v), key, value)
  }

  async removeSessionStorage(key: string): Promise<void> {
    await this.evaluate((k: string) => sessionStorage.removeItem(k), key)
  }

  async clearSessionStorage(): Promise<void> {
    await this.evaluate(() => sessionStorage.clear())
  }

  // --- Scrolling ---

  async scrollTo(x: number, y: number): Promise<void> {
    await this.evaluate((sx: number, sy: number) => window.scrollTo(sx, sy), x, y)
  }

  async scrollToElement(selector: string): Promise<void> {
    await this.evaluate((sel: string) => {
      document.querySelector(sel)?.scrollIntoView({ behavior: 'instant', block: 'center' })
    }, selector)
  }

  async scrollToTop(): Promise<void> {
    await this.scrollTo(0, 0)
  }

  async scrollToBottom(): Promise<void> {
    await this.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  }

  // --- Dialogs & Uploads ---

  async onDialog(handler: (message: string) => boolean | string | Promise<boolean | string>): Promise<void> {
    this.dialogHandler = handler
    await this.ensureDomain('Page')
    if (this.dialogListening)
      return
    this.dialogListening = true

    this.client.on('Page.javascriptDialogOpening', async (params: any) => {
      if (!this.dialogHandler)
        return
      const response = await this.dialogHandler(params.message)
      if (typeof response === 'string') {
        await this.client.send('Page.handleJavaScriptDialog', { accept: true, promptText: response })
      }
      else {
        await this.client.send('Page.handleJavaScriptDialog', { accept: response })
      }
    })
  }

  async acceptDialog(): Promise<void> {
    await this.client.send('Page.handleJavaScriptDialog', { accept: true })
  }

  async dismissDialog(): Promise<void> {
    await this.client.send('Page.handleJavaScriptDialog', { accept: false })
  }

  async uploadFile(selector: string, ...filePaths: string[]): Promise<void> {
    const element = await this.waitForSelector(selector)
    const { node } = await this.client.send('DOM.describeNode', { nodeId: (element as any).nodeId })
    if (node.nodeName !== 'INPUT' || !node.attributes.includes('type') || !node.attributes.includes('file'))
      throw new Error('Element is not a file input')
    await this.client.send('DOM.setFileInputFiles', { nodeId: (element as any).nodeId, files: filePaths })
  }

  // --- Modern Fetch Route Interception (`page.route`) ---

  async route(urlPattern: string, handler: (route: InterceptedRoute) => void | Promise<void>): Promise<void> {
    this.routeHandlers.push({ pattern: urlPattern, handler })
    await this.client.send('Fetch.enable', {
      patterns: this.routeHandlers.map(r => ({ urlPattern: r.pattern })),
    })
    this.enabledDomains.add('Fetch')

    if (this.fetchListening)
      return
    this.fetchListening = true

    this.client.on('Fetch.requestPaused', async (params: any) => {
      const reqUrl: string = params.request?.url ?? ''
      const matched = this.routeHandlers.find((r) => {
        if (r.pattern === '*')
          return true
        const escaped = r.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
        return new RegExp(`^${escaped}$`).test(reqUrl) || reqUrl.includes(r.pattern.replaceAll('*', ''))
      })

      if (!matched) {
        await this.client.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
        return
      }

      let handled = false
      const routeObj: InterceptedRoute = {
        url: reqUrl,
        method: params.request?.method ?? 'GET',
        headers: params.request?.headers ?? {},
        fulfill: async (opts: RouteFulfillOptions) => {
          handled = true
          const bodyStr = opts.json !== undefined ? JSON.stringify(opts.json) : (opts.body ?? '')
          const headers = { ...(opts.headers ?? {}) }
          if (opts.json !== undefined && !headers['Content-Type'] && !headers['content-type'])
            headers['Content-Type'] = 'application/json'
          else if (opts.contentType)
            headers['Content-Type'] = opts.contentType

          await this.client.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: opts.status ?? 200,
            responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
            body: Buffer.from(bodyStr, 'utf8').toString('base64'),
          })
        },
        continue: async () => {
          handled = true
          await this.client.send('Fetch.continueRequest', { requestId: params.requestId })
        },
        abort: async (reason: string = 'Failed') => {
          handled = true
          await this.client.send('Fetch.failRequest', { requestId: params.requestId, errorReason: reason })
        },
      }

      try {
        await matched.handler(routeObj)
        if (!handled)
          await routeObj.continue()
      }
      catch {
        await this.client.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
      }
    })
  }

  // --- Console, Network, Accessibility & Visual Audits ---

  async startConsoleCapture(): Promise<void> {
    await this.initAuditing()
  }

  getConsoleLogs(): Array<{ type: string, message: string, timestamp: number }> {
    return this.consoleLogs
  }

  clearConsoleLogs(): void {
    this.consoleLogs = []
  }

  getPageErrors(): string[] {
    return [...this.pageErrors]
  }

  getNetworkRecords(): NetworkRecord[] {
    return Array.from(this.networkRequests.values())
  }

  assertNoConsoleErrors(): this {
    const errors = this.consoleLogs.filter(l => l.type === 'error')
    if (errors.length > 0)
      throw new Error(`Browser console reported ${errors.length} error(s):\n  ${errors.map(e => e.message).join('\n  ')}`)
    return this
  }

  assertNoPageErrors(): this {
    if (this.pageErrors.length > 0)
      throw new Error(`Browser reported ${this.pageErrors.length} uncaught page error(s):\n  ${this.pageErrors.join('\n  ')}`)
    return this
  }

  assertNoFailedRequests(): this {
    const failed = this.getNetworkRecords().filter(r => r.failed || (r.status !== undefined && r.status >= 400))
    if (failed.length > 0) {
      const detail = failed.map(r => `${r.method} ${r.url} (${r.status ?? r.errorText ?? 'failed'})`).join('\n  ')
      throw new Error(`Browser detected ${failed.length} failed network request(s):\n  ${detail}`)
    }
    return this
  }

  assertNoDuplicateApiRequests(pathPrefix: string = '/api/'): this {
    const seen = new Map<string, number>()
    for (const req of this.getNetworkRecords()) {
      if (!req.url.includes(pathPrefix))
        continue
      const key = `${req.method} ${req.url}`
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
    const dups = Array.from(seen.entries()).filter(([, count]) => count > 1)
    if (dups.length > 0)
      throw new Error(`Duplicate API requests detected:\n  ${dups.map(([k, c]) => `${k} (${c}x)`).join('\n  ')}`)
    return this
  }

  async assertAccessible(options: A11yAuditOptions = {}): Promise<A11yAuditResult> {
    const expression = buildBrowserA11yScript(options)
    const res = await this.client.send('Runtime.evaluate', { expression, returnByValue: true })
    const audit = res.result?.value as A11yAuditResult
    if (!audit?.passed)
      throw new Error(formatA11yViolations(audit))
    return audit
  }

  async assertScreenshot(name: string, options: VisualSnapshotOptions = {}): Promise<VisualSnapshotResult> {
    const buf = await this.screenshot()
    return assertVisualSnapshot(new Uint8Array(buf), name, options)
  }

  async saveEvidence(outputDir: string): Promise<{ dir: string, screenshotPath: string, domPath: string }> {
    const dir = path.resolve(outputDir)
    fs.mkdirSync(dir, { recursive: true })
    const screenshotPath = path.join(dir, 'screenshot.png')
    const domPath = path.join(dir, 'dom.html')
    await this.screenshot({ path: screenshotPath }).catch(() => {})
    const html = await this.content().catch(() => '')
    fs.writeFileSync(domPath, html, 'utf8')
    fs.writeFileSync(path.join(dir, 'console.json'), JSON.stringify(this.consoleLogs, null, 2))
    fs.writeFileSync(path.join(dir, 'network.json'), JSON.stringify(this.getNetworkRecords(), null, 2))
    return { dir, screenshotPath, domPath }
  }

  // --- PDF & Network Emulation ---

  async pdf(options?: {
    path?: string
    format?: 'Letter' | 'Legal' | 'A4'
    printBackground?: boolean
    landscape?: boolean
    scale?: number
    marginTop?: number
    marginBottom?: number
    marginLeft?: number
    marginRight?: number
  }): Promise<Buffer> {
    const { data } = await this.client.send('Page.printToPDF', {
      landscape: options?.landscape || false,
      printBackground: options?.printBackground !== false,
      paperWidth: options?.format === 'Legal' ? 8.5 : options?.format === 'A4' ? 8.27 : 8.5,
      paperHeight: options?.format === 'Legal' ? 14 : options?.format === 'A4' ? 11.69 : 11,
      scale: options?.scale || 1,
      marginTop: options?.marginTop || 0,
      marginBottom: options?.marginBottom || 0,
      marginLeft: options?.marginLeft || 0,
      marginRight: options?.marginRight || 0,
    })
    const buffer = Buffer.from(data, 'base64')
    if (options?.path)
      await Bun.write(options.path, buffer)
    return buffer
  }

  async setOffline(offline: boolean): Promise<void> {
    await this.ensureDomain('Network')
    await this.client.send('Network.emulateNetworkConditions', {
      offline,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
      latency: 0,
    })
  }

  async setNetworkThrottle(profile: 'fast3G' | 'slow3G' | 'offline' | 'none'): Promise<void> {
    await this.ensureDomain('Network')
    const profiles = {
      fast3G: { downloadThroughput: 1.6 * 1024 * 1024 / 8, uploadThroughput: 750 * 1024 / 8, latency: 40 },
      slow3G: { downloadThroughput: 500 * 1024 / 8, uploadThroughput: 500 * 1024 / 8, latency: 400 },
      offline: { downloadThroughput: 0, uploadThroughput: 0, latency: 0 },
      none: { downloadThroughput: -1, uploadThroughput: -1, latency: 0 },
    }
    const cfg = profiles[profile]
    await this.client.send('Network.emulateNetworkConditions', {
      offline: profile === 'offline',
      downloadThroughput: cfg.downloadThroughput,
      uploadThroughput: cfg.uploadThroughput,
      latency: cfg.latency,
    })
  }

  async interceptRequest(urlPattern: string, handler: (request: any) => void): Promise<void> {
    await this.route(urlPattern, async (route) => {
      handler({ url: route.url, method: route.method, headers: route.headers })
      await route.continue()
    })
  }

  async setUserAgent(userAgent: string): Promise<void> {
    await this.ensureDomain('Network')
    await this.client.send('Network.setUserAgentOverride', { userAgent })
  }

  async setGeolocation(latitude: number, longitude: number, accuracy: number = 100): Promise<void> {
    await this.client.send('Emulation.setGeolocationOverride', { latitude, longitude, accuracy })
  }

  async emulateDevice(device: 'iPhone' | 'iPad' | 'Pixel' | 'Galaxy'): Promise<void> {
    const devices = {
      iPhone: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15', width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
      iPad: { userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15', width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
      Pixel: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36', width: 412, height: 915, deviceScaleFactor: 3, mobile: true },
      Galaxy: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Samsung Galaxy S24) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36', width: 360, height: 780, deviceScaleFactor: 3, mobile: true },
    }
    const cfg = devices[device]
    await this.ensureDomain('Network')
    await this.client.send('Network.setUserAgentOverride', { userAgent: cfg.userAgent })
    await this.client.send('Emulation.setDeviceMetricsOverride', {
      width: cfg.width,
      height: cfg.height,
      deviceScaleFactor: cfg.deviceScaleFactor,
      mobile: cfg.mobile,
    })
  }

  async setTouchEmulation(enabled: boolean): Promise<void> {
    await this.client.send('Emulation.setTouchEmulationEnabled', { enabled })
  }

  // --- Laravel Dusk-Style Assertions ---

  async assertSee(text: string): Promise<void> {
    expect(await this.content()).toContain(text)
  }

  async assertDontSee(text: string): Promise<void> {
    expect(await this.content()).not.toContain(text)
  }

  async assertSeeIn(selector: string, text: string): Promise<void> {
    expect(await this.text(selector)).toContain(text)
  }

  async assertDontSeeIn(selector: string, text: string): Promise<void> {
    expect(await this.text(selector)).not.toContain(text)
  }

  async assertTitle(title: string): Promise<void> {
    expect(await this.title()).toBe(title)
  }

  async assertTitleContains(text: string): Promise<void> {
    expect(await this.title()).toContain(text)
  }

  async assertUrlIs(url: string): Promise<void> {
    expect(await this.url()).toBe(url)
  }

  async assertUrlContains(text: string): Promise<void> {
    expect(await this.url()).toContain(text)
  }

  async assertPresent(selector: string): Promise<void> {
    expect(await this.querySelector(selector)).not.toBeNull()
  }

  async assertMissing(selector: string): Promise<void> {
    expect(await this.querySelector(selector)).toBeNull()
  }

  async assertVisible(selector: string): Promise<void> {
    expect(await this.isVisible(selector)).toBe(true)
  }

  async assertNotVisible(selector: string): Promise<void> {
    expect(await this.isVisible(selector)).toBe(false)
  }

  async assertEnabled(selector: string): Promise<void> {
    expect(await this.isEnabled(selector)).toBe(true)
  }

  async assertDisabled(selector: string): Promise<void> {
    expect(await this.isEnabled(selector)).toBe(false)
  }

  async assertValue(selector: string, value: string): Promise<void> {
    expect(await this.value(selector)).toBe(value)
  }

  async assertChecked(selector: string): Promise<void> {
    const checked = await this.evaluate((sel: string) => Boolean((document.querySelector(sel) as HTMLInputElement)?.checked), selector)
    expect(checked).toBe(true)
  }

  async assertNotChecked(selector: string): Promise<void> {
    const checked = await this.evaluate((sel: string) => Boolean((document.querySelector(sel) as HTMLInputElement)?.checked), selector)
    expect(checked).toBe(false)
  }

  async assertAttribute(selector: string, attribute: string, value: string): Promise<void> {
    expect(await this.getAttribute(selector, attribute)).toBe(value)
  }

  async assertHasClass(selector: string, className: string): Promise<void> {
    const has = await this.evaluate((sel: string, cls: string) => Boolean(document.querySelector(sel)?.classList.contains(cls)), selector, className)
    expect(has).toBe(true)
  }

  async assertHasNotClass(selector: string, className: string): Promise<void> {
    const has = await this.evaluate((sel: string, cls: string) => Boolean(document.querySelector(sel)?.classList.contains(cls)), selector, className)
    expect(has).toBe(false)
  }

  async close(): Promise<void> {
    await this.client.close()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

// =============================================================================
// Element Handle Implementation (Center-Point Click + macOS-Safe Clear)
// =============================================================================

class ElementHandleImpl implements ElementHandle {
  constructor(private client: CDPClient, private nodeId: number) {}

  async click(): Promise<void> {
    const { model } = await this.client.send('DOM.getBoxModel', { nodeId: this.nodeId })
    const [x, y] = quadCenter(model.content)
    await this.client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await this.client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }

  async type(text: string): Promise<void> {
    await this.focus()
    for (const char of text)
      await this.client.send('Input.dispatchKeyEvent', { type: 'char', text: char })
  }

  async clear(): Promise<void> {
    await this.focus()
    const selectAllModifier = process.platform === 'darwin' ? 4 : 2
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', modifiers: selectAllModifier })
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', modifiers: selectAllModifier })
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace' })
    await this.client.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace' })
  }

  async focus(): Promise<void> {
    await this.client.send('DOM.focus', { nodeId: this.nodeId })
  }

  async value(): Promise<string> {
    const { object } = await this.client.send('DOM.resolveNode', { nodeId: this.nodeId })
    const result = await this.client.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function() { return this.value; }',
      returnByValue: true,
    })
    return result.result?.value || ''
  }

  async text(): Promise<string> {
    const { object } = await this.client.send('DOM.resolveNode', { nodeId: this.nodeId })
    const result = await this.client.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function() { return this.textContent; }',
      returnByValue: true,
    })
    return result.result?.value || ''
  }

  async getAttribute(name: string): Promise<string | null> {
    const { attributes } = await this.client.send('DOM.getAttributes', { nodeId: this.nodeId })
    const idx = attributes.indexOf(name)
    return idx !== -1 ? attributes[idx + 1] : null
  }

  async isVisible(): Promise<boolean> {
    try {
      await this.client.send('DOM.getBoxModel', { nodeId: this.nodeId })
      return true
    }
    catch {
      return false
    }
  }

  async isEnabled(): Promise<boolean> {
    return (await this.getAttribute('disabled')) === null
  }

  async screenshot(): Promise<Buffer> {
    const { model } = await this.client.send('DOM.getBoxModel', { nodeId: this.nodeId })
    const [x, y, , , x2, y2] = model.content
    const { data } = await this.client.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x, y, width: Math.max(1, x2 - x), height: Math.max(1, y2 - y), scale: 1 },
    })
    return Buffer.from(data, 'base64')
  }
}

// =============================================================================
// Browser Instance (Isolated Contexts + Process-Group Cleanup)
// =============================================================================

export class Browser implements AsyncDisposable {
  private process: Subprocess | null = null
  private client: CDPClient | null = null
  private options: Required<BrowserOptions>
  private debugPort: number = 9222
  private browserType: BrowserType
  private userDataDir: string | null = null
  private openPages: Page[] = []

  constructor(options: BrowserOptions = {}) {
    this.browserType = options.browser || 'chromium'
    this.options = {
      browser: this.browserType,
      headless: options.headless !== false,
      width: options.width || 1280,
      height: options.height || 720,
      timeout: options.timeout || 30_000,
      slowMo: options.slowMo || 0,
      devtools: options.devtools || false,
      executablePath: options.executablePath || '',
      isolateMacUpdater: options.isolateMacUpdater ?? process.env.BESTING_ISOLATE_MAC_CHROME === '1',
      extensionPath: options.extensionPath || '',
    }
  }

  async launch(): Promise<void> {
    if (this.browserType === 'firefox')
      await this.launchFirefox()
    else
      await this.launchChrome()
  }

  private async waitForDebugUrl(timeoutMs: number = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs
    let lastError = ''
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${this.debugPort}/json/version`)
        if (response.ok) {
          const json = await response.json() as { webSocketDebuggerUrl?: string }
          if (json?.webSocketDebuggerUrl)
            return json.webSocketDebuggerUrl
        }
      }
      catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
      }
      await sleep(80)
    }
    throw new Error(`Timed out waiting for browser DevTools on port ${this.debugPort}: ${lastError}`)
  }

  private async launchChrome(): Promise<void> {
    const rawChromePath = this.options.executablePath || findChrome()
    if (!rawChromePath)
      throw new Error('Chrome/Chromium not found. Please install Chrome or run "besting setup-browser".')
    const chromePath = (!this.options.executablePath && this.options.isolateMacUpdater)
      ? prepareMacChrome(rawChromePath)
      : rawChromePath

    this.debugPort = allocatePort()
    this.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besting-chrome-'))

    const args = [
      `--remote-debugging-port=${this.debugPort}`,
      `--user-data-dir=${this.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-breakpad',
      '--disable-client-side-phishing-detection',
      '--disable-component-extensions-with-background-pages',
      '--disable-default-apps',
      '--disable-dev-shm-usage',
      ...(this.options.extensionPath
        ? [
            `--disable-extensions-except=${path.resolve(this.options.extensionPath)}`,
            `--load-extension=${path.resolve(this.options.extensionPath)}`,
          ]
        : ['--disable-extensions']),
      '--disable-features=TranslateUI',
      '--disable-hang-monitor',
      '--disable-ipc-flooding-protection',
      '--disable-popup-blocking',
      '--disable-prompt-on-repost',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--force-color-profile=srgb',
      '--metrics-recording-only',
      '--no-service-autorun',
      '--password-store=basic',
      '--use-mock-keychain',
      `--window-size=${this.options.width},${this.options.height}`,
    ]
    if (this.options.headless)
      args.push('--headless=new')
    if (this.options.devtools)
      args.push('--auto-open-devtools-for-tabs')

    this.process = Bun.spawn([chromePath, ...args], { stdout: 'pipe', stderr: 'pipe' })
    const wsUrl = await this.waitForDebugUrl(Math.min(this.options.timeout, 15_000))
    this.client = new CDPClient(wsUrl)
    await this.client.connect()
  }

  private async launchFirefox(): Promise<void> {
    const firefoxPath = this.options.executablePath || findFirefox()
    if (!firefoxPath)
      throw new Error('Firefox not found. Please install Firefox or run "besting setup-browser --browser firefox".')

    this.debugPort = allocatePort()
    const args = ['--remote-debugging-port', String(this.debugPort), '--no-remote']
    if (this.options.headless)
      args.push('--headless')

    this.process = Bun.spawn([firefoxPath, ...args], { stdout: 'pipe', stderr: 'pipe' })
    const wsUrl = await this.waitForDebugUrl(Math.min(this.options.timeout, 15_000))
    this.client = new CDPClient(wsUrl)
    await this.client.connect()
  }

  async newPage(options: { isolatedContext?: boolean } = {}): Promise<Page> {
    if (!this.client)
      throw new Error('Browser not launched')

    let browserContextId: string | undefined
    if (options.isolatedContext) {
      try {
        const created = await this.client.send('Target.createBrowserContext')
        browserContextId = created.browserContextId
      }
      catch {}
    }

    const { targetId } = await this.client.send('Target.createTarget', {
      url: 'about:blank',
      ...(browserContextId ? { browserContextId } : {}),
    })

    const response = await fetch(`http://127.0.0.1:${this.debugPort}/json`)
    const targets = await response.json() as Array<{ id: string, webSocketDebuggerUrl: string }>
    const target = targets.find(t => t.id === targetId)
    if (!target)
      throw new Error('Failed to create new browser page target')

    const pageClient = new CDPClient(target.webSocketDebuggerUrl)
    await pageClient.connect()
    const page = new Page(pageClient, this.options.timeout)
    this.openPages.push(page)
    return page
  }

  async close(): Promise<void> {
    for (const p of this.openPages)
      await p.close().catch(() => {})
    this.openPages = []

    if (this.client) {
      await this.client.close().catch(() => {})
      this.client = null
    }

    if (this.process) {
      await terminateSubprocess(this.process, 1500)
      this.process = null
    }

    if (this.userDataDir) {
      try {
        fs.rmSync(this.userDataDir, { recursive: true, force: true })
      }
      catch {}
      this.userDataDir = null
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

export class PageChain implements PromiseLike<Page> {
  private readonly page: Page
  private readonly steps: Array<() => Promise<void>> = []
  private execution: Promise<Page> | null = null

  constructor(page: Page) {
    this.page = page
  }

  private enqueue(fn: () => Promise<void>): this {
    this.steps.push(fn)
    return this
  }

  visit(url: string): this {
    return this.enqueue(() => this.page.visit(url))
  }

  click(selector: string): this {
    return this.enqueue(() => this.page.click(selector))
  }

  clickRole(role: string, options?: { name?: string }): this {
    return this.enqueue(() => this.page.getByRole(role, options).click())
  }

  fill(selector: string, text: string): this {
    return this.enqueue(() => this.page.fill(selector, text))
  }

  fillLabel(label: string, text: string): this {
    return this.enqueue(() => this.page.getByLabel(label).fill(text))
  }

  press(key: string): this {
    return this.enqueue(() => this.page.press(key))
  }

  waitForUrl(pattern: string | RegExp): this {
    return this.enqueue(async () => {
      await this.page.waitForUrl(pattern)
    })
  }

  waitForText(text: string): this {
    return this.enqueue(() => this.page.waitForText(text))
  }

  assertSee(text: string): this {
    return this.enqueue(() => this.page.assertSee(text))
  }

  assertDontSee(text: string): this {
    return this.enqueue(() => this.page.assertDontSee(text))
  }

  assertNoConsoleErrors(): this {
    return this.enqueue(async () => {
      this.page.assertNoConsoleErrors()
    })
  }

  assertAccessible(options?: A11yAuditOptions): this {
    return this.enqueue(async () => {
      await this.page.assertAccessible(options)
    })
  }

  async run(): Promise<Page> {
    for (const step of this.steps)
      await step()
    return this.page
  }

  then<TResult1 = Page, TResult2 = never>(
    // eslint-disable-next-line pickier/no-unused-vars
    onfulfilled?: ((value: Page) => TResult1 | PromiseLike<TResult1>) | null,
    // eslint-disable-next-line pickier/no-unused-vars
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    this.execution ??= this.run()
    return this.execution.then(onfulfilled, onrejected)
  }
}

/**
 * Warm shared browser pool that keeps one browser alive and hands out isolated
 * `BrowserContext` pages in milliseconds instead of cold-launching per test.
 */
export class BrowserPool implements AsyncDisposable {
  private readonly options: BrowserOptions
  private instance: Browser | null = null

  constructor(options: BrowserOptions = {}) {
    this.options = options
  }

  async acquire(): Promise<Page> {
    if (!this.instance) {
      this.instance = new Browser(this.options)
      await this.instance.launch()
    }
    return this.instance.newPage({ isolatedContext: true })
  }

  async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    await using page = await this.acquire()
    return await fn(page)
  }

  async close(): Promise<void> {
    if (this.instance) {
      await this.instance.close()
      this.instance = null
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

export interface BrowserFactory {
  (options?: BrowserOptions): Browser
  pool: (options?: BrowserOptions) => BrowserPool
}

export const browser: BrowserFactory = Object.assign(
  (options?: BrowserOptions): Browser => new Browser(options),
  {
    pool: (options?: BrowserOptions): BrowserPool => new BrowserPool(options),
  },
)

export async function browse(
  callback: (page: Page) => Promise<void>,
  options?: BrowserOptions,
): Promise<void> {
  await using br = browser(options)
  await br.launch()
  const page = await br.newPage()
  await callback(page)
}
