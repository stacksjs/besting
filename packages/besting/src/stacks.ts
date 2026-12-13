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
import { dynamodb, type DynamoDbHelper } from './dynamodb'
import { ai, type AiHelper } from './evals'
import { events } from './event'
import { chat, mail, notifications, push, queue, redis, search, sms, storage } from './fakes'
import { lighthouse, type LighthouseHelper } from './lighthouse'
import { allocatePort, registerTestCleanup, sleep, terminateSubprocess } from './process'
import { startService, type StartServiceOptions, type TestService } from './service'
import { clock } from './time'
import { webhooks, type WebhooksHelper } from './webhooks'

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
// Wave 2: Feature Flags Fake, i18n Completeness & In-Process Fake HQ
// =============================================================================

export class FeatureFlagsFake implements Disposable {
  private readonly globalFlags = new Map<string, boolean>()
  private readonly userOverrides = new Map<string, Map<string, boolean>>()

  constructor(initial: Record<string, boolean> = {}) {
    for (const [k, v] of Object.entries(initial))
      this.globalFlags.set(k, v)
    registerTestCleanup(() => this.restore())
  }

  enable(flag: string): this {
    this.globalFlags.set(flag, true)
    return this
  }

  disable(flag: string): this {
    this.globalFlags.set(flag, false)
    return this
  }

  forUser(userId: string | number, flag: string, enabled: boolean): this {
    const key = String(userId)
    if (!this.userOverrides.has(key))
      this.userOverrides.set(key, new Map())
    this.userOverrides.get(key)!.set(flag, enabled)
    return this
  }

  isEnabled(flag: string, userId?: string | number): boolean {
    if (userId !== undefined) {
      const override = this.userOverrides.get(String(userId))?.get(flag)
      if (override !== undefined)
        return override
    }
    return this.globalFlags.get(flag) ?? false
  }

  assertEnabled(flag: string, userId?: string | number): this {
    if (!this.isEnabled(flag, userId))
      throw new Error(`Expected feature flag "${flag}" to be enabled${userId !== undefined ? ` for user ${userId}` : ''}.`)
    return this
  }

  assertDisabled(flag: string, userId?: string | number): this {
    if (this.isEnabled(flag, userId))
      throw new Error(`Expected feature flag "${flag}" to be disabled${userId !== undefined ? ` for user ${userId}` : ''}.`)
    return this
  }

  restore(): void {
    this.globalFlags.clear()
    this.userOverrides.clear()
  }

  [Symbol.dispose](): void {
    this.restore()
  }
}

export interface FeatureFlagsHelper {
  fake: (initial?: Record<string, boolean>) => FeatureFlagsFake
}

export const flags: FeatureFlagsHelper = {
  fake: (initial?: Record<string, boolean>) => new FeatureFlagsFake(initial),
}

function flattenLocaleKeys(obj: Record<string, unknown>, prefix: string = '', out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v))
      flattenLocaleKeys(v as Record<string, unknown>, nextKey, out)
    else
      out[nextKey] = String(v ?? '')
  }
  return out
}

function extractPlaceholders(text: string): string[] {
  const matches = text.match(/\{[a-zA-Z0-9_]+\}|:[a-zA-Z0-9_]+/g) ?? []
  return [...new Set(matches)].sort()
}

export interface I18nHelper {
  assertNoMissingKeys: (
    dirOrLocales: string | Record<string, Record<string, unknown>>,
    options?: { base?: string, checkPlaceholders?: boolean },
  ) => void
}

export const i18n: I18nHelper = {
  assertNoMissingKeys(
    dirOrLocales: string | Record<string, Record<string, unknown>>,
    options: { base?: string, checkPlaceholders?: boolean } = {},
  ): void {
    const baseLocale = options.base ?? 'en'
    const locales: Record<string, Record<string, string>> = {}

    if (typeof dirOrLocales === 'string') {
      const abs = path.resolve(dirOrLocales)
      if (!fs.existsSync(abs))
        throw new Error(`Locales directory not found: ${abs}`)
      for (const file of fs.readdirSync(abs).filter(f => f.endsWith('.json'))) {
        const name = path.basename(file, '.json')
        locales[name] = flattenLocaleKeys(JSON.parse(fs.readFileSync(path.join(abs, file), 'utf8')) as Record<string, unknown>)
      }
    }
    else {
      for (const [name, obj] of Object.entries(dirOrLocales))
        locales[name] = flattenLocaleKeys(obj)
    }

    const base = locales[baseLocale]
    if (!base)
      throw new Error(`Base locale "${baseLocale}" not found (available: ${Object.keys(locales).join(', ')}).`)

    const issues: string[] = []
    const baseKeys = Object.keys(base)
    for (const [locale, entries] of Object.entries(locales)) {
      if (locale === baseLocale)
        continue
      for (const key of baseKeys) {
        if (!(key in entries) || entries[key].trim() === '') {
          issues.push(`[${locale}] missing key "${key}"`)
        }
        else if (options.checkPlaceholders !== false) {
          const expectedVars = extractPlaceholders(base[key])
          const actualVars = extractPlaceholders(entries[key])
          for (const v of expectedVars) {
            if (!actualVars.includes(v))
              issues.push(`[${locale}] key "${key}" missing placeholder ${v}`)
          }
        }
      }
    }

    if (issues.length > 0)
      throw new Error(`i18n translation completeness check failed:\n  - ${issues.join('\n  - ')}`)
  },
}

export interface FakeHqRecord {
  path: string
  headers: Record<string, string>
  payload: unknown
  timestamp: number
}

/**
 * In-process BugHQ / LogHQ / AnalyticsHQ stand-in (no sockets required).
 * Handles `/api/connect`, `/api/errors`, `/api/logs`, `/api/events`, and `/api/meter`.
 */
export class FakeHqHandle {
  private readonly errorRecords: FakeHqRecord[] = []
  private readonly logRecords: FakeHqRecord[] = []
  private readonly eventRecords: FakeHqRecord[] = []
  private readonly meterRecords: FakeHqRecord[] = []
  private readonly token: string

  constructor(options: { token?: string } = {}) {
    this.token = options.token ?? 'hq_test_token'
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const headersObj: Record<string, string> = {}
    request.headers.forEach((v, k) => { headersObj[k] = v })
    let payload: unknown = null
    if (request.body) {
      const txt = await request.text()
      try {
        payload = txt ? JSON.parse(txt) : null
      }
      catch {
        payload = txt
      }
    }

    const rec: FakeHqRecord = { path: url.pathname, headers: headersObj, payload, timestamp: Date.now() }

    if (url.pathname.endsWith('/connect')) {
      return new Response(JSON.stringify({ ok: true, token: this.token, projectId: 'proj_test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.pathname.includes('/errors')) {
      this.errorRecords.push(rec)
      return new Response(JSON.stringify({ accepted: true, id: `err_${this.errorRecords.length}` }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.pathname.includes('/logs')) {
      this.logRecords.push(rec)
      return new Response(JSON.stringify({ accepted: true, count: 1 }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.pathname.includes('/meter')) {
      this.meterRecords.push(rec)
      return new Response(JSON.stringify({ metered: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (url.pathname.includes('/events') || url.pathname.includes('/analytics')) {
      this.eventRecords.push(rec)
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 })
  }

  errors(): FakeHqRecord[] { return [...this.errorRecords] }
  logs(): FakeHqRecord[] { return [...this.logRecords] }
  events(): FakeHqRecord[] { return [...this.eventRecords] }
  meters(): FakeHqRecord[] { return [...this.meterRecords] }

  assertReceivedError(predicate?: string | RegExp | ((rec: FakeHqRecord) => boolean)): this {
    if (this.errorRecords.length === 0)
      throw new Error('Expected FakeHQ to receive at least one error report, got 0.')
    if (predicate !== undefined) {
      const ok = this.errorRecords.some((r) => {
        if (typeof predicate === 'function')
          return predicate(r)
        const s = JSON.stringify(r.payload)
        return predicate instanceof RegExp ? predicate.test(s) : s.includes(predicate)
      })
      if (!ok)
        throw new Error(`No FakeHQ error report matched ${String(predicate)}.`)
    }
    return this
  }

  assertReceivedLog(predicate?: string | RegExp | ((rec: FakeHqRecord) => boolean)): this {
    if (this.logRecords.length === 0)
      throw new Error('Expected FakeHQ to receive at least one log batch, got 0.')
    if (predicate !== undefined) {
      const ok = this.logRecords.some((r) => {
        if (typeof predicate === 'function')
          return predicate(r)
        const s = JSON.stringify(r.payload)
        return predicate instanceof RegExp ? predicate.test(s) : s.includes(predicate)
      })
      if (!ok)
        throw new Error(`No FakeHQ log record matched ${String(predicate)}.`)
    }
    return this
  }

  assertReceivedEvent(nameOrPredicate?: string | ((rec: FakeHqRecord) => boolean)): this {
    if (this.eventRecords.length === 0)
      throw new Error('Expected FakeHQ to receive at least one analytics event, got 0.')
    if (nameOrPredicate !== undefined) {
      const ok = this.eventRecords.some((r) => {
        if (typeof nameOrPredicate === 'function')
          return nameOrPredicate(r)
        return JSON.stringify(r.payload).includes(nameOrPredicate)
      })
      if (!ok)
        throw new Error(`No FakeHQ analytics event matched ${String(nameOrPredicate)}.`)
    }
    return this
  }

  reset(): this {
    this.errorRecords.length = 0
    this.logRecords.length = 0
    this.eventRecords.length = 0
    this.meterRecords.length = 0
    return this
  }
}

// =============================================================================
// Wave 3 Stacks 3.0: Multi-Tenancy, Billing Lifecycle, Health & Cloud IaC Guards
// =============================================================================

export interface TenantCredential {
  id: string
  headers?: Record<string, string>
  token?: string
}

export interface TenantIsolationOptions {
  tenantA: TenantCredential
  tenantB: TenantCredential
  tenantARoutes: ReadonlyArray<{ method?: string, path: string, body?: unknown }>
  tenantBRoutes?: ReadonlyArray<{ method?: string, path: string, body?: unknown }>
}

export type SubscriptionStatus = 'trialing' | 'active' | 'past_due' | 'canceled'

export interface SubscriptionState {
  id: string
  customerId: string
  plan: string
  priceCents: number
  status: SubscriptionStatus
  trialEndsAt?: number
  graceEndsAt?: number
  currentPeriodStart: number
  currentPeriodEnd: number
  invoices: Array<{ id: string, amountCents: number, status: 'paid' | 'failed', createdAt: number }>
}

export class FakeBillingLifecycle {
  private readonly subs = new Map<string, SubscriptionState>()
  private seq = 1

  subscribe(options: {
    customerId: string
    plan: string
    priceCents: number
    trialDays?: number
    periodDays?: number
  }): SubscriptionState {
    const now = Date.now()
    const id = `sub_${this.seq++}`
    const periodMs = (options.periodDays ?? 30) * 86_400_000
    const trialEndsAt = options.trialDays ? now + options.trialDays * 86_400_000 : undefined
    const sub: SubscriptionState = {
      id,
      customerId: options.customerId,
      plan: options.plan,
      priceCents: options.priceCents,
      status: trialEndsAt ? 'trialing' : 'active',
      trialEndsAt,
      currentPeriodStart: now,
      currentPeriodEnd: now + periodMs,
      invoices: trialEndsAt ? [] : [{ id: `in_${this.seq++}`, amountCents: options.priceCents, status: 'paid', createdAt: now }],
    }
    this.subs.set(id, sub)
    return sub
  }

  refresh(subId: string): SubscriptionState {
    const sub = this.requireSub(subId)
    const now = Date.now()
    if (sub.status === 'trialing' && sub.trialEndsAt !== undefined && now >= sub.trialEndsAt) {
      sub.status = 'active'
      sub.invoices.push({ id: `in_${this.seq++}`, amountCents: sub.priceCents, status: 'paid', createdAt: now })
    }
    if (sub.status === 'past_due' && sub.graceEndsAt !== undefined && now >= sub.graceEndsAt) {
      sub.status = 'canceled'
    }
    return sub
  }

  failPayment(subId: string, graceDays: number = 7): SubscriptionState {
    const sub = this.requireSub(subId)
    const now = Date.now()
    sub.status = 'past_due'
    sub.graceEndsAt = now + graceDays * 86_400_000
    sub.invoices.push({ id: `in_${this.seq++}`, amountCents: sub.priceCents, status: 'failed', createdAt: now })
    return sub
  }

  recoverPayment(subId: string): SubscriptionState {
    const sub = this.requireSub(subId)
    const now = Date.now()
    sub.status = 'active'
    sub.graceEndsAt = undefined
    sub.invoices.push({ id: `in_${this.seq++}`, amountCents: sub.priceCents, status: 'paid', createdAt: now })
    return sub
  }

  upgradePlan(subId: string, newPlan: string, newPriceCents: number): { sub: SubscriptionState, prorationCents: number } {
    const sub = this.requireSub(subId)
    const now = Date.now()
    const totalMs = Math.max(1, sub.currentPeriodEnd - sub.currentPeriodStart)
    const remainingRatio = Math.max(0, Math.min(1, (sub.currentPeriodEnd - now) / totalMs))
    const prorationCents = Math.round((newPriceCents - sub.priceCents) * remainingRatio)
    sub.plan = newPlan
    sub.priceCents = newPriceCents
    if (prorationCents > 0)
      sub.invoices.push({ id: `in_${this.seq++}`, amountCents: prorationCents, status: 'paid', createdAt: now })
    return { sub, prorationCents }
  }

  cancel(subId: string): SubscriptionState {
    const sub = this.requireSub(subId)
    sub.status = 'canceled'
    return sub
  }

  assertStatus(subId: string, expected: SubscriptionStatus): this {
    const sub = this.refresh(subId)
    if (sub.status !== expected)
      throw new Error(`Expected subscription "${subId}" status "${expected}", got "${sub.status}".`)
    return this
  }

  private requireSub(subId: string): SubscriptionState {
    const sub = this.subs.get(subId)
    if (!sub)
      throw new Error(`Unknown fake subscription "${subId}".`)
    return sub
  }
}

export interface DeploySafeDiffOptions {
  requireRetainTypes?: readonly string[]
  forbidDestroy?: boolean
}

export interface StacksDeployHelpers {
  assertSafeDiff: (templateOrPath: string | Record<string, any>, options?: DeploySafeDiffOptions) => void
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
  startService: (options: StartServiceOptions) => Promise<TestService>
  lighthouse: LighthouseHelper
  webhooks: WebhooksHelper
  ai: AiHelper
  flags: FeatureFlagsHelper
  i18n: I18nHelper
  fakeHq: (options?: { token?: string }) => FakeHqHandle
  dynamodb: DynamoDbHelper
  sms: typeof sms
  push: typeof push
  chat: typeof chat
  search: typeof search
  redis: typeof redis
  billing: { fake: () => FakeBillingLifecycle }
  assertTenantIsolation: (target: ApiTarget, options: TenantIsolationOptions) => Promise<void>
  assertHealthEndpoints: (target: ApiTarget, options?: { paths?: readonly string[], maxLatencyMs?: number }) => Promise<void>
  deploy: StacksDeployHelpers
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

  startService,
  lighthouse,
  webhooks,
  ai,
  flags,
  i18n,
  fakeHq: (options?: { token?: string }) => new FakeHqHandle(options),
  dynamodb,
  sms,
  push,
  chat,
  search,
  redis,
  billing: { fake: () => new FakeBillingLifecycle() },

  async assertTenantIsolation(target: ApiTarget, options: TenantIsolationOptions): Promise<void> {
    const buildClient = (cred: TenantCredential): HttpTestClient => {
      let c = http(target)
      if (cred.token)
        c = c.withBearer(cred.token)
      if (cred.headers)
        c = c.withHeaders(cred.headers)
      return c
    }

    const clientA = buildClient(options.tenantA)
    const clientB = buildClient(options.tenantB)

    const checkRoutes = async (
      ownerClient: HttpTestClient,
      intruderClient: HttpTestClient,
      ownerId: string,
      intruderId: string,
      routes: ReadonlyArray<{ method?: string, path: string, body?: unknown }>,
    ): Promise<void> => {
      for (const route of routes) {
        const method = route.method ?? 'GET'
        const ownerRes = await ownerClient.request(method, route.path, route.body)
        if (!ownerRes.ok)
          throw new Error(`Tenant "${ownerId}" could not access own route ${method} ${route.path} (HTTP ${ownerRes.status}).`)
        const intruderRes = await intruderClient.request(method, route.path, route.body)
        if (![401, 403, 404].includes(intruderRes.status))
          throw new Error(`MULTI-TENANT LEAK: Tenant "${intruderId}" accessed Tenant "${ownerId}" route ${method} ${route.path} with HTTP ${intruderRes.status}!`)
      }
    }

    await checkRoutes(clientA, clientB, options.tenantA.id, options.tenantB.id, options.tenantARoutes)
    if (options.tenantBRoutes)
      await checkRoutes(clientB, clientA, options.tenantB.id, options.tenantA.id, options.tenantBRoutes)
  },

  async assertHealthEndpoints(
    target: ApiTarget,
    options: { paths?: readonly string[], maxLatencyMs?: number } = {},
  ): Promise<void> {
    const paths = options.paths ?? ['/health', '/ready', '/live']
    const maxLatency = options.maxLatencyMs ?? 250
    for (const p of paths) {
      const start = performance.now()
      const res = await http(target).get(p)
      const elapsed = performance.now() - start
      if (!res.ok)
        throw new Error(`Health endpoint ${p} returned HTTP ${res.status}.`)
      if (elapsed > maxLatency)
        throw new Error(`Health endpoint ${p} took ${elapsed.toFixed(1)}ms (budget: ${maxLatency}ms).`)
    }
  },

  deploy: {
    assertSafeDiff(templateOrPath: string | Record<string, any>, options: DeploySafeDiffOptions = {}): void {
      const doc: Record<string, any> = typeof templateOrPath === 'string'
        ? JSON.parse(fs.readFileSync(path.resolve(templateOrPath), 'utf8')) as Record<string, any>
        : templateOrPath

      const statefulTypes = new Set(options.requireRetainTypes ?? [
        'AWS::RDS::DBInstance',
        'AWS::RDS::DBCluster',
        'AWS::DynamoDB::Table',
        'AWS::S3::Bucket',
      ])
      const issues: string[] = []

      if (doc.Resources && typeof doc.Resources === 'object') {
        for (const [logicalId, res] of Object.entries<any>(doc.Resources)) {
          if (statefulTypes.has(res?.Type) && res?.DeletionPolicy !== 'Retain')
            issues.push(`Stateful resource "${logicalId}" (${res.Type}) must set DeletionPolicy: "Retain".`)
        }
      }

      const changes = Array.isArray(doc.resource_changes) ? doc.resource_changes : (Array.isArray(doc.Changes) ? doc.Changes : [])
      for (const ch of changes) {
        const actions: string[] = ch?.change?.actions ?? (ch?.ResourceChange?.Action ? [ch.ResourceChange.Action] : [])
        const replacement = ch?.ResourceChange?.Replacement === 'True' || ch?.ResourceChange?.Replacement === true
        if ((options.forbidDestroy !== false) && (actions.includes('delete') || actions.includes('Remove') || replacement))
          issues.push(`Destructive infrastructure change detected on "${ch.address ?? ch.ResourceChange?.LogicalResourceId ?? 'unknown'}": actions=${JSON.stringify(actions)}`)
      }

      if (issues.length > 0)
        throw new Error(`Cloud IaC safety check failed:\n  - ${issues.join('\n  - ')}`)
    },
  },
}
