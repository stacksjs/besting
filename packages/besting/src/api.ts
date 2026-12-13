/**
 * Laravel-Inspired HTTP / API Testing & Outbound HTTP Faking (`besting/http`)
 *
 * Works seamlessly against live URLs OR in-process `fetch` handlers
 * (`http(app.fetch)` or `http('http://localhost:3000')`) with zero socket
 * overhead, buffered synchronous-chaining assertions, AssertableJson,
 * OpenAPI validation, CookieJar sessions, and `http.fake()`.
 */
import type { AssertableJsonCallback, JsonStructure } from './assertable-json'
import type { CookieExpectOptions, ParsedCookie } from './cookie'
import type { StandardSchemaLike } from './test'
import { afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  AssertableJson,
  assertJsonMatchesStructure,
  containsJsonFragment,
  deepEqual,
  isJsonSubset,
  resolveJsonPath,
} from './assertable-json'
import { CookieAssertion, CookieJar, extractSetCookies } from './cookie'
import { createSeededRandom } from './faults'
import { registerTestCleanup } from './process'

export type FetchHandler = (request: Request) => Response | Promise<Response>
export type ApiTarget = string | FetchHandler | { fetch: FetchHandler }

export interface OpenApiSpecLike {
  paths?: Record<string, Record<string, {
    responses?: Record<string, {
      content?: Record<string, {
        schema?: Record<string, unknown>
      }>
    }>
  }>>
}

export type ValidationErrorExpectation =
  | string
  | readonly string[]
  | Record<string, string | RegExp | readonly (string | RegExp)[]>

export interface SecurityHeadersOptions {
  csp?: boolean | string | RegExp
  hsts?: boolean | string | RegExp
  xContentTypeOptions?: boolean | string | RegExp
  xFrameOptions?: boolean | string | RegExp
  referrerPolicy?: boolean | string | RegExp
  permissionsPolicy?: boolean | string | RegExp
}

export interface SseEvent {
  event: string
  data: string
  id?: string
  retry?: number
  json: <T = any>() => T
}

export interface BurstOptions {
  method?: string
  body?: unknown
  concurrency?: number
  headers?: Record<string, string>
}

// =============================================================================
// Buffered TestResponse with Synchronous Fluent Assertions
// =============================================================================

export class TestResponse {
  readonly raw: Response
  readonly status: number
  readonly ok: boolean
  readonly headers: Headers
  readonly url: string
  readonly method: string
  readonly bodyText: string
  private readonly parsedJson: { ok: boolean, value: unknown }
  private readonly cookiesList: ParsedCookie[]

  constructor(raw: Response, bodyText: string, method: string, url: string) {
    this.raw = raw
    this.status = raw.status
    this.ok = raw.ok
    this.headers = raw.headers
    this.method = method
    this.url = url
    this.bodyText = bodyText
    this.cookiesList = extractSetCookies(raw.headers)
    try {
      this.parsedJson = { ok: true, value: bodyText.trim() ? JSON.parse(bodyText) : null }
    }
    catch {
      this.parsedJson = { ok: false, value: null }
    }
  }

  static async from(raw: Response, method: string = 'GET', url: string = ''): Promise<TestResponse> {
    const text = await raw.clone().text()
    return new TestResponse(raw, text, method, url)
  }

  text(): string {
    return this.bodyText
  }

  json<T = any>(): T {
    if (!this.parsedJson.ok)
      throw new Error(`Response from ${this.method} ${this.url} is not valid JSON:\n${this.bodyText.slice(0, 300)}`)
    return this.parsedJson.value as T
  }

  cookies(): ParsedCookie[] {
    return this.cookiesList
  }

  cookie(name: string): ParsedCookie | undefined {
    return this.cookiesList.find(c => c.name === name)
  }

  // --- Status assertions ---

  assertStatus(expected: number): this {
    if (this.status !== expected)
      throw new Error(`Expected HTTP ${expected} from ${this.method} ${this.url}, got ${this.status}.\nBody: ${this.bodyText.slice(0, 400)}`)
    return this
  }

  assertOk(): this {
    if (!this.ok)
      throw new Error(`Expected 2xx response from ${this.method} ${this.url}, got HTTP ${this.status}.\nBody: ${this.bodyText.slice(0, 400)}`)
    return this
  }

  assertSuccessful(): this {
    return this.assertOk()
  }

  assertCreated(): this {
    return this.assertStatus(201)
  }

  assertAccepted(): this {
    return this.assertStatus(202)
  }

  assertNoContent(): this {
    return this.assertStatus(204)
  }

  assertBadRequest(): this {
    return this.assertStatus(400)
  }

  assertUnauthorized(): this {
    return this.assertStatus(401)
  }

  assertForbidden(): this {
    return this.assertStatus(403)
  }

  assertNotFound(): this {
    return this.assertStatus(404)
  }

  assertUnprocessable(): this {
    return this.assertStatus(422)
  }

  assertServerError(): this {
    if (this.status < 500 || this.status >= 600)
      throw new Error(`Expected 5xx status from ${this.method} ${this.url}, got ${this.status}.`)
    return this
  }

  assertRedirect(location?: string | RegExp): this {
    if (this.status < 300 || this.status >= 400)
      throw new Error(`Expected 3xx redirect from ${this.method} ${this.url}, got ${this.status}.`)
    const actual = this.headers.get('location')
    if (!actual)
      throw new Error(`Expected redirect response to include a Location header.`)
    if (location !== undefined) {
      if (location instanceof RegExp) {
        if (!location.test(actual))
          throw new Error(`Expected redirect Location "${actual}" to match ${location}.`)
      }
      else if (actual !== location && !actual.endsWith(location)) {
        throw new Error(`Expected redirect Location "${location}", got "${actual}".`)
      }
    }
    return this
  }

  // --- Header & cookie assertions ---

  assertHeader(name: string, expected?: string | RegExp): this {
    const actual = this.headers.get(name)
    if (actual === null)
      throw new Error(`Expected header "${name}" to be present on ${this.method} ${this.url}.`)
    if (expected !== undefined) {
      if (expected instanceof RegExp) {
        if (!expected.test(actual))
          throw new Error(`Expected header "${name}" ("${actual}") to match ${expected}.`)
      }
      else if (actual !== expected && !actual.includes(expected)) {
        throw new Error(`Expected header "${name}" to equal/include "${expected}", got "${actual}".`)
      }
    }
    return this
  }

  assertHeaderMissing(name: string): this {
    if (this.headers.has(name))
      throw new Error(`Expected header "${name}" to be missing, but got "${this.headers.get(name)}".`)
    return this
  }

  assertSecurityHeaders(options: SecurityHeadersOptions = {
    xContentTypeOptions: 'nosniff',
    xFrameOptions: true,
    referrerPolicy: true,
  }): this {
    const checks: Array<[keyof SecurityHeadersOptions, string]> = [
      ['csp', 'content-security-policy'],
      ['hsts', 'strict-transport-security'],
      ['xContentTypeOptions', 'x-content-type-options'],
      ['xFrameOptions', 'x-frame-options'],
      ['referrerPolicy', 'referrer-policy'],
      ['permissionsPolicy', 'permissions-policy'],
    ]
    for (const [optKey, headerName] of checks) {
      const rule = options[optKey]
      if (rule === undefined || rule === false)
        continue
      const actual = this.headers.get(headerName)
      if (!actual)
        throw new Error(`Expected security header "${headerName}" to be present on ${this.method} ${this.url}.`)
      if (rule instanceof RegExp) {
        if (!rule.test(actual))
          throw new Error(`Expected security header "${headerName}" ("${actual}") to match ${rule}.`)
      }
      else if (typeof rule === 'string') {
        if (actual.toLowerCase() !== rule.toLowerCase() && !actual.toLowerCase().includes(rule.toLowerCase()))
          throw new Error(`Expected security header "${headerName}" to match "${rule}", got "${actual}".`)
      }
    }
    return this
  }

  assertCookie(name: string, options?: CookieExpectOptions): this {
    const found = this.cookie(name)
    if (!found)
      throw new Error(`Expected Set-Cookie "${name}" on response from ${this.method} ${this.url}.`)
    const assertion = new CookieAssertion(found)
    if (options?.value !== undefined)
      assertion.assertValue(options.value)
    if (options?.httpOnly !== undefined)
      assertion.assertHttpOnly(options.httpOnly)
    if (options?.secure !== undefined)
      assertion.assertSecure(options.secure)
    if (options?.sameSite !== undefined)
      assertion.assertSameSite(options.sameSite)
    if (options?.path !== undefined)
      assertion.assertPath(options.path)
    if (options?.domain !== undefined)
      assertion.assertDomain(options.domain)
    if (options?.maxAge !== undefined)
      assertion.assertMaxAge(options.maxAge)
    if (options?.expired)
      assertion.assertExpired()
    return this
  }

  assertCookieMissing(name: string): this {
    if (this.cookie(name))
      throw new Error(`Expected Set-Cookie "${name}" to be missing.`)
    return this
  }

  assertDownload(expectedFilename?: string | RegExp, options: { contentType?: string | RegExp } = {}): this {
    const disp = this.headers.get('content-disposition') ?? ''
    if (!disp || !/attachment/i.test(disp))
      throw new Error(`Expected Content-Disposition attachment header on ${this.method} ${this.url}, got "${disp || 'missing'}".`)
    if (expectedFilename !== undefined) {
      const ok = expectedFilename instanceof RegExp ? expectedFilename.test(disp) : disp.includes(expectedFilename)
      if (!ok)
        throw new Error(`Expected download filename matching ${String(expectedFilename)}, got "${disp}".`)
    }
    if (options.contentType !== undefined)
      this.assertHeader('content-type', options.contentType)
    return this
  }

  // --- Body text assertions ---

  assertSee(text: string): this {
    if (!this.bodyText.includes(text))
      throw new Error(`Expected response body to contain "${text}".`)
    return this
  }

  assertDontSee(text: string): this {
    if (this.bodyText.includes(text))
      throw new Error(`Did not expect response body to contain "${text}".`)
    return this
  }

  // --- JSON assertions ---

  assertJson(expectedOrCallback: Record<string, unknown> | AssertableJsonCallback): this {
    const data = this.json()
    if (typeof expectedOrCallback === 'function') {
      const aj = new AssertableJson(data)
      expectedOrCallback(aj)
      aj.interacted()
      return this
    }
    if (!isJsonSubset(data, expectedOrCallback))
      throw new Error(`Expected JSON ${JSON.stringify(data)} to match subset ${JSON.stringify(expectedOrCallback)}.`)
    return this
  }

  assertExactJson(expected: unknown): this {
    const data = this.json()
    if (!deepEqual(data, expected))
      throw new Error(`Expected exact JSON ${JSON.stringify(expected)}, got ${JSON.stringify(data)}.`)
    return this
  }

  assertJsonPath(dotPath: string, expected?: unknown): this {
    const data = this.json()
    const { exists, value } = resolveJsonPath(data, dotPath)
    if (!exists)
      throw new Error(`Expected JSON path "${dotPath}" to exist.`)
    if (expected !== undefined && !deepEqual(value, expected))
      throw new Error(`Expected JSON path "${dotPath}" to equal ${JSON.stringify(expected)}, got ${JSON.stringify(value)}.`)
    return this
  }

  assertJsonMissingPath(dotPath: string): this {
    const data = this.json()
    if (resolveJsonPath(data, dotPath).exists)
      throw new Error(`Expected JSON path "${dotPath}" to be missing.`)
    return this
  }

  assertJsonFragment(fragment: Record<string, unknown>): this {
    const data = this.json()
    if (!containsJsonFragment(data, fragment))
      throw new Error(`Expected JSON to contain fragment ${JSON.stringify(fragment)}.`)
    return this
  }

  assertJsonStructure(structure: JsonStructure): this {
    assertJsonMatchesStructure(this.json(), structure)
    return this
  }

  assertJsonCount(expected: number, dotPath?: string): this {
    const target = dotPath ? resolveJsonPath(this.json(), dotPath).value : this.json()
    const count = Array.isArray(target)
      ? target.length
      : (target && typeof target === 'object' ? Object.keys(target).length : -1)
    if (count !== expected)
      throw new Error(`Expected JSON count at "${dotPath ?? '<root>'}" to be ${expected}, got ${count}.`)
    return this
  }

  assertValidationErrors(expected: ValidationErrorExpectation, key: string = 'errors'): this {
    const data = this.json<Record<string, unknown>>()
    const bag = (data?.[key] ?? data) as Record<string, unknown>
    if (!bag || typeof bag !== 'object')
      throw new Error(`Expected validation error bag at "${key}".`)

    if (typeof expected === 'string') {
      if (!(expected in bag))
        throw new Error(`Expected validation error for field "${expected}". Got fields: ${Object.keys(bag).join(', ')}`)
      return this
    }

    if (Array.isArray(expected)) {
      for (const field of expected) {
        if (!(field in bag))
          throw new Error(`Expected validation error for field "${field}". Got fields: ${Object.keys(bag).join(', ')}`)
      }
      return this
    }

    for (const [field, rule] of Object.entries(expected)) {
      if (!(field in bag))
        throw new Error(`Expected validation error for field "${field}".`)
      const rawMsgs = Array.isArray(bag[field]) ? bag[field] as unknown[] : [bag[field]]
      const msgs = rawMsgs.map(String)
      const patterns = Array.isArray(rule) ? rule : [rule]
      for (const pat of patterns) {
        const matched = pat instanceof RegExp
          ? msgs.some(m => pat.test(m))
          : msgs.some(m => m.includes(String(pat)))
        if (!matched)
          throw new Error(`Expected validation error for "${field}" to match ${String(pat)}, got [${msgs.join(', ')}].`)
      }
    }
    return this
  }

  assertMatchesSchema(schema: StandardSchemaLike): this {
    const data = this.json()
    const res = schema['~standard'].validate(data)
    if (res && typeof (res as Promise<unknown>).then === 'function')
      throw new Error('Async Standard Schema validation is not supported inside assertMatchesSchema().')
    const issues = (res as { issues?: ReadonlyArray<{ message: string }> }).issues ?? []
    if (issues.length > 0)
      throw new Error(`Response schema validation failed:\n  ${issues.map(i => i.message).join('\n  ')}`)
    return this
  }

  assertMatchesOpenApi(spec: OpenApiSpecLike, pathTemplate?: string): this {
    const pathname = pathTemplate ?? new URL(this.url || 'http://localhost/').pathname
    const paths = spec.paths ?? {}
    const entry = paths[pathname]
    if (!entry)
      throw new Error(`OpenAPI spec has no path entry for "${pathname}".`)
    const op = entry[this.method.toLowerCase()]
    if (!op)
      throw new Error(`OpenAPI spec has no "${this.method}" operation at "${pathname}".`)
    const responses = op.responses ?? {}
    const statusSpec = responses[String(this.status)] ?? responses.default
    if (!statusSpec)
      throw new Error(`OpenAPI spec for ${this.method} ${pathname} does not document status ${this.status}.`)
    const schema = statusSpec.content?.['application/json']?.schema
    if (schema && this.parsedJson.ok) {
      const data = this.parsedJson.value
      if (schema.type === 'object' && (data === null || typeof data !== 'object' || Array.isArray(data)))
        throw new Error(`OpenAPI schema expects JSON object for ${this.method} ${pathname} (${this.status}).`)
      if (schema.type === 'array' && !Array.isArray(data))
        throw new Error(`OpenAPI schema expects JSON array for ${this.method} ${pathname} (${this.status}).`)
      if (Array.isArray(schema.required) && data && typeof data === 'object') {
        for (const reqKey of schema.required as string[]) {
          if (!(reqKey in (data as Record<string, unknown>)))
            throw new Error(`OpenAPI schema requires property "${reqKey}" on ${this.method} ${pathname} (${this.status}).`)
        }
      }
    }
    return this
  }
}

export async function assertResponse(response: Response): Promise<TestResponse> {
  return TestResponse.from(response)
}

// =============================================================================
// Fluent HTTP Client (`api` / `http`)
// =============================================================================

export class HttpTestClient {
  private readonly baseUrl: string
  private readonly handler: FetchHandler | null
  private readonly defaultHeaders: Record<string, string>
  private readonly queryParams: Record<string, string>
  private readonly jar: CookieJar
  private redirectMode: RequestRedirect
  private timeoutMs?: number
  private statefulSession: boolean

  constructor(
    target: ApiTarget,
    options: {
      headers?: Record<string, string>
      query?: Record<string, string>
      jar?: CookieJar
      redirect?: RequestRedirect
      timeoutMs?: number
      stateful?: boolean
    } = {},
  ) {
    if (typeof target === 'string') {
      this.baseUrl = target.replace(/\/$/, '')
      this.handler = null
    }
    else if (typeof target === 'function') {
      this.baseUrl = 'http://localhost'
      this.handler = target
    }
    else {
      this.baseUrl = 'http://localhost'
      this.handler = target.fetch.bind(target)
    }
    this.defaultHeaders = { ...(options.headers ?? {}) }
    this.queryParams = { ...(options.query ?? {}) }
    this.jar = options.jar ?? new CookieJar()
    this.redirectMode = options.redirect ?? 'manual'
    this.timeoutMs = options.timeoutMs
    this.statefulSession = options.stateful ?? false
  }

  private clone(overrides: Partial<{
    headers: Record<string, string>
    query: Record<string, string>
    redirect: RequestRedirect
    timeoutMs: number
    stateful: boolean
  }> = {}): HttpTestClient {
    return new HttpTestClient(this.handler ?? this.baseUrl, {
      headers: { ...this.defaultHeaders, ...(overrides.headers ?? {}) },
      query: { ...this.queryParams, ...(overrides.query ?? {}) },
      jar: this.jar,
      redirect: overrides.redirect ?? this.redirectMode,
      timeoutMs: overrides.timeoutMs ?? this.timeoutMs,
      stateful: overrides.stateful ?? this.statefulSession,
    })
  }

  withHeaders(headers: Record<string, string>): HttpTestClient {
    return this.clone({ headers })
  }

  withHeader(name: string, value: string): HttpTestClient {
    return this.clone({ headers: { [name]: value } })
  }

  acceptJson(): HttpTestClient {
    return this.clone({ headers: { Accept: 'application/json' } })
  }

  withToken(token: string, scheme: string = 'Bearer'): HttpTestClient {
    return this.clone({ headers: { Authorization: `${scheme} ${token}` } })
  }

  withBearer(token: string): HttpTestClient {
    return this.withToken(token, 'Bearer')
  }

  withBasicAuth(username: string, password: string): HttpTestClient {
    const encoded = Buffer.from(`${username}:${password}`).toString('base64')
    return this.clone({ headers: { Authorization: `Basic ${encoded}` } })
  }

  as(user: { id?: string | number, email?: string, token?: string, role?: string } | string): HttpTestClient {
    if (typeof user === 'string')
      return this.withBearer(user)
    if (user.token)
      return this.withBearer(user.token)
    const headers: Record<string, string> = {}
    if (user.id !== undefined)
      headers['X-Test-User-Id'] = String(user.id)
    if (user.email)
      headers['X-Test-User-Email'] = user.email
    if (user.role)
      headers['X-Test-User-Role'] = user.role
    return this.clone({ headers })
  }

  actingAs(user: { id?: string | number, email?: string, token?: string, role?: string } | string): HttpTestClient {
    return this.as(user)
  }

  withCookies(cookies: Record<string, string>): HttpTestClient {
    const next = this.clone()
    for (const [k, v] of Object.entries(cookies))
      next.jar.set(k, v)
    return next
  }

  withCookie(name: string, value: string): HttpTestClient {
    return this.withCookies({ [name]: value })
  }

  withCsrf(token: string = 'test-csrf-token'): HttpTestClient {
    return this.withCookie('XSRF-TOKEN', token).withHeader('X-CSRF-TOKEN', token)
  }

  withQuery(params: Record<string, string | number | boolean>): HttpTestClient {
    const mapped: Record<string, string> = {}
    for (const [k, v] of Object.entries(params))
      mapped[k] = String(v)
    return this.clone({ query: mapped })
  }

  followRedirects(follow: boolean = true): HttpTestClient {
    return this.clone({ redirect: follow ? 'follow' : 'manual' })
  }

  timeout(ms: number): HttpTestClient {
    return this.clone({ timeoutMs: ms })
  }

  cookies(): CookieJar {
    return this.jar
  }

  private buildUrl(pathname: string): string {
    const full = /^https?:\/\//i.test(pathname)
      ? pathname
      : `${this.baseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`
    const u = new URL(full)
    for (const [k, v] of Object.entries(this.queryParams))
      u.searchParams.set(k, v)
    return u.toString()
  }

  async request(method: string, pathname: string, body?: unknown, init: RequestInit = {}): Promise<TestResponse> {
    const targetUrl = this.buildUrl(pathname)
    const headers = new Headers(this.defaultHeaders)
    if (init.headers) {
      new Headers(init.headers).forEach((v, k) => headers.set(k, v))
    }

    const cookieHeader = this.jar.toHeader()
    if (cookieHeader && !headers.has('Cookie'))
      headers.set('Cookie', cookieHeader)

    let reqBody: BodyInit | undefined
    if (body !== undefined && body !== null) {
      if (typeof body === 'string' || body instanceof FormData || body instanceof Uint8Array || body instanceof Blob) {
        reqBody = body as BodyInit
      }
      else {
        if (!headers.has('Content-Type'))
          headers.set('Content-Type', 'application/json')
        reqBody = JSON.stringify(body)
      }
    }

    const req = new Request(targetUrl, {
      ...init,
      method: method.toUpperCase(),
      headers,
      body: reqBody,
      redirect: this.redirectMode,
    })

    let raw: Response
    if (this.handler) {
      raw = await this.handler(req)
    }
    else if (this.timeoutMs) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.timeoutMs)
      try {
        raw = await fetch(req, { signal: controller.signal })
      }
      finally {
        clearTimeout(timer)
      }
    }
    else {
      raw = await fetch(req)
    }

    if (this.statefulSession)
      this.jar.ingest(raw.headers)

    return TestResponse.from(raw, method.toUpperCase(), targetUrl)
  }

  get(pathname: string, init?: RequestInit): Promise<TestResponse> {
    return this.request('GET', pathname, undefined, init)
  }

  post(pathname: string, body?: unknown, init?: RequestInit): Promise<TestResponse> {
    return this.request('POST', pathname, body, init)
  }

  put(pathname: string, body?: unknown, init?: RequestInit): Promise<TestResponse> {
    return this.request('PUT', pathname, body, init)
  }

  patch(pathname: string, body?: unknown, init?: RequestInit): Promise<TestResponse> {
    return this.request('PATCH', pathname, body, init)
  }

  delete(pathname: string, body?: unknown, init?: RequestInit): Promise<TestResponse> {
    return this.request('DELETE', pathname, body, init)
  }

  head(pathname: string, init?: RequestInit): Promise<TestResponse> {
    return this.request('HEAD', pathname, undefined, init)
  }

  options(pathname: string, init?: RequestInit): Promise<TestResponse> {
    return this.request('OPTIONS', pathname, undefined, init)
  }

  /** Open a Server-Sent Events (`text/event-stream`) connection and return an incremental assertion client. */
  async sse(pathname: string, init: RequestInit = {}): Promise<SseStreamClient> {
    const targetUrl = this.buildUrl(pathname)
    const headers = new Headers(this.defaultHeaders)
    if (!headers.has('Accept'))
      headers.set('Accept', 'text/event-stream')
    if (init.headers)
      new Headers(init.headers).forEach((v, k) => headers.set(k, v))
    const cookieHeader = this.jar.toHeader()
    if (cookieHeader && !headers.has('Cookie'))
      headers.set('Cookie', cookieHeader)

    const req = new Request(targetUrl, {
      ...init,
      method: (init.method ?? 'GET').toUpperCase(),
      headers,
      redirect: this.redirectMode,
    })

    const raw = this.handler ? await this.handler(req) : await fetch(req)
    return new SseStreamClient(raw, targetUrl)
  }

  /** Send a burst of requests (for rate-limit, idempotency, or concurrency testing). */
  async burst(pathname: string, count: number, options: BurstOptions = {}): Promise<BurstResult> {
    const method = (options.method ?? 'GET').toUpperCase()
    const concurrency = Math.max(1, options.concurrency ?? 1)
    const init: RequestInit = options.headers ? { headers: options.headers } : {}
    const responses: TestResponse[] = []

    if (concurrency === 1) {
      for (let i = 0; i < count; i++)
        responses.push(await this.request(method, pathname, options.body, init))
    }
    else {
      let nextIdx = 0
      const workers = Array.from({ length: Math.min(concurrency, count) }, async () => {
        while (nextIdx < count) {
          const idx = nextIdx++
          responses[idx] = await this.request(method, pathname, options.body, init)
        }
      })
      await Promise.all(workers)
    }

    return new BurstResult(responses, method, pathname)
  }

  /** Execute a GraphQL query or mutation with typed assertion helpers. */
  async graphql(
    query: string,
    variables?: Record<string, unknown>,
    options: { pathname?: string, operationName?: string } = {},
  ): Promise<GraphQLTestResponse> {
    const res = await this.post(options.pathname ?? '/graphql', {
      query,
      ...(variables ? { variables } : {}),
      ...(options.operationName ? { operationName: options.operationName } : {}),
    })
    return new GraphQLTestResponse(res)
  }

  /** Execute a JSON-RPC 2.0 call and return the buffered `TestResponse`. */
  async rpc(method: string, params?: unknown, pathname: string = '/rpc', id: string | number = 1): Promise<TestResponse> {
    return this.post(pathname, {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  /** Build a multipart/form-data upload request with files and fields. */
  multipart(): MultipartRequestBuilder {
    return new MultipartRequestBuilder(this)
  }
}

export class GraphQLTestResponse {
  readonly response: TestResponse

  constructor(response: TestResponse) {
    this.response = response
  }

  data<T = any>(): T {
    return (this.response.json<Record<string, unknown>>()?.data) as T
  }

  errors(): Array<{ message: string, [key: string]: unknown }> {
    const errs = this.response.json<Record<string, unknown>>()?.errors
    return Array.isArray(errs) ? errs as Array<{ message: string }> : []
  }

  assertNoErrors(): this {
    this.response.assertOk()
    const errs = this.errors()
    if (errs.length > 0)
      throw new Error(`Expected GraphQL response to have 0 errors, got:\n  ${errs.map(e => e.message).join('\n  ')}`)
    return this
  }

  assertHasError(match?: string | RegExp): this {
    const errs = this.errors()
    if (errs.length === 0)
      throw new Error('Expected GraphQL response to include at least one error, got 0.')
    if (match !== undefined) {
      const ok = errs.some(e => (match instanceof RegExp ? match.test(e.message) : e.message.includes(match)))
      if (!ok)
        throw new Error(`Expected GraphQL error matching ${String(match)}, got [${errs.map(e => e.message).join(', ')}].`)
    }
    return this
  }

  assertDataPath(dotPath: string, expected?: unknown): this {
    this.response.assertJsonPath(`data.${dotPath}`, expected)
    return this
  }
}

export class MultipartRequestBuilder {
  private readonly client: HttpTestClient
  private readonly form = new FormData()

  constructor(client: HttpTestClient) {
    this.client = client
  }

  field(name: string, value: string): this {
    this.form.append(name, value)
    return this
  }

  attach(name: string, content: Uint8Array | string | Blob, filename: string, contentType: string = 'application/octet-stream'): this {
    const blob = content instanceof Blob
      ? content
      : new Blob([typeof content === 'string' ? content : new Uint8Array(content)], { type: contentType })
    this.form.append(name, blob, filename)
    return this
  }

  async post(pathname: string): Promise<TestResponse> {
    return this.client.post(pathname, this.form)
  }

  async put(pathname: string): Promise<TestResponse> {
    return this.client.put(pathname, this.form)
  }
}

export class SseStreamClient implements AsyncDisposable {
  readonly response: Response
  readonly url: string
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | null
  private readonly decoder = new TextDecoder()
  private buffer = ''
  private queue: SseEvent[] = []
  private received: SseEvent[] = []
  private done = false
  private closed = false

  constructor(response: Response, url: string) {
    this.response = response
    this.url = url
    this.reader = response.body ? response.body.getReader() : null
    if (!this.reader)
      this.done = true
  }

  private parseEventBlock(block: string): SseEvent | null {
    const lines = block.split(/\r?\n/)
    let event = 'message'
    const dataLines: string[] = []
    let id: string | undefined
    let retry: number | undefined
    let hasField = false

    for (const line of lines) {
      if (!line || line.startsWith(':'))
        continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' '))
        value = value.slice(1)
      hasField = true
      if (field === 'event')
        event = value || 'message'
      else if (field === 'data')
        dataLines.push(value)
      else if (field === 'id')
        id = value
      else if (field === 'retry' && /^\d+$/.test(value))
        retry = Number(value)
    }

    if (!hasField)
      return null

    const data = dataLines.join('\n')
    return {
      event,
      data,
      id,
      retry,
      json: <T = any>(): T => JSON.parse(data) as T,
    }
  }

  private flushBuffer(final: boolean = false): void {
    const sep = /\r?\n\r?\n/
    while (true) {
      const match = sep.exec(this.buffer)
      if (!match)
        break
      const rawBlock = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      const parsed = this.parseEventBlock(rawBlock)
      if (parsed) {
        this.queue.push(parsed)
        this.received.push(parsed)
      }
    }
    if (final && this.buffer.trim()) {
      const parsed = this.parseEventBlock(this.buffer)
      this.buffer = ''
      if (parsed) {
        this.queue.push(parsed)
        this.received.push(parsed)
      }
    }
  }

  async nextEvent(timeoutMs: number = 5_000): Promise<SseEvent | null> {
    if (this.queue.length > 0)
      return this.queue.shift()!
    if (this.done || !this.reader)
      return null

    const deadline = Date.now() + timeoutMs
    while (this.queue.length === 0 && !this.done) {
      const remaining = deadline - Date.now()
      if (remaining <= 0)
        throw new Error(`Timed out after ${timeoutMs}ms waiting for next SSE event from ${this.url}`)

      let timer: ReturnType<typeof setTimeout> | undefined
      const readRes = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE chunk from ${this.url}`)), remaining)
        }),
      ]).finally(() => {
        if (timer)
          clearTimeout(timer)
      })

      if (readRes.done) {
        this.done = true
        this.buffer += this.decoder.decode()
        this.flushBuffer(true)
        break
      }
      this.buffer += this.decoder.decode(readRes.value, { stream: true })
      this.flushBuffer(false)
    }

    return this.queue.shift() ?? null
  }

  async collectAll(timeoutMs: number = 5_000): Promise<SseEvent[]> {
    const out: SseEvent[] = []
    while (true) {
      const ev = await this.nextEvent(timeoutMs)
      if (!ev)
        break
      out.push(ev)
    }
    return out
  }

  async assertNextEvent(
    expectedEventOrPredicate?: string | ((ev: SseEvent) => boolean),
    dataMatch?: string | RegExp | ((data: any, ev: SseEvent) => boolean),
    timeoutMs: number = 5_000,
  ): Promise<this> {
    const ev = await this.nextEvent(timeoutMs)
    if (!ev)
      throw new Error(`Expected SSE event${typeof expectedEventOrPredicate === 'string' ? ` "${expectedEventOrPredicate}"` : ''}, but stream ${this.url} closed.`)

    if (typeof expectedEventOrPredicate === 'string' && ev.event !== expectedEventOrPredicate)
      throw new Error(`Expected SSE event "${expectedEventOrPredicate}", got "${ev.event}" (data: ${ev.data}).`)
    if (typeof expectedEventOrPredicate === 'function' && !expectedEventOrPredicate(ev))
      throw new Error(`SSE event "${ev.event}" did not satisfy predicate (data: ${ev.data}).`)

    if (dataMatch !== undefined) {
      if (typeof dataMatch === 'string') {
        if (!ev.data.includes(dataMatch))
          throw new Error(`Expected SSE event "${ev.event}" data to include "${dataMatch}", got "${ev.data}".`)
      }
      else if (dataMatch instanceof RegExp) {
        if (!dataMatch.test(ev.data))
          throw new Error(`Expected SSE event "${ev.event}" data "${ev.data}" to match ${dataMatch}.`)
      }
      else {
        let parsed: any = ev.data
        try {
          parsed = JSON.parse(ev.data)
        }
        catch {}
        if (!dataMatch(parsed, ev))
          throw new Error(`SSE event "${ev.event}" data did not satisfy predicate (data: ${ev.data}).`)
      }
    }

    return this
  }

  async assertClosesCleanly(timeoutMs: number = 5_000): Promise<this> {
    const extra = await this.nextEvent(timeoutMs)
    if (extra !== null)
      throw new Error(`Expected SSE stream ${this.url} to close cleanly, but received extra event "${extra.event}".`)
    return this
  }

  events(): SseEvent[] {
    return [...this.received]
  }

  async close(): Promise<void> {
    if (this.closed)
      return
    this.closed = true
    this.done = true
    try {
      await this.reader?.cancel()
    }
    catch {}
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

export class BurstResult {
  readonly responses: TestResponse[]
  readonly method: string
  readonly pathname: string

  constructor(responses: TestResponse[], method: string, pathname: string) {
    this.responses = responses
    this.method = method
    this.pathname = pathname
  }

  statuses(): number[] {
    return this.responses.map(r => r.status)
  }

  assertRateLimitedAfter(allowedCount: number): this {
    const statuses = this.statuses()
    const firstLimitedIdx = statuses.indexOf(429)
    if (firstLimitedIdx === -1)
      throw new Error(`Expected HTTP 429 rate-limit response on ${this.method} ${this.pathname} after ${allowedCount} requests, got statuses [${statuses.join(', ')}].`)
    if (firstLimitedIdx !== allowedCount)
      throw new Error(`Expected rate limit to trigger after ${allowedCount} request(s), but first 429 occurred at request #${firstLimitedIdx + 1} (statuses: [${statuses.join(', ')}]).`)
    return this
  }

  assertHasRetryAfter(): this {
    const limited = this.responses.filter(r => r.status === 429)
    if (limited.length === 0)
      throw new Error(`Expected at least one HTTP 429 response to check Retry-After header.`)
    for (const res of limited) {
      if (!res.headers.get('retry-after'))
        throw new Error(`Expected HTTP 429 response on ${this.method} ${this.pathname} to include a Retry-After header.`)
    }
    return this
  }

  assertStatusCounts(expected: Record<number, number>): this {
    const actual: Record<number, number> = {}
    for (const r of this.responses)
      actual[r.status] = (actual[r.status] ?? 0) + 1
    for (const [codeStr, count] of Object.entries(expected)) {
      const code = Number(codeStr)
      if ((actual[code] ?? 0) !== count)
        throw new Error(`Expected ${count} response(s) with status ${code}, got ${actual[code] ?? 0} (distribution: ${JSON.stringify(actual)}).`)
    }
    return this
  }

  assertAllOk(): this {
    const bad = this.responses.find(r => !r.ok)
    if (bad)
      throw new Error(`Expected all ${this.responses.length} burst requests to succeed, got HTTP ${bad.status}.`)
    return this
  }
}

// =============================================================================
// Outbound HTTP Faking (`http.fake` / `httpFake`)
// =============================================================================

export interface RecordedHttpExchange {
  request: Request
  url: string
  method: string
  headers: Headers
  bodyText: string
  response: Response
}

export type HttpFakeResponder =
  | Response
  | Record<string, unknown>
  | string
  | ((request: Request) => Response | Promise<Response>)
  | HttpResponseSequence

export class HttpResponseSequence {
  private readonly items: Array<Response | (() => Response)> = []
  private fallback: Response | null = null

  push(body?: unknown, status: number = 200, headers: Record<string, string> = {}): this {
    this.items.push(makeFakeResponse(body, status, headers))
    return this
  }

  pushStatus(status: number, headers: Record<string, string> = {}): this {
    this.items.push(new Response('', { status, headers }))
    return this
  }

  whenEmpty(response: Response): this {
    this.fallback = response
    return this
  }

  next(): Response {
    const item = this.items.shift()
    if (item)
      return typeof item === 'function' ? item() : item.clone()
    if (this.fallback)
      return this.fallback.clone()
    throw new Error('HttpResponseSequence exhausted with no more queued responses.')
  }
}

function makeFakeResponse(body?: unknown, status: number = 200, headers: Record<string, string> = {}): Response {
  if (body instanceof Response)
    return body
  const hdrs = new Headers(headers)
  if (body === undefined || body === null)
    return new Response(null, { status, headers: hdrs })
  if (typeof body === 'string')
    return new Response(body, { status, headers: hdrs })
  if (!hdrs.has('Content-Type'))
    hdrs.set('Content-Type', 'application/json')
  return new Response(JSON.stringify(body), { status, headers: hdrs })
}

function urlMatchesPattern(targetUrl: string, pattern: string): boolean {
  if (pattern === '*')
    return true
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`).test(targetUrl) || targetUrl.includes(pattern.replaceAll('*', ''))
}

export interface HttpFakeHandle extends Disposable {
  preventStrayRequests: (prevent?: boolean) => HttpFakeHandle
  allowStrayRequests: (patterns: string[]) => HttpFakeHandle
  recorded: (predicate?: (entry: RecordedHttpExchange) => boolean) => RecordedHttpExchange[]
  assertSent: (predicate: string | ((entry: RecordedHttpExchange) => boolean)) => HttpFakeHandle
  assertNotSent: (predicate: string | ((entry: RecordedHttpExchange) => boolean)) => HttpFakeHandle
  assertSentCount: (expected: number) => HttpFakeHandle
  assertNothingSent: () => HttpFakeHandle
  assertSentInOrder: (predicates: Array<string | ((entry: RecordedHttpExchange) => boolean)>) => HttpFakeHandle
  restore: () => void
}

let activeHttpFakeRestore: (() => void) | null = null

export function httpFake(stubs: Record<string, HttpFakeResponder> = {}): HttpFakeHandle {
  if (activeHttpFakeRestore)
    activeHttpFakeRestore()

  const originalFetch = globalThis.fetch
  const history: RecordedHttpExchange[] = []
  let blockStray = false
  let allowedStray: string[] = []
  let restored = false

  const restore = (): void => {
    if (restored)
      return
    restored = true
    globalThis.fetch = originalFetch
    if (activeHttpFakeRestore === restore)
      activeHttpFakeRestore = null
  }

  activeHttpFakeRestore = restore

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(typeof input === 'string' ? input : input.toString(), init)
    const targetUrl = req.url
    const bodyText = req.body ? await req.clone().text().catch(() => '') : ''

    for (const [pattern, responder] of Object.entries(stubs)) {
      if (!urlMatchesPattern(targetUrl, pattern))
        continue
      let res: Response
      if (responder instanceof HttpResponseSequence)
        res = responder.next()
      else if (typeof responder === 'function')
        res = await responder(req)
      else
        res = makeFakeResponse(responder)

      history.push({ request: req, url: targetUrl, method: req.method, headers: req.headers, bodyText, response: res.clone() })
      return res
    }

    if (blockStray && !allowedStray.some(p => urlMatchesPattern(targetUrl, p)))
      throw new Error(`Stray outbound HTTP request blocked by http.fake(): ${req.method} ${targetUrl}`)

    const real = await originalFetch(input, init)
    history.push({ request: req, url: targetUrl, method: req.method, headers: req.headers, bodyText, response: real.clone() })
    return real
  }) as typeof fetch

  try {
    afterEach(() => restore())
  }
  catch {}
  registerTestCleanup(restore)

  const toPred = (p: string | ((entry: RecordedHttpExchange) => boolean)): ((entry: RecordedHttpExchange) => boolean) =>
    typeof p === 'string' ? (entry => urlMatchesPattern(entry.url, p)) : p

  const handle: HttpFakeHandle = {
    preventStrayRequests: (prevent: boolean = true) => {
      blockStray = prevent
      return handle
    },
    allowStrayRequests: (patterns: string[]) => {
      allowedStray = [...patterns]
      return handle
    },
    recorded: (predicate?: (entry: RecordedHttpExchange) => boolean) =>
      predicate ? history.filter(predicate) : [...history],
    assertSent: (predicate) => {
      const fn = toPred(predicate)
      if (!history.some(fn))
        throw new Error(`Expected matching outbound HTTP request to be sent. Recorded: [${history.map(h => `${h.method} ${h.url}`).join(', ')}]`)
      return handle
    },
    assertNotSent: (predicate) => {
      const fn = toPred(predicate)
      if (history.some(fn))
        throw new Error(`Expected no matching outbound HTTP request to be sent.`)
      return handle
    },
    assertSentCount: (expected: number) => {
      if (history.length !== expected)
        throw new Error(`Expected ${expected} outbound HTTP request(s), got ${history.length}.`)
      return handle
    },
    assertNothingSent: () => {
      if (history.length > 0)
        throw new Error(`Expected 0 outbound HTTP requests, got ${history.length}.`)
      return handle
    },
    assertSentInOrder: (predicates) => {
      let cursor = 0
      for (let i = 0; i < predicates.length; i++) {
        const fn = toPred(predicates[i])
        const idx = history.findIndex((entry, pos) => pos >= cursor && fn(entry))
        if (idx === -1)
          throw new Error(`Expected outbound HTTP request #${i + 1} to be sent in order.`)
        cursor = idx + 1
      }
      return handle
    },
    restore,
    [Symbol.dispose]: restore,
  }

  return handle
}

// =============================================================================
// VCR Record & Replay HTTP Cassettes (`http.cassette`) + OpenAPI Fuzzer
// =============================================================================

export interface CassetteEntry {
  method: string
  url: string
  status: number
  headers: Record<string, string>
  body: string
}

export interface CassetteOptions {
  dir?: string
  mode?: 'auto' | 'record' | 'replay' | 'update'
  redactHeaders?: readonly string[]
}

export interface CassetteHandle extends Disposable {
  readonly filePath: string
  readonly mode: 'auto' | 'record' | 'replay' | 'update'
  entries: () => CassetteEntry[]
  save: () => void
  restore: () => void
}

const DEFAULT_REDACTED_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-api-key', 'proxy-authorization'])

export function httpCassette(name: string, options: CassetteOptions = {}): CassetteHandle {
  const dir = path.resolve(options.dir ?? '.besting/cassettes')
  const slug = name.replace(/[^a-zA-Z0-9._-]+/g, '-')
  const filePath = path.join(dir, `${slug}.cassette.json`)
  const mode = options.mode ?? 'auto'
  const redactSet = new Set([
    ...DEFAULT_REDACTED_HEADERS,
    ...(options.redactHeaders ?? []).map(h => h.toLowerCase()),
  ])

  const shouldLoad = (mode === 'replay' || mode === 'auto') && fs.existsSync(filePath)
  const recorded: CassetteEntry[] = shouldLoad
    ? JSON.parse(fs.readFileSync(filePath, 'utf8')) as CassetteEntry[]
    : []
  let dirty = mode === 'record' || mode === 'update' || (mode === 'auto' && !shouldLoad)

  const originalFetch = globalThis.fetch
  let restored = false

  const scrubHeaders = (headers: Headers): Record<string, string> => {
    const out: Record<string, string> = {}
    headers.forEach((v, k) => {
      out[k] = redactSet.has(k.toLowerCase()) ? '[REDACTED]' : v
    })
    return out
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(typeof input === 'string' ? input : input.toString(), init)
    const method = req.method.toUpperCase()
    const url = req.url

    if (mode === 'replay' || (mode === 'auto' && !dirty)) {
      const hit = recorded.find(e => e.method === method && e.url === url)
      if (!hit)
        throw new Error(`HTTP cassette "${name}" has no recorded interaction for ${method} ${url} (mode=${mode}).`)
      return new Response(hit.body, { status: hit.status, headers: hit.headers })
    }

    const res = await originalFetch(input, init)
    const body = await res.clone().text()
    recorded.push({
      method,
      url,
      status: res.status,
      headers: scrubHeaders(res.headers),
      body,
    })
    dirty = true
    return res
  }) as typeof fetch

  const save = (): void => {
    if (!dirty)
      return
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(filePath, `${JSON.stringify(recorded, null, 2)}\n`, 'utf8')
    dirty = false
  }

  const restore = (): void => {
    if (restored)
      return
    restored = true
    save()
    globalThis.fetch = originalFetch
  }

  registerTestCleanup(restore)

  return {
    filePath,
    mode,
    entries: () => [...recorded],
    save,
    restore,
    [Symbol.dispose]: restore,
  }
}

export interface OpenApiFuzzOptions {
  runsPerOperation?: number
  seed?: number
}

export interface OpenApiFuzzResult {
  totalRequests: number
  operationsTested: number
}

/**
 * Schema-driven OpenAPI fuzzer: generates valid, boundary, and malformed
 * requests from an OpenAPI document and fails on any unhandled HTTP 5xx.
 */
export async function fuzzOpenApi(
  target: ApiTarget,
  spec: OpenApiSpecLike,
  options: OpenApiFuzzOptions = {},
): Promise<OpenApiFuzzResult> {
  const runs = options.runsPerOperation ?? 5
  const rand = createSeededRandom(options.seed ?? 42)
  const paths = spec.paths ?? {}
  let totalRequests = 0
  let operationsTested = 0

  const fuzzBodies: unknown[] = [
    {},
    { invalid: true },
    { id: -1, name: '', count: 999999999 },
    { text: 'x'.repeat(2048), unicode: '🚀🔥\u0000' },
    null,
  ]

  for (const [pathTemplate, methodsObj] of Object.entries(paths)) {
    for (const method of Object.keys(methodsObj)) {
      const upper = method.toUpperCase()
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(upper))
        continue
      operationsTested++
      for (let i = 0; i < runs; i++) {
        const concretePath = pathTemplate.replace(/\{[^}]+\}/g, () => String(Math.floor(rand() * 1000)))
        const body = ['POST', 'PUT', 'PATCH'].includes(upper)
          ? fuzzBodies[i % fuzzBodies.length]
          : undefined
        const res = await http(target).request(upper, concretePath, body)
        totalRequests++
        if (res.status >= 500) {
          throw new Error(
            `OpenAPI fuzzer triggered unhandled HTTP ${res.status} on ${upper} ${concretePath} with body ${JSON.stringify(body)}:\n${res.text().slice(0, 400)}`,
          )
        }
      }
    }
  }

  return { totalRequests, operationsTested }
}

export interface HttpHelper {
  (target: ApiTarget): HttpTestClient
  session: (target: ApiTarget) => HttpTestClient
  fake: (stubs?: Record<string, HttpFakeResponder>) => HttpFakeHandle
  cassette: (name: string, options?: CassetteOptions) => CassetteHandle
  fuzzOpenApi: (target: ApiTarget, spec: OpenApiSpecLike, options?: OpenApiFuzzOptions) => Promise<OpenApiFuzzResult>
  json: (data: unknown, status?: number, headers?: Record<string, string>) => Response
  text: (body: string, status?: number, headers?: Record<string, string>) => Response
  response: (body?: unknown, status?: number, headers?: Record<string, string>) => Response
  sequence: () => HttpResponseSequence
}

export const http: HttpHelper = Object.assign(
  (target: ApiTarget): HttpTestClient => new HttpTestClient(target),
  {
    session: (target: ApiTarget): HttpTestClient => new HttpTestClient(target, { stateful: true }),
    fake: httpFake,
    cassette: httpCassette,
    fuzzOpenApi,
    json: (data: unknown, status: number = 200, headers: Record<string, string> = {}): Response =>
      makeFakeResponse(data, status, { 'Content-Type': 'application/json', ...headers }),
    text: (body: string, status: number = 200, headers: Record<string, string> = {}): Response =>
      new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } }),
    response: makeFakeResponse,
    sequence: (): HttpResponseSequence => new HttpResponseSequence(),
  },
)

/** Alias for `http(target)` matching README & Laravel-style docs. */
export const api: HttpHelper = http
