/**
 * Virtual Page Implementation (`besting/dom`)
 *
 * Implements Besting's Playwright + Laravel Dusk Page API using pure Bun
 * `very-happy-dom` — no browser download required, sub-millisecond execution.
 */
import type { VirtualDocument, VirtualElement } from 'very-happy-dom'
import type { A11yAuditOptions, A11yAuditResult } from './a11y'
import type { SnapshotMatchResult, SnapshotOptions } from './snapshots'
import { expect } from 'bun:test'
import { createDocument, VirtualEvent } from 'very-happy-dom'
import { evaluateAccessibilityOnDocument, formatA11yViolations, resolveA11yRules } from './a11y'
import { installStxDomShims, shimAttributes } from './dom'
import { assertHtmlSnapshot } from './snapshots'

interface VirtualStorage {
  [key: string]: string
}

export interface VirtualLocator {
  count: () => Promise<number>
  first: () => VirtualLocator
  last: () => VirtualLocator
  nth: (index: number) => VirtualLocator
  filter: (options: { hasText?: string | RegExp }) => VirtualLocator
  click: () => Promise<void>
  fill: (text: string) => Promise<void>
  type: (text: string) => Promise<void>
  text: () => Promise<string>
  value: () => Promise<string>
  getAttribute: (name: string) => Promise<string | null>
  isVisible: () => Promise<boolean>
  isEnabled: () => Promise<boolean>
  assertVisible: () => Promise<VirtualLocator>
  assertHidden: () => Promise<VirtualLocator>
  assertText: (expected: string | RegExp) => Promise<VirtualLocator>
  assertCount: (expected: number) => Promise<VirtualLocator>
}

export class VirtualPage implements AsyncDisposable {
  readonly document: VirtualDocument
  private _timeout: number
  private localStorage: VirtualStorage = {}
  private sessionStorage: VirtualStorage = {}
  private cookies: Map<string, { value: string, options?: any }> = new Map()
  private consoleLogs: Array<{ type: string, message: string, timestamp: number }> = []

  constructor(timeout: number = 30_000) {
    installStxDomShims()
    this.document = createDocument()
    this._timeout = timeout
  }

  /** Load raw HTML directly into the virtual document without an HTTP fetch. */
  async setContent(html: string, options: { url?: string, runScripts?: boolean } = {}): Promise<this> {
    if (options.url) {
      const urlObj = new URL(options.url)
      this.document.location = {
        href: options.url,
        protocol: urlObj.protocol,
        host: urlObj.host,
        hostname: urlObj.hostname,
        port: urlObj.port,
        pathname: urlObj.pathname,
        search: urlObj.search,
        hash: urlObj.hash,
        origin: urlObj.origin,
        assign: (newUrl: string) => { void this.goto(newUrl) },
        replace: (newUrl: string) => { void this.goto(newUrl) },
        reload: () => {},
      }
    }
    this.document.write(html)
    const titleEl = this.document.querySelector('title')
    if (titleEl)
      this.document.title = (titleEl as any).textContent ?? ''
    shimAttributes(this.document.documentElement)
    if (options.runScripts)
      await this.executeInlineScripts()
    return this
  }

  private async executeInlineScripts(): Promise<void> {
    const scripts = this.document.querySelectorAll('script')
    for (const script of scripts) {
      if (script.getAttribute('src'))
        continue
      const code = String((script as any).textContent ?? '').trim()
      if (!code)
        continue
      await this.evaluate((src: string) => {
        // eslint-disable-next-line no-new-func
        const runner = new Function('document', 'window', 'console', src)
        runner(document, window, console)
      }, code)
    }
  }

  async goto(url: string): Promise<void> {
    const urlObj = new URL(url)
    this.document.location = {
      href: url,
      protocol: urlObj.protocol,
      host: urlObj.host,
      hostname: urlObj.hostname,
      port: urlObj.port,
      pathname: urlObj.pathname,
      search: urlObj.search,
      hash: urlObj.hash,
      origin: urlObj.origin,
      assign: (newUrl: string) => { void this.goto(newUrl) },
      replace: (newUrl: string) => { void this.goto(newUrl) },
      reload: () => {},
    }

    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), this._timeout)
      const response = await fetch(url, {
        signal: controller.signal,
        tls: { rejectUnauthorized: false },
      } as any)
      clearTimeout(timeoutId)

      const html = await response.text()
      this.document.write(html)
      const titleElement = this.document.querySelector('title')
      if (titleElement)
        this.document.title = (titleElement as any).textContent ?? ''
      shimAttributes(this.document.documentElement)
    }
    catch (error) {
      if (error instanceof Error && error.name === 'AbortError')
        throw new Error(`Navigation failed: Request timeout after ${this._timeout}ms`)
      throw new Error(`Navigation failed: ${error}`)
    }
  }

  async navigate(url: string): Promise<void> {
    return this.goto(url)
  }

  async visit(url: string): Promise<void> {
    return this.goto(url)
  }

  // --- Playwright-style Locators ---

  private buildLocator(resolveAll: () => VirtualElement[], description: string): VirtualLocator {
    const resolveSingle = (): VirtualElement => {
      const matches = resolveAll()
      if (matches.length === 0)
        throw new Error(`VirtualPage locator not found: ${description}`)
      return matches[0]
    }

    const loc: VirtualLocator = {
      count: async () => resolveAll().length,
      first: () => this.buildLocator(() => resolveAll().slice(0, 1), `${description}.first()`),
      last: () => this.buildLocator(() => {
        const list = resolveAll()
        return list.length > 0 ? [list[list.length - 1]] : []
      }, `${description}.last()`),
      nth: (index: number) => this.buildLocator(() => {
        const list = resolveAll()
        return index >= 0 && index < list.length ? [list[index]] : []
      }, `${description}.nth(${index})`),
      filter: (options: { hasText?: string | RegExp }) => this.buildLocator(() => {
        return resolveAll().filter((el) => {
          if (!options.hasText)
            return true
          const txt = String((el as any).textContent ?? '')
          return options.hasText instanceof RegExp ? options.hasText.test(txt) : txt.includes(options.hasText)
        })
      }, `${description}.filter(...)`),
      click: async () => {
        const el = resolveSingle()
        el.dispatchEvent(new VirtualEvent('click', { bubbles: true, cancelable: true }))
      },
      fill: async (text: string) => {
        const el = resolveSingle()
        const anyEl = el as any
        el.setAttribute('value', text)
        anyEl.value = text
        el.dispatchEvent(new VirtualEvent('input', { bubbles: true }))
        el.dispatchEvent(new VirtualEvent('change', { bubbles: true }))
      },
      type: async (text: string) => {
        const el = resolveSingle()
        const anyEl = el as any
        const cur = anyEl.value ?? el.getAttribute('value') ?? ''
        const next = `${cur}${text}`
        el.setAttribute('value', next)
        anyEl.value = next
        el.dispatchEvent(new VirtualEvent('input', { bubbles: true }))
      },
      text: async () => String((resolveSingle() as any).textContent ?? ''),
      value: async () => String((resolveSingle() as any).value ?? resolveSingle().getAttribute('value') ?? ''),
      getAttribute: async (name: string) => resolveSingle().getAttribute(name) ?? null,
      isVisible: async () => {
        const list = resolveAll()
        if (list.length === 0)
          return false
        return this.isElementVisible(list[0])
      },
      isEnabled: async () => {
        const list = resolveAll()
        if (list.length === 0)
          return false
        return !list[0].hasAttribute('disabled')
      },
      assertVisible: async () => {
        if (!(await loc.isVisible()))
          throw new Error(`Expected locator ${description} to be visible.`)
        return loc
      },
      assertHidden: async () => {
        if (await loc.isVisible())
          throw new Error(`Expected locator ${description} to be hidden.`)
        return loc
      },
      assertText: async (expected: string | RegExp) => {
        const txt = await loc.text()
        const ok = expected instanceof RegExp ? expected.test(txt) : txt.includes(expected)
        if (!ok)
          throw new Error(`Expected locator ${description} text "${txt}" to match ${String(expected)}.`)
        return loc
      },
      assertCount: async (expected: number) => {
        const actual = await loc.count()
        if (actual !== expected)
          throw new Error(`Expected locator ${description} count ${expected}, got ${actual}.`)
        return loc
      },
    }

    return loc
  }

  locator(selector: string): VirtualLocator {
    return this.buildLocator(() => this.document.querySelectorAll(selector), `locator(${JSON.stringify(selector)})`)
  }

  getByTestId(testId: string): VirtualLocator {
    return this.locator(`[data-testid="${testId}"], [data-test-id="${testId}"]`)
  }

  getByText(text: string | RegExp): VirtualLocator {
    return this.buildLocator(() => {
      const all = this.document.querySelectorAll('*')
      return all.filter((el) => {
        const content = String((el as any).textContent ?? '').trim()
        const matches = text instanceof RegExp ? text.test(content) : content.includes(text)
        if (!matches)
          return false
        // Prefer leaf-most matching elements
        const children = (el as any).children ?? []
        return !children.some((c: any) => {
          const ct = String(c.textContent ?? '').trim()
          return text instanceof RegExp ? text.test(ct) : ct.includes(text)
        })
      })
    }, `getByText(${String(text)})`)
  }

  getByRole(role: string, options: { name?: string | RegExp } = {}): VirtualLocator {
    const roleTagMap: Record<string, string> = {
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
    }
    const selector = roleTagMap[role] ?? `[role="${role}"]`
    return this.buildLocator(() => {
      const matches = this.document.querySelectorAll(selector)
      if (!options.name)
        return matches
      return matches.filter((el) => {
        const name = (el.getAttribute('aria-label') || String((el as any).textContent ?? '') || el.getAttribute('alt') || '').trim()
        return options.name instanceof RegExp ? options.name.test(name) : name.toLowerCase().includes(options.name!.toLowerCase())
      })
    }, `getByRole(${JSON.stringify(role)}${options.name ? `, name=${String(options.name)}` : ''})`)
  }

  getByLabel(labelText: string | RegExp): VirtualLocator {
    return this.buildLocator(() => {
      const labels = this.document.querySelectorAll('label')
      const matchedControls: VirtualElement[] = []
      for (const lbl of labels) {
        const text = String((lbl as any).textContent ?? '').trim()
        const ok = labelText instanceof RegExp ? labelText.test(text) : text.toLowerCase().includes(labelText.toLowerCase())
        if (!ok)
          continue
        const forId = lbl.getAttribute('for')
        if (forId) {
          const target = this.document.querySelector(`#${forId}`)
          if (target)
            matchedControls.push(target)
        }
        else {
          const nested = (lbl as any).querySelector?.('input, select, textarea')
          if (nested)
            matchedControls.push(nested)
        }
      }
      const ariaMatches = this.document.querySelectorAll('[aria-label]').filter((el) => {
        const val = el.getAttribute('aria-label') ?? ''
        return labelText instanceof RegExp ? labelText.test(val) : val.toLowerCase().includes(labelText.toLowerCase())
      })
      return [...matchedControls, ...ariaMatches]
    }, `getByLabel(${String(labelText)})`)
  }

  getByPlaceholder(placeholder: string | RegExp): VirtualLocator {
    return this.buildLocator(() => {
      return this.document.querySelectorAll('[placeholder]').filter((el) => {
        const val = el.getAttribute('placeholder') ?? ''
        return placeholder instanceof RegExp ? placeholder.test(val) : val.includes(placeholder)
      })
    }, `getByPlaceholder(${String(placeholder)})`)
  }

  // --- Element Interaction ---

  async click(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    element.dispatchEvent(new VirtualEvent('click', { bubbles: true, cancelable: true }))
  }

  async type(selector: string, text: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    const anyEl = element as any
    const currentValue = anyEl.value ?? element.getAttribute('value') ?? ''
    const next = currentValue + text
    element.setAttribute('value', next)
    anyEl.value = next
    element.dispatchEvent(new VirtualEvent('input', { bubbles: true }))
  }

  async fill(selector: string, text: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    const anyEl = element as any
    element.setAttribute('value', text)
    anyEl.value = text
    element.dispatchEvent(new VirtualEvent('input', { bubbles: true }))
    element.dispatchEvent(new VirtualEvent('change', { bubbles: true }))
  }

  async clear(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    const anyEl = element as any
    element.setAttribute('value', '')
    anyEl.value = ''
    element.dispatchEvent(new VirtualEvent('input', { bubbles: true }))
    element.dispatchEvent(new VirtualEvent('change', { bubbles: true }))
  }

  async select(selector: string, value: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    const anyEl = element as any
    element.setAttribute('value', value)
    anyEl.value = value
    element.dispatchEvent(new VirtualEvent('change', { bubbles: true }))
  }

  async check(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    const anyEl = element as any
    element.setAttribute('checked', 'true')
    anyEl.checked = true
    element.dispatchEvent(new VirtualEvent('change', { bubbles: true }))
  }

  async uncheck(selector: string): Promise<void> {
    const element = await this.waitForSelector(selector)
    if (!element)
      throw new Error(`Element not found: ${selector}`)
    const anyEl = element as any
    element.removeAttribute('checked')
    anyEl.checked = false
    element.dispatchEvent(new VirtualEvent('change', { bubbles: true }))
  }

  // --- Element Queries ---

  async querySelector(selector: string): Promise<VirtualElement | null> {
    return this.document.querySelector(selector)
  }

  async querySelectorAll(selector: string): Promise<VirtualElement[]> {
    return this.document.querySelectorAll(selector)
  }

  async waitForSelector(selector: string, options?: { timeout?: number }): Promise<VirtualElement | null> {
    const timeout = options?.timeout || this._timeout
    const startTime = Date.now()
    while (Date.now() - startTime < timeout) {
      const element = this.document.querySelector(selector)
      if (element)
        return element
      await this.sleep(25)
    }
    throw new Error(`Timeout waiting for selector: ${selector}`)
  }

  async waitForText(text: string, options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout || this._timeout
    const startTime = Date.now()
    while (Date.now() - startTime < timeout) {
      const content = await this.content()
      if (content.includes(text))
        return
      await this.sleep(25)
    }
    throw new Error(`Timeout waiting for text: ${text}`)
  }

  // --- Element Properties ---

  async text(selector: string): Promise<string> {
    const element = await this.waitForSelector(selector)
    return (element as any)?.textContent || ''
  }

  async value(selector: string): Promise<string> {
    const element = await this.waitForSelector(selector)
    return (element as any)?.value ?? element?.getAttribute('value') ?? ''
  }

  async getAttribute(selector: string, name: string): Promise<string | null> {
    const element = await this.waitForSelector(selector)
    return element?.getAttribute(name) || null
  }

  private isElementVisible(element: VirtualElement): boolean {
    if (element.hasAttribute('hidden') || element.hasAttribute('x-cloak'))
      return false
    const computed = this.document.getComputedStyle(element)
    if (computed.display === 'none' || computed.visibility === 'hidden')
      return false
    return true
  }

  async isVisible(selector: string): Promise<boolean> {
    const element = await this.querySelector(selector)
    if (!element)
      return false
    return this.isElementVisible(element)
  }

  async isEnabled(selector: string): Promise<boolean> {
    const element = await this.querySelector(selector)
    if (!element)
      return false
    return !element.hasAttribute('disabled')
  }

  // --- Page Properties ---

  async title(): Promise<string> {
    return this.document.title
  }

  async url(): Promise<string> {
    return this.document.location.href
  }

  async content(): Promise<string> {
    return (this.document.documentElement as any)?.outerHTML || ''
  }

  // --- JavaScript Execution (Fixed Argument Passing) ---

  async evaluate<T>(fn: (...args: any[]) => T, ...args: any[]): Promise<T> {
    const document = this.document
    const console = {
      log: (...msgs: any[]) => {
        this.consoleLogs.push({ type: 'log', message: msgs.join(' '), timestamp: Date.now() })
      },
      error: (...msgs: any[]) => {
        this.consoleLogs.push({ type: 'error', message: msgs.join(' '), timestamp: Date.now() })
      },
      warn: (...msgs: any[]) => {
        this.consoleLogs.push({ type: 'warn', message: msgs.join(' '), timestamp: Date.now() })
      },
    }

    const window = {
      document,
      location: this.document.location,
      localStorage: {
        getItem: (key: string) => this.localStorage[key] ?? null,
        setItem: (key: string, value: string) => { this.localStorage[key] = value },
        removeItem: (key: string) => { delete this.localStorage[key] },
        clear: () => { this.localStorage = {} },
      },
      sessionStorage: {
        getItem: (key: string) => this.sessionStorage[key] ?? null,
        setItem: (key: string, value: string) => { this.sessionStorage[key] = value },
        removeItem: (key: string) => { delete this.sessionStorage[key] },
        clear: () => { this.sessionStorage = {} },
      },
      scrollTo: () => {},
      console,
    }

    try {
      // eslint-disable-next-line no-new-func
      const wrapper = new Function('document', 'window', 'console', '__bestingArgs', `return (${fn.toString()})(...__bestingArgs);`)
      return await wrapper(document, window, console, args)
    }
    catch (error) {
      throw new Error(`Evaluation error: ${error}`)
    }
  }

  // --- Storage & Cookie APIs ---

  async getLocalStorage(key: string): Promise<string | null> {
    return this.localStorage[key] ?? null
  }

  async setLocalStorage(key: string, value: string): Promise<void> {
    this.localStorage[key] = value
  }

  async removeLocalStorage(key: string): Promise<void> {
    delete this.localStorage[key]
  }

  async clearLocalStorage(): Promise<void> {
    this.localStorage = {}
  }

  async getSessionStorage(key: string): Promise<string | null> {
    return this.sessionStorage[key] ?? null
  }

  async setSessionStorage(key: string, value: string): Promise<void> {
    this.sessionStorage[key] = value
  }

  async removeSessionStorage(key: string): Promise<void> {
    delete this.sessionStorage[key]
  }

  async clearSessionStorage(): Promise<void> {
    this.sessionStorage = {}
  }

  async getCookies(): Promise<Array<{ name: string, value: string }>> {
    return Array.from(this.cookies.entries()).map(([name, data]) => ({ name, value: data.value }))
  }

  async getCookie(name: string): Promise<{ name: string, value: string } | null> {
    const c = this.cookies.get(name)
    return c ? { name, value: c.value } : null
  }

  async setCookie(name: string, value: string, options?: any): Promise<void> {
    this.cookies.set(name, { value, options })
  }

  async deleteCookie(name: string): Promise<void> {
    this.cookies.delete(name)
  }

  async clearCookies(): Promise<void> {
    this.cookies.clear()
  }

  // --- Scrolling, Focus & Keyboard ---

  // eslint-disable-next-line pickier/no-unused-vars
  async scrollTo(x: number, y: number): Promise<void> {}

  // eslint-disable-next-line pickier/no-unused-vars
  async scrollToElement(selector: string): Promise<void> {}

  async scrollToTop(): Promise<void> {}

  async scrollToBottom(): Promise<void> {}

  async startConsoleCapture(): Promise<void> {}

  getConsoleLogs(): Array<{ type: string, message: string, timestamp: number }> {
    return this.consoleLogs
  }

  clearConsoleLogs(): void {
    this.consoleLogs = []
  }

  async waitFor(ms: number): Promise<void> {
    return this.sleep(ms)
  }

  private async sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  async press(key: string, selector?: string): Promise<void> {
    const target = (selector ? await this.querySelector(selector) : null) || this.document.body || this.document.documentElement
    if (target) {
      const down = new VirtualEvent('keydown', { bubbles: true, cancelable: true }) as any
      down.key = key
      target.dispatchEvent(down)
      if (key === 'Enter') {
        let cur: any = target
        while (cur) {
          if (String(cur.tagName ?? '').toUpperCase() === 'FORM') {
            cur.dispatchEvent(new VirtualEvent('submit', { bubbles: true, cancelable: true }))
            break
          }
          cur = cur.parentNode
        }
      }
      const up = new VirtualEvent('keyup', { bubbles: true, cancelable: true }) as any
      up.key = key
      target.dispatchEvent(up)
    }
  }

  async submit(selector: string = 'form'): Promise<void> {
    const form = await this.waitForSelector(selector)
    if (!form)
      throw new Error(`Form not found: ${selector}`)
    form.dispatchEvent(new VirtualEvent('submit', { bubbles: true, cancelable: true }))
  }

  async focus(selector: string): Promise<void> {
    const el = await this.querySelector(selector)
    el?.dispatchEvent(new VirtualEvent('focus', { bubbles: false }))
  }

  async blur(selector: string): Promise<void> {
    const el = await this.querySelector(selector)
    el?.dispatchEvent(new VirtualEvent('blur', { bubbles: false }))
  }

  // eslint-disable-next-line pickier/no-unused-vars
  async setViewport(width: number, height: number): Promise<void> {}

  // --- Accessibility & Snapshot Assertions ---

  async assertAccessible(options: A11yAuditOptions = {}): Promise<A11yAuditResult> {
    const rules = resolveA11yRules(options)
    const isFull = options.requireDocumentLandmarks ?? Boolean(this.document.querySelector('html'))
    const result = evaluateAccessibilityOnDocument(this.document, rules, isFull)
    if (!result.passed)
      throw new Error(formatA11yViolations(result))
    return result
  }

  async assertHtmlSnapshot(name: string, options: SnapshotOptions = {}): Promise<SnapshotMatchResult> {
    const html = await this.content()
    return assertHtmlSnapshot(html, name, options)
  }

  // --- Laravel Dusk-Style Assertions ---

  async assertSee(text: string): Promise<void> {
    const content = await this.content()
    expect(content).toContain(text)
  }

  async assertDontSee(text: string): Promise<void> {
    const content = await this.content()
    expect(content).not.toContain(text)
  }

  async assertSeeIn(selector: string, text: string): Promise<void> {
    const elementText = await this.text(selector)
    expect(elementText).toContain(text)
  }

  async assertDontSeeIn(selector: string, text: string): Promise<void> {
    const elementText = await this.text(selector)
    expect(elementText).not.toContain(text)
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
    const element = await this.querySelector(selector)
    expect(element?.hasAttribute('checked')).toBe(true)
  }

  async assertNotChecked(selector: string): Promise<void> {
    const element = await this.querySelector(selector)
    expect(element?.hasAttribute('checked')).toBe(false)
  }

  async assertAttribute(selector: string, attribute: string, value: string): Promise<void> {
    expect(await this.getAttribute(selector, attribute)).toBe(value)
  }

  async assertHasClass(selector: string, className: string): Promise<void> {
    const element = await this.querySelector(selector)
    expect((element as any)?.classList.contains(className)).toBe(true)
  }

  async assertHasNotClass(selector: string, className: string): Promise<void> {
    const element = await this.querySelector(selector)
    expect((element as any)?.classList.contains(className)).toBe(false)
  }

  assertNoConsoleErrors(): this {
    const errs = this.consoleLogs.filter(l => l.type === 'error')
    if (errs.length > 0)
      throw new Error(`Unexpected console errors:\n  ${errs.map(e => e.message).join('\n  ')}`)
    return this
  }

  async assertNoRawTranslationKeys(pattern: RegExp = /\b[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*\b/g): Promise<this> {
    const bodyText = String((this.document.body as any)?.textContent ?? '')
    const matches = (bodyText.match(pattern) ?? []).filter(m => !/\.(?:com|org|net|io|dev|js|ts|css|html|json|png|svg)$/i.test(m))
    if (matches.length > 0)
      throw new Error(`Detected possible raw i18n translation keys in DOM: ${matches.join(', ')}`)
    return this
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.clearConsoleLogs()
    await this.clearCookies()
  }
}

export function createVirtualPage(timeout?: number): VirtualPage {
  return new VirtualPage(timeout)
}

export async function browse(callback: (page: VirtualPage) => Promise<void>): Promise<void> {
  await using page = createVirtualPage()
  await callback(page)
}
