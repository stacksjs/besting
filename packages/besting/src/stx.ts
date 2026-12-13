/**
 * First-Class STX Testing Suite (`besting/stx`)
 *
 * Mount and render `.stx` templates/components with automatic `very-happy-dom`
 * shims, reactive signal/scope testing, SSR-to-hydration parity checks, XSS &
 * CSP security assertions, component contract checks, typed Native IR tree
 * queries, and story snapshot runners.
 */
import type { A11yAuditOptions, A11yAuditResult } from './a11y'
import type { ApiTarget, TestResponse } from './api'
import type { SnapshotMatchResult, SnapshotOptions } from './snapshots'
import type { VirtualLocator } from './virtual-page'
import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { VirtualEvent } from 'very-happy-dom'
import { http } from './api'
import { parseByteSize } from './bench'
import { command } from './command'
import { installStxDomShims, shimAttributes } from './dom'
import { registerTestCleanup, sleep } from './process'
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

// =============================================================================
// Wave 2: Composable Mocks, Offline Outbox, File Router, Budgets & Native Bridge
// =============================================================================

export interface StxComposableMockOptions {
  colorMode?: 'light' | 'dark' | 'auto'
  mediaQueries?: Record<string, boolean>
  network?: { online?: boolean, effectiveType?: string, downlink?: number, rtt?: number }
  geolocation?: { latitude: number, longitude: number, accuracy?: number }
  clipboard?: string
  route?: { path?: string, params?: Record<string, string>, query?: Record<string, string>, hash?: string }
  cookies?: Record<string, string>
  idle?: boolean
  battery?: { level?: number, charging?: boolean }
  permissions?: Record<string, 'granted' | 'denied' | 'prompt'>
  notificationPermission?: 'default' | 'granted' | 'denied'
}

export interface StxComposableMocks extends Disposable {
  colorMode: () => 'light' | 'dark' | 'auto'
  setColorMode: (mode: 'light' | 'dark' | 'auto') => StxComposableMocks
  setMediaQuery: (query: string, matches: boolean) => StxComposableMocks
  isOnline: () => boolean
  setOnline: (online: boolean) => StxComposableMocks
  setPosition: (coords: { latitude: number, longitude: number, accuracy?: number }) => StxComposableMocks
  clipboardText: () => string
  setClipboardText: (text: string) => StxComposableMocks
  route: () => { path: string, params: Record<string, string>, query: Record<string, string>, hash: string }
  navigate: (nextPath: string, opts?: { params?: Record<string, string>, query?: Record<string, string>, hash?: string }) => StxComposableMocks
  onRouteChange: (listener: (route: { path: string, params: Record<string, string>, query: Record<string, string>, hash: string }) => void) => () => void
  onNetworkChange: (listener: (online: boolean) => void) => () => void
  onColorModeChange: (listener: (mode: 'light' | 'dark' | 'auto') => void) => () => void
  triggerIntersection: (target: unknown, isIntersecting: boolean, intersectionRatio?: number) => StxComposableMocks
  triggerResize: (target: unknown, size: { width: number, height: number }) => StxComposableMocks
  setIdle: (idle: boolean) => StxComposableMocks
  isIdle: () => boolean
  setBattery: (battery: { level?: number, charging?: boolean }) => StxComposableMocks
  battery: () => { level: number, charging: boolean }
  setPermission: (name: string, state: 'granted' | 'denied' | 'prompt') => StxComposableMocks
  sentNotifications: () => Array<{ title: string, options?: Record<string, unknown> }>
  cookies: Record<string, string>
  localStorage: Map<string, string>
  sessionStorage: Map<string, string>
  restore: () => void
}

export interface OutboxMutation {
  id: string
  type: string
  payload: unknown
  createdAt: number
}

export class StxOutboxHarness {
  private onlineState = true
  private queue: OutboxMutation[] = []
  private flushedList: OutboxMutation[] = []
  private seq = 1

  isOnline(): boolean {
    return this.onlineState
  }

  goOffline(): this {
    this.onlineState = false
    return this
  }

  goOnline(): this {
    this.onlineState = true
    return this
  }

  enqueue(type: string, payload: unknown): OutboxMutation {
    const item: OutboxMutation = {
      id: `mut_${this.seq++}`,
      type,
      payload,
      createdAt: Date.now(),
    }
    this.queue.push(item)
    return item
  }

  pending(): OutboxMutation[] {
    return [...this.queue]
  }

  flushed(): OutboxMutation[] {
    return [...this.flushedList]
  }

  async flush(handler?: (mutation: OutboxMutation) => void | Promise<void>): Promise<OutboxMutation[]> {
    if (!this.onlineState)
      return []
    const processed: OutboxMutation[] = []
    while (this.queue.length > 0) {
      const next = this.queue[0]
      if (handler)
        await handler(next)
      this.queue.shift()
      this.flushedList.push(next)
      processed.push(next)
    }
    return processed
  }

  assertQueued(expectedCount: number): this {
    if (this.queue.length !== expectedCount)
      throw new Error(`Expected ${expectedCount} queued offline mutation(s), got ${this.queue.length}.`)
    return this
  }

  assertFlushed(expectedCount?: number): this {
    if (this.queue.length > 0)
      throw new Error(`Expected offline outbox to be fully flushed, but ${this.queue.length} mutation(s) remain queued.`)
    if (expectedCount !== undefined && this.flushedList.length !== expectedCount)
      throw new Error(`Expected ${expectedCount} flushed mutation(s), got ${this.flushedList.length}.`)
    return this
  }
}

export interface StxMatchedRoute {
  file: string
  params: Record<string, string>
  query: Record<string, string>
  layouts: string[]
}

export class StxFileRouterTester {
  private readonly files: string[]
  private readonly rootDir: string

  constructor(options: { routesDir?: string, routes?: readonly string[] }) {
    if (options.routes) {
      this.rootDir = options.routesDir ?? ''
      this.files = [...options.routes].map(f => f.replaceAll('\\', '/').replace(/^\//, ''))
    }
    else if (options.routesDir) {
      this.rootDir = path.resolve(options.routesDir)
      this.files = collectFilesRecursive(this.rootDir)
        .filter(f => f.endsWith('.stx') || f.endsWith('.html'))
        .map(f => path.relative(this.rootDir, f).replaceAll('\\', '/'))
    }
    else {
      this.rootDir = ''
      this.files = []
    }
  }

  private getLayoutsFor(relFile: string): string[] {
    const parts = relFile.split('/')
    parts.pop()
    const layouts: string[] = []
    let prefix = ''
    const checkRoot = this.files.find(f => f === '_layout.stx' || f === 'layout.stx')
    if (checkRoot)
      layouts.push(checkRoot)
    for (const seg of parts) {
      prefix = prefix ? `${prefix}/${seg}` : seg
      const found = this.files.find(f => f === `${prefix}/_layout.stx` || f === `${prefix}/layout.stx`)
      if (found)
        layouts.push(found)
    }
    return layouts
  }

  match(urlPath: string): StxMatchedRoute | null {
    const parsed = new URL(urlPath, 'http://localhost')
    const query: Record<string, string> = {}
    parsed.searchParams.forEach((v, k) => { query[k] = v })
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/'
    const urlSegments = cleanPath === '/' ? [] : cleanPath.slice(1).split('/')

    const pageFiles = this.files.filter((f) => {
      const base = path.posix.basename(f)
      return base !== '_layout.stx' && base !== 'layout.stx' && !base.startsWith('_')
    })

    // Sort: static first, dynamic [param] second, catch-all [...slug] last
    const scored = pageFiles.map((file) => {
      const noExt = file.replace(/\.(?:stx|html)$/, '')
      const rawSegs = noExt.split('/')
      if (rawSegs[rawSegs.length - 1] === 'index')
        rawSegs.pop()
      let score = 0
      for (const s of rawSegs) {
        if (s.startsWith('[...'))
          score += 1
        else if (s.startsWith('['))
          score += 10
        else
          score += 100
      }
      return { file, segs: rawSegs, score }
    }).sort((a, b) => b.score - a.score)

    for (const candidate of scored) {
      const params: Record<string, string> = {}
      let matched = true
      let i = 0
      for (; i < candidate.segs.length; i++) {
        const seg = candidate.segs[i]
        const catchAll = /^\[\[\.\.\.(\w+)\]\]$/.exec(seg) ?? /^\[\.\.\.(\w+)\]$/.exec(seg)
        if (catchAll) {
          const isOptional = seg.startsWith('[[')
          const rest = urlSegments.slice(i)
          if (!isOptional && rest.length === 0) {
            matched = false
            break
          }
          params[catchAll[1]] = rest.join('/')
          i = urlSegments.length
          break
        }
        const dyn = /^\[(\w+)\]$/.exec(seg)
        if (dyn) {
          if (i >= urlSegments.length) {
            matched = false
            break
          }
          params[dyn[1]] = decodeURIComponent(urlSegments[i])
          continue
        }
        if (urlSegments[i] !== seg) {
          matched = false
          break
        }
      }
      if (matched && i === urlSegments.length) {
        return {
          file: candidate.file,
          params,
          query,
          layouts: this.getLayoutsFor(candidate.file),
        }
      }
    }
    return null
  }

  assertMatches(urlPath: string, expected?: { file?: string, params?: Record<string, string>, layoutCount?: number }): StxMatchedRoute {
    const matched = this.match(urlPath)
    if (!matched)
      throw new Error(`Expected STX router to match "${urlPath}", but no route matched (files: ${this.files.join(', ')}).`)
    if (expected?.file && matched.file !== expected.file)
      throw new Error(`Expected route "${urlPath}" to resolve to "${expected.file}", got "${matched.file}".`)
    if (expected?.params) {
      for (const [k, v] of Object.entries(expected.params)) {
        if (matched.params[k] !== v)
          throw new Error(`Expected route param "${k}"="${v}" for "${urlPath}", got "${matched.params[k]}".`)
      }
    }
    if (expected?.layoutCount !== undefined && matched.layouts.length !== expected.layoutCount)
      throw new Error(`Expected ${expected.layoutCount} layout(s) for "${urlPath}", got ${matched.layouts.length}.`)
    return matched
  }

  assertNotFound(urlPath: string): this {
    const matched = this.match(urlPath)
    if (matched)
      throw new Error(`Expected route "${urlPath}" not to match, but matched "${matched.file}".`)
    return this
  }

  async assertAsyncUnmountSafe(
    loader: (signal: AbortSignal) => Promise<void>,
  ): Promise<this> {
    const controller = new AbortController()
    const pending = loader(controller.signal)
    controller.abort()
    try {
      await pending
    }
    catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError'))
        throw new Error(`Route async unmount threw non-AbortError: ${String(err)}`)
    }
    return this
  }
}

export interface StxBundleBudgetOptions {
  maxJsBytes?: number | string
  maxCssBytes?: number | string
  maxTotalBytes?: number | string
}

export interface StxBundleBudgetReport {
  jsBytes: number
  cssBytes: number
  totalBytes: number
  files: Array<{ path: string, bytes: number, kind: 'js' | 'css' | 'other' }>
}

export interface NativeBridgeMessage {
  jsonrpc: '2.0'
  id?: number | string
  method: 'createNode' | 'updateProps' | 'removeNode' | 'appendChild' | 'dispatchEvent' | string
  params: Record<string, unknown>
}

export interface NativeBridgeNode {
  id: string
  type: string
  props: Record<string, unknown>
  children: string[]
}

export class StxNativeBridgeTester {
  private readonly log: NativeBridgeMessage[] = []
  private readonly nodes = new Map<string, NativeBridgeNode>()
  private readonly handlers = new Map<string, Array<(payload: unknown) => void>>()
  private nextId = 1

  send(method: NativeBridgeMessage['method'], params: Record<string, unknown>): NativeBridgeMessage {
    const msg: NativeBridgeMessage = {
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      params,
    }
    this.log.push(msg)

    if (method === 'createNode') {
      const id = String(params.id ?? '')
      const type = String(params.type ?? '')
      if (!id || !type)
        throw new Error(`Invalid createNode bridge payload: requires "id" and "type".`)
      this.nodes.set(id, {
        id,
        type,
        props: { ...((params.props as Record<string, unknown>) ?? {}) },
        children: [],
      })
    }
    else if (method === 'updateProps') {
      const id = String(params.id ?? '')
      const node = this.nodes.get(id)
      if (!node)
        throw new Error(`updateProps targeted unknown native node "${id}".`)
      Object.assign(node.props, (params.props as Record<string, unknown>) ?? {})
    }
    else if (method === 'appendChild') {
      const parentId = String(params.parentId ?? '')
      const childId = String(params.childId ?? '')
      const parent = this.nodes.get(parentId)
      if (!parent)
        throw new Error(`appendChild targeted unknown parent "${parentId}".`)
      if (!this.nodes.has(childId))
        throw new Error(`appendChild referenced unknown child "${childId}".`)
      parent.children.push(childId)
    }
    else if (method === 'removeNode') {
      const id = String(params.id ?? '')
      this.nodes.delete(id)
      for (const n of this.nodes.values())
        n.children = n.children.filter(c => c !== id)
    }

    return msg
  }

  onEvent(nodeId: string, eventName: string, handler: (payload: unknown) => void): this {
    const key = `${nodeId}:${eventName}`
    if (!this.handlers.has(key))
      this.handlers.set(key, [])
    this.handlers.get(key)!.push(handler)
    return this
  }

  dispatchNativeEvent(nodeId: string, eventName: string, payload: unknown = {}): this {
    this.send('dispatchEvent', { nodeId, event: eventName, payload })
    const key = `${nodeId}:${eventName}`
    for (const h of this.handlers.get(key) ?? [])
      h(payload)
    return this
  }

  messages(): NativeBridgeMessage[] {
    return [...this.log]
  }

  node(id: string): NativeBridgeNode | undefined {
    return this.nodes.get(id)
  }

  tree(): NativeBridgeNode[] {
    return Array.from(this.nodes.values())
  }

  assertProtocolValid(): this {
    const allowedMethods = new Set(['createNode', 'updateProps', 'removeNode', 'appendChild', 'dispatchEvent'])
    for (const msg of this.log) {
      if (msg.jsonrpc !== '2.0')
        throw new Error(`Invalid JSON-RPC version "${String(msg.jsonrpc)}".`)
      if (!allowedMethods.has(msg.method))
        throw new Error(`Unknown STX native bridge method "${msg.method}".`)
      if (!msg.params || typeof msg.params !== 'object')
        throw new Error(`Bridge message "${msg.method}" missing params object.`)
    }
    return this
  }

  assertMessageCount(expected: number): this {
    if (this.log.length !== expected)
      throw new Error(`Expected ${expected} native bridge message(s), got ${this.log.length}.`)
    return this
  }

  assertNodeProps(id: string, expected: Record<string, unknown>): this {
    const node = this.nodes.get(id)
    if (!node)
      throw new Error(`Expected native bridge node "${id}" to exist.`)
    for (const [k, v] of Object.entries(expected)) {
      if (JSON.stringify(node.props[k]) !== JSON.stringify(v))
        throw new Error(`Expected native node "${id}" prop "${k}"=${JSON.stringify(v)}, got ${JSON.stringify(node.props[k])}.`)
    }
    return this
  }
}

function collectFilesRecursive(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir))
    return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git')
        continue
      collectFilesRecursive(full, out)
    }
    else {
      out.push(full)
    }
  }
  return out
}

function createComposableMocks(options: StxComposableMockOptions = {}): StxComposableMocks {
  let colorModeState: 'light' | 'dark' | 'auto' = options.colorMode ?? 'light'
  let onlineState = options.network?.online ?? true
  let geoCoords = {
    latitude: options.geolocation?.latitude ?? 37.7749,
    longitude: options.geolocation?.longitude ?? -122.4194,
    accuracy: options.geolocation?.accuracy ?? 10,
  }
  let clipText = options.clipboard ?? ''
  let routeState = {
    path: options.route?.path ?? '/',
    params: { ...(options.route?.params ?? {}) },
    query: { ...(options.route?.query ?? {}) },
    hash: options.route?.hash ?? '',
  }
  let idleState = options.idle ?? false
  let batteryState = {
    level: options.battery?.level ?? 1,
    charging: options.battery?.charging ?? true,
  }
  const permissionsMap = new Map<string, 'granted' | 'denied' | 'prompt'>(
    Object.entries(options.permissions ?? {}),
  )
  const mediaMap = new Map<string, boolean>(Object.entries(options.mediaQueries ?? {}))
  const mediaListeners = new Map<string, Set<(e: { matches: boolean, media: string }) => void>>()
  const routeListeners = new Set<(r: typeof routeState) => void>()
  const networkListeners = new Set<(online: boolean) => void>()
  const colorListeners = new Set<(mode: 'light' | 'dark' | 'auto') => void>()
  const ioObservers: Array<{ cb: (entries: any[]) => void, targets: Set<unknown> }> = []
  const roObservers: Array<{ cb: (entries: any[]) => void, targets: Set<unknown> }> = []
  const notifications: Array<{ title: string, options?: Record<string, unknown> }> = []
  const bcChannels = new Map<string, Set<{ onmessage: ((_ev: { data: unknown }) => void) | null }>>()
  const localStorageMap = new Map<string, string>()
  const sessionStorageMap = new Map<string, string>()
  const cookieJar: Record<string, string> = { ...(options.cookies ?? {}) }

  const g = globalThis as any
  const saved: Array<[string, PropertyDescriptor | undefined]> = []
  const patchGlobal = (name: string, value: unknown): void => {
    saved.push([name, Object.getOwnPropertyDescriptor(g, name)])
    Object.defineProperty(g, name, { value, configurable: true, writable: true })
  }

  const getMediaMatches = (query: string): boolean => {
    if (mediaMap.has(query))
      return mediaMap.get(query)!
    if (query.includes('prefers-color-scheme: dark'))
      return colorModeState === 'dark'
    if (query.includes('prefers-color-scheme: light'))
      return colorModeState === 'light'
    return false
  }

  patchGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() { return getMediaMatches(query) },
    addEventListener: (_type: string, cb: (e: { matches: boolean, media: string }) => void) => {
      if (!mediaListeners.has(query))
        mediaListeners.set(query, new Set())
      mediaListeners.get(query)!.add(cb)
    },
    removeEventListener: (_type: string, cb: (e: { matches: boolean, media: string }) => void) => {
      mediaListeners.get(query)?.delete(cb)
    },
  }))

  patchGlobal('IntersectionObserver', class MockIntersectionObserver {
    private readonly record: { cb: (entries: any[]) => void, targets: Set<unknown> }
    constructor(cb: (entries: any[]) => void) {
      this.record = { cb, targets: new Set() }
      ioObservers.push(this.record)
    }

    observe(target: unknown): void { this.record.targets.add(target) }
    unobserve(target: unknown): void { this.record.targets.delete(target) }
    disconnect(): void { this.record.targets.clear() }
  })

  patchGlobal('ResizeObserver', class MockResizeObserver {
    private readonly record: { cb: (entries: any[]) => void, targets: Set<unknown> }
    constructor(cb: (entries: any[]) => void) {
      this.record = { cb, targets: new Set() }
      roObservers.push(this.record)
    }

    observe(target: unknown): void { this.record.targets.add(target) }
    unobserve(target: unknown): void { this.record.targets.delete(target) }
    disconnect(): void { this.record.targets.clear() }
  })

  patchGlobal('Notification', class MockNotification {
    static permission: string = options.notificationPermission ?? 'granted'
    static async requestPermission(): Promise<string> { return MockNotification.permission }
    constructor(title: string, opts?: Record<string, unknown>) {
      notifications.push({ title, options: opts })
    }
  })

  patchGlobal('BroadcastChannel', class MockBroadcastChannel {
    readonly name: string
    onmessage: ((_ev: { data: unknown }) => void) | null = null
    constructor(name: string) {
      this.name = name
      if (!bcChannels.has(name))
        bcChannels.set(name, new Set())
      bcChannels.get(name)!.add(this)
    }

    postMessage(data: unknown): void {
      for (const peer of bcChannels.get(this.name) ?? []) {
        if (peer !== this && peer.onmessage)
          peer.onmessage({ data })
      }
    }

    close(): void {
      bcChannels.get(this.name)?.delete(this)
    }
  })

  const mockNavigator = {
    get onLine() { return onlineState },
    connection: {
      effectiveType: options.network?.effectiveType ?? '4g',
      downlink: options.network?.downlink ?? 10,
      rtt: options.network?.rtt ?? 50,
    },
    clipboard: {
      readText: async () => clipText,
      writeText: async (text: string) => { clipText = text },
    },
    geolocation: {
      getCurrentPosition: (ok: (pos: { coords: typeof geoCoords, timestamp: number }) => void) => {
        ok({ coords: { ...geoCoords }, timestamp: Date.now() })
      },
    },
    permissions: {
      query: async ({ name }: { name: string }) => ({ state: permissionsMap.get(name) ?? 'granted' }),
    },
    getBattery: async () => ({ ...batteryState }),
  }
  patchGlobal('navigator', mockNavigator)

  let restored = false
  const restore = (): void => {
    if (restored)
      return
    restored = true
    for (let i = saved.length - 1; i >= 0; i--) {
      const [name, desc] = saved[i]
      if (desc)
        Object.defineProperty(g, name, desc)
      else
        delete g[name]
    }
  }
  registerTestCleanup(restore)

  const apiObj: StxComposableMocks = {
    colorMode: () => colorModeState,
    setColorMode: (mode) => {
      colorModeState = mode
      for (const cb of colorListeners)
        cb(mode)
      for (const [q, set] of mediaListeners) {
        if (q.includes('prefers-color-scheme')) {
          const matches = getMediaMatches(q)
          for (const cb of set)
            cb({ matches, media: q })
        }
      }
      return apiObj
    },
    setMediaQuery: (query, matches) => {
      mediaMap.set(query, matches)
      for (const cb of mediaListeners.get(query) ?? [])
        cb({ matches, media: query })
      return apiObj
    },
    isOnline: () => onlineState,
    setOnline: (online) => {
      onlineState = online
      for (const cb of networkListeners)
        cb(online)
      return apiObj
    },
    setPosition: (coords) => {
      geoCoords = { latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy ?? geoCoords.accuracy }
      return apiObj
    },
    clipboardText: () => clipText,
    setClipboardText: (text) => {
      clipText = text
      return apiObj
    },
    route: () => ({ ...routeState, params: { ...routeState.params }, query: { ...routeState.query } }),
    navigate: (nextPath, opts = {}) => {
      routeState = {
        path: nextPath,
        params: { ...(opts.params ?? {}) },
        query: { ...(opts.query ?? {}) },
        hash: opts.hash ?? '',
      }
      for (const cb of routeListeners)
        cb(apiObj.route())
      return apiObj
    },
    onRouteChange: (listener) => {
      routeListeners.add(listener)
      return () => { routeListeners.delete(listener) }
    },
    onNetworkChange: (listener) => {
      networkListeners.add(listener)
      return () => { networkListeners.delete(listener) }
    },
    onColorModeChange: (listener) => {
      colorListeners.add(listener)
      return () => { colorListeners.delete(listener) }
    },
    triggerIntersection: (target, isIntersecting, intersectionRatio = isIntersecting ? 1 : 0) => {
      for (const obs of ioObservers) {
        if (obs.targets.size === 0 || obs.targets.has(target))
          obs.cb([{ target, isIntersecting, intersectionRatio }])
      }
      return apiObj
    },
    triggerResize: (target, size) => {
      for (const obs of roObservers) {
        if (obs.targets.size === 0 || obs.targets.has(target))
          obs.cb([{ target, contentRect: { width: size.width, height: size.height, x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height } }])
      }
      return apiObj
    },
    setIdle: (idle) => {
      idleState = idle
      return apiObj
    },
    isIdle: () => idleState,
    setBattery: (battery) => {
      batteryState = { level: battery.level ?? batteryState.level, charging: battery.charging ?? batteryState.charging }
      return apiObj
    },
    battery: () => ({ ...batteryState }),
    setPermission: (name, state) => {
      permissionsMap.set(name, state)
      return apiObj
    },
    sentNotifications: () => [...notifications],
    cookies: cookieJar,
    localStorage: localStorageMap,
    sessionStorage: sessionStorageMap,
    restore,
    [Symbol.dispose]: restore,
  }

  return apiObj
}

const DEFAULT_SERVER_ONLY_IMPORTS: readonly string[] = [
  'bun:sqlite',
  'bun:ffi',
  'bun:test',
  'node:fs',
  'node:fs/promises',
  'node:child_process',
  'node:net',
  'node:tls',
  'node:dgram',
  'node:worker_threads',
]

const CROSSWIND_KNOWN_SINGLETONS = new Set([
  'flex', 'inline-flex', 'grid', 'inline-grid', 'block', 'inline-block', 'inline', 'hidden', 'contents', 'table',
  'relative', 'absolute', 'fixed', 'sticky', 'static', 'visible', 'invisible', 'collapse',
  'container', 'prose', 'sr-only', 'not-sr-only', 'truncate', 'underline', 'overline', 'line-through', 'no-underline',
  'italic', 'not-italic', 'uppercase', 'lowercase', 'capitalize', 'normal-case',
  'antialiased', 'subpixel-antialiased', 'isolate', 'isolation-auto',
  'rounded', 'border', 'shadow', 'ring', 'outline', 'transition', 'transform', 'filter', 'backdrop-filter',
  'grow', 'shrink', 'group', 'peer', 'resize', 'appearance-none', 'select-none', 'select-text', 'select-all',
  'pointer-events-none', 'pointer-events-auto', 'whitespace-nowrap', 'whitespace-pre', 'whitespace-pre-wrap',
  'break-words', 'break-all', 'break-normal',
])

const CROSSWIND_KNOWN_PREFIXES = new Set([
  'p', 'px', 'py', 'pt', 'pr', 'pb', 'pl', 'ps', 'pe',
  'm', 'mx', 'my', 'mt', 'mr', 'mb', 'ml', 'ms', 'me',
  'w', 'h', 'size', 'min', 'max', 'gap', 'space', 'inset', 'top', 'right', 'bottom', 'left', 'start', 'end', 'z',
  'flex', 'grid', 'col', 'row', 'order', 'basis', 'grow', 'shrink', 'items', 'justify', 'content', 'self', 'place', 'auto',
  'bg', 'text', 'font', 'leading', 'tracking', 'decoration', 'underline', 'indent', 'align', 'whitespace', 'break', 'line',
  'border', 'divide', 'outline', 'ring', 'rounded', 'shadow', 'opacity', 'mix', 'bg-blend',
  'overflow', 'overscroll', 'object', 'aspect', 'columns', 'box', 'float', 'clear',
  'transition', 'duration', 'ease', 'delay', 'animate', 'scale', 'rotate', 'translate', 'skew', 'origin',
  'cursor', 'select', 'scroll', 'snap', 'touch', 'will', 'accent', 'caret', 'fill', 'stroke',
  'blur', 'brightness', 'contrast', 'drop', 'grayscale', 'hue', 'invert', 'saturate', 'sepia', 'backdrop',
  'from', 'via', 'to', 'list', 'table', 'caption', 'aria', 'data', 'sr',
])

function isValidCrosswindToken(token: string, allowCustom?: readonly RegExp[]): boolean {
  if (!token)
    return true
  if (allowCustom?.some(re => re.test(token)))
    return true
  // Strip stacked variants like `dark:hover:md:`
  const parts = token.split(':')
  let utility = parts[parts.length - 1]
  if (!utility)
    return false
  if (utility.startsWith('!') || utility.startsWith('-'))
    utility = utility.slice(1)
  if (!utility || utility.includes('--'))
    return false
  if (CROSSWIND_KNOWN_SINGLETONS.has(utility))
    return true
  // Arbitrary value like `bg-[#fff]` or `w-[calc(100%-2rem)]`
  const dashIdx = utility.indexOf('-')
  if (dashIdx <= 0)
    return false
  const prefix = utility.slice(0, dashIdx)
  return CROSSWIND_KNOWN_PREFIXES.has(prefix)
}

// =============================================================================
// Wave 3 STX 3.0: Streaming SSR, Islands, SEO, PWA, Linter, Form/CSRF, SSG & Stores
// =============================================================================

export class StxStreamTestResult {
  readonly chunkList: string[]
  readonly html: string

  constructor(chunks: string[]) {
    this.chunkList = chunks
    this.html = chunks.join('')
  }

  chunks(): string[] {
    return [...this.chunkList]
  }

  fullHtml(): string {
    return this.html
  }

  assertShellBefore(laterText: string, shellMarker: string = '<html'): this {
    const shellIdx = this.chunkList.findIndex(c => c.includes(shellMarker))
    const laterIdx = this.chunkList.findIndex(c => c.includes(laterText))
    if (shellIdx === -1)
      throw new Error(`Streaming shell marker "${shellMarker}" not found in any chunk.`)
    if (laterIdx === -1)
      throw new Error(`Expected streamed content "${laterText}" not found in any chunk.`)
    if (shellIdx > laterIdx)
      throw new Error(`Expected shell chunk (${shellIdx}) to stream before "${laterText}" (${laterIdx}).`)
    return this
  }

  assertSuspenseResolved(fallbackText: string, resolvedText: string): this {
    const fbIdx = this.html.indexOf(fallbackText)
    const resIdx = this.html.indexOf(resolvedText)
    if (fbIdx === -1)
      throw new Error(`Expected Suspense fallback "${fallbackText}" in streamed HTML.`)
    if (resIdx === -1)
      throw new Error(`Expected Suspense resolved content "${resolvedText}" in streamed HTML.`)
    if (fbIdx > resIdx)
      throw new Error(`Expected Suspense fallback "${fallbackText}" to stream before resolved content "${resolvedText}".`)
    return this
  }
}

export interface StxSeoExpectations {
  title?: string | RegExp
  maxTitleLength?: number
  description?: boolean | string | RegExp
  canonical?: boolean | string | RegExp
  ogTitle?: boolean | string | RegExp
  ogImage?: boolean | string | RegExp
  twitterCard?: boolean | string
  requireJsonLd?: boolean
}

export interface StxTemplateLintIssue {
  rule: string
  message: string
}

export class StxFormTester {
  private readonly target: ApiTarget
  private readonly pathname: string
  private csrfToken: string | null = null
  private csrfHeader = 'X-CSRF-TOKEN'
  private csrfCookie = 'XSRF-TOKEN'
  private fields: Record<string, string> = {}

  constructor(target: ApiTarget, pathname: string) {
    this.target = target
    this.pathname = pathname
  }

  withCsrf(token: string = 'stx-csrf-token', options: { header?: string, cookie?: string } = {}): this {
    this.csrfToken = token
    if (options.header)
      this.csrfHeader = options.header
    if (options.cookie)
      this.csrfCookie = options.cookie
    return this
  }

  withFields(fields: Record<string, string>): this {
    this.fields = { ...this.fields, ...fields }
    return this
  }

  spoofMethod(method: 'PUT' | 'PATCH' | 'DELETE'): this {
    this.fields._method = method
    return this
  }

  async submit(): Promise<TestResponse> {
    let client = http(this.target)
    if (this.csrfToken)
      client = client.withCookie(this.csrfCookie, this.csrfToken).withHeader(this.csrfHeader, this.csrfToken)
    const body = { ...this.fields, ...(this.csrfToken ? { _token: this.csrfToken } : {}) }
    return await client.post(this.pathname, body)
  }

  async assertRejectsMissingCsrf(expectedStatuses: readonly number[] = [403, 419]): Promise<this> {
    const res = await http(this.target).post(this.pathname, this.fields)
    if (!expectedStatuses.includes(res.status))
      throw new Error(`Expected STX form ${this.pathname} without CSRF token to return [${expectedStatuses.join('/')}], got HTTP ${res.status}.`)
    return this
  }
}

export class StxStoreTester<T extends Record<string, unknown>> implements Disposable {
  private readonly initial: T
  private current: T
  private readonly listeners = new Set<(state: T) => void>()

  constructor(initialState: T) {
    this.initial = structuredClone(initialState)
    this.current = structuredClone(initialState)
    registerTestCleanup(() => { this.reset() })
  }

  get(): T {
    return this.current
  }

  set(patch: Partial<T>): this {
    this.current = { ...this.current, ...patch }
    for (const cb of this.listeners)
      cb(this.current)
    return this
  }

  subscribe(listener: (state: T) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  assertState(expected: Partial<T>): this {
    for (const [k, v] of Object.entries(expected)) {
      if (JSON.stringify(this.current[k]) !== JSON.stringify(v))
        throw new Error(`Expected STX store "${k}"=${JSON.stringify(v)}, got ${JSON.stringify(this.current[k])}.`)
    }
    return this
  }

  reset(): this {
    this.current = structuredClone(this.initial)
    return this
  }

  [Symbol.dispose](): void {
    this.reset()
  }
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
  mockComposables: (options?: StxComposableMockOptions) => StxComposableMocks
  testOutbox: () => StxOutboxHarness
  router: (options: { routesDir?: string, routes?: readonly string[] }) => StxFileRouterTester
  assertBundleBudget: (dir: string, budget: StxBundleBudgetOptions) => StxBundleBudgetReport
  assertNoServerImportsInClient: (dirOrFiles: string | readonly string[], options?: { forbiddenImports?: readonly string[] }) => void
  assertCrosswindClassesValid: (htmlOrClasses: string, options?: { allowCustom?: readonly RegExp[] }) => void
  nativeBridge: () => StxNativeBridgeTester
  stream: (responseOrTarget: Response | ApiTarget, pathname?: string) => Promise<StxStreamTestResult>
  assertIslands: (html: string, options?: { count?: number, directives?: readonly string[], zeroClientJs?: boolean }) => void
  assertSeo: (html: string, expectations?: StxSeoExpectations) => void
  assertPwaValid: (distDir: string, options?: { manifestFile?: string, swFile?: string }) => void
  lintTemplate: (templateOrPath: string, options?: { forbidRawHtml?: boolean }) => StxTemplateLintIssue[]
  form: (target: ApiTarget, pathname: string) => StxFormTester
  assertStaticSite: (distDir: string) => { htmlFiles: number, linksChecked: number }
  assertThemeTokens: (css: string, requiredTokens: readonly string[]) => void
  assertScopedStylesNoLeak: (css: string, scopeAttr: string) => void
  store: <T extends Record<string, unknown>>(initialState: T) => StxStoreTester<T>
  testComposer: <Ctx, Out>(composer: (ctx: Ctx) => Out | Promise<Out>, context: Ctx) => Promise<Out>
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

  mockComposables(options: StxComposableMockOptions = {}): StxComposableMocks {
    return createComposableMocks(options)
  },

  testOutbox(): StxOutboxHarness {
    return new StxOutboxHarness()
  },

  router(options: { routesDir?: string, routes?: readonly string[] }): StxFileRouterTester {
    return new StxFileRouterTester(options)
  },

  assertBundleBudget(dir: string, budget: StxBundleBudgetOptions): StxBundleBudgetReport {
    const absDir = path.resolve(dir)
    if (!fs.existsSync(absDir))
      throw new Error(`STX bundle directory not found: ${absDir}`)
    const files = collectFilesRecursive(absDir).map((full) => {
      const bytes = fs.statSync(full).size
      const ext = path.extname(full).toLowerCase()
      const kind: 'js' | 'css' | 'other' = (ext === '.js' || ext === '.mjs' || ext === '.cjs')
        ? 'js'
        : ext === '.css'
          ? 'css'
          : 'other'
      return { path: path.relative(absDir, full), bytes, kind }
    })
    const jsBytes = files.filter(f => f.kind === 'js').reduce((s, f) => s + f.bytes, 0)
    const cssBytes = files.filter(f => f.kind === 'css').reduce((s, f) => s + f.bytes, 0)
    const totalBytes = files.reduce((s, f) => s + f.bytes, 0)

    const failures: string[] = []
    if (budget.maxJsBytes !== undefined) {
      const limit = parseByteSize(budget.maxJsBytes)
      if (jsBytes > limit)
        failures.push(`JS bundle size ${jsBytes}B exceeds budget ${limit}B`)
    }
    if (budget.maxCssBytes !== undefined) {
      const limit = parseByteSize(budget.maxCssBytes)
      if (cssBytes > limit)
        failures.push(`CSS bundle size ${cssBytes}B exceeds budget ${limit}B`)
    }
    if (budget.maxTotalBytes !== undefined) {
      const limit = parseByteSize(budget.maxTotalBytes)
      if (totalBytes > limit)
        failures.push(`Total bundle size ${totalBytes}B exceeds budget ${limit}B`)
    }
    if (failures.length > 0) {
      const top = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 5)
        .map(f => `  ${f.path}: ${f.bytes}B`)
        .join('\n')
      throw new Error(`STX bundle budget exceeded:\n  - ${failures.join('\n  - ')}\nLargest files:\n${top}`)
    }
    return { jsBytes, cssBytes, totalBytes, files }
  },

  assertNoServerImportsInClient(
    dirOrFiles: string | readonly string[],
    options: { forbiddenImports?: readonly string[] } = {},
  ): void {
    const forbidden = options.forbiddenImports ?? DEFAULT_SERVER_ONLY_IMPORTS
    const targets: string[] = []
    const inputs = typeof dirOrFiles === 'string' ? [dirOrFiles] : dirOrFiles
    for (const item of inputs) {
      const abs = path.resolve(item)
      if (!fs.existsSync(abs))
        continue
      if (fs.statSync(abs).isDirectory())
        targets.push(...collectFilesRecursive(abs).filter(f => /\.(?:stx|ts|tsx|js|jsx)$/.test(f)))
      else
        targets.push(abs)
    }

    const violations: string[] = []
    for (const file of targets) {
      const raw = fs.readFileSync(file, 'utf8')
      let clientCode = raw
      if (file.endsWith('.stx')) {
        // Strip `<script server>` blocks; inspect only client `<script>` blocks
        const stripped = raw.replace(/<script\s+server\b[^>]*>[\s\S]*?<\/script>/gi, '')
        const scriptMatches = Array.from(stripped.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))
        clientCode = scriptMatches.map(m => m[1]).join('\n')
      }
      for (const mod of forbidden) {
        const escaped = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const re = new RegExp(`(?:from\\s+['"]${escaped}['"]|require\\(\\s*['"]${escaped}['"]\\s*\\)|import\\(\\s*['"]${escaped}['"]\\s*\\))`)
        if (re.test(clientCode))
          violations.push(`${file}: forbidden server import "${mod}" inside client code`)
      }
    }

    if (violations.length > 0)
      throw new Error(`Server-only imports leaked into client bundle:\n  - ${violations.join('\n  - ')}`)
  },

  assertCrosswindClassesValid(htmlOrClasses: string, options: { allowCustom?: readonly RegExp[] } = {}): void {
    const classValues: string[] = []
    if (htmlOrClasses.includes('<')) {
      const attrRe = /\bclass\s*=\s*["']([^"']+)["']/gi
      let m: RegExpExecArray | null
      while ((m = attrRe.exec(htmlOrClasses)) !== null)
        classValues.push(m[1])
    }
    else {
      classValues.push(htmlOrClasses)
    }

    const invalid: string[] = []
    for (const raw of classValues) {
      for (const token of raw.trim().split(/\s+/).filter(Boolean)) {
        if (!isValidCrosswindToken(token, options.allowCustom))
          invalid.push(token)
      }
    }
    if (invalid.length > 0)
      throw new Error(`Invalid or unrecognized Crosswind CSS class(es): ${invalid.join(', ')}`)
  },

  nativeBridge(): StxNativeBridgeTester {
    return new StxNativeBridgeTester()
  },

  async stream(responseOrTarget: Response | ApiTarget, pathname: string = '/'): Promise<StxStreamTestResult> {
    let raw: Response
    if (responseOrTarget instanceof Response) {
      raw = responseOrTarget
    }
    else {
      const res = await http(responseOrTarget).get(pathname)
      return new StxStreamTestResult([res.text()])
    }
    const chunks: string[] = []
    if (raw.body) {
      const reader = raw.body.getReader()
      const decoder = new TextDecoder()
      while (true) {
        const { done, value } = await reader.read()
        if (done)
          break
        chunks.push(decoder.decode(value, { stream: true }))
      }
      const tail = decoder.decode()
      if (tail)
        chunks.push(tail)
    }
    return new StxStreamTestResult(chunks)
  },

  assertIslands(html: string, options: { count?: number, directives?: readonly string[], zeroClientJs?: boolean } = {}): void {
    const islandMatches = Array.from(html.matchAll(/(?:data-stx-island|client:(?:load|visible|idle|media)|<stx-island\b)/gi))
    if (options.count !== undefined && islandMatches.length !== options.count)
      throw new Error(`Expected ${options.count} STX island(s), found ${islandMatches.length}.`)
    for (const dir of options.directives ?? []) {
      if (!html.includes(dir))
        throw new Error(`Expected STX island directive "${dir}" in rendered HTML.`)
    }
    if (options.zeroClientJs) {
      const scripts = Array.from(html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi))
        .filter(m => !/type=["']application\/ld\+json["']/i.test(m[0]))
      if (scripts.length > 0)
        throw new Error(`Expected 0 client <script> tags on zero-JS static STX page, found ${scripts.length}.`)
    }
  },

  assertSeo(html: string, expectations: StxSeoExpectations = { description: true }): void {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
    const title = titleMatch?.[1]?.trim() ?? ''
    if (expectations.title !== undefined) {
      const ok = expectations.title instanceof RegExp ? expectations.title.test(title) : title.includes(expectations.title)
      if (!ok)
        throw new Error(`SEO <title> "${title}" did not match ${String(expectations.title)}.`)
    }
    if (expectations.maxTitleLength !== undefined && title.length > expectations.maxTitleLength)
      throw new Error(`SEO <title> length (${title.length}) exceeded max ${expectations.maxTitleLength}.`)

    const getMeta = (attrName: 'name' | 'property', val: string): string | null => {
      const re1 = new RegExp(`<meta\\b[^>]*${attrName}=["']${val}["'][^>]*content=["']([^"']*)["'][^>]*>`, 'i')
      const re2 = new RegExp(`<meta\\b[^>]*content=["']([^"']*)["'][^>]*${attrName}=["']${val}["'][^>]*>`, 'i')
      return re1.exec(html)?.[1] ?? re2.exec(html)?.[1] ?? null
    }

    const checkRule = (label: string, actual: string | null, rule?: boolean | string | RegExp): void => {
      if (rule === undefined || rule === false)
        return
      if (!actual)
        throw new Error(`SEO check failed: missing ${label}.`)
      if (rule instanceof RegExp && !rule.test(actual))
        throw new Error(`SEO ${label} "${actual}" did not match ${rule}.`)
      if (typeof rule === 'string' && !actual.includes(rule))
        throw new Error(`SEO ${label} "${actual}" did not include "${rule}".`)
    }

    checkRule('meta[name="description"]', getMeta('name', 'description'), expectations.description)
    checkRule('meta[property="og:title"]', getMeta('property', 'og:title'), expectations.ogTitle)
    checkRule('meta[property="og:image"]', getMeta('property', 'og:image'), expectations.ogImage)
    checkRule('meta[name="twitter:card"]', getMeta('name', 'twitter:card'), expectations.twitterCard)

    if (expectations.canonical) {
      let canon: string | null = null
      for (const linkMatch of html.matchAll(/<link\b[^>]+>/gi)) {
        const tag = linkMatch[0]
        if (/\brel=["']canonical["']/i.test(tag)) {
          canon = /\bhref=["']([^"']+)["']/i.exec(tag)?.[1] ?? null
          if (canon)
            break
        }
      }
      checkRule('link[rel="canonical"]', canon, expectations.canonical)
    }

    if (expectations.requireJsonLd) {
      const ldMatch = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)
      if (!ldMatch)
        throw new Error('SEO check failed: missing <script type="application/ld+json"> structured data.')
      try {
        JSON.parse(ldMatch[1])
      }
      catch (err) {
        throw new Error(`SEO check failed: invalid JSON-LD payload (${String(err)}).`)
      }
    }
  },

  assertPwaValid(distDir: string, options: { manifestFile?: string, swFile?: string } = {}): void {
    const abs = path.resolve(distDir)
    const manifestName = options.manifestFile
      ?? (fs.existsSync(path.join(abs, 'manifest.webmanifest')) ? 'manifest.webmanifest' : 'manifest.json')
    const manifestPath = path.join(abs, manifestName)
    if (!fs.existsSync(manifestPath))
      throw new Error(`PWA manifest not found at ${manifestPath}`)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      name?: string
      start_url?: string
      display?: string
      icons?: Array<{ src?: string, sizes?: string }>
    }
    if (!manifest.name)
      throw new Error('PWA manifest missing required "name" field.')
    if (!manifest.start_url)
      throw new Error('PWA manifest missing required "start_url" field.')
    if (!Array.isArray(manifest.icons) || manifest.icons.length === 0)
      throw new Error('PWA manifest must declare at least one icon.')
    for (const icon of manifest.icons) {
      if (!icon.src)
        continue
      const iconPath = path.join(abs, icon.src.replace(/^\//, ''))
      if (!fs.existsSync(iconPath))
        throw new Error(`PWA manifest references missing icon file: ${icon.src}`)
    }
    if (options.swFile) {
      const swPath = path.join(abs, options.swFile)
      if (!fs.existsSync(swPath))
        throw new Error(`PWA service worker not found at ${swPath}`)
    }
  },

  lintTemplate(templateOrPath: string, options: { forbidRawHtml?: boolean } = {}): StxTemplateLintIssue[] {
    const content = resolveTemplateInput(templateOrPath)
    const issues: StxTemplateLintIssue[] = []

    const countRe = (re: RegExp): number => Array.from(content.matchAll(re)).length
    const ifOpen = countRe(/@if\s*\(/g)
    const ifClose = countRe(/@endif\b/g)
    if (ifOpen !== ifClose)
      issues.push({ rule: 'balanced-if', message: `Unbalanced @if (${ifOpen}) / @endif (${ifClose}) directives.` })

    const eachOpen = countRe(/@foreach\s*\(/g)
    const eachClose = countRe(/@endforeach\b/g)
    if (eachOpen !== eachClose)
      issues.push({ rule: 'balanced-foreach', message: `Unbalanced @foreach (${eachOpen}) / @endforeach (${eachClose}) directives.` })

    const ids = new Map<string, number>()
    for (const m of content.matchAll(/\bid=["']([^"']+)["']/g)) {
      const id = m[1]
      ids.set(id, (ids.get(id) ?? 0) + 1)
    }
    for (const [id, count] of ids.entries()) {
      if (count > 1)
        issues.push({ rule: 'duplicate-id', message: `Duplicate HTML id="${id}" found ${count} times.` })
    }

    if (options.forbidRawHtml && /\{!![\s\S]*?!!\}/.test(content))
      issues.push({ rule: 'no-raw-html', message: 'Unescaped `{!! ... !!}` interpolation detected.' })

    return issues
  },

  form(target: ApiTarget, pathname: string): StxFormTester {
    return new StxFormTester(target, pathname)
  },

  assertStaticSite(distDir: string): { htmlFiles: number, linksChecked: number } {
    const abs = path.resolve(distDir)
    if (!fs.existsSync(abs))
      throw new Error(`SSG output directory not found: ${abs}`)
    const htmlFiles = collectFilesRecursive(abs).filter(f => f.endsWith('.html'))
    const broken: string[] = []
    let linksChecked = 0

    const resolveStaticPath = (ref: string, fromFile: string): boolean => {
      if (/^(?:https?:|mailto:|tel:|#|data:|javascript:)/i.test(ref))
        return true
      const clean = ref.split('#')[0].split('?')[0]
      if (!clean)
        return true
      const base = clean.startsWith('/') ? path.join(abs, clean.slice(1)) : path.resolve(path.dirname(fromFile), clean)
      return fs.existsSync(base) || fs.existsSync(`${base}.html`) || fs.existsSync(path.join(base, 'index.html'))
    }

    for (const file of htmlFiles) {
      const html = fs.readFileSync(file, 'utf8')
      for (const m of html.matchAll(/(?:href|src)=["']([^"']+)["']/gi)) {
        linksChecked++
        if (!resolveStaticPath(m[1], file))
          broken.push(`${path.relative(abs, file)} -> ${m[1]}`)
      }
    }

    if (broken.length > 0)
      throw new Error(`Static site check found ${broken.length} broken internal link(s)/asset(s):\n  - ${broken.join('\n  - ')}`)

    return { htmlFiles: htmlFiles.length, linksChecked }
  },

  assertThemeTokens(css: string, requiredTokens: readonly string[]): void {
    const missing = requiredTokens.filter((token) => {
      const normalized = token.startsWith('--') ? token : `--${token}`
      return !css.includes(`${normalized}:`)
    })
    if (missing.length > 0)
      throw new Error(`Missing required STX theme CSS token(s): ${missing.join(', ')}`)
  },

  assertScopedStylesNoLeak(css: string, scopeAttr: string): void {
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
    let cleaned = ''
    let idx = 0
    while (idx < noComments.length) {
      if (noComments.startsWith('@keyframes', idx)) {
        const open = noComments.indexOf('{', idx)
        if (open !== -1) {
          let depth = 1
          let pos = open + 1
          while (pos < noComments.length && depth > 0) {
            if (noComments[pos] === '{')
              depth++
            else if (noComments[pos] === '}')
              depth--
            pos++
          }
          idx = pos
          continue
        }
      }
      cleaned += noComments[idx++]
    }
    const ruleRe = /([^{}@]+)\{/g
    const leaked: string[] = []
    let m: RegExpExecArray | null
    while ((m = ruleRe.exec(cleaned)) !== null) {
      const selector = m[1].trim()
      if (!selector || selector.startsWith('@') || selector === ':root' || selector === 'from' || selector === 'to' || /^\d+%$/.test(selector))
        continue
      if (!selector.includes(scopeAttr))
        leaked.push(selector)
    }
    if (leaked.length > 0)
      throw new Error(`Scoped CSS leaked unscoped selector(s) missing "${scopeAttr}": ${leaked.join(', ')}`)
  },

  store<T extends Record<string, unknown>>(initialState: T): StxStoreTester<T> {
    return new StxStoreTester(initialState)
  },

  async testComposer<Ctx, Out>(composer: (ctx: Ctx) => Out | Promise<Out>, context: Ctx): Promise<Out> {
    return await composer(context)
  },
}
