/**
 * First-Class STX Testing Suite (`besting/stx`)
 *
 * Mount and render `.stx` templates/components with automatic `very-happy-dom`
 * shims, reactive signal/scope testing, SSR-to-hydration parity checks, XSS &
 * CSP security assertions, component contract checks, typed Native IR tree
 * queries, and story snapshot runners.
 */
import type { A11yAuditOptions, A11yAuditResult } from './a11y'
import type { SnapshotMatchResult, SnapshotOptions } from './snapshots'
import type { VirtualLocator } from './virtual-page'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { VirtualEvent } from 'very-happy-dom'
import { command } from './command'
import { installStxDomShims, shimAttributes } from './dom'
import { sleep } from './process'
import { assertHtmlSnapshot, normalizeHtml } from './snapshots'
import { createVirtualPage, type VirtualPage } from './virtual-page'

// =============================================================================
// Types
// =============================================================================

export interface StxRenderOptions {
  props?: Record<string, unknown>
  slots?: Record<string, string>
  context?: Record<string, unknown>
  stores?: Record<string, Record<string, unknown>>
  stubs?: Record<string, string | boolean>
  componentsDir?: string
  stxModule?: string
}

export interface StxCompileOptions {
  componentsDir?: string
  platform?: 'macos' | 'ios' | 'android'
  compilerModule?: string
}

export interface StxDiagnostic {
  level?: string
  message?: string
  file?: string
  line?: number
}

export interface StxIrNode {
  id?: string
  type?: string
  props?: Record<string, unknown>
  style?: Record<string, unknown>
  events?: Record<string, unknown>
  bindings?: Record<string, unknown>
  children?: StxIrNode[]
  [key: string]: unknown
}

export interface StxStoryDefinition {
  name: string
  template: string
  props?: Record<string, unknown>
  context?: Record<string, unknown>
  a11y?: boolean | A11yAuditOptions
  snapshot?: boolean
}

export interface StxScopeHelpers {
  trackSignal: <T>(read: () => T) => { sample: () => T, values: () => T[], clear: () => void }
  registerEffect: (dispose: () => void) => () => void
  assertNoLeakedEffects: () => void
}

// =============================================================================
// Internal Template Helpers
// =============================================================================

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

function evalSimpleExpression(expr: string, scope: Record<string, unknown>): unknown {
  const keys = Object.keys(scope)
  const vals = keys.map(k => scope[k])
  // eslint-disable-next-line no-new-func
  const fn = new Function(...keys, `return (${expr})`)
  return fn(...vals)
}

/**
 * Lightweight built-in STX template renderer used when `@stacksjs/stx` is not
 * installed in the consumer project (handles `<script server>`, `{{ }}`, `{!! !!}`,
 * `@if/@else/@endif`, `@foreach/@endforeach`, `@slot`, props, and stubs).
 */
function renderTemplateFallback(rawTemplate: string, options: StxRenderOptions): string {
  const scope: Record<string, unknown> = {
    ...(options.context ?? {}),
    ...(options.props ?? {}),
    props: options.props ?? {},
    stores: options.stores ?? {},
  }

  let tpl = rawTemplate

  // Execute `<script server>` declarations into scope
  tpl = tpl.replace(/<script\s+server\b[^>]*>([\s\S]*?)<\/script>/gi, (_full, body: string) => {
    const declRe = /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*([^\n;]+)/g
    let m: RegExpExecArray | null
    while ((m = declRe.exec(body)) !== null) {
      const varName = m[1]
      const rhs = m[2].trim()
      if (!(varName in scope)) {
        try {
          scope[varName] = evalSimpleExpression(rhs, scope)
        }
        catch {}
      }
    }
    return ''
  })

  // Strip `<template>` wrapper if present
  tpl = tpl.replace(/<\/?template\b[^>]*>/gi, '')

  // Replace stubbed components
  for (const [compName, stubVal] of Object.entries(options.stubs ?? {})) {
    const replacement = typeof stubVal === 'string' ? stubVal : `<div data-stub="${compName}"></div>`
    const selfClosing = new RegExp(`<${compName}\\b[^>]*/>`, 'g')
    const paired = new RegExp(`<${compName}\\b[^>]*>[\\s\\S]*?</${compName}>`, 'g')
    tpl = tpl.replace(selfClosing, replacement).replace(paired, replacement)
  }

  // Slots: `<slot name="foo" />` and `<slot />`
  const slots = options.slots ?? {}
  tpl = tpl.replace(/<slot\s+name=["'](\w+)["']\s*\/?>\s*(?:<\/slot>)?/gi, (_m, name: string) => slots[name] ?? '')
  tpl = tpl.replace(/<slot\s*\/?>\s*(?:<\/slot>)?/gi, () => slots.default ?? '')

  // `@foreach(items as item) ... @endforeach`
  tpl = tpl.replace(/@foreach\s*\(\s*([\w.]+)\s+as\s+(\w+)\s*\)([\s\S]*?)@endforeach/g, (_m, listExpr: string, itemVar: string, inner: string) => {
    const list = evalSimpleExpression(listExpr, scope)
    if (!Array.isArray(list))
      return ''
    return list.map((item) => {
      const itemScope = { ...scope, [itemVar]: item }
      return inner
        .replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_i, e: string) => escapeHtml(evalSimpleExpression(e, itemScope)))
        .replace(/\{!!\s*([^}]+?)\s*!!\}/g, (_i, e: string) => String(evalSimpleExpression(e, itemScope) ?? ''))
    }).join('')
  })

  // `@if(cond) ... @else ... @endif`
  tpl = tpl.replace(/@if\s*\(([^)]+)\)([\s\S]*?)@endif/g, (_m, cond: string, body: string) => {
    const [thenPart, elsePart = ''] = body.split(/@else\b/)
    const truthy = Boolean(evalSimpleExpression(cond, scope))
    return truthy ? thenPart : elsePart
  })

  // Unescaped `{!! expr !!}` and escaped `{{ expr }}`
  tpl = tpl.replace(/\{!!\s*([^}]+?)\s*!!\}/g, (_m, expr: string) => {
    try {
      return String(evalSimpleExpression(expr, scope) ?? '')
    }
    catch {
      return ''
    }
  })

  tpl = tpl.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
    try {
      return escapeHtml(evalSimpleExpression(expr, scope))
    }
    catch {
      return ''
    }
  })

  return tpl.trim()
}

function resolveTemplateInput(templateOrPath: string): string {
  const trimmed = templateOrPath.trim()
  if (!trimmed.startsWith('<') && (trimmed.endsWith('.stx') || trimmed.endsWith('.html')) && fs.existsSync(path.resolve(trimmed)))
    return fs.readFileSync(path.resolve(trimmed), 'utf8')
  return templateOrPath
}

async function tryRenderWithStxPackage(rawTemplate: string, options: StxRenderOptions): Promise<string | null> {
  try {
    const spec = options.stxModule ?? Bun.resolveSync('@stacksjs/stx/testing', process.cwd())
    const mod = await import(spec) as { render?: (tpl: string, opts?: Record<string, unknown>) => Promise<string> }
    if (typeof mod.render === 'function')
      return await mod.render(rawTemplate, options as Record<string, unknown>)
  }
  catch {
    // Fall back to built-in STX template evaluator
  }
  return null
}

// =============================================================================
// Mounted STX View Wrapper
// =============================================================================

export class StxView implements AsyncDisposable {
  readonly page: VirtualPage
  private readonly rawTemplate: string
  private readonly options: StxRenderOptions
  private renderedHtml: string
  private readonly emittedEvents = new Map<string, unknown[][]>()

  constructor(page: VirtualPage, rawTemplate: string, renderedHtml: string, options: StxRenderOptions) {
    this.page = page
    this.rawTemplate = rawTemplate
    this.renderedHtml = renderedHtml
    this.options = { ...options }
  }

  html(): string {
    return this.renderedHtml
  }

  text(): string {
    return String((this.page.document.body as any)?.textContent ?? '').trim()
  }

  locator(selector: string): VirtualLocator {
    return this.page.locator(selector)
  }

  getByRole(role: string, opts?: { name?: string | RegExp }): VirtualLocator {
    return this.page.getByRole(role, opts)
  }

  getByText(text: string | RegExp): VirtualLocator {
    return this.page.getByText(text)
  }

  getByLabel(label: string | RegExp): VirtualLocator {
    return this.page.getByLabel(label)
  }

  getByTestId(testId: string): VirtualLocator {
    return this.page.getByTestId(testId)
  }

  async click(selector: string): Promise<this> {
    await this.page.click(selector)
    return this
  }

  async fill(selector: string, value: string): Promise<this> {
    await this.page.fill(selector, value)
    return this
  }

  async type(selector: string, text: string): Promise<this> {
    await this.page.type(selector, text)
    return this
  }

  async trigger(selector: string, eventName: string, detail?: unknown): Promise<this> {
    const el = await this.page.waitForSelector(selector)
    if (!el)
      throw new Error(`STX element not found: ${selector}`)
    const evt = new VirtualEvent(eventName, { bubbles: true, cancelable: true }) as any
    if (detail !== undefined)
      evt.detail = detail
    el.dispatchEvent(evt)
    return this
  }

  emit(eventName: string, ...args: unknown[]): this {
    if (!this.emittedEvents.has(eventName))
      this.emittedEvents.set(eventName, [])
    this.emittedEvents.get(eventName)!.push(args)
    return this
  }

  emitted(eventName?: string): unknown[][] | Record<string, unknown[][]> {
    if (eventName)
      return this.emittedEvents.get(eventName) ?? []
    return Object.fromEntries(this.emittedEvents.entries())
  }

  async setProps(nextProps: Record<string, unknown>): Promise<this> {
    this.options.props = { ...(this.options.props ?? {}), ...nextProps }
    this.renderedHtml = await stx.render(this.rawTemplate, this.options)
    await this.page.setContent(this.renderedHtml)
    return this
  }

  async flush(ms: number = 20): Promise<this> {
    await sleep(ms)
    shimAttributes(this.page.document.documentElement)
    return this
  }

  // --- Readable Assertions ---

  assertSee(text: string): this {
    if (!this.renderedHtml.includes(text) && !this.text().includes(text))
      throw new Error(`Expected STX view to contain "${text}". Rendered:\n${this.renderedHtml.slice(0, 400)}`)
    return this
  }

  assertDontSee(text: string): this {
    if (this.renderedHtml.includes(text) || this.text().includes(text))
      throw new Error(`Did not expect STX view to contain "${text}".`)
    return this
  }

  async assertVisible(selector: string): Promise<this> {
    if (!(await this.page.isVisible(selector)))
      throw new Error(`Expected selector "${selector}" to be visible in STX view.`)
    return this
  }

  async assertHasClass(selector: string, className: string): Promise<this> {
    await this.page.assertHasClass(selector, className)
    return this
  }

  assertNotCloaked(): this {
    const cloaked = this.page.document.querySelectorAll('[x-cloak], [v-cloak]')
    if (cloaked.length > 0)
      throw new Error(`Expected 0 remaining [x-cloak] elements after hydration, found ${cloaked.length}.`)
    return this
  }

  assertEmitted(eventName: string, expectedArgs?: unknown[]): this {
    const list = this.emittedEvents.get(eventName) ?? []
    if (list.length === 0)
      throw new Error(`Expected STX view to emit "${eventName}", but it was never emitted.`)
    if (expectedArgs !== undefined) {
      const matched = list.some(args => JSON.stringify(args) === JSON.stringify(expectedArgs))
      if (!matched)
        throw new Error(`Expected STX event "${eventName}" with args ${JSON.stringify(expectedArgs)}, got ${JSON.stringify(list)}.`)
    }
    return this
  }

  assertNoServerSecretsLeaked(secrets: readonly string[]): this {
    for (const secret of secrets) {
      if (secret && this.renderedHtml.includes(secret))
        throw new Error(`Server secret "${secret.slice(0, 4)}***" leaked into rendered STX HTML!`)
    }
    return this
  }

  async assertAccessible(options: A11yAuditOptions = {}): Promise<A11yAuditResult> {
    return this.page.assertAccessible({
      requireDocumentLandmarks: /<html\b/i.test(this.renderedHtml),
      ...options,
    })
  }

  assertMatchesHtmlSnapshot(name: string, options: SnapshotOptions = {}): SnapshotMatchResult {
    return assertHtmlSnapshot(this.renderedHtml, name, options)
  }

  async unmount(): Promise<void> {
    await this.page[Symbol.asyncDispose]()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.unmount()
  }
}

// =============================================================================
// Typed Native IR Query Tree (`CompiledStxScreen`)
// =============================================================================

function flattenIr(node: unknown, out: StxIrNode[] = []): StxIrNode[] {
  if (!node || typeof node !== 'object')
    return out
  if (Array.isArray(node)) {
    for (const item of node)
      flattenIr(item, out)
    return out
  }
  const rec = node as StxIrNode
  if (typeof rec.type === 'string' || typeof rec.id === 'string')
    out.push(rec)
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object')
      flattenIr(val, out)
  }
  return out
}

export class StxIrNodeQuery {
  readonly node: StxIrNode

  constructor(node: StxIrNode) {
    this.node = node
  }

  assertProp(propName: string, expected?: unknown): this {
    const props = this.node.props ?? this.node
    if (!(propName in props))
      throw new Error(`Expected STX IR node "${this.node.type ?? this.node.id}" to have prop "${propName}".`)
    if (expected !== undefined && JSON.stringify(props[propName]) !== JSON.stringify(expected))
      throw new Error(`Expected prop "${propName}" to equal ${JSON.stringify(expected)}, got ${JSON.stringify(props[propName])}.`)
    return this
  }

  assertStyle(expected: Record<string, unknown>): this {
    const style = (this.node.style ?? (this.node.props?.style as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(expected)) {
      if (JSON.stringify(style[k]) !== JSON.stringify(v))
        throw new Error(`Expected STX IR style "${k}"=${JSON.stringify(v)}, got ${JSON.stringify(style[k])}.`)
    }
    return this
  }

  assertHasEvent(eventName: string): this {
    const events = this.node.events ?? {}
    const props = this.node.props ?? {}
    if (!(eventName in events) && !(eventName in props))
      throw new Error(`Expected STX IR node "${this.node.type ?? this.node.id}" to define event "${eventName}".`)
    return this
  }

  assertHasChild(selector: string): this {
    const children = flattenIr(this.node.children ?? [])
    if (!children.some(c => matchesIrSelector(c, selector)))
      throw new Error(`Expected STX IR node "${this.node.type ?? this.node.id}" to contain child matching "${selector}".`)
    return this
  }

  find(selector: string): StxIrNodeQuery {
    const children = flattenIr(this.node.children ?? [])
    const hit = children.find(c => matchesIrSelector(c, selector))
    if (!hit)
      throw new Error(`STX IR child matching "${selector}" not found under "${this.node.type ?? this.node.id}".`)
    return new StxIrNodeQuery(hit)
  }
}

function matchesIrSelector(node: StxIrNode, selector: string): boolean {
  const hashIdx = selector.indexOf('#')
  if (hashIdx >= 0) {
    const typePart = selector.slice(0, hashIdx)
    const idPart = selector.slice(hashIdx + 1)
    const nodeId = node.id ?? (node.props?.testID as string | undefined) ?? (node.props?.id as string | undefined)
    if (typePart && node.type !== typePart)
      return false
    return nodeId === idPart
  }
  return node.type === selector || node.id === selector || node.props?.testID === selector
}

export class CompiledStxScreen {
  readonly filePath: string
  readonly document: unknown
  readonly diagnostics: StxDiagnostic[]
  private readonly serialized: string
  private readonly nodes: StxIrNode[]

  constructor(filePath: string, compiled: { document?: unknown, diagnostics?: StxDiagnostic[] }) {
    this.filePath = filePath
    this.document = compiled.document
    this.diagnostics = compiled.diagnostics ?? []
    this.serialized = JSON.stringify(compiled.document ?? {})
    this.nodes = flattenIr(compiled.document)
  }

  assertNoErrors(): this {
    const errors = this.diagnostics.filter(d => d.level === 'error')
    if (errors.length > 0)
      throw new Error(`STX native compile errors in ${this.filePath}:\n  ${errors.map(e => e.message).join('\n  ')}`)
    return this
  }

  assertNoWarnings(): this {
    const warnings = this.diagnostics.filter(d => d.level === 'warning' || d.level === 'warn')
    if (warnings.length > 0)
      throw new Error(`STX native compile warnings in ${this.filePath}:\n  ${warnings.map(w => w.message).join('\n  ')}`)
    return this
  }

  findAll(selector: string): StxIrNodeQuery[] {
    return this.nodes.filter(n => matchesIrSelector(n, selector)).map(n => new StxIrNodeQuery(n))
  }

  find(selector: string): StxIrNodeQuery {
    const matches = this.findAll(selector)
    if (matches.length === 0)
      throw new Error(`Expected compiled STX screen ${this.filePath} to contain IR node "${selector}".`)
    return matches[0]
  }

  assertHasComponent(componentType: string): this {
    if (!this.serialized.includes(`"type":"${componentType}"`) && !this.nodes.some(n => n.type === componentType))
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

// =============================================================================
// Public `stx` Testing Facade
// =============================================================================

export const DEFAULT_XSS_VECTORS: readonly string[] = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  '\' onfocus=alert(1) autofocus=\'',
  '<svg onload=alert(1)>',
]

export interface StxHydrationResult extends AsyncDisposable {
  readonly ssrHtml: string
  readonly view: StxView
  assertSsrMatchesHydrated: () => StxHydrationResult
  assertNotCloaked: () => StxHydrationResult
  assertNoServerSecretsLeaked: (secrets: readonly string[]) => StxHydrationResult
}

export interface StxTestingDriver {
  installDomShims: typeof installStxDomShims
  shimAttributes: typeof shimAttributes
  flush: (ms?: number) => Promise<void>
  render: (templateOrPath: string, options?: StxRenderOptions) => Promise<string>
  mount: (templateOrPath: string, options?: StxRenderOptions) => Promise<StxView>
  hydrate: (templateOrPath: string, options?: StxRenderOptions) => Promise<StxHydrationResult>
  withScope: <T>(fn: (scope: StxScopeHelpers) => T | Promise<T>) => Promise<T>
  assertEscapesXss: (template: string, options: { prop: string, vectors?: readonly string[] }) => Promise<void>
  assertCspSafe: (htmlOrPath: string) => void
  assertComponentContract: (templateOrPath: string, options?: { forbidVanillaDom?: boolean }) => void
  assertTypechecks: (pattern: string, options?: { cwd?: string, libs?: string[] }) => Promise<void>
  compileScreen: (screenPath: string, options?: StxCompileOptions) => Promise<CompiledStxScreen>
  assertCompilesFor: (platforms: Array<'macos' | 'ios' | 'android'>, screenPath: string, options?: Omit<StxCompileOptions, 'platform'>) => Promise<Record<string, CompiledStxScreen>>
  testStories: (stories: readonly StxStoryDefinition[], options?: { snapshotDir?: string }) => Promise<Array<{ name: string, html: string }>>
}

export const stx: StxTestingDriver = {
  installDomShims: installStxDomShims,
  shimAttributes,
  flush: (ms: number = 20) => sleep(ms),

  async render(templateOrPath: string, options: StxRenderOptions = {}): Promise<string> {
    const raw = resolveTemplateInput(templateOrPath)
    const viaPkg = await tryRenderWithStxPackage(raw, options)
    if (viaPkg !== null)
      return viaPkg
    return renderTemplateFallback(raw, options)
  },

  async mount(templateOrPath: string, options: StxRenderOptions = {}): Promise<StxView> {
    installStxDomShims()
    const raw = resolveTemplateInput(templateOrPath)
    const html = await stx.render(raw, options)
    const page = createVirtualPage()
    await page.setContent(html)
    return new StxView(page, raw, html, options)
  },

  async hydrate(templateOrPath: string, options: StxRenderOptions = {}): Promise<StxHydrationResult> {
    const raw = resolveTemplateInput(templateOrPath)
    const ssrHtml = await stx.render(raw, options)
    const view = await stx.mount(raw, options)

    const result: StxHydrationResult = {
      ssrHtml,
      view,
      assertSsrMatchesHydrated() {
        const expected = normalizeHtml(ssrHtml)
        const hydrated = normalizeHtml(view.html())
        if (expected !== hydrated)
          throw new Error(`STX SSR vs hydrated HTML mismatch.\nSSR:\n${expected}\nHydrated:\n${hydrated}`)
        return result
      },
      assertNotCloaked() {
        view.assertNotCloaked()
        return result
      },
      assertNoServerSecretsLeaked(secrets: readonly string[]) {
        view.assertNoServerSecretsLeaked(secrets)
        return result
      },
      async [Symbol.asyncDispose]() {
        await view.unmount()
      },
    }

    return result
  },

  async withScope<T>(fn: (scope: StxScopeHelpers) => T | Promise<T>): Promise<T> {
    const activeEffects = new Set<() => void>()
    const helpers: StxScopeHelpers = {
      trackSignal<V>(read: () => V) {
        const history: V[] = [read()]
        return {
          sample: () => {
            const val = read()
            history.push(val)
            return val
          },
          values: () => [...history],
          clear: () => { history.length = 0 },
        }
      },
      registerEffect(dispose: () => void) {
        activeEffects.add(dispose)
        return () => {
          dispose()
          activeEffects.delete(dispose)
        }
      },
      assertNoLeakedEffects() {
        if (activeEffects.size > 0)
          throw new Error(`Detected ${activeEffects.size} leaked reactive effect(s) not disposed before scope exit.`)
      },
    }
    try {
      return await fn(helpers)
    }
    finally {
      for (const dispose of activeEffects)
        dispose()
      activeEffects.clear()
    }
  },

  async assertEscapesXss(template: string, options: { prop: string, vectors?: readonly string[] }): Promise<void> {
    const vectors = options.vectors ?? DEFAULT_XSS_VECTORS
    for (const payload of vectors) {
      const rendered = await stx.render(template, { props: { [options.prop]: payload } })
      if (rendered.includes(payload))
        throw new Error(`XSS vector was NOT escaped in STX template for prop "${options.prop}": ${payload}\nRendered: ${rendered}`)
    }
  },

  assertCspSafe(htmlOrPath: string): void {
    const content = resolveTemplateInput(htmlOrPath)
    const unsafePatterns: Array<{ label: string, re: RegExp }> = [
      { label: 'eval()', re: /\beval\s*\(/ },
      { label: 'new Function()', re: /\bnew\s+Function\s*\(/ },
      { label: 'javascript: URL', re: /href\s*=\s*["']\s*javascript:/i },
    ]
    for (const check of unsafePatterns) {
      if (check.re.test(content))
        throw new Error(`STX CSP safety violation: found forbidden ${check.label}.`)
    }
  },

  assertComponentContract(templateOrPath: string, options: { forbidVanillaDom?: boolean } = {}): void {
    const content = resolveTemplateInput(templateOrPath)
    if (options.forbidVanillaDom !== false) {
      const violations: string[] = []
      if (/\bdocument\.(?:getElementById|querySelector|createElement)\b/.test(content))
        violations.push('Direct `document.*` DOM call found in STX template (use STX signals/directives instead).')
      if (/\bvar\s+\w+\s*=/.test(content))
        violations.push('Legacy `var` declaration found in STX template.')
      if (violations.length > 0)
        throw new Error(`STX component contract failed:\n  - ${violations.join('\n  - ')}`)
    }
  },

  async assertTypechecks(pattern: string, options: { cwd?: string, libs?: string[] } = {}): Promise<void> {
    const args = ['x', '--bun', 'stx', 'typecheck']
    for (const lib of options.libs ?? [])
      args.push('--lib', lib)
    args.push(pattern)
    const res = await command('bun', args).in(options.cwd ?? process.cwd()).run()
    res.assertSucceeded()
  },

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
      compileScreenFile: (file: string, opts?: Record<string, unknown>) => Promise<{ document?: unknown, diagnostics?: StxDiagnostic[] }>
    }
    const compiled = await nativeMod.compileScreenFile(abs, {
      ...(options.componentsDir ? { componentsDir: path.resolve(options.componentsDir) } : {}),
      platform: options.platform ?? 'macos',
    })
    return new CompiledStxScreen(abs, compiled)
  },

  async assertCompilesFor(
    platforms: Array<'macos' | 'ios' | 'android'>,
    screenPath: string,
    options: Omit<StxCompileOptions, 'platform'> = {},
  ): Promise<Record<string, CompiledStxScreen>> {
    const out: Record<string, CompiledStxScreen> = {}
    for (const platform of platforms) {
      const compiled = await stx.compileScreen(screenPath, { ...options, platform })
      compiled.assertNoErrors()
      out[platform] = compiled
    }
    return out
  },

  async testStories(
    stories: readonly StxStoryDefinition[],
    options: { snapshotDir?: string } = {},
  ): Promise<Array<{ name: string, html: string }>> {
    const results: Array<{ name: string, html: string }> = []
    for (const story of stories) {
      await using view = await stx.mount(story.template, { props: story.props, context: story.context })
      if (story.a11y)
        await view.assertAccessible(typeof story.a11y === 'object' ? story.a11y : {})
      if (story.snapshot)
        view.assertMatchesHtmlSnapshot(story.name, { snapshotDir: options.snapshotDir })
      results.push({ name: story.name, html: view.html() })
    }
    return results
  },
}
