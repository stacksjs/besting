/**
 * Webhook Signature, Replay & Idempotency Testing (`besting/webhooks`)
 *
 * Generates genuine HMAC-SHA256 webhook signatures for Stripe, GitHub, and
 * generic HMAC webhooks with fluent delivery, replay-idempotency, invalid-
 * signature rejection, and expired-timestamp verification.
 */
import type { ApiTarget, TestResponse } from './api'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { http } from './api'

export type WebhookProvider = 'stripe' | 'github' | 'hmac'

export interface WebhookBuilderOptions {
  provider: WebhookProvider
  secret: string
  headerName?: string
  prefix?: string
  timestampHeader?: string
}

function hmacSha256Hex(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data, 'utf8').digest('hex')
}

export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
  toleranceSeconds: number = 300,
): boolean {
  if (!signatureHeader)
    return false
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((kv) => {
      const idx = kv.indexOf('=')
      return idx === -1 ? [kv.trim(), ''] : [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()]
    }),
  )
  const t = Number(parts.t)
  const v1 = parts.v1
  if (!Number.isFinite(t) || !v1)
    return false
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSeconds)
    return false
  const expected = hmacSha256Hex(secret, `${t}.${rawBody}`)
  const a = Buffer.from(v1, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function verifyGithubSignature(rawBody: string, signatureHeader: string | null, secret: string): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256='))
    return false
  const provided = signatureHeader.slice('sha256='.length)
  const expected = hmacSha256Hex(secret, rawBody)
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function verifyHmacSignature(rawBody: string, signatureHeader: string | null, secret: string, prefix: string = ''): boolean {
  if (!signatureHeader)
    return false
  const provided = prefix && signatureHeader.startsWith(prefix) ? signatureHeader.slice(prefix.length) : signatureHeader
  const expected = hmacSha256Hex(secret, rawBody)
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export class WebhookDeliveryAssertion {
  readonly response: TestResponse
  private readonly target: ApiTarget
  private readonly pathname: string
  private readonly rawBody: string
  private readonly headers: Record<string, string>
  private readonly opts: WebhookBuilderOptions
  private readonly eventType: string

  constructor(params: {
    response: TestResponse
    target: ApiTarget
    pathname: string
    rawBody: string
    headers: Record<string, string>
    opts: WebhookBuilderOptions
    eventType: string
  }) {
    this.response = params.response
    this.target = params.target
    this.pathname = params.pathname
    this.rawBody = params.rawBody
    this.headers = params.headers
    this.opts = params.opts
    this.eventType = params.eventType
  }

  assertOk(): this {
    this.response.assertOk()
    return this
  }

  assertStatus(expected: number): this {
    this.response.assertStatus(expected)
    return this
  }

  async assertIdempotentOnReplay(verify?: (first: TestResponse, replay: TestResponse) => void): Promise<this> {
    const replay = await http(this.target).withHeaders(this.headers).post(this.pathname, this.rawBody)
    if (!replay.ok)
      throw new Error(`Webhook replay for "${this.eventType}" failed with HTTP ${replay.status}.`)
    if (verify)
      verify(this.response, replay)
    return this
  }

  async assertRejectsInvalidSignature(expectedStatuses: readonly number[] = [400, 401, 403]): Promise<this> {
    const sigHeader = this.opts.provider === 'stripe'
      ? 'Stripe-Signature'
      : this.opts.provider === 'github'
        ? 'X-Hub-Signature-256'
        : (this.opts.headerName ?? 'X-Webhook-Signature')

    const tamperedHeaders: Record<string, string> = {
      ...this.headers,
      [sigHeader]: this.opts.provider === 'stripe'
        ? `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`
        : this.opts.provider === 'github'
          ? `sha256=${'0'.repeat(64)}`
          : `${this.opts.prefix ?? ''}${'0'.repeat(64)}`,
    }

    const res = await http(this.target).withHeaders(tamperedHeaders).post(this.pathname, this.rawBody)
    if (!expectedStatuses.includes(res.status))
      throw new Error(`Expected webhook endpoint ${this.pathname} to reject invalid signature with [${expectedStatuses.join('/')}], got HTTP ${res.status}.`)
    return this
  }

  async assertRejectsExpiredTimestamp(ageSeconds: number = 900, expectedStatuses: readonly number[] = [400, 401, 403]): Promise<this> {
    const expiredTs = Math.floor(Date.now() / 1000) - ageSeconds
    const expiredHeaders = { ...this.headers }
    if (this.opts.provider === 'stripe') {
      const sig = hmacSha256Hex(this.opts.secret, `${expiredTs}.${this.rawBody}`)
      expiredHeaders['Stripe-Signature'] = `t=${expiredTs},v1=${sig}`
    }
    else if (this.opts.timestampHeader) {
      expiredHeaders[this.opts.timestampHeader] = String(expiredTs)
    }

    const res = await http(this.target).withHeaders(expiredHeaders).post(this.pathname, this.rawBody)
    if (!expectedStatuses.includes(res.status))
      throw new Error(`Expected webhook endpoint ${this.pathname} to reject expired timestamp with [${expectedStatuses.join('/')}], got HTTP ${res.status}.`)
    return this
  }
}

export class WebhookSenderBuilder {
  private readonly opts: WebhookBuilderOptions
  private eventType = 'webhook.event'
  private payloadObj: unknown = {}
  private extraHeaders: Record<string, string> = {}
  private timestampSec?: number
  private eventId?: string

  constructor(opts: WebhookBuilderOptions) {
    this.opts = opts
  }

  event(type: string, data: unknown, eventId?: string): this {
    this.eventType = type
    this.eventId = eventId ?? `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
    if (this.opts.provider === 'stripe') {
      this.payloadObj = {
        id: this.eventId,
        object: 'event',
        type,
        created: Math.floor(Date.now() / 1000),
        data: { object: data },
      }
    }
    else {
      this.payloadObj = data
    }
    return this
  }

  withTimestamp(unixSeconds: number): this {
    this.timestampSec = unixSeconds
    return this
  }

  withHeaders(headers: Record<string, string>): this {
    this.extraHeaders = { ...this.extraHeaders, ...headers }
    return this
  }

  build(): { rawBody: string, headers: Record<string, string> } {
    const rawBody = typeof this.payloadObj === 'string' ? this.payloadObj : JSON.stringify(this.payloadObj)
    const ts = this.timestampSec ?? Math.floor(Date.now() / 1000)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.extraHeaders,
    }

    if (this.opts.provider === 'stripe') {
      const sig = hmacSha256Hex(this.opts.secret, `${ts}.${rawBody}`)
      headers['Stripe-Signature'] = `t=${ts},v1=${sig}`
    }
    else if (this.opts.provider === 'github') {
      const sig = hmacSha256Hex(this.opts.secret, rawBody)
      headers['X-Hub-Signature-256'] = `sha256=${sig}`
      headers['X-GitHub-Event'] = this.eventType
      headers['X-GitHub-Delivery'] = this.eventId ?? crypto.randomUUID()
    }
    else {
      const sig = hmacSha256Hex(this.opts.secret, rawBody)
      headers[this.opts.headerName ?? 'X-Webhook-Signature'] = `${this.opts.prefix ?? ''}${sig}`
      if (this.opts.timestampHeader)
        headers[this.opts.timestampHeader] = String(ts)
    }

    return { rawBody, headers }
  }

  async send(target: ApiTarget, pathname: string): Promise<WebhookDeliveryAssertion> {
    const { rawBody, headers } = this.build()
    const response = await http(target).withHeaders(headers).post(pathname, rawBody)
    return new WebhookDeliveryAssertion({
      response,
      target,
      pathname,
      rawBody,
      headers,
      opts: this.opts,
      eventType: this.eventType,
    })
  }
}

export interface WebhooksHelper {
  stripe: (secret: string) => WebhookSenderBuilder
  github: (secret: string) => WebhookSenderBuilder
  hmac: (secret: string, options?: { headerName?: string, prefix?: string, timestampHeader?: string }) => WebhookSenderBuilder
  verifyStripeSignature: typeof verifyStripeSignature
  verifyGithubSignature: typeof verifyGithubSignature
  verifyHmacSignature: typeof verifyHmacSignature
}

export const webhooks: WebhooksHelper = {
  stripe: (secret: string) => new WebhookSenderBuilder({ provider: 'stripe', secret }),
  github: (secret: string) => new WebhookSenderBuilder({ provider: 'github', secret }),
  hmac: (secret: string, options?: { headerName?: string, prefix?: string, timestampHeader?: string }) =>
    new WebhookSenderBuilder({ provider: 'hmac', secret, ...options }),
  verifyStripeSignature,
  verifyGithubSignature,
  verifyHmacSignature,
}
